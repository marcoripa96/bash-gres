import { ltreeToPath } from "../../path-encoding.js";
import type { SqlClient, SqlParam, VersionDiffEntry } from "../../types.js";
import {
  blobLookup,
  classifyDiffChange,
  fillDiffContent,
  mapDiffSide,
  needsBlobContent,
  NO_DIFF_CONTENT,
} from "../internals/entry-shapes.js";
import type { DiffContentMode } from "../internals/entry-shapes.js";
import type { DiffRow } from "../internals/rows.js";
import { versionIdSql, versionRootIdSql } from "../internals/version-sql.js";
import type { VersionIdParam } from "../internals/version-sql.js";
import { op } from "./context.js";

/**
 * A side of `fetchDiff`: a version id, the handle's own version as a
 * `VersionIdParam` (`{ handle }`, named through `versionIdSql`), or a live
 * label under the handle's version root (`{ label, root }`), looked up in
 * the statement itself.
 */
export type DiffSide =
  | number
  | { handle: VersionIdParam }
  | { label: string; root: VersionIdParam };

/** A bigint[] column: an array, or its text form (`{1,2}`) from a driver that does not parse it. */
function parseIds(v: (number | string)[] | string | undefined): number[] {
  if (v === undefined) {
    return [];
  }
  const list =
    typeof v === "string" ? v.replaceAll(/[{}]/gu, "").split(",") : v;
  return list.filter((x) => x !== "").map(Number);
}

const NULL_O_CONTENT_COLS = `
  NULL::text  AS o_content,
  NULL::bytea AS o_binary`;

const NULL_T_CONTENT_COLS = `
  NULL::text  AS t_content,
  NULL::bytea AS t_binary`;

const FULL_O_CONTENT_COLS = `
  ob.content     AS o_content,
  ob.binary_data AS o_binary`;

const FULL_T_CONTENT_COLS = `
  tb.content     AS t_content,
  tb.binary_data AS t_binary`;

/**
 * Run the actual diff SQL: two visible-entry CTEs, FULL OUTER JOIN by path,
 * filter out equal rows. Returns rows already mapped to `VersionDiffEntry`
 * plus the encoded-ltree path of the last row, suitable as the next
 * keyset-pagination cursor.
 *
 * When `contentMode` asks for content or a unified diff, LEFT JOINs `fs_blobs` on both sides and
 * populates `beforeContent` / `afterContent` and/or `unifiedDiff`. The join is
 * restricted to changed paths (already filtered by the equal-row WHERE
 * clause) so identical files never touch the blob table.
 */
export const fetchDiff = op(
  async (
    ctx,
    tx: SqlClient,
    ours: DiffSide,
    theirs: DiffSide,
    scopeLtree: string,
    page: { cursor: string | null; limit: number } | null,
    contentMode: DiffContentMode = NO_DIFF_CONTENT,
    /**
     * A version root both sides (ids) must belong to, checked in the
     * statement: `missingIds` lists those that do not (no entries then).
     */
    checkRoot?: VersionIdParam
  ): Promise<{
    entries: VersionDiffEntry[];
    /** Each entry's encoded path, in order: a keyset cursor. */
    ltrees: string[];
    /** False when `theirs` is a label no live version has (no entries then). */
    theirsFound: boolean;
    missingIds: number[];
  }> => {
    const includeContent = needsBlobContent(contentMode);
    const sideParam = (side: DiffSide): SqlParam => {
      if (typeof side === "number") {
        return side;
      }
      return "handle" in side ? side.handle : side.label;
    };
    const params: SqlParam[] = [
      ctx.workspaceId,
      sideParam(ours),
      sideParam(theirs),
      scopeLtree,
    ];
    /** The id expression of the side in `$n`. */
    const sideSql = (side: DiffSide, n: number): string => {
      if (typeof side === "number") {
        return `$${n}`;
      }
      return "handle" in side ? versionIdSql(n) : "(SELECT id FROM their_v)";
    };
    // A label is looked up once, ahead of the diff; the statement returns
    // one row flagged `their_missing` when no live version has it.
    const byLabel = typeof theirs === "object" && "label" in theirs;
    let theirV = "";
    if (typeof theirs === "object" && "label" in theirs) {
      params.push(theirs.root);
      theirV = `their_v AS MATERIALIZED (
        SELECT (SELECT id FROM fs_versions
                WHERE workspace_id = $1
                  AND version_root_id = ${versionRootIdSql(params.length)}
                  AND label = $3::text AND deleted_at IS NULL
                LIMIT 1) AS id
      ),`;
    }
    // Both ids checked against the root ahead of the diff: one row with the
    // ids found, the diff gated on both.
    const byRootCheck = checkRoot !== undefined && !byLabel;
    if (byRootCheck) {
      params.push(checkRoot);
      theirV = `ids_v AS MATERIALIZED (
        SELECT ARRAY(SELECT id FROM fs_versions
                     WHERE workspace_id = $1
                       AND version_root_id = ${versionRootIdSql(params.length)}
                       AND id = ANY (ARRAY[$2::bigint, $3::bigint])) AS found
      ),`;
    }
    let cursorClause = "";
    let limitClause = "";
    if (page) {
      if (page.cursor !== null) {
        params.push(page.cursor);
        cursorClause = `AND path > $${params.length}::ltree`;
      }
      params.push(page.limit);
      limitClause = `LIMIT $${params.length}`;
    }
    const exc = ctx.buildExcludeClause("e.path", params.length + 1);
    params.push(...exc.params);
    const mnt = ctx.buildMountClause("e.path", params.length + 1);
    params.push(...mnt.params);

    const oContentCols = includeContent
      ? FULL_O_CONTENT_COLS
      : NULL_O_CONTENT_COLS;
    const tContentCols = includeContent
      ? FULL_T_CONTENT_COLS
      : NULL_T_CONTENT_COLS;
    const oBlobJoin = includeContent ? blobLookup("ob", "ours.blob_hash") : "";
    const tBlobJoin = includeContent
      ? blobLookup("tb", "theirs.blob_hash")
      : "";

    const ctes = `
      WITH ${theirV}
      ours_raw AS (
        SELECT DISTINCT ON (e.path)
          e.path,
          e.node_type,
          e.blob_hash,
          e.symlink_target,
          e.mode,
          e.size_bytes,
          e.mtime
        FROM fs_entries e
        JOIN version_ancestors a
          ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
        WHERE e.workspace_id = $1
          AND a.descendant_id = ${sideSql(ours, 2)}
          AND e.path <@ $4::ltree
          AND ${exc.sql}
          AND ${mnt.sql}
        ORDER BY e.path, a.depth ASC
      ),
      ours AS (SELECT * FROM ours_raw WHERE node_type != 'tombstone'),
      theirs_raw AS (
        SELECT DISTINCT ON (e.path)
          e.path,
          e.node_type,
          e.blob_hash,
          e.symlink_target,
          e.mode,
          e.size_bytes,
          e.mtime
        FROM fs_entries e
        JOIN version_ancestors a
          ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
        WHERE e.workspace_id = $1
          AND a.descendant_id = ${sideSql(theirs, 3)}
          AND e.path <@ $4::ltree
          AND ${exc.sql}
          AND ${mnt.sql}
        ORDER BY e.path, a.depth ASC
      ),
      theirs AS (SELECT * FROM theirs_raw WHERE node_type != 'tombstone')`;
    const select = `
      SELECT
        path::text AS path,
        ours.node_type AS o_type,
        ours.blob_hash AS o_hash,
        ours.symlink_target AS o_link,
        ours.mode AS o_mode,
        ours.size_bytes AS o_size,
        ours.mtime AS o_mtime,
        ${oContentCols},
        theirs.node_type AS t_type,
        theirs.blob_hash AS t_hash,
        theirs.symlink_target AS t_link,
        theirs.mode AS t_mode,
        theirs.size_bytes AS t_size,
        theirs.mtime AS t_mtime,
        ${tContentCols}
      FROM ours
      FULL OUTER JOIN theirs USING (path)
      ${oBlobJoin}
      ${tBlobJoin}
      WHERE (
        ours.node_type IS NULL
        OR theirs.node_type IS NULL
        OR ours.node_type != theirs.node_type
        OR ours.mode != theirs.mode
        OR ours.symlink_target IS DISTINCT FROM theirs.symlink_target
        OR ours.blob_hash IS DISTINCT FROM theirs.blob_hash
      )
      ${cursorClause}
      -- The ltree (the joined column; a bare path here would name the text
      -- output column): the order the cursor and the outer sort use.
      ORDER BY path::ltree
      ${limitClause}
    `;
    // By label: one row at least, the diff's rows (none when the label
    // has no version) joined to the lookup.
    let sql: string;
    if (byLabel) {
      sql = `${ctes}
      SELECT d.*, t.id IS NULL AS their_missing
      FROM their_v t
      LEFT JOIN LATERAL (${select}) d ON t.id IS NOT NULL
      ORDER BY d.path::ltree`;
    } else if (byRootCheck) {
      sql = `${ctes}
      SELECT d.*, t.found AS found_ids
      FROM ids_v t
      LEFT JOIN LATERAL (${select}) d
        ON $2::bigint = ANY (t.found) AND $3::bigint = ANY (t.found)
      ORDER BY d.path::ltree`;
    } else {
      sql = `${ctes}${select}`;
    }

    const result = await tx.query<
      DiffRow & {
        their_missing?: boolean;
        found_ids?: (number | string)[] | string;
      }
    >(sql, params);
    if (result.rows[0]?.their_missing === true) {
      return {
        entries: [],
        ltrees: [],
        theirsFound: false,
        missingIds: [],
      };
    }
    if (byRootCheck) {
      const found = new Set(parseIds(result.rows[0]?.found_ids));
      const missingIds = [ours, theirs].filter(
        (id): id is number => typeof id === "number" && !found.has(id)
      );
      if (missingIds.length > 0) {
        return { entries: [], ltrees: [], theirsFound: true, missingIds };
      }
    }
    const rows =
      byLabel || byRootCheck
        ? result.rows.filter((row) => row.path !== null)
        : result.rows;
    const entries: VersionDiffEntry[] = [];
    for (const row of rows) {
      const before = mapDiffSide(
        row.o_type,
        row.o_hash,
        row.o_link,
        row.o_mode,
        row.o_size,
        row.o_mtime
      );
      const after = mapDiffSide(
        row.t_type,
        row.t_hash,
        row.t_link,
        row.t_mode,
        row.t_size,
        row.t_mtime
      );
      const entry: VersionDiffEntry = {
        path: ctx.toUserPath(ltreeToPath(row.path)),
        change: classifyDiffChange(before, after),
        before,
        after,
      };
      if (includeContent) {
        fillDiffContent(
          entry,
          contentMode,
          { content: row.o_content, binary: row.o_binary },
          { content: row.t_content, binary: row.t_binary }
        );
      }
      entries.push(entry);
    }
    return {
      entries,
      ltrees: rows.map((r) => r.path),
      theirsFound: true,
      missingIds: [],
    };
  }
);

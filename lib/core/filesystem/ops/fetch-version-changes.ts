import { ltreeToPath } from "../../path-encoding.js";
import type { SqlClient, SqlParam, VersionDiffEntry } from "../../types.js";
import {
  blobLookup,
  fillDiffContent,
  mapDiffSide,
  needsBlobContent,
  NO_DIFF_CONTENT,
} from "../internals/entry-shapes.js";
import type { DiffContentMode } from "../internals/entry-shapes.js";
import { versionRootIdSql } from "../internals/version-sql.js";
import type { VersionIdParam } from "../internals/version-sql.js";
import { op } from "./context.js";
import type { FilesystemOpsContext } from "./context.js";

interface ChangeRow {
  path: string;
  o_type: string | null;
  o_hash: Uint8Array | null;
  o_link: string | null;
  o_mode: number | null;
  o_size: number | string | null;
  o_mtime: Date | string | null;
  o_content: string | null;
  o_binary: Uint8Array | null;
  p_type: string | null;
  p_hash: Uint8Array | null;
  p_link: string | null;
  p_mode: number | null;
  p_size: number | string | null;
  p_mtime: Date | string | null;
  p_content: string | null;
  p_binary: Uint8Array | null;
}

const NULL_P_SHAPE_COLS = `
  NULL::bytea       AS p_hash,
  NULL::text        AS p_link,
  NULL::int         AS p_mode,
  NULL::bigint      AS p_size,
  NULL::timestamptz AS p_mtime`;

const NULL_O_SHAPE_COLS = `
  NULL::bytea       AS o_hash,
  NULL::text        AS o_link,
  NULL::int         AS o_mode,
  NULL::bigint      AS o_size,
  NULL::timestamptz AS o_mtime`;

const FULL_O_SHAPE_COLS = `
  (CASE WHEN w.node_type = 'tombstone' THEN NULL ELSE w.blob_hash      END) AS o_hash,
  (CASE WHEN w.node_type = 'tombstone' THEN NULL ELSE w.symlink_target END) AS o_link,
  (CASE WHEN w.node_type = 'tombstone' THEN NULL ELSE w.mode           END) AS o_mode,
  (CASE WHEN w.node_type = 'tombstone' THEN NULL ELSE w.size_bytes     END) AS o_size,
  (CASE WHEN w.node_type = 'tombstone' THEN NULL ELSE w.mtime          END) AS o_mtime`;

const FULL_P_SHAPE_COLS = `
  pv.blob_hash      AS p_hash,
  pv.symlink_target AS p_link,
  pv.mode           AS p_mode,
  pv.size_bytes     AS p_size,
  pv.mtime          AS p_mtime`;

const NULL_O_CONTENT_COLS = `
  NULL::text  AS o_content,
  NULL::bytea AS o_binary`;

const NULL_P_CONTENT_COLS = `
  NULL::text  AS p_content,
  NULL::bytea AS p_binary`;

const FULL_O_CONTENT_COLS = `
  (CASE WHEN w.node_type = 'tombstone' THEN NULL ELSE ob.content     END) AS o_content,
  (CASE WHEN w.node_type = 'tombstone' THEN NULL ELSE ob.binary_data END) AS o_binary`;

const FULL_P_CONTENT_COLS = `
  pb.content     AS p_content,
  pb.binary_data AS p_binary`;

/**
 * COW-shortcut diff for a single version against its parent (or against an
 * empty tree when `parentVersionId === null`). Reads the "after" side
 * directly from `fs_entries WHERE version_id = V` — under COW the rows
 * physically written at V are exactly what changed at V — and resolves
 * parent visibility for that subset of paths only. Skips the full
 * visible-tree CTE that `fetchDiff` runs on both sides.
 *
 * Supports keyset pagination by encoded ltree path (`page.cursor`) and an
 * optional `pathsOnly` projection that omits shape columns for cheaper
 * scans. When `includeContent` is on (and `pathsOnly` is off), LEFT JOINs
 * `fs_blobs` on both sides and returns text content on each entry.
 */
/**
 * `parent_visible`: the parent's visible entry (not a tombstone) at each
 * written path, keyed by path. Set-based and statistics-proof: per
 * ancestor of the parent (`parentClause` names it), one primary-key scan
 * over the written paths (`path = ANY (paths)`, sorted keys), then the
 * nearest per path. Cost follows the writes times the ancestor depth,
 * never the parent's whole tree. As a semi-join on the writes, a low
 * estimate of the workspace's entries reads the parent's whole tree.
 */
export function parentVisibleCte(parentClause: string, paths: string): string {
  return `parent_visible AS MATERIALIZED (
         SELECT * FROM (
           SELECT DISTINCT ON (e.path)
             e.path, e.node_type, e.blob_hash, e.symlink_target,
             e.mode, e.size_bytes, e.mtime
           FROM version_ancestors a
           CROSS JOIN LATERAL (
             SELECT e.* FROM fs_entries e
             WHERE e.workspace_id = $1
               AND e.version_id = a.ancestor_id
               AND e.path = ANY (${paths})
             OFFSET 0
           ) e
           WHERE a.workspace_id = $1
             ${parentClause}
           ORDER BY e.path, a.depth
         ) nearest
         WHERE nearest.node_type != 'tombstone'
       )`;
}

/**
 * Joins the writes to `parent_visible` as `pv`. FULL JOIN: a nested loop
 * cannot run one, so it is hashed or merged whatever the estimates (both
 * CTEs are estimated at about one row; a LEFT JOIN would rescan
 * parent_visible per write). It returns what a LEFT JOIN would: every
 * parent_visible path is a written path. Keep the WHERE above it
 * non-strict for the writes (the cursor is applied inside v_writes), or
 * Postgres reduces it to a LEFT JOIN.
 */
export const PARENT_VISIBLE_JOIN = "FULL JOIN parent_visible pv";

export const fetchVersionChanges = op(
  async <TFs>(
    ctx: FilesystemOpsContext<TFs>,
    tx: SqlClient,
    versionId: number,
    /**
     * The parent's id (null for a root version), or `{ root }`: look the
     * version up under that version root in the statement itself, its
     * parent with it (`found` false when it is not there).
     */
    parentVersionId: number | null | { root: VersionIdParam },
    scopeLtree: string,
    page: { cursor: string | null; limit: number } | null,
    pathsOnly: boolean,
    contentMode: DiffContentMode = NO_DIFF_CONTENT
  ): Promise<{
    entries: VersionDiffEntry[];
    lastLtree: string | null;
    found: boolean;
  }> => {
    const withContent = needsBlobContent(contentMode) && !pathsOnly;
    const params: SqlParam[] = [ctx.workspaceId, versionId, scopeLtree];
    let parentClause = "";
    let lookup = "";
    if (typeof parentVersionId === "number") {
      params.push(parentVersionId);
      parentClause = `AND a.descendant_id = $${params.length}`;
    } else if (parentVersionId !== null) {
      params.push(parentVersionId.root);
      // One row: whether the version is under the root, and its parent
      // (NULL for a root version: no ancestor matches, every write is
      // added, as the parentless form below has it).
      lookup = `head_v AS MATERIALIZED (
         SELECT count(*) > 0 AS found, max(v.parent_version_id) AS parent
         FROM fs_versions v
         WHERE v.workspace_id = $1
           AND v.version_root_id = ${versionRootIdSql(params.length)}
           AND v.id = $2
       ),`;
      parentClause = "AND a.descendant_id = (SELECT parent FROM head_v)";
    }
    const exc = ctx.buildExcludeClause("w.path", params.length + 1);
    params.push(...exc.params);
    const mnt = ctx.buildMountClause("w.path", params.length + 1);
    params.push(...mnt.params);
    let cursorClause = "";
    let limitClause = "";
    if (page) {
      if (page.cursor !== null) {
        params.push(page.cursor);
        cursorClause = `AND w.path > $${params.length}::ltree`;
      }
      params.push(page.limit);
      limitClause = `LIMIT $${params.length}`;
    }

    const oShapeCols = pathsOnly ? NULL_O_SHAPE_COLS : FULL_O_SHAPE_COLS;
    const pShapeCols = pathsOnly ? NULL_P_SHAPE_COLS : FULL_P_SHAPE_COLS;
    const oContentCols = withContent
      ? FULL_O_CONTENT_COLS
      : NULL_O_CONTENT_COLS;
    const pContentCols = withContent
      ? FULL_P_CONTENT_COLS
      : NULL_P_CONTENT_COLS;
    const oBlobJoin = withContent ? blobLookup("ob", "w.blob_hash") : "";
    const pBlobJoin = withContent ? blobLookup("pb", "pv.blob_hash") : "";

    const sql =
      parentVersionId === null
        ? `SELECT
         w.path::text AS path,
         w.node_type  AS o_type,
         ${oShapeCols},
         ${oContentCols},
         NULL::text   AS p_type,
         ${NULL_P_SHAPE_COLS},
         ${NULL_P_CONTENT_COLS}
       FROM fs_entries w
       ${oBlobJoin}
       WHERE w.workspace_id = $1
         AND w.version_id  = $2
          AND w.path       <@ $3::ltree
          AND w.node_type  != 'tombstone'
          AND ${exc.sql}
          AND ${mnt.sql}
          ${cursorClause}
        ORDER BY w.path
       ${limitClause}`
        : `WITH ${lookup} v_writes AS MATERIALIZED (
         SELECT w.path, w.node_type, w.blob_hash, w.symlink_target,
                w.mode, w.size_bytes, w.mtime
         FROM fs_entries w
         WHERE w.workspace_id = $1
            AND w.version_id  = $2
            AND w.path       <@ $3::ltree
            AND ${exc.sql}
            AND ${mnt.sql}
            ${cursorClause}
        ),
       ${parentVisibleCte(parentClause, "ARRAY(SELECT path FROM v_writes)")}
       ${lookup === "" ? "" : "SELECT h.found, d.* FROM head_v h LEFT JOIN LATERAL ("}
       SELECT
         w.path::text AS path,
         (CASE WHEN w.node_type = 'tombstone' THEN NULL ELSE w.node_type END) AS o_type,
         ${oShapeCols},
         ${oContentCols},
         pv.node_type AS p_type,
         ${pShapeCols},
         ${pContentCols}
       FROM v_writes w
       ${PARENT_VISIBLE_JOIN} ON pv.path = w.path
       ${oBlobJoin}
       ${pBlobJoin}
       WHERE (w.node_type != 'tombstone' OR pv.node_type IS NOT NULL)
         AND (
           w.node_type = 'tombstone'
           OR pv.node_type IS NULL
           OR w.node_type != pv.node_type
           OR w.mode != pv.mode
           OR w.symlink_target IS DISTINCT FROM pv.symlink_target
           OR w.blob_hash IS DISTINCT FROM pv.blob_hash
         )
       ORDER BY w.path
       ${limitClause}${
         // By lookup: one row at least, the changes (none when the version
         // is not there) joined to it, in the same (ltree) order.
         lookup === "" ? "" : ") d ON h.found ORDER BY d.path::ltree"
       }`;

    const result = await tx.query<ChangeRow & { found?: boolean }>(sql, params);
    if (result.rows[0]?.found === false) {
      return { entries: [], lastLtree: null, found: false };
    }
    const rows =
      lookup === "" ? result.rows : result.rows.filter((r) => r.path !== null);
    const entries: VersionDiffEntry[] = rows.map((row) => {
      const before = pathsOnly
        ? null
        : mapDiffSide(
            row.p_type,
            row.p_hash,
            row.p_link,
            row.p_mode,
            row.p_size,
            row.p_mtime === null ? null : new Date(row.p_mtime)
          );
      const after = pathsOnly
        ? null
        : mapDiffSide(
            row.o_type,
            row.o_hash,
            row.o_link,
            row.o_mode,
            row.o_size,
            row.o_mtime === null ? null : new Date(row.o_mtime)
          );
      const change: VersionDiffEntry["change"] =
        row.p_type === null
          ? "added"
          : row.o_type === null
            ? "removed"
            : row.o_type === row.p_type
              ? "modified"
              : "type-changed";
      const entry: VersionDiffEntry = {
        path: ctx.toUserPath(ltreeToPath(row.path)),
        change,
        before,
        after,
      };
      if (withContent) {
        fillDiffContent(
          entry,
          contentMode,
          { content: row.p_content, binary: row.p_binary },
          { content: row.o_content, binary: row.o_binary }
        );
      }
      return entry;
    });
    const lastLtree = rows.length > 0 ? rows.at(-1)!.path : null;
    return { entries, lastLtree, found: true };
  }
);

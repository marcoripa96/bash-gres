import { ltreeToPath } from "../../path-encoding.js";
import type { SqlParam, VersionDiffEntry } from "../../types.js";
import { mapDiffSide } from "../internals/entry-shapes.js";
import type { FilesystemOpsContext } from "./context.js";

export interface PageChangeRow {
  owner_v: number | string;
  path: string;
  o_type: string | null;
  o_hash: Uint8Array | null;
  o_link: string | null;
  o_mode: number | null;
  o_size: number | string | null;
  o_mtime: Date | string | null;
  p_type: string | null;
  p_hash: Uint8Array | null;
  p_link: string | null;
  p_mode: number | null;
  p_size: number | string | null;
  p_mtime: Date | string | null;
}

const NULL_O_SHAPE = `
  NULL::bytea       AS o_hash,
  NULL::text        AS o_link,
  NULL::int         AS o_mode,
  NULL::bigint      AS o_size,
  NULL::timestamptz AS o_mtime`;

const NULL_P_SHAPE = `
  NULL::bytea       AS p_hash,
  NULL::text        AS p_link,
  NULL::int         AS p_mode,
  NULL::bigint      AS p_size,
  NULL::timestamptz AS p_mtime`;

const FULL_O_SHAPE = `
  (CASE WHEN w.o_node_type = 'tombstone' THEN NULL ELSE w.o_blob_hash      END) AS o_hash,
  (CASE WHEN w.o_node_type = 'tombstone' THEN NULL ELSE w.o_symlink_target END) AS o_link,
  (CASE WHEN w.o_node_type = 'tombstone' THEN NULL ELSE w.o_mode           END) AS o_mode,
  (CASE WHEN w.o_node_type = 'tombstone' THEN NULL ELSE w.o_size_bytes     END) AS o_size,
  (CASE WHEN w.o_node_type = 'tombstone' THEN NULL ELSE w.o_mtime          END) AS o_mtime`;

const FULL_P_SHAPE = `
  w.p_blob_hash      AS p_hash,
  w.p_symlink_target AS p_link,
  w.p_mode           AS p_mode,
  w.p_size_bytes     AS p_size,
  w.p_mtime          AS p_mtime`;

/**
 * The per-version changes of a whole `listHistory` page, as SQL for the
 * page's own statement: CTEs (`ctes`, to follow the page's) and a SELECT
 * of `PageChangeRow`s in (owner_v, path) order. The
 * page's versions come from `pageIds`, a query of their ids (`id`)
 * evaluated once. Uses the COW shortcut on the "after" side and resolves
 * parent visibility per (owner_version, path).
 *
 * Root entries (parent_version_id IS NULL) flow through the same query —
 * the parent lookup is skipped for them, so all their writes surface as
 * `added`.
 *
 * `params` already holds `$1` (workspace id); the scope ltree and the
 * exclude and mount parameters are appended.
 */
export function pageChangesSql<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  params: SqlParam[],
  pageIds: string,
  scopeLtree: string,
  pathsOnly: boolean
): { ctes: string; select: string } {
  params.push(scopeLtree);
  const scope = `$${params.length}::ltree`;
  const exc = ctx.buildExcludeClause("e.path", params.length + 1);
  params.push(...exc.params);
  const mnt = ctx.buildMountClause("e.path", params.length + 1);
  params.push(...mnt.params);
  const oShape = pathsOnly ? NULL_O_SHAPE : FULL_O_SHAPE;
  const pShape = pathsOnly ? NULL_P_SHAPE : FULL_P_SHAPE;

  // The writes of each page version: a range scan of the primary key
  // per version (OFFSET 0 keeps it apart: as a join, a low estimate of
  // the workspace's entries drives it from the entries). The parent's
  // visible entry at each written path is found set-based, per ancestor
  // of the parent one primary-key scan over that version's written paths
  // (`path = ANY (paths)`), so cost follows the writes times the ancestor
  // depth. Root versions have no parent: all their writes are added.
  // FULL JOIN: see PARENT_VISIBLE_JOIN.
  const ctes = `
    page_versions AS MATERIALIZED (
      SELECT v.id AS owner_v, v.parent_version_id AS parent_v
      FROM fs_versions v
      WHERE v.workspace_id = $1
        AND v.id = ANY (ARRAY(SELECT p.id FROM (${pageIds}) p))
    ),
    v_writes AS MATERIALIZED (
      SELECT
        pg.owner_v,
        pg.parent_v,
        e.path,
        e.node_type             AS o_node_type,
        e.blob_hash             AS o_blob_hash,
        e.symlink_target        AS o_symlink_target,
        e.mode                  AS o_mode,
        e.size_bytes            AS o_size_bytes,
        e.mtime                 AS o_mtime
      FROM page_versions pg
      CROSS JOIN LATERAL (
        SELECT e.* FROM fs_entries e
        WHERE e.workspace_id = $1
          AND e.version_id = pg.owner_v
          AND e.path <@ ${scope}
          AND ${exc.sql}
          AND ${mnt.sql}
        OFFSET 0
      ) e
    ),
    written_paths AS MATERIALIZED (
      SELECT pg.owner_v, pg.parent_v,
             ARRAY(SELECT w.path FROM v_writes w WHERE w.owner_v = pg.owner_v) AS paths
      FROM page_versions pg
      WHERE pg.parent_v IS NOT NULL
    ),
    parent_visible AS MATERIALIZED (
      SELECT * FROM (
        SELECT DISTINCT ON (wp.owner_v, e.path)
          wp.owner_v,
          e.path,
          e.node_type        AS p_node_type,
          e.blob_hash        AS p_blob_hash,
          e.symlink_target   AS p_symlink_target,
          e.mode             AS p_mode,
          e.size_bytes       AS p_size_bytes,
          e.mtime            AS p_mtime
        FROM written_paths wp
        CROSS JOIN LATERAL (
          SELECT a.ancestor_id, a.depth FROM version_ancestors a
          WHERE a.workspace_id = $1 AND a.descendant_id = wp.parent_v
          OFFSET 0
        ) a
        CROSS JOIN LATERAL (
          SELECT e.* FROM fs_entries e
          WHERE e.workspace_id = $1
            AND e.version_id = a.ancestor_id
            AND e.path = ANY (wp.paths)
          OFFSET 0
        ) e
        ORDER BY wp.owner_v, e.path, a.depth
      ) nearest
      WHERE nearest.p_node_type != 'tombstone'
    )`;
  // Sorted before the output columns are computed: narrower rows to sort.
  const select = `
    SELECT
      w.owner_v::bigint AS owner_v,
      w.path::text      AS path,
      (CASE WHEN w.o_node_type = 'tombstone' THEN NULL ELSE w.o_node_type END) AS o_type,
      ${oShape},
      w.p_node_type AS p_type,
      ${pShape}
    FROM (
      SELECT
        w.owner_v, w.path, w.o_node_type, w.o_blob_hash, w.o_symlink_target,
        w.o_mode, w.o_size_bytes, w.o_mtime,
        pv.p_node_type, pv.p_blob_hash, pv.p_symlink_target,
        pv.p_mode, pv.p_size_bytes, pv.p_mtime
      FROM v_writes w
      FULL JOIN parent_visible pv
        ON pv.owner_v = w.owner_v AND pv.path = w.path
      WHERE (w.o_node_type != 'tombstone' OR pv.p_node_type IS NOT NULL)
        AND (
          w.o_node_type = 'tombstone'
          OR pv.p_node_type IS NULL
          OR w.o_node_type != pv.p_node_type
          OR w.o_mode != pv.p_mode
          OR w.o_symlink_target IS DISTINCT FROM pv.p_symlink_target
          OR w.o_blob_hash IS DISTINCT FROM pv.p_blob_hash
        )
      ORDER BY w.owner_v, w.path
    ) w`;
  return { ctes, select };
}

/** A `pageChangesSql` row as the entry `listHistory` returns. */
export function mapPageChange<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  row: PageChangeRow,
  pathsOnly: boolean
): VersionDiffEntry {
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
  const change = changeKind(row.p_type, row.o_type);
  return {
    path: ctx.toUserPath(ltreeToPath(row.path)),
    change,
    before,
    after,
  };
}

/** A change's kind from the node type before (parent) and after (own). */
export function changeKind(
  before: string | null,
  after: string | null
): VersionDiffEntry["change"] {
  if (before === null) {
    return "added";
  }
  if (after === null) {
    return "removed";
  }
  return after === before ? "modified" : "type-changed";
}

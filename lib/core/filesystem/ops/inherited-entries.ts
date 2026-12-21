import { PLAN_APPLIED_SQL } from "../../tx-settings.js";
import type { SqlClient } from "../../types.js";
import { TOMBSTONE } from "../internals/constants.js";
import { versionIdSql } from "../internals/version-sql.js";
import type { FilesystemOpsContext } from "./context.js";

/**
 * Shared steps of the ops that stop versions reading through their ancestors
 * (`detach`, `materialize`, `sweepHistory`, `compactHistory`).
 */

/**
 * Copy into each of `versionIds` the entry it currently inherits at every
 * path it does not own: the nearest ancestor's row (`ROW_NUMBER() ...
 * ORDER BY depth`), skipping rows the version owns (tombstones included,
 * which stay where they are) and inherited tombstones. One statement for
 * the whole batch. What each version shows does not change.
 *
 * `bumpLastWrite` stamps `last_write_at` on the unfrozen ones (the
 * historical behaviour of `detach` and `sweepHistory`); frozen versions are
 * never bumped, since their content does not change. Returns the number of
 * rows copied.
 */
export async function copyInheritedEntries<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  tx: SqlClient,
  versionIds: number[],
  opts: { bumpLastWrite: boolean }
): Promise<number> {
  if (versionIds.length === 0) {
    return 0;
  }
  const bump = opts.bumpLastWrite
    ? `version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = ANY($2::bigint[])
           AND frozen_at IS NULL
         RETURNING 1
       ),`
    : "";
  const r = await tx.query<{ count: number | string }>(
    `WITH ${bump}
     ${inheritedCopyCte("$2::bigint[]")}
     SELECT COUNT(*) AS count FROM ins`,
    [ctx.workspaceId, versionIds]
  );
  return Number(r.rows[0]?.count ?? 0);
}

/**
 * `copyInheritedEntries`' insert as a CTE named `ins` (one row per copied
 * entry), for the versions in `idsArraySql` (a bigint[] expression; `$1`
 * is the workspace). Each ancestor's entries are read by key (LATERAL,
 * OFFSET 0), whatever the estimates.
 */
export function inheritedCopyCte(idsArraySql: string): string {
  return `ins AS (
       INSERT INTO fs_entries (
         workspace_id, version_id, path, blob_hash, node_type,
         symlink_target, mode, size_bytes, mtime, created_at
       )
       SELECT
         $1, src.descendant_id,
         src.path, src.blob_hash, src.node_type,
         src.symlink_target, src.mode, src.size_bytes, src.mtime, now()
       FROM (
         SELECT
           a.descendant_id,
           e.path, e.blob_hash, e.node_type, e.symlink_target,
           e.mode, e.size_bytes, e.mtime, e.version_id AS source_version_id,
           ROW_NUMBER() OVER (
             PARTITION BY a.descendant_id, e.path
             ORDER BY a.depth ASC
           ) AS rn
         FROM version_ancestors a
         CROSS JOIN LATERAL (
           SELECT e.path, e.blob_hash, e.node_type, e.symlink_target,
                  e.mode, e.size_bytes, e.mtime, e.version_id
           FROM fs_entries e
           WHERE e.workspace_id = $1 AND e.version_id = a.ancestor_id
           OFFSET 0
         ) e
         WHERE a.workspace_id = $1
           AND a.descendant_id = ANY(${idsArraySql})
       ) src
       WHERE src.rn = 1
         AND src.source_version_id <> src.descendant_id
         AND src.node_type <> '${TOMBSTONE}'
       ON CONFLICT (workspace_id, version_id, path) DO NOTHING
       RETURNING 1
     )`;
}

/**
 * `detach` or `materialize` of the version `$2` names (`versionIdSql(2)`)
 * as one statement, for a client that locked the version row ahead of it
 * (`withVersionOp({ lock: true })`, so no write to it commits meanwhile):
 * `lockSubtree`'s row locks (FOR UPDATE, id order) and advisory locks (id
 * order) on the version's subtree, then, read from one snapshot,
 * `copyInheritedEntries` for the version and `cutClosureOutside` for the
 * subtree. `detach` also sets `parent_version_id` NULL, stamps
 * `last_write_at` (unfrozen only: the frozen guard refuses that column)
 * and drops the version's tombstones, which no longer hide anything. Every
 * write reads `gate`, so it runs after the locks. Returns one row,
 * `found`: whether the version had a closure row (a dropped one has none,
 * and nothing is written).
 */
export function settleVersionSql(opts: { detach: boolean }): string {
  return `WITH ${settleVersionCtes({ ...opts, ownRow: true })}
       SELECT EXISTS (SELECT 1 FROM sub) AS found,
              ${PLAN_APPLIED_SQL} AS plan_applied`;
}

/**
 * `settleVersionSql`'s CTEs (`sub`, `locked`, `adv`, `gate`, then the
 * writes), for a statement that adds its own. Without `ownRow`, `detach`
 * leaves the version's own row alone (parent, `last_write_at`): a statement
 * that updates that row itself must do it in its own UPDATE, since a row
 * updated twice in one statement keeps only one of the updates.
 */
export function settleVersionCtes(opts: {
  detach: boolean;
  ownRow: boolean;
}): string {
  const V = versionIdSql(2);
  const ownRow =
    opts.detach && opts.ownRow
      ? `,
       bump_live AS (
         UPDATE fs_versions
         SET parent_version_id = NULL, last_write_at = now()
         WHERE workspace_id = $1 AND id = ${V} AND frozen_at IS NULL
           AND (SELECT n FROM gate) >= 0
       ),
       unparent_frozen AS (
         UPDATE fs_versions SET parent_version_id = NULL
         WHERE workspace_id = $1 AND id = ${V} AND frozen_at IS NOT NULL
           AND (SELECT n FROM gate) >= 0
       )`
      : "";
  const detach = opts.detach
    ? `,
       tombstones AS (
         DELETE FROM fs_entries
         WHERE workspace_id = $1 AND version_id = ${V}
           AND node_type = '${TOMBSTONE}'
           AND (SELECT n FROM gate) >= 0
       )`
    : "";
  return `sub AS MATERIALIZED (
         SELECT descendant_id AS id FROM version_ancestors
         WHERE workspace_id = $1 AND ancestor_id = ${V}
       ),
       locked AS MATERIALIZED (
         SELECT id FROM fs_versions
         WHERE workspace_id = $1 AND id = ANY (ARRAY(SELECT id FROM sub))
         ORDER BY id
         FOR UPDATE
       ),
       adv AS MATERIALIZED (
         SELECT pg_advisory_xact_lock(hashtext($1), s.id::int)
         FROM (SELECT id FROM locked ORDER BY id) s
       ),
       gate AS MATERIALIZED (SELECT count(*) AS n FROM adv),
       copied AS (
         INSERT INTO fs_entries (
           workspace_id, version_id, path, blob_hash, node_type,
           symlink_target, mode, size_bytes, mtime, created_at
         )
         SELECT $1, ${V}, src.path, src.blob_hash, src.node_type,
                src.symlink_target, src.mode, src.size_bytes, src.mtime, now()
         FROM (
           SELECT DISTINCT ON (e.path)
                  e.path, e.blob_hash, e.node_type, e.symlink_target,
                  e.mode, e.size_bytes, e.mtime, e.version_id
           FROM version_ancestors a
           -- Each ancestor's entries by primary key, whatever the estimates.
           CROSS JOIN LATERAL (
             SELECT e.path, e.blob_hash, e.node_type, e.symlink_target,
                    e.mode, e.size_bytes, e.mtime, e.version_id
             FROM fs_entries e
             WHERE e.workspace_id = $1 AND e.version_id = a.ancestor_id
             OFFSET 0
           ) e
           WHERE a.workspace_id = $1 AND a.descendant_id = ${V}
           ORDER BY e.path, a.depth ASC
         ) src
         WHERE src.version_id <> ${V}
           AND src.node_type <> '${TOMBSTONE}'
           AND (SELECT n FROM gate) >= 0
         ON CONFLICT (workspace_id, version_id, path) DO NOTHING
       ),
       cut AS (
         DELETE FROM version_ancestors
         WHERE workspace_id = $1
           AND descendant_id = ANY (ARRAY(SELECT id FROM sub))
           AND NOT (ancestor_id = ANY (ARRAY(SELECT id FROM sub)))
           AND (SELECT n FROM gate) >= 0
       )${ownRow}${detach}`;
}

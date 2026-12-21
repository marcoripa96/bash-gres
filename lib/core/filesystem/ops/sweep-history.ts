import type { SweepHistoryResult } from "../../types.js";
import { BLOB_GUARD_LOCK_KEY } from "../internals/blob-guard.js";
import { TOMBSTONE } from "../internals/constants.js";
import { op } from "./context.js";
import { inheritedCopyCte } from "./inherited-entries.js";

interface VersionIdRow {
  id: number | string;
  deleted_at: Date | string | null;
}

interface CountRow {
  count: number | string;
}

/**
 * Destructively remove retained history for the active version root. Active
 * labels are first materialized as standalone snapshots, then all deleted
 * versions are physically removed and active parent links are cleared.
 */
export const sweepHistory = op(async (ctx): Promise<SweepHistoryResult> =>
  ctx.withWorkspace(async (tx) => {
    const versionRootId = await ctx.getVersionRootId(tx);
    const versionRows = await tx.query<VersionIdRow>(
      `SELECT id, deleted_at
       FROM fs_versions
       WHERE workspace_id = $1 AND version_root_id = $2
       ORDER BY id
       FOR UPDATE`,
      [ctx.workspaceId, versionRootId]
    );
    const allIds = versionRows.rows.map((row) => Number(row.id));
    if (allIds.length === 0) {
      return {
        keptVersions: 0,
        removedVersions: 0,
        removedEntries: 0,
        removedBlobs: 0,
      };
    }

    const activeIds = versionRows.rows
      .filter((row) => row.deleted_at === null)
      .map((row) => Number(row.id));
    const activeIdSet = new Set(activeIds);
    const inactiveIds = allIds.filter((id) => !activeIdSet.has(id));

    // One statement, its snapshot taken with the rows locked: advisory
    // locks in id order, then (every write gated on them) copy into each
    // active version what it inherits, drop its tombstones, clear its
    // parent (and stamp last_write_at where unfrozen: the freeze trigger
    // refuses the stamp on a frozen row, and a row updated twice in one
    // statement keeps one update, so frozen and unfrozen rows are two
    // disjoint updates), remove the inactive versions with their entries,
    // and cut the closure to the active versions' own rows. All CTEs read
    // one snapshot, so the copy still sees the entries and closure rows
    // removed beside it. Last, it tries the blob guard: the blob delete
    // below needs a snapshot that no longer sees the removed entries.
    const swept = await tx.query<{
      removed_entries: number | string;
      removed_versions: number | string;
      got: boolean;
    }>(
      `WITH adv AS MATERIALIZED (
         SELECT count(pg_advisory_xact_lock(hashtext($1), s.id::int)) AS n
         FROM (SELECT unnest($2::bigint[]) AS id ORDER BY 1) s
       ),
       act AS MATERIALIZED (
         SELECT unnest($3::bigint[]) AS id FROM adv WHERE adv.n >= 0
       ),
       ${inheritedCopyCte("ARRAY(SELECT id FROM act)")},
       tombstones AS (
         DELETE FROM fs_entries
         WHERE workspace_id = $1
           AND version_id = ANY(ARRAY(SELECT id FROM act))
           AND node_type = '${TOMBSTONE}'
       ),
       unfrozen AS (
         UPDATE fs_versions
         SET parent_version_id = NULL, last_write_at = now()
         WHERE workspace_id = $1
           AND id = ANY(ARRAY(SELECT id FROM act))
           AND frozen_at IS NULL
       ),
       frozen AS (
         UPDATE fs_versions
         SET parent_version_id = NULL
         WHERE workspace_id = $1
           AND id = ANY(ARRAY(SELECT id FROM act))
           AND frozen_at IS NOT NULL
       ),
       gone_entries AS (
         DELETE FROM fs_entries
         WHERE workspace_id = $1
           AND version_id = ANY($4::bigint[])
           AND (SELECT n FROM adv) >= 0
         RETURNING 1
       ),
       closure AS (
         DELETE FROM version_ancestors
         WHERE workspace_id = $1
           AND (descendant_id = ANY($2::bigint[])
                OR ancestor_id = ANY($2::bigint[]))
           AND NOT (descendant_id = ancestor_id
                    AND descendant_id = ANY(ARRAY(SELECT id FROM act)))
           AND (SELECT n FROM adv) >= 0
       ),
       own_rows AS (
         INSERT INTO version_ancestors
           (workspace_id, descendant_id, ancestor_id, depth)
         SELECT $1, id, id, 0 FROM act
         ON CONFLICT DO NOTHING
       ),
       -- Sweeping flattens history (active parents are cleared), so merge
       -- records in this root go too.
       merges AS (
         DELETE FROM fs_version_merges
         WHERE workspace_id = $1
           AND (version_id = ANY($2::bigint[]) OR source_id = ANY($2::bigint[]))
           AND (SELECT n FROM adv) >= 0
       ),
       gone_versions AS (
         DELETE FROM fs_versions
         WHERE workspace_id = $1
           AND id = ANY($4::bigint[])
           AND (SELECT n FROM adv) >= 0
         RETURNING 1
       )
       SELECT (SELECT count(*) FROM gone_entries) AS removed_entries,
              (SELECT count(*) FROM gone_versions) AS removed_versions,
              (SELECT pg_try_advisory_xact_lock(hashtext($1), ${BLOB_GUARD_LOCK_KEY})
                 FROM adv) AS got`,
      [ctx.workspaceId, allIds, activeIds, inactiveIds]
    );
    const row = swept.rows[0];
    const removedEntries = Number(row?.removed_entries ?? 0);
    const removedVersions = Number(row?.removed_versions ?? 0);

    // Without the guard another open write transaction in the workspace
    // may be about to reference an unreferenced blob: leave them for
    // collectOrphanBlobs().
    const deletedBlobs =
      row?.got === true
        ? await tx.query<CountRow>(
            `WITH deleted AS (
         DELETE FROM fs_blobs b
         WHERE b.workspace_id = $1
           AND NOT EXISTS (
             SELECT 1 FROM fs_entries e
             WHERE e.workspace_id = b.workspace_id
               AND e.blob_hash = b.hash
           )
         RETURNING 1
       )
       SELECT COUNT(*) AS count FROM deleted`,
            [ctx.workspaceId]
          )
        : { rows: [{ count: 0 }] };

    return {
      keptVersions: activeIds.length,
      removedVersions,
      removedEntries,
      removedBlobs: Number(deletedBlobs.rows[0]?.count ?? 0),
    };
  })
);

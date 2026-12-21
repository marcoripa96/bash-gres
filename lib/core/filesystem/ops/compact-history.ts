import type { CompactHistoryResult } from "../../types.js";
import { op } from "./context.js";
import { inheritedCopyCte } from "./inherited-entries.js";

/**
 * Shrink the ancestor closure of this version root without losing history.
 * Every settled version is materialized, and each version's closure is
 * trimmed at its nearest settled ancestor. A version is settled when it and
 * every ancestor it reads through are frozen or deleted-but-retained: a
 * frozen version under a live, unfrozen ancestor still shows that
 * ancestor's later writes (the live overlay), so it is left as it is. Nothing is removed: version ids, parent links, merge
 * records and `listHistory` stay as they are, and every version shows what
 * it showed before.
 *
 * Use it once on roots built before `promoteTo(..., { materialize: true })`
 * to turn a quadratic closure into a linear one. Unlike `sweepHistory()`,
 * it keeps every version readable by id.
 */
export const compactHistory = op(async (ctx): Promise<CompactHistoryResult> =>
  ctx.withWorkspace(async (tx) => {
    const versionRootId = await ctx.getVersionRootId(tx);
    // Locks the root's versions and tells whether any is settled. That
    // answer comes from the snapshot taken before the locks, but a version
    // only ever becomes settled (freezing and deleting are not undone, and
    // closure rows are only cut): a stale "none", e.g. a freeze that
    // committed while this waited, leaves the version to the next run. When there
    // is one, the statement below decides again, after the locks.
    const locked = await tx.query<{ any_settled: boolean }>(
      `WITH locked AS MATERIALIZED (
         SELECT id FROM fs_versions
         WHERE workspace_id = $1 AND version_root_id = $2
         ORDER BY id
         FOR UPDATE
       )
       -- An aggregate reads every locked row: a CTE's FOR UPDATE locks only
       -- the rows its reader pulls, and EXISTS would stop at the first.
       SELECT COALESCE(bool_or(NOT EXISTS (
         SELECT 1
         FROM version_ancestors a
         JOIN fs_versions anc
           ON anc.workspace_id = a.workspace_id AND anc.id = a.ancestor_id
         WHERE a.workspace_id = $1
           AND a.descendant_id = l.id
           AND anc.deleted_at IS NULL
           AND anc.frozen_at IS NULL
       )), false) AS any_settled
       FROM locked l`,
      [ctx.workspaceId, versionRootId]
    );
    if (locked.rows[0]?.any_settled !== true) {
      return {
        materializedVersions: 0,
        copiedEntries: 0,
        removedAncestorRows: 0,
      };
    }
    // One statement, its snapshot taken with the rows locked. Settled: no
    // version in its closure (itself included) is live and unfrozen, so
    // nothing it reads through can still be written by label. When any
    // is, the root's versions take their advisory locks (id order) before
    // anything is written. Each version then keeps its closure down to its
    // nearest settled ancestor (itself, at depth 0, when it is settled):
    // that ancestor now holds everything the rows beyond it supplied. The
    // copy and the trim read one snapshot, so the copy sees the closure
    // the trim removes.
    const r = await tx.query<{
      settled: number | string;
      copied: number | string;
      removed: number | string;
    }>(
      `WITH vers AS MATERIALIZED (
         SELECT v.id,
                NOT EXISTS (
                  SELECT 1
                  FROM version_ancestors a
                  JOIN fs_versions anc
                    ON anc.workspace_id = a.workspace_id
                   AND anc.id = a.ancestor_id
                  WHERE a.workspace_id = v.workspace_id
                    AND a.descendant_id = v.id
                    AND anc.deleted_at IS NULL
                    AND anc.frozen_at IS NULL
                ) AS settled
         FROM fs_versions v
         WHERE v.workspace_id = $1 AND v.version_root_id = $2
       ),
       adv AS MATERIALIZED (
         SELECT count(pg_advisory_xact_lock(hashtext($1), s.id::int)) AS n
         FROM (SELECT id FROM vers ORDER BY id) s
         WHERE EXISTS (SELECT 1 FROM vers WHERE settled)
       ),
       settled AS MATERIALIZED (
         SELECT id FROM vers WHERE settled AND (SELECT n FROM adv) >= 0
       ),
       ${inheritedCopyCte("ARRAY(SELECT id FROM settled)")},
       cut AS (
         SELECT a.descendant_id, MIN(a.depth) AS cutoff
         FROM version_ancestors a
         WHERE a.workspace_id = $1
           AND a.descendant_id = ANY(ARRAY(SELECT id FROM vers))
           AND a.ancestor_id = ANY(ARRAY(SELECT id FROM settled))
         GROUP BY a.descendant_id
       ),
       del AS (
         DELETE FROM version_ancestors x
         USING cut
         WHERE x.workspace_id = $1
           AND x.descendant_id = cut.descendant_id
           AND x.depth > cut.cutoff
         RETURNING 1
       )
       SELECT (SELECT count(*) FROM settled) AS settled,
              (SELECT count(*) FROM ins) AS copied,
              (SELECT count(*) FROM del) AS removed`,
      [ctx.workspaceId, versionRootId]
    );
    const row = r.rows[0];
    return {
      materializedVersions: Number(row?.settled ?? 0),
      copiedEntries: Number(row?.copied ?? 0),
      removedAncestorRows: Number(row?.removed ?? 0),
    };
  })
);

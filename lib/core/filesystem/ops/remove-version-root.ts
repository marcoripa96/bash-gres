import { pathToLtree } from "../../path-encoding.js";
import { BLOB_GUARD_HELD_SETTING, blobGuardTrySql } from "../../tx-settings.js";
import type { SqlClient } from "../../types.js";
import { op } from "./context.js";

/**
 * Hard-delete the version root at `internalPath` and every artifact it owns:
 * all fs_versions rows for that root, their version_ancestors closure and
 * merge records, all fs_entries written under those versions, and any
 * fs_blobs that become unreferenced. Then drop the fs_version_roots row
 * itself.
 *
 * Two statements, sent together: the blob guard tried exclusive (another
 * open write transaction in the workspace may be about to reference one
 * of these blobs: then they are left for collectOrphanBlobs()), its
 * outcome put in BLOB_GUARD_HELD_SETTING, then every delete, which reads
 * the setting. The guard is taken first so the deletes' snapshot sees
 * every entry that could reference a blob; the root's own entries, deleted by the same
 * statement, still show in that snapshot and do not count. Foreign keys
 * (the versions' parent links among them) are checked at the end of the
 * statement, when every referencing row is gone too.
 *
 * Caller is responsible for tombstoning the path in the outer/parent
 * namespace if visibility there also needs to be cleared — this op only
 * tears down the version root and never touches the parent fs's version.
 *
 * Returns true if a version root was found and removed, false if none
 * existed at the path.
 */
export const removeVersionRoot = op(
  async (ctx, tx: SqlClient, internalPath: string): Promise<boolean> => {
    const rootLtree = pathToLtree(internalPath, ctx.workspaceId);
    // Both statements are sent before either answer: a transaction runs
    // them in order, the second after the first set the setting.
    const tried = tx.query(`SELECT ${blobGuardTrySql("$1")} AS got`, [
      ctx.workspaceId,
    ]);
    const deleted = tx.query<{ found: boolean }>(
      `WITH root AS MATERIALIZED (
         SELECT id FROM fs_version_roots
         WHERE workspace_id = $1 AND path = $2::ltree
         LIMIT 1
       ),
       vers AS MATERIALIZED (
         SELECT ARRAY(
           SELECT id FROM fs_versions
           WHERE workspace_id = $1 AND version_root_id = (SELECT id FROM root)
         ) AS ids
       ),
       freed AS (
         DELETE FROM fs_entries
         WHERE workspace_id = $1
           AND version_id = ANY ((SELECT ids FROM vers)::bigint[])
         RETURNING blob_hash
       ),
       merges AS (
         DELETE FROM fs_version_merges
         WHERE workspace_id = $1
           AND version_id = ANY ((SELECT ids FROM vers)::bigint[])
       ),
       closure AS (
         DELETE FROM version_ancestors
         WHERE workspace_id = $1
           AND (descendant_id = ANY ((SELECT ids FROM vers)::bigint[])
                OR ancestor_id = ANY ((SELECT ids FROM vers)::bigint[]))
       ),
       versions AS (
         DELETE FROM fs_versions
         WHERE workspace_id = $1 AND version_root_id = (SELECT id FROM root)
       ),
       dropped_root AS (
         DELETE FROM fs_version_roots
         WHERE workspace_id = $1 AND id = (SELECT id FROM root)
       ),
       blobs AS (
         -- The candidates as one array (an index condition on the primary
         -- key), each probed once for a reference outside the root.
         DELETE FROM fs_blobs b
         WHERE b.workspace_id = $1
           AND current_setting('${BLOB_GUARD_HELD_SETTING}', true) = 'true'
           AND b.hash = ANY (ARRAY(
             SELECT DISTINCT blob_hash FROM freed WHERE blob_hash IS NOT NULL
           ))
           AND (
             SELECT 1 FROM fs_entries
             WHERE workspace_id = $1 AND blob_hash = b.hash
               AND NOT (version_id = ANY ((SELECT ids FROM vers)::bigint[]))
             LIMIT 1
           ) IS NULL
       )
       SELECT EXISTS (SELECT 1 FROM root) AS found`,
      [ctx.workspaceId, rootLtree]
    );
    const [, r] = await Promise.all([tried, deleted]);
    return r.rows[0]?.found === true;
  }
);

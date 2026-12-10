import { op } from "./context.js";
import { settleVersionSql } from "./inherited-entries.js";

/**
 * Detach the current version from its ancestor chain so it stops depending
 * on any former ancestor for paths it can currently see.
 *
 * Visible contents of the current version and of every descendant are
 * preserved byte-for-byte. After commit, `parent_version_id` of the current
 * version is `NULL`, closure rows from the current subtree to versions
 * outside the subtree are gone, and former ancestors can be deleted (subject
 * to their own descendant checks) without changing what the current version
 * shows.
 *
 * Steps, in one statement sent with the version-row lock
 * (`settleVersionSql`):
 *   1. Resolve the current version `V` and the set of all descendants of `V`
 *      (the "subtree", inclusive of `V`).
 *   2. Lock subtree version rows in `fs_versions` (FOR UPDATE) and acquire
 *      advisory mutation locks for the same IDs in deterministic order.
 *   3. Materialize visible non-tombstone entries from `V`'s former ancestors
 *      into `V`'s own `fs_entries` rows. Existing rows on `V` win
 *      (`ON CONFLICT DO NOTHING`).
 *   4. Set `V.parent_version_id = NULL`.
 *   5. Delete closure rows from any subtree descendant to ancestors outside
 *      the subtree. Closure rows internal to the subtree are kept.
 *   6. Drop tombstones at `V`. Now that `V` has no ancestors and no
 *      descendant inherits from those ancestors via `V`, tombstones at `V`
 *      cannot hide anything.
 *
 * Idempotent: detaching an already-root version is a no-op modulo dropping
 * any pre-existing tombstones at `V` (which serve no purpose on a root).
 *
 * Cost: O(visible paths in `V`) + O(versions in `V`'s subtree). Honors
 * `statementTimeoutMs`; large subtrees should raise the timeout.
 */
export const detach = op(async (ctx): Promise<void> => {
  await ctx.withVersionOp({ lock: true }, async (client) => {
    const r = await client.query<{ found: boolean }>(
      settleVersionSql({ detach: true }),
      [ctx.workspaceId, await ctx.versionIdParam(client)]
    );
    // No subtree: the version was dropped since this handle cached its id.
    if (!r.rows[0]?.found) {
      throw ctx.forgetVersionError();
    }
  });
});

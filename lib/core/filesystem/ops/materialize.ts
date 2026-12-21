import type { SqlClient } from "../../types.js";
import { op } from "./context.js";
import type { FilesystemOpsContext } from "./context.js";
import { settleVersionSql } from "./inherited-entries.js";

/**
 * Copy into the current version every entry it inherits from its ancestors,
 * then cut its ancestor-closure rows, so it stops reading through (and
 * paying for) its ancestor chain. Unlike `detach()`, it keeps
 * `parent_version_id` and the version's tombstones: `listHistory`,
 * `versionDiff` and merge bases still pass through it, and a fork of it
 * costs two closure rows however long the history behind it.
 *
 * What the version and its descendants show does not change. Works on a
 * frozen version (no content changes, no `last_write_at` bump). Idempotent.
 * Cost: O(visible entries) + O(versions in the version's subtree), in one
 * statement sent with the version-row lock (`settleVersionSql`).
 */
export const materialize = op(async (ctx): Promise<void> => {
  await ctx.withVersionOp({ lock: true }, (client) =>
    materializeVersion(ctx, client)
  );
});

/** `materialize` through `client` (a locked `versionOpClient`, or a transaction). */
export async function materializeVersion<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  client: SqlClient
): Promise<void> {
  const r = await client.query<{ found: boolean }>(
    settleVersionSql({ detach: false }),
    [ctx.workspaceId, await ctx.versionIdParam(client)]
  );
  if (!r.rows[0]?.found) {
    throw ctx.forgetVersionError();
  }
}

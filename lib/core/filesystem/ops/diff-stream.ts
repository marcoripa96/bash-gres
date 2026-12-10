import { pathToLtree, normalizePath } from "../../path-encoding.js";
import type {
  VersionDiffEntry,
  VersionDiffStreamOptions,
} from "../../types.js";
import {
  DIFF_DEFAULT_BATCH_SIZE,
  DIFF_MAX_BATCH_SIZE,
} from "../internals/constants.js";
import { diffContentMode } from "../internals/entry-shapes.js";
import { op } from "./context.js";
import { fetchDiff } from "./fetch-diff.js";

/**
 * Streaming diff with keyset pagination by encoded ltree path. Each batch is
 * fetched in its own short transaction; the stream is not snapshot-isolated
 * across the whole iteration. Use `diff()` for an in-memory snapshot.
 */
export const diffStream = op(async function* diffStream(
  ctx,
  other: string,
  opts?: VersionDiffStreamOptions
): AsyncIterable<VersionDiffEntry> {
  if (other.length === 0) {
    throw new Error("diffStream: other must be a non-empty version label");
  }
  const scopeUser = opts?.path ? normalizePath(opts.path) : "/";
  ctx.guardRead(scopeUser);
  const internalScope = ctx.toInternalPath(scopeUser);
  const requested = opts?.batchSize ?? DIFF_DEFAULT_BATCH_SIZE;
  const batchSize = Math.max(1, Math.min(requested, DIFF_MAX_BATCH_SIZE));

  const contentMode = diffContentMode(opts);
  const batch = (from: string | null) =>
    ctx.withReadOnlyWorkspace(async (tx) => {
      // The label lookup first: on a new handle it resolves (and caches) this
      // handle's version in the same statement.
      const theirId = await ctx.requireVersionIdByLabel(tx, other);
      const ourId = await ctx.getCurrentVersionId(tx);
      const scopeLtree = pathToLtree(internalScope, ctx.workspaceId);
      return fetchDiff(
        ctx,
        tx,
        ourId,
        theirId,
        scopeLtree,
        { cursor: from, limit: batchSize },
        contentMode
      );
    });
  let cursor: string | null = null;
  while (true) {
    const { entries, lastLtree } = await batch(cursor);
    for (const entry of entries) {
      yield entry;
    }
    if (entries.length < batchSize) {
      return;
    }
    cursor = lastLtree;
  }
});

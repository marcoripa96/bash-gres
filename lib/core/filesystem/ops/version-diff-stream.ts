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
import { fetchVersionChanges } from "./fetch-version-changes.js";
import { notFound } from "./version-diff.js";

/**
 * Streaming variant of `versionDiff`. Pages by encoded ltree path with
 * keyset pagination. Each batch is one statement of its own, which looks the
 * version and its parent up as `versionDiff` does; not snapshot-isolated
 * across the whole iteration.
 */
export const versionDiffStream = op(async function* versionDiffStream(
  ctx,
  versionId: number,
  opts?: VersionDiffStreamOptions
): AsyncIterable<VersionDiffEntry> {
  if (!Number.isInteger(versionId) || versionId <= 0) {
    throw new Error("versionDiffStream: versionId must be a positive integer");
  }
  const scopeUser = opts?.path ? normalizePath(opts.path) : "/";
  ctx.guardRead(scopeUser);
  const internalScope = ctx.toInternalPath(scopeUser);
  const scopeLtree = pathToLtree(internalScope, ctx.workspaceId);
  const requested = opts?.batchSize ?? DIFF_DEFAULT_BATCH_SIZE;
  const batchSize = Math.max(1, Math.min(requested, DIFF_MAX_BATCH_SIZE));
  const contentMode = diffContentMode(opts);

  const batch = (from: string | null) =>
    ctx.withReadOnlyWorkspace(async (tx) => {
      const { entries, ltrees, found } = await fetchVersionChanges(
        ctx,
        tx,
        versionId,
        { root: await ctx.versionRootIdParam(tx) },
        scopeLtree,
        // One row past the batch says whether another follows (with
        // content, its blobs are read again by the next batch).
        { cursor: from, limit: batchSize + 1 },
        false,
        contentMode
      );
      if (!found) {
        throw notFound(versionId);
      }
      return { entries, ltrees };
    });
  let cursor: string | null = null;
  while (true) {
    const { entries, ltrees } = await batch(cursor);
    for (const entry of entries.slice(0, batchSize)) {
      yield entry;
    }
    if (entries.length <= batchSize) {
      return;
    }
    cursor = ltrees[batchSize - 1]!;
  }
});

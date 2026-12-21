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
import { fetchDiffByLabel } from "./diff.js";

/**
 * Streaming diff with keyset pagination by encoded ltree path. Each batch is
 * one statement of its own (the label looked up in it, as `diff()` does); the
 * stream is not snapshot-isolated across the whole iteration. Use `diff()`
 * for an in-memory snapshot.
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
  const scopeLtree = pathToLtree(internalScope, ctx.workspaceId);
  const requested = opts?.batchSize ?? DIFF_DEFAULT_BATCH_SIZE;
  const batchSize = Math.max(1, Math.min(requested, DIFF_MAX_BATCH_SIZE));

  const contentMode = diffContentMode(opts);
  let cursor: string | null = null;
  while (true) {
    // One row past the batch says whether another follows, so the stream
    // ends without a statement that finds nothing. (With content, that
    // row's blobs are read again by the next batch: one pair per batch.)
    const {
      entries,
      ltrees,
    }: { entries: VersionDiffEntry[]; ltrees: string[] } =
      await fetchDiffByLabel(
        ctx,
        other,
        scopeLtree,
        { cursor, limit: batchSize + 1 },
        contentMode
      );
    for (const entry of entries.slice(0, batchSize)) {
      yield entry;
    }
    if (entries.length <= batchSize) {
      return;
    }
    cursor = ltrees[batchSize - 1]!;
  }
});

import { pathToLtree, normalizePath } from "../../path-encoding.js";
import { FsError, SqlError } from "../../types.js";
import type { VersionDiffEntry, VersionDiffOptions } from "../../types.js";
import { diffContentMode } from "../internals/entry-shapes.js";
import type { DiffContentMode } from "../internals/entry-shapes.js";
import { op } from "./context.js";
import type { FilesystemOpsContext } from "./context.js";
import { fetchDiff } from "./fetch-diff.js";

/**
 * The diff of the handle's version against the live version labeled
 * `other`, in one statement: `other` is looked up in it, and on a new
 * handle the handle's version is resolved ahead of it (settings pipeline).
 * Throws when no live version has the label. Shared by `diff` and each
 * batch of `diffStream`.
 */
export async function fetchDiffByLabel<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  other: string,
  scopeLtree: string,
  page: { cursor: string | null; limit: number } | null,
  contentMode: DiffContentMode
): Promise<{ entries: VersionDiffEntry[]; lastLtree: string | null }> {
  return ctx.withReadOnlyWorkspace(async (tx) => {
    const ours = await ctx.versionIdParam(tx);
    const root = await ctx.versionRootIdParam(tx);
    let result;
    try {
      result = await fetchDiff(
        ctx,
        tx,
        { handle: ours },
        { label: other, root },
        scopeLtree,
        page,
        contentMode
      );
    } catch (error) {
      if (
        ours === null &&
        !(error instanceof FsError) &&
        !(error instanceof SqlError)
      ) {
        // A new handle whose own version is missing: look `other` up
        // first, as before, so the error is the one it always was. On a
        // new read client: this one now resolves the handle's version
        // ahead of any statement.
        result = await ctx.withReadOnlyWorkspace(async (fresh) => {
          const theirId = await ctx.requireVersionIdByLabel(fresh, other);
          const ourId = await ctx.getCurrentVersionId(fresh);
          return fetchDiff(
            ctx,
            fresh,
            ourId,
            theirId,
            scopeLtree,
            page,
            contentMode
          );
        });
      } else {
        throw error;
      }
    }
    if (!result.theirsFound) {
      throw new Error(
        `Version '${other}' does not exist in workspace '${ctx.workspaceId}'.`
      );
    }
    return { entries: result.entries, lastLtree: result.lastLtree };
  });
}

/**
 * Compare this version's visible tree to `other`'s visible tree at the same
 * workspace, and return the path-level differences.
 *
 * `before` is this version's entry; `after` is `other`'s. Reading "what
 * changes if current became `other`?" gives the natural interpretation.
 * Equality is over `node_type`, `blob_hash`, `mode`, and `symlink_target`;
 * `mtime`, `size_bytes`, and `created_at` are not part of the comparison.
 *
 * If `opts.path` is provided, the comparison is scoped to that user path
 * and its descendants. Tombstones in either version present as `null` for
 * that side.
 */
export const diff = op(
  async (
    ctx,
    other: string,
    opts?: VersionDiffOptions
  ): Promise<VersionDiffEntry[]> => {
    if (other.length === 0) {
      throw new Error("diff: other must be a non-empty version label");
    }
    const scopeUser = opts?.path ? normalizePath(opts.path) : "/";
    ctx.guardRead(scopeUser);
    const internalScope = ctx.toInternalPath(scopeUser);
    const scopeLtree = pathToLtree(internalScope, ctx.workspaceId);
    const { entries } = await fetchDiffByLabel(
      ctx,
      other,
      scopeLtree,
      null,
      diffContentMode(opts)
    );
    return entries;
  }
);

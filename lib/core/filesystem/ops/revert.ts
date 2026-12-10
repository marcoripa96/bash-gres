import { pathToLtree, normalizePath } from "../../path-encoding.js";
import type { MergeResult } from "../../types.js";
import { op } from "./context.js";
import { pickChanges } from "./pick-changes.js";

/**
 * Restore the current version's selected visible tree to match `target`.
 * For every in-scope path:
 *   - visible in target → write target's entry shape to current.
 *   - visible only in current → write a tombstone.
 * No LCA, no conflicts. Returns a `MergeResult` for observability;
 * `conflicts` is always empty.
 *
 * `paths` and `pathScope` filter the operation as in `merge()`. `pathScope`
 * does NOT need to be visible in destination — revert is the natural way to
 * bring back a deleted subtree, so the scope is treated as a fetch boundary
 * and parent expansion materializes parents from target as needed.
 */
export const revert = op(
  async (
    ctx,
    target: string,
    opts?: { paths?: string[]; pathScope?: string }
  ): Promise<MergeResult> => {
    if (!target || target.length === 0) {
      throw new Error("revert: target must be a non-empty version label");
    }
    if (target === ctx.versionLabel) {
      throw new Error(
        `revert: target must differ from current version '${ctx.versionLabel}'`
      );
    }

    const scopeUser = opts?.pathScope ? normalizePath(opts.pathScope) : "/";
    ctx.guardRead(scopeUser);
    const internalScope = ctx.toInternalPath(scopeUser);

    const pathFilters: string[] = [];
    if (opts?.paths && opts.paths.length > 0) {
      for (const p of opts.paths) {
        ctx.guardRead(p);
        pathFilters.push(ctx.toInternalPath(normalizePath(p)));
      }
    }

    return pickChanges(
      ctx,
      "revert",
      target,
      pathToLtree(internalScope, ctx.workspaceId),
      pathFilters.map((f) => pathToLtree(f, ctx.workspaceId))
    );
  }
);

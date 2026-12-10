import { pathToLtree, normalizePath } from "../../path-encoding.js";
import type { MergeResult } from "../../types.js";
import { op } from "./context.js";
import { pickChanges } from "./pick-changes.js";

/**
 * Copy selected visible paths from `source` into the current version.
 * Source-wins, two-way: there is no LCA, no conflict reporting; for each
 * selected path either source's shape replaces destination's or — when the
 * path exists in destination but not source — a tombstone is written.
 *
 * Each entry in `paths` is a user path. A directory match (in either side)
 * pulls in the entire visible subtree. Equal paths are reported in
 * `skipped`. `conflicts` is always empty.
 *
 * Implicit parent directories: when an applied non-null file or symlink
 * lands under a path whose ancestors are not visible in the destination,
 * those ancestors are copied from the source view (theirs preferred, then
 * ours) and reported in `applied`.
 */
export const cherryPick = op(
  async (ctx, source: string, paths: string[]): Promise<MergeResult> => {
    if (!source || source.length === 0) {
      throw new Error("cherryPick: source must be a non-empty version label");
    }
    if (source === ctx.versionLabel) {
      throw new Error(
        `cherryPick: source must differ from current version '${ctx.versionLabel}'`
      );
    }
    if (!paths || paths.length === 0) {
      throw new Error("cherryPick: paths must be a non-empty array");
    }

    const pathFilters: string[] = [];
    for (const p of paths) {
      ctx.guardRead(p);
      pathFilters.push(ctx.toInternalPath(normalizePath(p)));
    }

    return pickChanges(
      ctx,
      "cherryPick",
      source,
      pathToLtree("/", ctx.workspaceId),
      pathFilters.map((f) => pathToLtree(f, ctx.workspaceId))
    );
  }
);

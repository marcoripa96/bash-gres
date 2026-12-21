import type { MergeResult } from "../../types.js";
import { applyError, runApply } from "./apply-changes.js";
import type { ApplyPlan } from "./apply-changes.js";
import type { FilesystemOpsContext } from "./context.js";

/**
 * `revert` and `cherryPick`: the apply statement (`runApply`) two-way,
 * source wins, as one statement sent with the version-row lock (one round
 * trip). Paths are internal; `scopeLtree` bounds the trees read.
 */
export async function pickChanges<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  opName: "revert" | "cherryPick",
  source: string,
  scopeLtree: string,
  filters: string[]
): Promise<MergeResult> {
  const plan: ApplyPlan = {
    mode: "pick",
    opName,
    source,
    scopeLtree,
    filters,
    strategy: "fail",
    dryRun: false,
    hold: false,
    wantTexts: false,
    checkScope: false,
    recordMerge: false,
  };
  const res = await ctx.withVersionOp({ lock: true }, (client) =>
    runApply(ctx, client, plan, [], [])
  );
  const error = applyError(ctx, plan, "/", res);
  if (error) {
    throw error;
  }
  const user = (p: string) => ctx.toUserPath(p);
  const applied = [...res.apply, ...res.expanded].map(user).sort();
  const skipped = res.same.map(user).sort();
  return { applied, conflicts: [], skipped, resolved: [] };
}

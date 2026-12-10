import type { PromoteOptions, PromoteResult, SqlClient } from "../../types.js";
import { op } from "./context.js";
import { materializeVersion } from "./materialize.js";
import { moveLabel } from "./rename-version.js";

/**
 * Promote the current version to a label. With `dropPrevious`, behave like
 * moving a git branch: the displaced label is hidden, but its version row,
 * entries, and ancestor links are retained so the promoted version can still
 * expose history through its parent chain.
 *
 * `freeze` and `materialize` apply to the promoted version inside the same
 * transaction: a publish that must never change again and must not read
 * through (or pay for) the chain behind it.
 */
export const promoteTo = op(
  async (ctx, label: string, opts?: PromoteOptions): Promise<PromoteResult> => {
    if (!label || label.length === 0) {
      throw new Error("promoteTo: label must be a non-empty string");
    }
    const dropPrevious = opts?.dropPrevious ?? false;
    if (opts?.materialize && ctx.historyRetention !== "retain") {
      throw new Error(
        'promoteTo: materialize requires historyRetention "retain" (under "discard" promotion detaches)'
      );
    }
    // Retained history without detaching: dropPrevious keeps the displaced
    // version as history; materialize replaces the detach outright.
    if (
      ctx.historyRetention === "retain" &&
      (dropPrevious || opts?.materialize)
    ) {
      const move = (client: SqlClient) =>
        moveLabel(ctx, client, label, {
          swap: true,
          dropDisplaced: dropPrevious,
          freeze: opts?.freeze ?? false,
        });
      // Without materialize: one statement (label swap, soft delete of the
      // displaced version, freeze), one round trip.
      const renamed = opts?.materialize
        ? await ctx.withWorkspace(async (sqlTx) => {
            await materializeVersion(
              ctx,
              sqlTx,
              await ctx.getCurrentVersionId(sqlTx)
            );
            return move(sqlTx);
          })
        : await ctx.withVersionOp({}, move);
      ctx.setVersionLabelAfterRename(renamed.label);
      return dropPrevious
        ? {
            label: renamed.label,
            droppedPrevious: Boolean(renamed.displacedLabel),
          }
        : {
            label: renamed.label,
            displacedLabel: renamed.displacedLabel,
            droppedPrevious: false,
          };
    }

    return ctx.transaction(async (tx) => {
      await tx.detach();
      const renamed = await tx.renameVersion(label, { swap: true });
      if (dropPrevious && renamed.displacedLabel) {
        await tx.deleteVersion(renamed.displacedLabel);
      }
      if (opts?.freeze) {
        await tx.freeze();
      }
      return {
        label: renamed.label,
        displacedLabel: dropPrevious ? undefined : renamed.displacedLabel,
        droppedPrevious: Boolean(dropPrevious && renamed.displacedLabel),
      };
    });
  }
);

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
 *
 * Under `historyRetention: "discard"` promotion detaches: detach, label
 * swap and freeze are one statement (one round trip); `dropPrevious` adds
 * the displaced version's deletion, in one transaction with it.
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
            await materializeVersion(ctx, sqlTx);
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

    // Detach, label swap and freeze: one statement, sent with the version
    // row lock (`moveLabel`'s `detach`).
    const detachAndMove = (client: SqlClient) =>
      moveLabel(ctx, client, label, {
        swap: true,
        detach: true,
        freeze: opts?.freeze ?? false,
      });
    if (!dropPrevious) {
      const renamed = await ctx.withVersionOp({ lock: true }, detachAndMove);
      ctx.setVersionLabelAfterRename(renamed.label);
      return {
        label: renamed.label,
        displacedLabel: renamed.displacedLabel,
        droppedPrevious: false,
      };
    }
    // Under "discard" the displaced version is deleted outright: its own
    // statements, in the same transaction.
    return ctx.transaction(async (tx) => {
      const renamed = await tx.promoteTo(label, { freeze: opts?.freeze });
      if (renamed.displacedLabel) {
        await tx.deleteVersion(renamed.displacedLabel);
      }
      return {
        label: renamed.label,
        droppedPrevious: Boolean(renamed.displacedLabel),
      };
    });
  }
);

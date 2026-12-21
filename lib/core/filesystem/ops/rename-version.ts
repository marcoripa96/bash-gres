import { PLAN_APPLIED_SQL } from "../../tx-settings.js";
import type { RenameVersionResult, SqlClient } from "../../types.js";
import { mapVersionLabelUniqueViolation } from "../internals/version-labels.js";
import { versionIdSql, versionRootIdSql } from "../internals/version-sql.js";
import { op } from "./context.js";
import type { FilesystemOpsContext } from "./context.js";
import { settleVersionCtes } from "./inherited-entries.js";

/**
 * Rename the current version's label. With `swap: true`, atomically move an
 * existing label out of the way (renaming the displaced version to a
 * generated `<newLabel>-prev-YYYYMMDDHHMMSS-<id>` label) and assign that
 * label to the current version. The current version's ID does not change,
 * so `cachedVersionId` is preserved.
 *
 * If `newLabel` already equals the current label, the call is a no-op and
 * returns `{ label: newLabel }` without touching the database.
 *
 * If `newLabel` is taken by another version and `swap !== true`, throws.
 *
 * One statement (`moveLabel`), sent with its settings in one round trip.
 *
 * The instance's `version` getter is updated only after the surrounding
 * SQL commits. When called inside `transaction(fn)`, the outer instance's
 * label is updated only if the outer transaction commits successfully; a
 * rollback leaves it at the prior label.
 */
export const renameVersion = op(
  async (
    ctx,
    newLabel: string,
    opts?: { swap?: boolean }
  ): Promise<RenameVersionResult> => {
    if (!newLabel || newLabel.length === 0) {
      throw new Error("renameVersion: newLabel must be a non-empty string");
    }
    if (newLabel === ctx.versionLabel) {
      return { label: newLabel };
    }
    const swap = opts?.swap ?? false;
    const result = await ctx.withVersionOp({}, (client) =>
      moveLabel(ctx, client, newLabel, { swap })
    );
    // Update the active label on this instance. For top-level calls the SQL
    // has already committed; for tx-bound facades it has not, but the facade
    // is single-shot and is discarded when the outer transaction resolves.
    // The `cachedVersionId` is left intact: the version ID didn't move.
    ctx.setVersionLabelAfterRename(result.label);
    return result.displacedLabel === undefined
      ? { label: result.label }
      : { label: result.label, displacedLabel: result.displacedLabel };
  }
);

/**
 * Give the current version `newLabel` in one statement, through `client`
 * (a `versionOpClient`, or an open transaction). The label's current
 * holder, if another version, is locked FOR UPDATE first; with `swap` it is
 * renamed `<newLabel>-prev-<UTC timestamp>-<id>` (and soft-deleted with
 * `dropDisplaced`), else the call throws. Advisory version locks
 * (`pg_advisory_xact_lock(hashtext(workspace), id)`) are taken in id order on the versions whose label
 * changes, before either UPDATE; the displaced row is updated before the
 * current one (the current one's UPDATE reads the other's result first),
 * so the unique label index never sees the label twice. `freeze` also sets
 * the current version's `frozen_at` (also when the label is already its
 * own). A current version row that is gone throws `forgetVersionError()`.
 *
 * `detach` (with `swap` only, so the statement never refuses after it has
 * written) also detaches the current version, as `detach()` does, in the
 * same statement: `settleVersionCtes` locks the subtree first, the label's
 * holder after it (the order of `detach()` then `renameVersion()`), and the
 * current row's one UPDATE also clears its parent and, unfrozen, stamps
 * `last_write_at`. Send it with the version-row lock
 * (`withVersionOp({ lock: true })`), whose plan it checks.
 */
export async function moveLabel<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  client: SqlClient,
  newLabel: string,
  opts: {
    swap: boolean;
    dropDisplaced?: boolean;
    freeze?: boolean;
    detach?: boolean;
  }
): Promise<RenameVersionResult> {
  const detach = opts.detach ?? false;
  if (detach && !opts.swap) {
    throw new Error("moveLabel: detach requires swap");
  }
  const versionId = await ctx.versionIdParam(client);
  const versionRootId = await ctx.versionRootIdParam(client);
  const V = versionIdSql(2);
  const R = versionRootIdSql(3);
  interface Row {
    action: "gone" | "rename" | "same" | "swap" | "taken";
    displaced_label: string | null;
  }
  let row: Row;
  try {
    const r = await client.query<Row>(
      `WITH ${detach ? `${settleVersionCtes({ detach: true, ownRow: false })},` : ""}
       cur AS MATERIALIZED (
         SELECT id FROM fs_versions WHERE workspace_id = $1 AND id = ${V}
       ),
       target AS MATERIALIZED (
         SELECT id FROM fs_versions
         WHERE workspace_id = $1 AND version_root_id = ${R} AND label = $4
           AND deleted_at IS NULL
           ${detach ? "AND (SELECT n FROM gate) >= 0" : ""}
         FOR UPDATE
       ),
       plan AS MATERIALIZED (
         SELECT CASE
           WHEN NOT EXISTS (SELECT 1 FROM cur) THEN 'gone'
           WHEN NOT EXISTS (SELECT 1 FROM target) THEN 'rename'
           WHEN (SELECT id FROM target) = (SELECT id FROM cur) THEN 'same'
           WHEN $5::boolean THEN 'swap'
           ELSE 'taken'
         END AS action
       ),
       label_adv AS MATERIALIZED (
         SELECT pg_advisory_xact_lock(hashtext($1), s.id::int)
         FROM (
           SELECT id FROM cur
           UNION
           SELECT id FROM target WHERE (SELECT action FROM plan) = 'swap'
           ORDER BY id
         ) s
         WHERE (SELECT action FROM plan) IN ('rename', 'swap')
       ),
       displaced AS (
         UPDATE fs_versions
         SET label = $4 || '-prev-'
                     || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISS')
                     || '-' || id,
             deleted_at = CASE WHEN $6::boolean
                               THEN COALESCE(deleted_at, now())
                               ELSE deleted_at END
         WHERE workspace_id = $1 AND id = (SELECT id FROM target)
           AND (SELECT action FROM plan) = 'swap'
           AND (SELECT count(*) FROM label_adv) >= 0
         RETURNING label
       ),
       moved AS (
         UPDATE fs_versions
         SET label = CASE WHEN (SELECT action FROM plan) IN ('rename', 'swap')
                          THEN $4 ELSE label END,
             frozen_at = CASE WHEN $7::boolean
                              THEN COALESCE(frozen_at, now())
                              ELSE frozen_at END${
                                detach
                                  ? `,
             parent_version_id = NULL,
             last_write_at = now()`
                                  : ""
                              }
         WHERE workspace_id = $1 AND id = (SELECT id FROM cur)
           AND ((SELECT action FROM plan) IN ('rename', 'swap')
                OR ((SELECT action FROM plan) = 'same'
                    AND (${detach ? "true" : "$7::boolean"})))
           ${detach ? "AND frozen_at IS NULL" : ""}
           AND (SELECT count(*) FROM displaced) >= 0
           AND (SELECT count(*) FROM label_adv) >= 0
         RETURNING 1
       )${
         detach
           ? `,
       -- A frozen row: the same without last_write_at, which its guard
       -- refuses (frozen_at is already set, so freeze changes nothing).
       moved_frozen AS (
         UPDATE fs_versions
         SET label = CASE WHEN (SELECT action FROM plan) IN ('rename', 'swap')
                          THEN $4 ELSE label END,
             parent_version_id = NULL
         WHERE workspace_id = $1 AND id = (SELECT id FROM cur)
           AND frozen_at IS NOT NULL
           AND (SELECT count(*) FROM displaced) >= 0
           AND (SELECT count(*) FROM label_adv) >= 0
         RETURNING 1
       )`
           : ""
       }
       SELECT (SELECT action FROM plan) AS action,
              (SELECT label FROM displaced) AS displaced_label,
              (SELECT count(*) FROM moved) AS moved${
                detach
                  ? `,
              (SELECT count(*) FROM moved_frozen) AS moved_frozen,
              ${PLAN_APPLIED_SQL} AS plan_applied`
                  : ""
              }`,
      [
        ctx.workspaceId,
        versionId,
        versionRootId,
        newLabel,
        opts.swap,
        opts.dropDisplaced ?? false,
        opts.freeze ?? false,
      ]
    );
    row = r.rows[0]!;
  } catch (error) {
    throw mapVersionLabelUniqueViolation(error, newLabel);
  }
  switch (row.action) {
    case "gone": {
      throw ctx.forgetVersionError();
    }
    case "taken": {
      throw new Error(
        `renameVersion: label '${newLabel}' is already used by another version. Pass { swap: true } to displace it.`
      );
    }
    case "swap": {
      return row.displaced_label === null
        ? { label: newLabel }
        : { label: newLabel, displacedLabel: row.displaced_label };
    }
    default: {
      return { label: newLabel };
    }
  }
}

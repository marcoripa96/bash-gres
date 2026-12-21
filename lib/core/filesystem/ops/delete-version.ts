import {
  BLOB_GUARD_HELD_SETTING,
  PLAN_APPLIED_SQL,
} from "../../tx-settings.js";
import type { SqlClient } from "../../types.js";
import { versionIdSql, versionRootIdSql } from "../internals/version-sql.js";
import type { VersionIdParam } from "../internals/version-sql.js";
import { op } from "./context.js";
import type { FilesystemOpsContext } from "./context.js";

/**
 * The version a delete targets: a live version by label, or the handle's
 * own version (`dispose()`): `versionIdParam(client)`'s result, named
 * through `versionIdSql`.
 */
export type DeleteTarget = { label: string } | { handle: VersionIdParam };

const CHILDREN_ERROR =
  "deleteVersion: version has descendants; delete or squash them first";

/**
 * Delete one version in one statement on `client` (a `withVersionOp`
 * client; `tryBlobGuard` with `hard`). `"missing"` when the target has no
 * live row. Throws when it has child versions (hard delete only).
 *
 * Soft (`hard` false, historyRetention "retain"): git-like branch
 * deletion: the label leaves the active namespace, the rows stay for
 * history. Hard: the version's entries, closure rows, merge records and
 * row go, and so do the blobs only it referenced, when the blob guard was
 * taken exclusive ahead of the statement (no other write transaction open
 * in the workspace; else they are left to `collectOrphanBlobs`). Both take
 * the advisory version lock (`pg_advisory_xact_lock(hashtext(workspace),
 * id)`) on the target before
 * changing it.
 */
export async function deleteVersionStatement<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  client: SqlClient,
  target: DeleteTarget,
  hard: boolean
): Promise<"ok" | "missing"> {
  const versionRootId = await ctx.versionRootIdParam(client);
  const R = versionRootIdSql(2);
  const byLabel = "label" in target;
  const key = byLabel ? target.label : target.handle;
  const head = `target AS MATERIALIZED (
           SELECT id FROM fs_versions
           WHERE workspace_id = $1 AND version_root_id = ${R}
             AND ${byLabel ? "label = $3" : `id = ${versionIdSql(3)}`}
             AND deleted_at IS NULL
           LIMIT 1
         )`;
  const r = await client.query<{ status: string }>(
    hard
      ? `WITH ${head},
         status AS MATERIALIZED (
           SELECT CASE
             WHEN NOT EXISTS (SELECT 1 FROM target) THEN 'missing'
             WHEN EXISTS (
               SELECT 1 FROM fs_versions
               WHERE workspace_id = $1 AND version_root_id = ${R}
                 AND parent_version_id = (SELECT id FROM target)
             ) THEN 'children'
             ELSE 'ok'
           END AS s
         ),
         adv AS MATERIALIZED (
           SELECT pg_advisory_xact_lock(hashtext($1), id::int)
           FROM target WHERE (SELECT s FROM status) = 'ok'
         ),
         go AS MATERIALIZED (
           SELECT id FROM target
           WHERE (SELECT s FROM status) = 'ok'
             AND (SELECT count(*) FROM adv) >= 0
         ),
         freed AS (
           DELETE FROM fs_entries
           WHERE workspace_id = $1 AND version_id = (SELECT id FROM go)
           RETURNING blob_hash
         ),
         closure AS (
           DELETE FROM version_ancestors
           WHERE workspace_id = $1
             AND (descendant_id = (SELECT id FROM go)
                  OR ancestor_id = (SELECT id FROM go))
         ),
         merges AS (
           -- Discarded history: merge records to or from the version go too.
           DELETE FROM fs_version_merges
           WHERE workspace_id = $1
             AND (version_id = (SELECT id FROM go)
                  OR source_id = (SELECT id FROM go))
         ),
         dropped AS (
           DELETE FROM fs_versions
           WHERE workspace_id = $1 AND id = (SELECT id FROM go)
         ),
         blobs AS (
           -- Only with the guard held exclusive since before this statement's
           -- snapshot: then no entry it cannot see references a blob. The
           -- version's own entries, deleted above, still show in the
           -- snapshot: they do not count. The candidates are one array (an
           -- index condition on the primary key), each probed once for a
           -- reference, so the plan does not depend on statistics.
           DELETE FROM fs_blobs b
           WHERE b.workspace_id = $1
             AND current_setting('${BLOB_GUARD_HELD_SETTING}', true) = 'true'
             AND b.hash = ANY (ARRAY(
               SELECT DISTINCT blob_hash FROM freed WHERE blob_hash IS NOT NULL
             ))
             AND (
               SELECT 1 FROM fs_entries
               WHERE workspace_id = $1 AND blob_hash = b.hash
                 AND version_id <> (SELECT id FROM go)
               LIMIT 1
             ) IS NULL
         )
         SELECT (SELECT s FROM status) AS status,
                ${PLAN_APPLIED_SQL} AS plan_applied`
      : `WITH ${head},
         adv AS MATERIALIZED (
           SELECT pg_advisory_xact_lock(hashtext($1), id::int) FROM target
         ),
         dropped AS (
           UPDATE fs_versions SET deleted_at = COALESCE(deleted_at, now())
           WHERE workspace_id = $1 AND id = (SELECT id FROM target)
             AND (SELECT count(*) FROM adv) >= 0
         )
         SELECT CASE WHEN EXISTS (SELECT 1 FROM target) THEN 'ok'
                     ELSE 'missing' END AS status`,
    [ctx.workspaceId, versionRootId, key]
  );
  const { status } = r.rows[0]!;
  if (status === "children") {
    throw new Error(CHILDREN_ERROR);
  }
  return status === "ok" ? "ok" : "missing";
}

/**
 * Delete the version labeled `version` (not the current one): one
 * statement, sent with its settings in one round trip. A missing label is
 * a no-op. Soft under `historyRetention: "retain"`, hard under "discard";
 * a version with child versions is refused (see `deleteVersionStatement`).
 */
export const deleteVersion = op(async (ctx, version: string): Promise<void> => {
  if (version === ctx.versionLabel) {
    throw new Error(
      `deleteVersion: cannot delete current version '${version}'`
    );
  }
  const hard = ctx.historyRetention === "discard";
  await ctx.withVersionOp({ tryBlobGuard: hard }, (client) =>
    deleteVersionStatement(ctx, client, { label: version }, hard)
  );
});

import { versionIdSql, versionRootIdSql } from "../internals/version-sql.js";
import { op } from "./context.js";

/**
 * Fork the current version as `newVersion`: one statement, sent with its
 * settings in one round trip (`withVersionOp`); on a handle that has not
 * resolved its version, the version statement resolves it in the same
 * round trip. The returned handle has the new version's ids cached.
 */
export const fork = op(async (ctx, newVersion: string) => {
  if (!newVersion || newVersion.length === 0) {
    throw new Error("fork: newVersion must be a non-empty string");
  }
  if (newVersion === ctx.versionLabel) {
    throw new Error(
      `fork: newVersion must differ from current version '${ctx.versionLabel}'`
    );
  }

  const created = await ctx.withVersionOp({}, async (client) => {
    const versionRootId = await ctx.versionRootIdParam(client);
    const parentId = await ctx.versionIdParam(client);
    const root = versionRootIdSql(2);
    const parent = versionIdSql(4);
    // The duplicate-label guard, the new version INSERT, and both
    // ancestor-closure INSERTs run as data-modifying CTEs in one statement.
    // Every data-modifying CTE runs exactly once even if unreferenced, so
    // the two ancestor INSERTs always run; they each read `new_version`, so
    // when `existing` already has a row `new_version` returns zero rows and
    // both ancestor INSERTs become no-ops. `parent` takes the lock the
    // parent_version_id FK check would; a parent row that is gone (the
    // workspace was dropped after this handle cached its id) yields no row
    // and no insert, instead of an FK violation.
    const r = await client.query<{
      new_id: number | string | null;
      root_id: number | string | null;
      existing_id: number | null;
      parent_found: boolean;
    }>(
      `WITH existing AS (
            SELECT id FROM fs_versions
            WHERE workspace_id = $1 AND version_root_id = ${root} AND label = $3
              AND deleted_at IS NULL
            LIMIT 1
          ),
         parent AS MATERIALIZED (
           SELECT id, version_root_id FROM fs_versions
           WHERE workspace_id = $1 AND id = ${parent}
           FOR KEY SHARE
         ),
         new_version AS (
           INSERT INTO fs_versions (workspace_id, version_root_id, label, parent_version_id)
           SELECT $1, ${root}, $3, p.id
           FROM parent p
           WHERE NOT EXISTS (SELECT 1 FROM existing)
           RETURNING id, version_root_id
         ),
         parent_ancestors AS (
           INSERT INTO version_ancestors (workspace_id, descendant_id, ancestor_id, depth)
           SELECT $1, nv.id, a.ancestor_id, a.depth + 1
           FROM new_version nv
           JOIN version_ancestors a
             ON a.workspace_id = $1 AND a.descendant_id = ${parent}
           RETURNING 1
         ),
         self_ancestor AS (
           INSERT INTO version_ancestors (workspace_id, descendant_id, ancestor_id, depth)
           SELECT $1, nv.id, nv.id, 0 FROM new_version nv
           RETURNING 1
         )
         SELECT
           (SELECT id FROM new_version)::bigint AS new_id,
           (SELECT version_root_id FROM new_version)::bigint AS root_id,
           (SELECT id FROM existing)::bigint AS existing_id,
           EXISTS (SELECT 1 FROM parent) AS parent_found`,
      [ctx.workspaceId, versionRootId, newVersion, parentId]
    );
    const row = r.rows[0]!;
    if (!row.parent_found) {
      throw ctx.forgetVersionError();
    }
    if (row.existing_id !== null) {
      throw new Error(`fork: version '${newVersion}' already exists`);
    }
    if (row.new_id === null || row.root_id === null) {
      throw new Error(`fork: failed to create version '${newVersion}'`);
    }
    return {
      versionId: Number(row.new_id),
      versionRootId: Number(row.root_id),
    };
  });

  return ctx.createForkedFilesystem(newVersion, created);
});

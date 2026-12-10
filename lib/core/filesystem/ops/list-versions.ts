import { versionRootIdSql } from "../internals/version-sql.js";
import { op } from "./context.js";

export const listVersions = op(async (ctx): Promise<string[]> =>
  ctx.withReadOnlyWorkspace(async (tx) => {
    const versionRootId = await ctx.versionRootIdParam(tx);
    const r = await tx.query<{ label: string }>(
      `SELECT label FROM fs_versions
         WHERE workspace_id = $1 AND version_root_id = ${versionRootIdSql(2)}
           AND deleted_at IS NULL
         ORDER BY label`,
      [ctx.workspaceId, versionRootId]
    );
    return r.rows.map((row) => row.label);
  })
);

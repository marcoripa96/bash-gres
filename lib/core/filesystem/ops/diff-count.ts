import { pathToLtree, normalizePath } from "../../path-encoding.js";
import { FsError, SqlError } from "../../types.js";
import type {
  SqlClient,
  SqlParam,
  VersionDiffCountOptions,
} from "../../types.js";
import { versionIdSql, versionRootIdSql } from "../internals/version-sql.js";
import type { VersionIdParam } from "../internals/version-sql.js";
import { op } from "./context.js";
import type { FilesystemOpsContext } from "./context.js";

interface DiffCountRow {
  their_missing: boolean;
  count: number | string | null;
}

/**
 * `other`'s side of the count: its label, looked up in the statement under
 * the handle's version root, or an id already known.
 */
type TheirSide = { label: string; root: VersionIdParam } | number;

/**
 * The count statement: `other` looked up ahead of the count (one row,
 * `their_missing` when no live version has the label), the count gated on it.
 */
async function fetchDiffCount<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  tx: SqlClient,
  ours: VersionIdParam,
  theirs: TheirSide,
  scopeLtree: string,
  nodeType: string | undefined
): Promise<{ count: number; theirsFound: boolean }> {
  const byLabel = typeof theirs !== "number";
  const params: SqlParam[] = [
    ctx.workspaceId,
    ours,
    byLabel ? theirs.label : theirs,
    scopeLtree,
  ];
  let theirId = "$3::bigint";
  if (byLabel) {
    params.push(theirs.root);
    theirId = `(SELECT id FROM fs_versions
                WHERE workspace_id = $1
                  AND version_root_id = ${versionRootIdSql(params.length)}
                  AND label = $3::text AND deleted_at IS NULL
                LIMIT 1)`;
  }
  const exc = ctx.buildExcludeClause("e.path", params.length + 1);
  params.push(...exc.params);
  const mnt = ctx.buildMountClause("e.path", params.length + 1);
  params.push(...mnt.params);

  let nodeTypeClause = "";
  if (nodeType !== undefined) {
    params.push(nodeType);
    nodeTypeClause = `AND (ours.node_type = $${params.length} OR theirs.node_type = $${params.length})`;
  }

  const visible = (versionSql: string) => `
        SELECT DISTINCT ON (e.path)
          e.path,
          e.node_type,
          e.blob_hash,
          e.symlink_target,
          e.mode
        FROM fs_entries e
        JOIN version_ancestors a
          ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
        WHERE e.workspace_id = $1
          AND a.descendant_id = ${versionSql}
          AND e.path <@ $4::ltree
          AND ${exc.sql}
          AND ${mnt.sql}
        ORDER BY e.path, a.depth ASC`;

  const sql = `
      WITH their_v AS MATERIALIZED (SELECT ${theirId} AS id),
      ours_raw AS (${visible(versionIdSql(2))}),
      ours AS (SELECT * FROM ours_raw WHERE node_type != 'tombstone'),
      theirs_raw AS (${visible("(SELECT id FROM their_v)")}),
      theirs AS (SELECT * FROM theirs_raw WHERE node_type != 'tombstone')
      SELECT t.id IS NULL AS their_missing,
             CASE WHEN t.id IS NULL THEN NULL ELSE (
               SELECT COUNT(*)
               FROM ours
               FULL OUTER JOIN theirs USING (path)
               WHERE (
                 ours.node_type IS NULL
                 OR theirs.node_type IS NULL
                 OR ours.node_type != theirs.node_type
                 OR ours.mode != theirs.mode
                 OR ours.symlink_target IS DISTINCT FROM theirs.symlink_target
                 OR ours.blob_hash IS DISTINCT FROM theirs.blob_hash
               )
               ${nodeTypeClause}
             ) END AS count
      FROM their_v t`;

  const result = await tx.query<DiffCountRow>(sql, params);
  const row = result.rows[0];
  if (!row || row.their_missing) {
    return { count: 0, theirsFound: false };
  }
  return { count: Number(row.count ?? 0), theirsFound: true };
}

/**
 * Count changed paths between this version and `other` using the same comparison
 * semantics as `diff()`, but without returning the changed rows. One
 * statement: `other` is looked up in it, and on a new handle the handle's
 * version is resolved ahead of it (settings pipeline).
 */
export const diffCount = op(
  async (
    ctx,
    other: string,
    opts?: VersionDiffCountOptions
  ): Promise<number> => {
    if (other.length === 0) {
      throw new Error("diffCount: other must be a non-empty version label");
    }
    const scopeUser = opts?.path ? normalizePath(opts.path) : "/";
    ctx.guardRead(scopeUser);
    const internalScope = ctx.toInternalPath(scopeUser);
    const scopeLtree = pathToLtree(internalScope, ctx.workspaceId);
    const missing = () =>
      new Error(
        `Version '${other}' does not exist in workspace '${ctx.workspaceId}'.`
      );

    return ctx.withReadOnlyWorkspace(async (tx) => {
      const ours = await ctx.versionIdParam(tx);
      const root = await ctx.versionRootIdParam(tx);
      let result;
      try {
        result = await fetchDiffCount(
          ctx,
          tx,
          ours,
          { label: other, root },
          scopeLtree,
          opts?.nodeType
        );
      } catch (error) {
        if (
          ours === null &&
          !(error instanceof FsError) &&
          !(error instanceof SqlError)
        ) {
          // A new handle whose own version is missing: look `other` up
          // first, as diff() does, so the error is the one it always was.
          result = await ctx.withReadOnlyWorkspace(async (fresh) => {
            const theirId = await ctx.requireVersionIdByLabel(fresh, other);
            const ourId = await ctx.getCurrentVersionId(fresh);
            return fetchDiffCount(
              ctx,
              fresh,
              ourId,
              theirId,
              scopeLtree,
              opts?.nodeType
            );
          });
        } else {
          throw error;
        }
      }
      if (!result.theirsFound) {
        throw missing();
      }
      return result.count;
    });
  }
);

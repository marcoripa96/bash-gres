import { normalizePath, pathToLtree } from "../../path-encoding.js";
import type {
  SqlParam,
  VersionDiffEntry,
  VersionHistoryEntry,
  VersionHistoryOptions,
  VersionHistoryResult,
} from "../../types.js";
import { versionIdSql, versionRootIdSql } from "../internals/version-sql.js";
import { op } from "./context.js";
import { mapPageChange, pageChangesSql } from "./fetch-page-changes.js";
import type { PageChangeRow } from "./fetch-page-changes.js";

interface HistoryVersionRow {
  id: number | string;
  depth: number | string;
  label: string;
  parent_version_id: number | string | null;
  parent_label: string | null;
  created_at: Date | string;
  deleted_at: Date | string | null;
  frozen_at: Date | string | null;
  merged_from: (number | string)[] | null;
}

export const listHistory = op(
  async (ctx, opts?: VersionHistoryOptions): Promise<VersionHistoryResult> => {
    const scopeUser = opts?.path ? normalizePath(opts.path) : "/";
    ctx.guardRead(scopeUser);
    const internalScope = ctx.toInternalPath(scopeUser);
    const scopeLtree = pathToLtree(internalScope, ctx.workspaceId);
    const limit = Math.max(1, Math.min(opts?.limit ?? 100, 1000));
    const cursor = decodeCursor(opts?.cursor);
    const includeRoot = opts?.includeRoot ?? true;
    const changesMode: false | "paths" | true = opts?.includeChanges ?? false;

    return ctx.withReadOnlyWorkspace(async (tx) => {
      const versionRootId = await ctx.versionRootIdParam(tx);
      const currentId = await ctx.versionIdParam(tx);
      // Walk parent_version_id (not the ancestor closure, which
      // materialize()/compactHistory() trim) from the current version, or from
      // the cursor's version when the cursor names one.
      const startId = cursor?.id ?? currentId;
      const startDepth = cursor?.id === undefined ? 0 : cursor.depth;
      const minDepth = cursor === null ? 0 : cursor.depth + 1;
      const maxDepth = minDepth + limit; // one row past the page
      const params: SqlParam[] = [
        ctx.workspaceId,
        startId,
        versionRootId,
        startDepth,
        minDepth,
        maxDepth,
      ];

      const chainCte = `chain(id, depth) AS (
         SELECT ${versionIdSql(2)}, $4::int
         UNION ALL
         SELECT v.parent_version_id, c.depth + 1
         FROM chain c
         JOIN fs_versions v
           ON v.workspace_id = $1
          AND v.id = c.id
         WHERE v.parent_version_id IS NOT NULL
           AND c.depth < $6
       )`;
      const pageSelect = `SELECT
         v.id,
         c.depth,
         v.label,
         v.parent_version_id,
         p.label AS parent_label,
         v.created_at,
         v.deleted_at,
         v.frozen_at,
         ARRAY(
           SELECT m.source_id FROM fs_version_merges m
           WHERE m.workspace_id = v.workspace_id AND m.version_id = v.id
           ORDER BY m.source_id
         ) AS merged_from
       FROM chain c
       JOIN fs_versions v
         ON v.workspace_id = $1
        AND v.id = c.id
       LEFT JOIN fs_versions p
         ON p.workspace_id = v.workspace_id
        AND p.id = v.parent_version_id
       WHERE v.version_root_id = ${versionRootIdSql(3)}
         AND c.depth >= $5`;

      const changesByVersion = new Map<number, VersionDiffEntry[]>();
      let versionRows: HistoryVersionRow[];
      if (changesMode === false) {
        versionRows = (
          await tx.query<HistoryVersionRow>(
            `WITH RECURSIVE ${chainCte}
             ${pageSelect}
             ORDER BY c.depth ASC`,
            params
          )
        ).rows;
      } else {
        // The page and its changes in one statement: version rows (`v`)
        // and change rows (`c`). UNION ALL promises no order, so both are
        // sorted here: versions by depth, each version's changes by path in
        // ltree order (`compareLtree`).
        const pathsOnly = changesMode === "paths";
        params.push(limit, includeRoot);
        const pageIds = `SELECT p.id FROM (
             SELECT id, parent_version_id FROM page ORDER BY depth LIMIT $7
           ) p
           WHERE $8::boolean OR p.parent_version_id IS NOT NULL`;
        const changes = pageChangesSql(
          ctx,
          params,
          pageIds,
          scopeLtree,
          pathsOnly
        );
        const r = await tx.query<
          HistoryVersionRow &
            PageChangeRow & { kind: "v" | "c"; ord: number | string | null }
        >(
          `WITH RECURSIVE ${chainCte},
           page AS MATERIALIZED (${pageSelect}),
           ${changes.ctes}
           SELECT 'v' AS kind, page.depth::bigint AS ord, page.id,
                  page.depth, page.label, page.parent_version_id,
                  page.parent_label, page.created_at, page.deleted_at,
                  page.frozen_at, page.merged_from,
                  NULL AS owner_v, NULL AS path,
                  NULL AS o_type, NULL AS o_hash, NULL AS o_link,
                  NULL AS o_mode, NULL AS o_size, NULL AS o_mtime,
                  NULL AS p_type, NULL AS p_hash, NULL AS p_link,
                  NULL AS p_mode, NULL AS p_size, NULL AS p_mtime
           FROM page
           UNION ALL
           SELECT 'c', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
                  NULL, NULL,
                  ch.owner_v, ch.path,
                  ch.o_type, ch.o_hash, ch.o_link,
                  ch.o_mode, ch.o_size, ch.o_mtime,
                  ch.p_type, ch.p_hash, ch.p_link,
                  ch.p_mode, ch.p_size, ch.p_mtime
           FROM (${changes.select}) ch`,
          params
        );
        versionRows = r.rows
          .filter((row) => row.kind === "v")
          .sort((a, b) => Number(a.ord) - Number(b.ord));
        const changeRows = r.rows
          .filter((row) => row.kind === "c")
          .sort(
            (x, y) =>
              Number(x.owner_v) - Number(y.owner_v) ||
              compareLtree(String(x.path), String(y.path))
          );
        for (const row of changeRows) {
          const owner = Number(row.owner_v);
          const list = changesByVersion.get(owner) ?? [];
          list.push(mapPageChange(ctx, row, pathsOnly));
          changesByVersion.set(owner, list);
        }
      }

      const pageRows = versionRows.slice(0, limit);
      const visibleRows = includeRoot
        ? pageRows
        : pageRows.filter((row) => row.parent_version_id !== null);

      const entries: VersionHistoryEntry[] = visibleRows.map((row) => {
        const versionId = Number(row.id);
        const parentVersionId =
          row.parent_version_id === null ? null : Number(row.parent_version_id);
        return {
          versionId,
          version: row.label,
          parentVersionId,
          parentVersion: row.parent_label,
          createdAt: new Date(row.created_at),
          deletedAt: row.deleted_at === null ? null : new Date(row.deleted_at),
          frozenAt: row.frozen_at === null ? null : new Date(row.frozen_at),
          mergedFrom: (row.merged_from ?? []).map(Number),
          changes: changesByVersion.get(versionId) ?? [],
        };
      });
      const last = pageRows.at(-1);
      return {
        entries,
        nextCursor:
          versionRows.length > limit && last
            ? encodeCursor(Number(last.depth), Number(last.id))
            : null,
      };
    });
  }
);

/**
 * ltree's order on the text form: label by label (bytes; encoded labels are
 * ASCII), a label before any longer one it prefixes, fewer labels first.
 */
function compareLtree(a: string, b: string): number {
  const x = a.split(".");
  const y = b.split(".");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) {
      return x[i]! < y[i]! ? -1 : 1;
    }
  }
  return x.length - y.length;
}

function encodeCursor(depth: number, id: number): string {
  return Buffer.from(JSON.stringify({ depth, id })).toString("base64url");
}

/**
 * `{ depth, id }`: the last row of the previous page, so the next page walks
 * on from `id`. Cursors without `id` (bash-gres < 3.2) walk from the current
 * version and skip `depth` rows.
 */
function decodeCursor(
  cursor: string | undefined
): { depth: number; id?: number } | null {
  if (cursor === undefined) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf-8")
    );
    if (typeof parsed === "object" && parsed !== null && "depth" in parsed) {
      const { depth } = parsed;
      const id = "id" in parsed ? parsed.id : undefined;
      if (typeof depth === "number" && Number.isInteger(depth) && depth >= 0) {
        if (id === undefined) {
          return { depth };
        }
        if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) {
          return { depth, id };
        }
      }
    }
  } catch {
    // fall through
  }
  throw new Error("listHistory: invalid cursor");
}

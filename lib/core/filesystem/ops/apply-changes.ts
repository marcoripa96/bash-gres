import { ltreeToPath } from "../../path-encoding.js";
import type { MergeStrategy, SqlClient, SqlParam } from "../../types.js";
import { FsError } from "../../types.js";
import { VERSION_LOCKED_CTE } from "../internals/bump-version.js";
import { nodeLimitError, TOMBSTONE } from "../internals/constants.js";
import { blobLookup } from "../internals/entry-shapes.js";
import type {
  BlobColumns,
  InternalEntryShape,
} from "../internals/entry-shapes.js";
import { bytesKey } from "../internals/hashes.js";
import type { PreparedBlob } from "../internals/hashes.js";
import { versionIdSql, versionRootIdSql } from "../internals/version-sql.js";
import type { FilesystemOpsContext } from "./context.js";

/**
 * One statement that applies another version's changes to the current one:
 * `merge` (three-way against the merge base), `revert` and `cherryPick`
 * (two-way, source wins: the statement runs with the base equal to ours).
 *
 * It reads the three visible trees in scope (ours, theirs, base) and
 * classifies every path as `merge()` documents (`same`, `apply`, `keep`,
 * `conflict`); settles conflicts by the resolver's answers it is given
 * (`Settlement`) or by the strategy; adds the implicit parent directories
 * an applied file or symlink needs; checks the node limit; records the
 * merge parent; then bumps the version row and writes the entries (and the
 * blobs of resolved contents) in path order, every INSERT reading
 * `version_locked`. A refused call (a status other than `ok`) writes
 * nothing.
 *
 * With `hold` (a resolver is set) and a conflict the resolver can settle
 * that has no settlement yet, the status is `hold` and nothing is written:
 * the caller asks the resolver and runs the statement again with the
 * answers, in the same transaction (the destination row stays locked). A
 * settlement names the conflict's sides (`sig`); when they changed since,
 * it does not apply and the conflict is held again.
 *
 * Plans: the trees are DISTINCT ON scans per version (one closure lookup,
 * then the entries' primary key per ancestor); every join between derived
 * sets is a FULL JOIN (hash or merge join, whatever the estimates) with a
 * WHERE that keeps it one (non-strict), and the node count runs only when
 * there is something to write.
 */

export type ApplyMode = "merge" | "pick";

export interface ApplyPlan {
  mode: ApplyMode;
  /** The op name errors carry. */
  opName: "merge" | "revert" | "cherryPick";
  source: string;
  scopeLtree: string;
  /** Path filters (ltree): a candidate matches one or lies under it. */
  filters: string[];
  strategy: MergeStrategy;
  dryRun: boolean;
  /** A resolver is set: hold on a resolvable conflict without settlement. */
  hold: boolean;
  /** Return the conflict sides' contents (includeContent, resolver). */
  wantTexts: boolean;
  /** Refuse a scope that is not a visible directory in ours (merge). */
  checkScope: boolean;
  /** A full merge: record a frozen source as merge parent. */
  recordMerge: boolean;
}

/** A resolver's answer for one conflict, sent back to the statement. */
export interface Settlement {
  /** Internal path's ltree. */
  p: string;
  /** The conflict's sides when the resolver saw them (`ApplyRow.sig`). */
  sig: string;
  /** `write`: `shape` (null: remove); `skip`: equals ours; `decline`. */
  k: "write" | "skip" | "decline";
  shape: InternalEntryShape | null;
  blob: PreparedBlob | null;
}

export interface ApplyConflict {
  internalPath: string;
  sig: string;
  base: InternalEntryShape | null;
  ours: InternalEntryShape | null;
  theirs: InternalEntryShape | null;
  resolvable: boolean;
  /** The settlement that applied (`write`, `skip`, `decline`), or null. */
  settled: Settlement["k"] | null;
  texts: {
    base: BlobColumns | null;
    ours: BlobColumns | null;
    theirs: BlobColumns | null;
  } | null;
}

export interface ApplyResult {
  status: string;
  /** Candidate paths by class, internal paths, sorted (JS order). */
  same: string[];
  apply: string[];
  keep: string[];
  conflicts: ApplyConflict[];
  expanded: string[];
  /** For status `parent`: what stopped the parent walk, and where. */
  issue: { kind: string; internalPath: string } | null;
}

interface Row {
  kind: "status" | "path" | "expand" | "issue";
  status: string | null;
  path: string | null;
  cls: string | null;
  resolvable: boolean | null;
  sig: string | null;
  settle_k: Settlement["k"] | null;
  o_type: string | null;
  o_hash: Uint8Array | null;
  o_link: string | null;
  o_mode: number | null;
  o_size: number | string | null;
  o_mtime: Date | string | null;
  t_type: string | null;
  t_hash: Uint8Array | null;
  t_link: string | null;
  t_mode: number | null;
  t_size: number | string | null;
  t_mtime: Date | string | null;
  b_type: string | null;
  b_hash: Uint8Array | null;
  b_link: string | null;
  b_mode: number | null;
  b_size: number | string | null;
  b_mtime: Date | string | null;
  o_content: string | null;
  o_binary: Uint8Array | null;
  t_content: string | null;
  t_binary: Uint8Array | null;
  b_content: string | null;
  b_binary: Uint8Array | null;
}

const SIDES = ["o", "t", "b"] as const;
type Side = (typeof SIDES)[number];

const COLS = ["type", "hash", "link", "mode", "size", "mtime"] as const;

/** `x`'s shape equals `y`'s (`entryShapeEqual`); both absent counts. */
function eq(x: Side, y: Side): string {
  return `((${x}_type IS NULL AND ${y}_type IS NULL)
           OR (${x}_type = ${y}_type AND ${x}_mode = ${y}_mode
               AND ${x}_link IS NOT DISTINCT FROM ${y}_link
               AND ${x}_hash IS NOT DISTINCT FROM ${y}_hash))`;
}

/** A conflict's three sides as one string (`Settlement.sig`). */
const SIG = `md5(concat_ws('|', ${SIDES.flatMap((s) => [
  `COALESCE(${s}_type, '-')`,
  `COALESCE(encode(${s}_hash, 'hex'), '-')`,
  `COALESCE(${s}_mode::text, '-')`,
  `COALESCE(${s}_link, '-')`,
]).join(", ")}))`;

function visibleCte(name: string, versionSql: string, filter: string): string {
  return `${name} AS MATERIALIZED (
         SELECT path, node_type, blob_hash, symlink_target, mode, size_bytes, mtime
         FROM (
           SELECT DISTINCT ON (e.path)
                  e.path, e.node_type, e.blob_hash, e.symlink_target, e.mode,
                  e.size_bytes, e.mtime
           FROM fs_entries e
           JOIN version_ancestors a
             ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
           WHERE e.workspace_id = $1 AND a.workspace_id = $1
             AND a.descendant_id = ${versionSql}
             AND e.path <@ $5::ltree
             AND ${filter}
             AND (SELECT s FROM pre) = 'go'
           ORDER BY e.path, a.depth ASC
         ) v
         WHERE node_type <> '${TOMBSTONE}'
       )`;
}

const sideCols = (alias: string, side: Side): string =>
  `${alias}.node_type AS ${side}_type, ${alias}.blob_hash AS ${side}_hash,
   ${alias}.symlink_target AS ${side}_link, ${alias}.mode AS ${side}_mode,
   ${alias}.size_bytes AS ${side}_size, ${alias}.mtime AS ${side}_mtime`;

/** The source directory an implicit parent is copied from (`exp`). */
function srcCol(mode: ApplyMode, col: (typeof COLS)[number]): string {
  if (mode === "merge") {
    // theirs ?? ours ?? base, which must then be a directory.
    return `CASE WHEN t_type IS NOT NULL THEN t_${col}
                 WHEN o_type IS NOT NULL THEN o_${col}
                 ELSE b_${col} END`;
  }
  // The first of theirs, ours that is a directory.
  return `CASE WHEN t_type = 'directory' THEN t_${col}
               WHEN o_type = 'directory' THEN o_${col} END`;
}

function applySql(plan: ApplyPlan, filter: string, countSql: string): string {
  const V = versionIdSql(2);
  const merge = plan.mode === "merge";
  const lock = plan.dryRun ? "" : merge ? "\n         FOR UPDATE" : "";
  const lca = merge
    ? `up(side, id) AS (
         SELECT side, id FROM (
           SELECT 1 AS side, id FROM ours_v
           UNION ALL
           SELECT 2, id FROM theirs_v
         ) s
         UNION
         SELECT up.side, p.id
         FROM up
         CROSS JOIN LATERAL (
           SELECT v.parent_version_id AS id
           FROM fs_versions v
           WHERE v.workspace_id = $1 AND v.id = up.id
             AND v.parent_version_id IS NOT NULL
           UNION ALL
           SELECT m.source_id
           FROM fs_version_merges m
           WHERE m.workspace_id = $1 AND m.version_id = up.id
         ) p
       ),
       common AS MATERIALIZED (
         SELECT id FROM up GROUP BY id HAVING COUNT(DISTINCT side) = 2
       ),
       dominated AS (
         SELECT v.parent_version_id AS id
         FROM common c
         JOIN fs_versions v ON v.workspace_id = $1 AND v.id = c.id
         WHERE v.parent_version_id IS NOT NULL
         UNION
         SELECT m.source_id
         FROM common c
         JOIN fs_version_merges m ON m.workspace_id = $1 AND m.version_id = c.id
       ),
       lca AS MATERIALIZED (
         SELECT id FROM common
         WHERE id NOT IN (SELECT id FROM dominated)
         ORDER BY id DESC
         LIMIT 1
       ),`
    : "";
  const preCases = merge
    ? `WHEN (SELECT frozen FROM ours_v) AND NOT $15::boolean THEN 'frozen'
             WHEN (SELECT id FROM lca) = (SELECT id FROM theirs_v) THEN 'uptodate'`
    : "";
  const trees = merge
    ? `${visibleCte("o", "(SELECT id FROM ours_v)", filter)},
       ${visibleCte("t", "(SELECT id FROM theirs_v)", filter)},
       ${visibleCte("b", "(SELECT id FROM lca)", filter)},
       u AS MATERIALIZED (
         SELECT path, ${sideCols("o", "o")}, ${sideCols("t", "t")},
                ${sideCols("b", "b")}
         FROM o FULL JOIN t USING (path) FULL JOIN b USING (path)
       ),`
    : `${visibleCte("o", "(SELECT id FROM ours_v)", filter)},
       ${visibleCte("t", "(SELECT id FROM theirs_v)", filter)},
       u AS MATERIALIZED (
         SELECT path, ${sideCols("o", "o")}, ${sideCols("t", "t")},
                ${sideCols("o", "b")}
         FROM o FULL JOIN t USING (path)
       ),`;
  const classify = merge
    ? `CASE WHEN ${eq("o", "t")} THEN 'same'
                WHEN ${eq("b", "o")} THEN 'apply'
                WHEN ${eq("b", "t")} THEN 'keep'
                ELSE 'conflict' END`
    : `CASE WHEN ${eq("o", "t")} THEN 'same' ELSE 'apply' END`;
  const srcCols = COLS.map((c) => `${srcCol(plan.mode, c)} AS src_${c}`).join(
    ",\n                "
  );
  const shapeOut = (side: Side) =>
    COLS.map(
      (c) =>
        `CASE WHEN c.cls = 'conflict' THEN c.${side}_${c} END AS ${side}_${c}`
    ).join(", ");
  const nullShape = (side: Side) =>
    COLS.map((c) => `NULL AS ${side}_${c}`).join(", ");
  const blobJoin = (side: Side) =>
    blobLookup(
      `${side}x`,
      `CASE WHEN c.cls = 'conflict' AND $9::boolean AND c.${side}_type = 'file' THEN c.${side}_hash END`
    );
  return `WITH RECURSIVE
       ours_v AS MATERIALIZED (
         SELECT id, frozen_at IS NOT NULL AS frozen FROM fs_versions
         WHERE workspace_id = $1 AND id = ${V}${lock}
       ),
       theirs_v AS MATERIALIZED (
         SELECT id, frozen_at IS NOT NULL AS frozen FROM fs_versions
         WHERE workspace_id = $1 AND version_root_id = ${versionRootIdSql(3)}
           AND label = $4 AND deleted_at IS NULL
         LIMIT 1
       ),
       adv AS MATERIALIZED (
         SELECT pg_advisory_xact_lock(hashtext($1), id::int) AS l
         FROM ours_v WHERE NOT $15::boolean
       ),
       ${lca}
       pre AS MATERIALIZED (
         SELECT CASE
             WHEN NOT EXISTS (SELECT 1 FROM ours_v) THEN 'gone'
             WHEN NOT EXISTS (SELECT 1 FROM theirs_v) THEN 'nosource'
             ${preCases}
             ELSE 'go'
           END AS s,
           (SELECT count(*) FROM adv) AS locks
       ),
       ${trees}
       c AS MATERIALIZED (
         SELECT u.*, ${classify} AS cls,
                (o_type IS NULL OR o_type = 'file')
                AND (t_type IS NULL OR t_type = 'file')
                AND (b_type IS NULL OR b_type = 'file') AS resolvable
         FROM u
         WHERE cardinality($6::ltree[]) = 0 OR path <@ $6::ltree[]
       ),
       st AS MATERIALIZED (
         SELECT x.p::ltree AS path, x.sig, x.k, decode(x.h, 'hex') AS hash,
                x.s AS size, x.m AS mode
         FROM jsonb_to_recordset($13::text::jsonb)
              AS x(p text, sig text, k text, h text, s bigint, m int)
       ),
       cs AS MATERIALIZED (
         SELECT c.*, ${SIG} AS sig, st.k AS settle_k, st.hash AS settle_hash,
                st.size AS settle_size, st.mode AS settle_mode
         FROM (SELECT * FROM c WHERE cls = 'conflict') c
         FULL JOIN st ON st.path = c.path AND st.sig = ${SIG}
         WHERE c.path IS NOT NULL OR st.path IS NULL
       ),
       hold AS MATERIALIZED (
         SELECT $8::boolean AND EXISTS (
           SELECT 1 FROM cs WHERE resolvable AND settle_k IS NULL
         ) AS h
       ),
       w0 AS MATERIALIZED (
         SELECT path, t_type AS w_type, t_hash AS w_hash, t_link AS w_link,
                t_mode AS w_mode, t_size AS w_size, o_type IS NOT NULL AS was
         FROM c WHERE cls = 'apply'
         UNION ALL
         SELECT path, t_type, t_hash, t_link, t_mode, t_size, o_type IS NOT NULL
         FROM cs
         WHERE (settle_k IS NULL OR settle_k = 'decline') AND $7 = 'theirs'
         UNION ALL
         SELECT path, CASE WHEN settle_hash IS NULL THEN NULL ELSE 'file' END,
                settle_hash, NULL, settle_mode, settle_size, o_type IS NOT NULL
         FROM cs WHERE settle_k = 'write'
       ),
       anc AS MATERIALIZED (
         SELECT w.path AS wpath, k, subpath(w.path, 0, k) AS p
         FROM w0 w
         CROSS JOIN LATERAL generate_series(1, nlevel(w.path) - 1) AS k
         WHERE w.w_type IN ('file', 'symlink')
           AND NOT (SELECT h FROM hold)
       ),
       ap AS MATERIALIZED (SELECT DISTINCT p FROM anc),
       info AS MATERIALIZED (
         SELECT ap.p, w0.path IS NOT NULL AS in_w, w0.w_type,
                u.o_type, u.o_mode, u.o_size, u.o_mtime, u.o_hash, u.o_link,
                u.t_type, u.t_mode, u.t_size, u.t_mtime, u.t_hash, u.t_link,
                u.b_type, u.b_mode, u.b_size, u.b_mtime, u.b_hash, u.b_link
         FROM ap
         FULL JOIN w0 ON w0.path = ap.p
         FULL JOIN (SELECT * FROM u WHERE EXISTS (SELECT 1 FROM ap)) u
           ON u.path = ap.p
         WHERE ap.p IS NOT NULL OR (w0.path IS NULL AND u.path IS NULL)
       ),
       walk0 AS MATERIALIZED (
         SELECT a.wpath, a.k, a.p, i.in_w,
                CASE WHEN i.in_w THEN i.w_type ELSE i.o_type END AS post_type,
                ${srcCols}
         FROM anc a
         FULL JOIN info i ON i.p = a.p
         WHERE a.p IS NOT NULL OR i.p IS NULL
       ),
       walk AS MATERIALIZED (
         SELECT w.*,
                COALESCE(max(k) FILTER (WHERE post_type = 'directory')
                  OVER (PARTITION BY wpath), 0) AS dir_k
         FROM walk0 w
       ),
       issue AS MATERIALIZED (
         SELECT CASE WHEN post_type IS NOT NULL THEN 'enotdir'
                     WHEN k = 1 THEN 'noroot'
                     ELSE 'noparent' END AS kind,
                p, wpath, k
         FROM walk
         WHERE k > dir_k
           AND (post_type IS NOT NULL OR k = 1
                OR src_type IS DISTINCT FROM 'directory')
         ORDER BY wpath, k DESC
         LIMIT 1
       ),
       exp AS MATERIALIZED (
         SELECT DISTINCT ON (p) p AS path, 'directory'::text AS w_type,
                NULL::bytea AS w_hash, NULL::text AS w_link, src_mode AS w_mode,
                src_size AS w_size, false AS was
         FROM walk
         WHERE k > dir_k AND post_type IS NULL AND NOT in_w
         ORDER BY p
       ),
       allw AS MATERIALIZED (
         SELECT path, w_type, w_hash, w_link, w_mode, w_size, was FROM w0
         WHERE NOT (SELECT h FROM hold)
         UNION ALL
         SELECT path, w_type, w_hash, w_link, w_mode, w_size, was FROM exp
       ),
       fin AS MATERIALIZED (
         SELECT CASE
             WHEN (SELECT s FROM pre) <> 'go' THEN (SELECT s FROM pre)
             WHEN $10::boolean AND NOT EXISTS (
               SELECT 1 FROM o WHERE path = $5::ltree AND node_type = 'directory'
             ) THEN 'scope'
             WHEN (SELECT h FROM hold) THEN 'hold'
             WHEN $7 = 'fail' AND EXISTS (
               SELECT 1 FROM cs WHERE settle_k IS NULL OR settle_k = 'decline'
             ) THEN 'conflicts'
             WHEN EXISTS (SELECT 1 FROM issue) THEN 'parent'
             WHEN EXISTS (SELECT 1 FROM allw)
                  AND ${countSql} + (
                    SELECT COALESCE(sum(CASE
                        WHEN was AND w_type IS NULL THEN -1
                        WHEN NOT was AND w_type IS NOT NULL THEN 1
                        ELSE 0 END), 0)
                    FROM allw
                  ) > $12::int THEN 'limit'
             ELSE 'ok'
           END AS s
       ),
       go AS MATERIALIZED (
         SELECT (SELECT s FROM fin) = 'ok' AND NOT $15::boolean AS w
       ),
       merge_parent AS (
         INSERT INTO fs_version_merges (workspace_id, version_id, source_id)
         SELECT $1, (SELECT id FROM ours_v), t.id
         FROM theirs_v t
         WHERE (SELECT w FROM go) AND t.frozen AND $11::boolean
           AND (SELECT id FROM ${merge ? "lca" : "ours_v WHERE false"})
               IS DISTINCT FROM (SELECT id FROM ours_v)
         ON CONFLICT DO NOTHING
       ),
       version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = (SELECT id FROM ours_v)
           AND (SELECT w FROM go) AND EXISTS (SELECT 1 FROM allw)
         RETURNING 1
       ),
       ${VERSION_LOCKED_CTE},
       blobs AS (
         INSERT INTO fs_blobs (workspace_id, hash, content, binary_data, size_bytes)
         SELECT $1, decode(x.h, 'hex'), x.c, decode(x.b, 'hex'), x.s
         FROM jsonb_to_recordset($14::text::jsonb) AS x(h text, c text, b text, s bigint)
         CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ON CONFLICT (workspace_id, hash) DO NOTHING
       ),
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, (SELECT id FROM ours_v), w.path, w.w_hash,
                COALESCE(w.w_type, '${TOMBSTONE}'), w.w_link,
                COALESCE(w.w_mode, 0), COALESCE(w.w_size, 0), now()
         FROM allw w CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ORDER BY w.path
         ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = EXCLUDED.blob_hash,
           node_type = EXCLUDED.node_type,
           symlink_target = EXCLUDED.symlink_target,
           mode = EXCLUDED.mode,
           size_bytes = EXCLUDED.size_bytes,
           mtime = now()
       )
       SELECT 'status' AS kind, (SELECT s FROM fin) AS status,
              NULL::text AS path, NULL::text AS cls, NULL::boolean AS resolvable,
              NULL::text AS sig, NULL::text AS settle_k,
              ${nullShape("o")}, ${nullShape("t")}, ${nullShape("b")},
              NULL::text AS o_content, NULL::bytea AS o_binary,
              NULL::text AS t_content, NULL::bytea AS t_binary,
              NULL::text AS b_content, NULL::bytea AS b_binary
       UNION ALL
       SELECT 'path', NULL, c.path::text, c.cls, c.resolvable,
              cs.sig, cs.settle_k,
              ${shapeOut("o")}, ${shapeOut("t")}, ${shapeOut("b")},
              ox.content, ox.binary_data, tx.content, tx.binary_data,
              bx.content, bx.binary_data
       FROM c
       FULL JOIN (SELECT path, sig, settle_k FROM cs) cs ON cs.path = c.path
       ${blobJoin("o")}
       ${blobJoin("t")}
       ${blobJoin("b")}
       WHERE c.path IS NOT NULL OR cs.path IS NULL
       UNION ALL
       SELECT 'expand', NULL, path::text, NULL, NULL, NULL, NULL,
              ${nullShape("o")}, ${nullShape("t")}, ${nullShape("b")},
              NULL, NULL, NULL, NULL, NULL, NULL
       FROM exp WHERE (SELECT s FROM fin) = 'ok'
       UNION ALL
       SELECT 'issue', kind, p::text, NULL, NULL, NULL, NULL,
              ${nullShape("o")}, ${nullShape("t")}, ${nullShape("b")},
              NULL, NULL, NULL, NULL, NULL, NULL
       FROM issue WHERE (SELECT s FROM fin) = 'parent'`;
}

const toNum = (v: number | string | null): number => Number(v ?? 0);

function shapeOf(row: Row, side: Side): InternalEntryShape | null {
  const type = row[`${side}_type`];
  if (type === null) {
    return null;
  }
  const mtime = row[`${side}_mtime`];
  return {
    type: type as InternalEntryShape["type"],
    blobHash: row[`${side}_hash`],
    symlinkTarget: row[`${side}_link`],
    mode: Number(row[`${side}_mode`]),
    sizeBytes: toNum(row[`${side}_size`]),
    mtime: new Date(mtime ?? 0),
  };
}

function textsOf(row: Row): ApplyConflict["texts"] {
  const side = (s: Side): BlobColumns | null => {
    const content = row[`${s}_content`];
    const binary = row[`${s}_binary`];
    return content === null && binary === null ? null : { content, binary };
  };
  return { base: side("b"), ours: side("o"), theirs: side("t") };
}

/** JS order of internal paths (the order `merge()` walks candidates in). */
const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Run the apply statement on `client` (a `versionOpClient`, or an open
 * transaction whose version row is locked). `settled`: the resolver's
 * answers so far; `blobs`: resolved contents to store in the statement
 * (empty when the caller stored them).
 */
export async function runApply<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  client: SqlClient,
  plan: ApplyPlan,
  settled: Settlement[],
  blobs: PreparedBlob[]
): Promise<ApplyResult> {
  const versionId = await ctx.versionIdParam(client);
  const versionRootId = await ctx.versionRootIdParam(client);
  const params: SqlParam[] = [
    ctx.workspaceId,
    versionId,
    versionRootId,
    plan.source,
    plan.scopeLtree,
    plan.filters,
    plan.strategy,
    plan.hold,
    plan.wantTexts,
    plan.checkScope,
    plan.recordMerge,
    ctx.maxFiles,
    JSON.stringify(
      settled.map((s) => ({
        p: s.p,
        sig: s.sig,
        k: s.k,
        h: s.shape?.blobHash ? bytesKey(s.shape.blobHash) : null,
        s: s.shape?.sizeBytes ?? null,
        m: s.shape?.mode ?? null,
      }))
    ),
    JSON.stringify(
      blobs.map((b) => ({
        h: bytesKey(b.hash),
        c: b.text,
        b: b.binary === null ? null : bytesKey(b.binary),
        s: b.sizeBytes,
      }))
    ),
    plan.dryRun,
  ];
  const exc = ctx.buildExcludeClause("e.path", params.length + 1);
  params.push(...exc.params);
  const mnt = ctx.buildMountClause("e.path", params.length + 1);
  params.push(...mnt.params);
  const countSql = ctx.visibleCountSql("(SELECT id FROM ours_v)", params);
  const r = await client.query<Row>(
    applySql(plan, `${exc.sql} AND ${mnt.sql}`, countSql),
    params
  );

  const out: ApplyResult = {
    status: "",
    same: [],
    apply: [],
    keep: [],
    conflicts: [],
    expanded: [],
    issue: null,
  };
  for (const row of r.rows) {
    if (row.kind === "status") {
      out.status = row.status ?? "";
      continue;
    }
    const internalPath = ltreeToPath(row.path!);
    if (row.kind === "expand") {
      out.expanded.push(internalPath);
    } else if (row.kind === "issue") {
      out.issue = { kind: row.status!, internalPath };
    } else if (row.cls === "same") {
      out.same.push(internalPath);
    } else if (row.cls === "apply") {
      out.apply.push(internalPath);
    } else if (row.cls === "keep") {
      out.keep.push(internalPath);
    } else {
      out.conflicts.push({
        internalPath,
        sig: row.sig!,
        base: shapeOf(row, "b"),
        ours: shapeOf(row, "o"),
        theirs: shapeOf(row, "t"),
        resolvable: row.resolvable === true,
        settled: row.settle_k,
        texts: plan.wantTexts ? textsOf(row) : null,
      });
    }
  }
  out.same.sort(byPath);
  out.apply.sort(byPath);
  out.keep.sort(byPath);
  out.expanded.sort(byPath);
  out.conflicts.sort((a, b) => byPath(a.internalPath, b.internalPath));
  return out;
}

/**
 * The error a refused apply statement stands for, or null for `ok`,
 * `hold`, `conflicts` and `uptodate` (the caller answers those).
 */
export function applyError<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  plan: ApplyPlan,
  scopeInternal: string,
  res: ApplyResult
): Error | null {
  const op = plan.opName;
  switch (res.status) {
    case "gone":
      return ctx.forgetVersionError();
    case "nosource":
      return new Error(
        `Version '${plan.source}' does not exist in workspace '${ctx.workspaceId}'.`
      );
    case "frozen":
      return new FsError("EPERM", "merge: destination version is frozen", "/");
    case "scope":
      return new FsError(
        "ENOTDIR",
        "merge: pathScope is not a visible directory in destination",
        ctx.toUserPath(scopeInternal)
      );
    case "limit":
      return nodeLimitError(ctx.maxFiles);
    case "parent": {
      const issue = res.issue!;
      const p = issue.internalPath;
      if (issue.kind === "enotdir") {
        return new FsError(
          "ENOTDIR",
          `${op}: parent path is not a directory`,
          ctx.toUserPath(p)
        );
      }
      if (issue.kind === "noroot") {
        return new Error(`${op}: root directory not visible in destination`);
      }
      return new Error(
        `${op}: cannot create implicit parent directory '${ctx.toUserPath(p)}': source view has no directory at this path`
      );
    }
    case "ok":
    case "hold":
    case "conflicts":
    case "uptodate":
      return null;
    default:
      return new Error(`${op}: unexpected status '${res.status}'`);
  }
}

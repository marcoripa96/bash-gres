import type { QueryResult, SqlParam } from "../../types.js";

/**
 * In-statement version resolution for a handle that has not resolved its
 * version yet (a "cold" handle).
 *
 * `getCurrentVersionId` / `getVersionRootId` hand out these placeholder
 * values instead of running a lookup when the client is a resolving client
 * (`FsVersionBase.resolvingClient`). The client then rewrites the statement
 * that carries them (`withVersionResolution`): a first CTE maps the label
 * (or the requested id) to the version and root ids, every `$n` that held a
 * placeholder reads that CTE, and the ids come back as extra columns, so
 * the handle caches them from the same round trip. Once cached, the client
 * substitutes the real ids for the placeholders (`substitutePlaceholders`).
 *
 * The values are below any id (identity ids start at 1) and are never
 * stored; only a resolving client sees them, as statement parameters.
 */
export const VERSION_ID_PLACEHOLDER = -9_007_199_254_740_991;
export const VERSION_ROOT_ID_PLACEHOLDER = -9_007_199_254_740_990;

/** How a cold handle names its version. */
export type VersionResolver =
  | { kind: "label"; workspaceId: string; rootLtree: string; label: string }
  | {
      kind: "id";
      workspaceId: string;
      rootLtree: string;
      versionId: number;
    };

/** The ids a rewritten statement returned (null: no such row). */
export interface ResolvedVersion {
  rootId: number | null;
  versionId: number | null;
  label: string | null;
}

export interface PlaceholderUse {
  version: boolean;
  root: boolean;
}

export function placeholdersIn(params: SqlParam[]): PlaceholderUse {
  let version = false;
  let root = false;
  for (const p of params) {
    if (p === VERSION_ID_PLACEHOLDER) {
      version = true;
    } else if (p === VERSION_ROOT_ID_PLACEHOLDER) {
      root = true;
    }
  }
  return { version, root };
}

/** `params` with the placeholders replaced by resolved ids. */
export function substitutePlaceholders(
  params: SqlParam[],
  versionId: number | null,
  rootId: number | null
): SqlParam[] {
  return params.map((p) =>
    p === VERSION_ID_PLACEHOLDER
      ? versionId
      : p === VERSION_ROOT_ID_PLACEHOLDER
        ? rootId
        : p
  );
}

const RESOLVED = "__bg_v";
const COL_ROOT = "__bg_rid";
const COL_VERSION = "__bg_vid";
const COL_LABEL = "__bg_label";
const COL_HIT = "__bg_hit";

/**
 * `text` rewritten to resolve the version itself:
 *
 *   WITH [RECURSIVE] __bg_v AS MATERIALIZED (<lookup: one row, ids or NULL>),
 *        <the statement's own CTEs>,
 *        __bg_main AS (<the statement's main SELECT>)
 *   SELECT __bg_v ids, __bg_m.*
 *   FROM __bg_v LEFT JOIN (SELECT true AS __bg_hit, * FROM __bg_main OFFSET 0) __bg_m ON true
 *
 * Every `$n` that held a placeholder becomes `(SELECT id FROM __bg_v)` (or
 * `root_id`), an InitPlan the planner treats as it treats a parameter in a
 * generic plan; the other parameters are renumbered. `OFFSET 0` keeps the
 * main SELECT planned on its own, as it was, and the left join (a nested
 * loop over one row: an `ON true` join has no other form) keeps its row
 * order and returns one row even when it has none. The main statement must
 * be a SELECT; data-modifying CTEs ahead of it stay at the top level.
 */
export function withVersionResolution(
  text: string,
  params: SqlParam[],
  resolver: VersionResolver
): { text: string; params: SqlParam[] } {
  const renumber = new Map<number, number>();
  const kept: SqlParam[] = [];
  params.forEach((p, i) => {
    if (p !== VERSION_ID_PLACEHOLDER && p !== VERSION_ROOT_ID_PLACEHOLDER) {
      kept.push(p);
      renumber.set(i + 1, kept.length);
    }
  });
  const body = text.replaceAll(/\$(\d+)/gu, (whole, digits: string) => {
    const n = Number(digits);
    const p = params[n - 1];
    if (p === VERSION_ID_PLACEHOLDER) {
      return `(SELECT id FROM ${RESOLVED})`;
    }
    if (p === VERSION_ROOT_ID_PLACEHOLDER) {
      return `(SELECT root_id FROM ${RESOLVED})`;
    }
    const to = renumber.get(n);
    return to === undefined ? whole : `$${to}`;
  });
  const ws = kept.length + 1;
  const root = ws + 1;
  const key = ws + 2;
  const versionMatch =
    resolver.kind === "label"
      ? `v.label = $${key}::text AND v.deleted_at IS NULL`
      : `v.id = $${key}::bigint`;
  const lookup = `SELECT r.id AS root_id, v.id AS id, v.label AS label
       FROM (SELECT 1) AS __bg_one
       LEFT JOIN fs_version_roots r
         ON r.workspace_id = $${ws}::text AND r.path = $${root}::ltree
       LEFT JOIN fs_versions v
         ON v.workspace_id = $${ws}::text AND v.version_root_id = r.id
        AND ${versionMatch}
       LIMIT 1`;
  const split = splitWith(body);
  const head = split
    ? `WITH${split.recursive ? " RECURSIVE" : ""} ${RESOLVED} AS MATERIALIZED (${lookup}),
     ${split.ctes},
     __bg_main AS (${split.main})`
    : `WITH ${RESOLVED} AS MATERIALIZED (${lookup}),
     __bg_main AS (${body})`;
  return {
    text: `${head}
SELECT ${RESOLVED}.root_id AS ${COL_ROOT}, ${RESOLVED}.id AS ${COL_VERSION},
       ${RESOLVED}.label AS ${COL_LABEL}, __bg_m.*
FROM ${RESOLVED}
LEFT JOIN (SELECT true AS ${COL_HIT}, __bg_x.* FROM __bg_main __bg_x OFFSET 0) __bg_m
  ON true`,
    params: [
      ...kept,
      resolver.workspaceId,
      resolver.rootLtree,
      resolver.kind === "label" ? resolver.label : resolver.versionId,
    ],
  };
}

const toId = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);

/** Split a rewritten statement's result into the ids and the statement's own rows. */
export function takeResolution<T>(
  result: QueryResult<Record<string, unknown>>
): {
  resolved: ResolvedVersion;
  result: QueryResult<T>;
} {
  const first = result.rows[0];
  const resolved: ResolvedVersion = {
    rootId: toId(first?.[COL_ROOT]),
    versionId: toId(first?.[COL_VERSION]),
    label:
      first?.[COL_LABEL] === null || first?.[COL_LABEL] === undefined
        ? null
        : String(first[COL_LABEL]),
  };
  const rows: T[] = [];
  for (const row of result.rows) {
    if (row[COL_HIT] !== true) {
      continue;
    }
    const {
      [COL_ROOT]: _r,
      [COL_VERSION]: _v,
      [COL_LABEL]: _l,
      [COL_HIT]: _h,
      ...rest
    } = row;
    rows.push(rest as T);
  }
  return { resolved, result: { rows, rowCount: rows.length } };
}

/**
 * A statement that starts with `WITH`, cut into its CTE list and its main
 * statement: null when it has no leading WITH. Skips string literals,
 * quoted identifiers and comments; a `)` that closes a CTE body (or a
 * column list) ends the list unless `,` or `AS` follows.
 */
export function splitWith(
  text: string
): { recursive: boolean; ctes: string; main: string } | null {
  let i = skipSpace(text, 0);
  if (!/^with\b/iu.test(text.slice(i, i + 5))) {
    return null;
  }
  i = skipSpace(text, i + 4);
  let recursive = false;
  if (/^recursive\b/iu.test(text.slice(i, i + 10))) {
    recursive = true;
    i = skipSpace(text, i + 9);
  }
  const ctesStart = i;
  let depth = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      i = skipQuoted(text, i, ch);
      continue;
    }
    if (ch === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === "(") {
      depth++;
    }
    if (ch === ")") {
      depth--;
      if (depth === 0) {
        const next = skipSpace(text, i + 1);
        if (text[next] !== "," && !/^as\b/iu.test(text.slice(next, next + 3))) {
          return {
            recursive,
            ctes: text.slice(ctesStart, i + 1),
            main: text.slice(next),
          };
        }
      }
    }
    i++;
  }
  return null;
}

function skipQuoted(text: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === quote) {
      if (text[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return i;
}

function skipSpace(text: string, start: number): number {
  let i = start;
  for (;;) {
    while (i < text.length && /\s/u.test(text[i]!)) {
      i++;
    }
    if (text.startsWith("--", i)) {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    return i;
  }
}

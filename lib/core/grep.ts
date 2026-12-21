import { emptyExcludes, excludeWhereSql } from "./exclude.js";
import type { CompiledExcludes } from "./exclude.js";
import { versionIdSql } from "./filesystem/internals/version-sql.js";
import type { VersionIdParam } from "./filesystem/internals/version-sql.js";
import { GREP_ARE_PREFIX } from "./grep-pattern.js";
import type { CompiledGrepPattern } from "./grep-pattern.js";
import { emptyMounts, mountWhereSql } from "./mounts.js";
import type { CompiledMounts } from "./mounts.js";
import { pathToLtree, ltreeToPath } from "./path-encoding.js";
import type { SqlClient, SqlParam } from "./types.js";

/**
 * Name of the trigram index `setup({ enableTrigramSearch: true })` creates
 * on `fs_blobs (workspace_id, content)`. The grep statement checks for it
 * at run time, so a database set up without it still greps, by scanning.
 */
export const GREP_TRGM_INDEX = "idx_fs_blobs_content_trgm";

/**
 * The most matching blobs the inverted plan takes on when returning lines:
 * past it, grep reads the scope in path order, which a LIMIT ends early
 * (and which, for -l / -c over that many candidates, still beats a
 * lookup per blob). Not a cap on results.
 */
export const GREP_PROBE_LIMIT = 5000;

/**
 * Up to this many entries in scope, the scan branch looks their blobs up
 * by primary key; past it, it reads the workspace's blobs with a hashed
 * membership test, which is cheaper once the scope is most of them.
 */
export const GREP_SCOPE_LOOKUP_LIMIT = 5000;

/** Selected lines (`GrepLineRow`). */
export interface GrepLinesMode {
  kind: "lines";
  /** `-B` / `-A`: context lines before and after each selected line. */
  before: number;
  after: number;
  /** `-o`: each output line's matching parts, with their positions. */
  onlyMatching: boolean;
  /** `-b`: byte offsets of lines (and of matching parts). */
  byteOffsets: boolean;
}

/** Selected lines per file (`GrepCountRow`). */
export interface GrepCountMode {
  kind: "count";
}

/** The files with a selected line, or without one (`withMatch: false`). */
export interface GrepFilesMode {
  kind: "files";
  withMatch: boolean;
}

/** What a grep statement returns. */
export type GrepMode = GrepLinesMode | GrepCountMode | GrepFilesMode;

/** A grep statement's rows, whatever its mode. */
export type GrepRows = GrepLineRow[] | GrepCountRow[] | string[];

export interface GrepQueryOpts {
  /** Internal paths: directories (searched recursively) or files. */
  paths: readonly string[];
  ignoreCase: boolean;
  /** `-v`: select the lines that do not match. */
  invert: boolean;
  /** `-m`: selected lines per file at most; null for no cap. */
  maxPerFile: number | null;
  /** Rows at most (lines mode). */
  limit: number;
  mode: GrepMode;
  /** How to reach the trigram index (see `GrepProbe`). */
  probe: GrepProbe;
  excludes?: CompiledExcludes;
  mounts?: CompiledMounts;
}

/** A matching part of a line (`-o`). `byteOffset` only with `byteOffsets`. */
export interface GrepPartRow {
  text: string;
  byteOffset: number | null;
}

export interface GrepLineRow {
  path: string;
  line: number;
  text: string;
  /** A context line (`-A`/`-B`/`-C`), not a selected one. */
  context: boolean;
  /** Byte offset of the line's start; null without `byteOffsets`. */
  byteOffset: number | null;
  /** The line's matching parts; null without `onlyMatching`. */
  parts: GrepPartRow[] | null;
}

export interface GrepCountRow {
  path: string;
  count: number;
}

/** Collects parameters and hands out their `$n` placeholders. */
class Params {
  readonly values: SqlParam[] = [];
  add(value: SqlParam): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
  get next(): number {
    return this.values.length + 1;
  }
  addAll(values: readonly SqlParam[]): void {
    this.values.push(...values);
  }
}

function escapeLike(text: string): string {
  return text.replaceAll(/[\\%_]/gu, (c) => `\\${c}`);
}

/** The pattern as one ARE, newline-sensitive. */
function areSource(pattern: CompiledGrepPattern): string {
  if (pattern.kind === "regex") {
    return GREP_ARE_PREFIX + pattern.source;
  }
  // A literal: every ASCII punctuation char escaped, which ARE reads as itself.
  return (
    GREP_ARE_PREFIX +
    pattern.text.replaceAll(/[!-/:-@[-`{-~]/gu, (c) => `\\${c}`)
  );
}

/**
 * How the statement finds matching blobs through the trigram index:
 * `"inline"` queries `fs_blobs` itself, and under row-level security skips
 * the index (it cannot serve `LIKE` / `~`, which are not leakproof);
 * `"function"`, for a database that has `fs_grep_probe`, does the same
 * without row-level security and calls the function under it, picked at
 * run time (`row_security_active`) so the statement does not depend on
 * the role; `"none"` skips the index (no index, a pattern it cannot
 * narrow, or `-v`).
 */
export type GrepProbe = "inline" | "function" | "none";

/**
 * Name of the probe function `setup({ enableTrigramSearch: true })`
 * creates: SECURITY DEFINER, so that when its owner bypasses row-level
 * security the trigram index serves the pattern; it applies the
 * workspace filter the policy would.
 */
export const GREP_PROBE_FUNCTION = "fs_grep_probe";

/**
 * The pattern as SQL predicates: on a whole blob (`content`; the pattern
 * runs newline-sensitive, so a whole-content match is a matching line), on
 * one line (`line(expr)`), and for the trigram probe. A literal matched
 * case-sensitively runs as `strpos` (a Boyer-Moore-Horspool search,
 * faster than LIKE over a whole file) and as LIKE in the probe, the form
 * the trigram index serves; anything else as `~` / `~*`.
 */
function predicates(
  pattern: CompiledGrepPattern,
  ignoreCase: boolean,
  params: Params
): {
  content: (expr?: string) => string;
  line: (expr: string) => string;
  probeWhere: () => string;
  probeCall: (limit: string) => string;
  are: () => string;
  flags: () => string;
} {
  // Parameters on first use: one the statement never references fails
  // with "could not determine data type" (42P18).
  const lazy = (value: () => SqlParam, cast: string) => {
    let ref: string | null = null;
    return () => (ref ??= `${params.add(value())}::${cast}`);
  };
  const are = lazy(() => areSource(pattern), "text");
  const flags = lazy(() => (ignoreCase ? "i" : ""), "text");
  if (pattern.kind === "literal" && !ignoreCase) {
    const text = lazy(() => pattern.text, "text");
    const like = lazy(() => `%${escapeLike(pattern.text)}%`, "text");
    return {
      content: (expr = "b.content") => `strpos(${expr}, ${text()}) > 0`,
      line: (expr) => `strpos(${expr}, ${text()}) > 0`,
      // A sub-select, so the planner does not estimate the pattern:
      // ANALYZE skips values over 1 kB, and statistics drawn from small
      // files only make a seq scan look cheap.
      probeWhere: () => `b.content LIKE (SELECT ${like()})`,
      probeCall: (limit) =>
        `${GREP_PROBE_FUNCTION}('like', ${like()}, ${limit})`,
      are,
      flags,
    };
  }
  const op = ignoreCase ? "~*" : "~";
  return {
    content: (expr = "b.content") => `${expr} ${op} ${are()}`,
    line: (expr) => `${expr} ${op} ${are()}`,
    probeWhere: () => `b.content ${op} (SELECT ${are()})`,
    probeCall: (limit) =>
      `${GREP_PROBE_FUNCTION}('${ignoreCase ? "iregex" : "regex"}', ${are()}, ${limit})`,
    are,
    flags,
  };
}

/**
 * The visible files under any of the scopes at version V: the nearest
 * entry per path along V's ancestor chain, excludes and mounts applied.
 */
function visibleFilesSql(
  scopes: string,
  excludes: CompiledExcludes | undefined,
  mounts: CompiledMounts | undefined,
  params: Params
): string {
  const exc = excludeWhereSql(
    excludes ?? emptyExcludes(),
    "e.path",
    params.next
  );
  params.addAll(exc.params);
  const mnt = mountWhereSql(mounts ?? emptyMounts(), "e.path", params.next);
  params.addAll(mnt.params);
  return `SELECT path, blob_hash FROM (
       SELECT DISTINCT ON (e.path) e.path, e.blob_hash, e.node_type
       FROM fs_entries e
       JOIN version_ancestors a
         ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
       WHERE e.workspace_id = $1
         AND a.descendant_id = ${versionIdSql(2)}
         AND e.path <@ ANY (${scopes})
         AND ${exc.sql}
         AND ${mnt.sql}
       ORDER BY e.path, a.depth
     ) v
     WHERE node_type = 'file'`;
}

/**
 * One grep statement over the files visible at version V under the
 * scopes. Rows come in path order (then line order).
 *
 * The trigram probe. With the index, a pattern it can narrow and no -v
 * (`opts.probe`), `probe` takes up to `GREP_PROBE_LIMIT + 1` matching
 * blobs of the workspace. When that is all of them ("inverted"), only
 * those blobs can hold a matching line: modes that output matching files
 * start from the entries pointing at them (`idx_fs_entries_blob_hash`),
 * at a cost that follows the matches rather than the scope. Otherwise:
 *
 * - lines: each visible file in scope, in path order, is read and tested;
 *   path order lets the LIMIT stop early. Serial: a parallel plan returns
 *   rows unordered and would read the whole scope before the LIMIT.
 * - counts and file lists: the blobs in scope are tested in one aggregate
 *   over `fs_blobs` joined to `string_to_table` (a function scan, not a
 *   LATERAL subquery, whose correlated parameter would keep the work in
 *   the leader), which the planner can run in parallel workers. The
 *   caller sets up the transaction that lets it (`grepParallelSettings`).
 *
 * One-time filters on `grep_mode` pick the branch; they run in the
 * leader, so the CTEs they read never sit under a Gather. Membership
 * tests not meant to drive a plan are `IN (...) IS TRUE` filters: the
 * planner estimates these CTEs at about one row whatever their size, and
 * as joins they pick nested loops over large sets.
 *
 * Lines: `string_to_table` yields a last, empty piece after a final
 * newline, which is not a line. It is dropped where it could show:
 * where an empty line is selected (`emptySelected`, a constant), or as a
 * context line; counts subtract it instead.
 */
export function grepQuery(
  client: SqlClient,
  workspaceId: string,
  versionId: VersionIdParam,
  pattern: CompiledGrepPattern,
  opts: GrepQueryOpts & { mode: GrepLinesMode }
): Promise<GrepLineRow[]>;
export function grepQuery(
  client: SqlClient,
  workspaceId: string,
  versionId: VersionIdParam,
  pattern: CompiledGrepPattern,
  opts: GrepQueryOpts & { mode: GrepCountMode }
): Promise<GrepCountRow[]>;
export function grepQuery(
  client: SqlClient,
  workspaceId: string,
  versionId: VersionIdParam,
  pattern: CompiledGrepPattern,
  opts: GrepQueryOpts & { mode: GrepFilesMode }
): Promise<string[]>;
export function grepQuery(
  client: SqlClient,
  workspaceId: string,
  versionId: VersionIdParam,
  pattern: CompiledGrepPattern,
  opts: GrepQueryOpts
): Promise<GrepRows>;
export async function grepQuery(
  client: SqlClient,
  workspaceId: string,
  versionId: VersionIdParam,
  pattern: CompiledGrepPattern,
  opts: GrepQueryOpts
): Promise<GrepRows> {
  const params = new Params();
  // $1 workspace, $2 version (named through versionIdSql(2)).
  params.add(workspaceId);
  params.add(versionId);
  const scopes = `${params.add(opts.paths.map((p) => pathToLtree(p, workspaceId)))}::text[]::ltree[]`;
  const pred = predicates(pattern, opts.ignoreCase, params);
  const probe: GrepProbe =
    opts.invert || !pattern.indexable ? "none" : opts.probe;
  const { mode } = opts;

  let invertRef: string | null = null;
  const invert = () => (invertRef ??= `${params.add(opts.invert)}::boolean`);
  /** A line (an expression) is selected: it matches, or with -v it does not. */
  const selectedOn = (expr: string) => `((${pred.line(expr)}) <> ${invert()})`;
  /** Whether an empty line is selected: a constant of the statement. */
  const emptySelected = () => selectedOn("''::text");
  let capRef: string | null = null;
  const cap = () =>
    (capRef ??= `${params.add(opts.maxPerFile ?? 2_147_483_647)}::int`);

  const files = visibleFilesSql(scopes, opts.excludes, opts.mounts, params);

  // -- The probe CTEs, or constants without a probe.
  const ctes: string[] = [];
  let inverted = "false";
  let invFiles =
    "SELECT NULL::ltree AS path, NULL::bytea AS blob_hash WHERE false";
  if (probe !== "none") {
    const limit = `${params.add(GREP_PROBE_LIMIT)}::int`;
    const exc = excludeWhereSql(
      opts.excludes ?? emptyExcludes(),
      "e.path",
      params.next
    );
    params.addAll(exc.params);
    const mnt = mountWhereSql(
      opts.mounts ?? emptyMounts(),
      "e.path",
      params.next
    );
    params.addAll(mnt.params);
    /**
     * The in-scope paths with an entry pointing at a matching blob, sorted
     * (the CTE keeps the order, so a LIMIT on the output ends early). Read
     * one of two ways, picked at run time as `grep_mode` is: when the scope
     * has fewer entries than a quarter of the matching blobs (`inv_scope`
     * reads up to that many), from those entries with a hashed membership
     * test on probe; otherwise with a lookup per matching blob
     * (idx_fs_entries_blob_hash). Neither is a join a low estimate can turn
     * into rescans: the lookups are fenced by OFFSET 0, and probe is hashed
     * once. The lookup tests the scope outside the fence: inside, a low
     * estimate of `path <@` picks the GiST index and reads the whole scope
     * per blob.
     */
    const invPathsCtes = (): string[] => [
      `inv_scope AS MATERIALIZED (
       SELECT e.path, e.blob_hash
       FROM fs_entries e
       WHERE e.workspace_id = $1
         AND e.path <@ ANY (${scopes})
         AND ${exc.sql}
         AND ${mnt.sql}
       LIMIT (SELECT n FROM probe_size) / 4
     )`,
      `inv_paths AS MATERIALIZED (
       (SELECT DISTINCT e.path
        FROM probe p
        CROSS JOIN LATERAL (
          SELECT e.path
          FROM fs_entries e
          WHERE e.workspace_id = $1 AND e.blob_hash = p.hash
          OFFSET 0
        ) e
        WHERE (SELECT count(*) FROM inv_scope) >= (SELECT n FROM probe_size) / 4
          AND e.path <@ ANY (${scopes})
          AND ${exc.sql}
          AND ${mnt.sql}
        ORDER BY e.path)
       UNION ALL
       (SELECT DISTINCT s.path
        FROM inv_scope s
        WHERE (SELECT count(*) FROM inv_scope) < (SELECT n FROM probe_size) / 4
          AND (s.blob_hash IN (SELECT hash FROM probe)) IS TRUE
        ORDER BY s.path)
       ORDER BY path
     )`,
    ];
    // With the function, one-time filters on row_security_active pick
    // the function (under row-level security) or the inline scan; the
    // branch not taken is never run.
    const withFunction = probe === "function";
    ctes.push(
      `matching_blobs AS MATERIALIZED (
       -- Planned without the LIMIT below: under a LIMIT the planner
       -- expects a seq scan to find the rows early and skips the index.
       -- A CTE is read on demand, so the probe still stops the scan.
       SELECT b.hash FROM fs_blobs b
       WHERE ${withFunction ? "NOT row_security_active('fs_blobs') AND " : ""}b.workspace_id = $1 AND ${pred.probeWhere()}
     ),
     probe AS MATERIALIZED (${
       withFunction
         ? `
       (SELECT h AS hash FROM ${pred.probeCall(`${limit} + 1`)} AS h
        WHERE row_security_active('fs_blobs'))
       UNION ALL
       (SELECT hash FROM matching_blobs LIMIT ${limit} + 1)`
         : `
       SELECT hash FROM matching_blobs LIMIT ${limit} + 1`
     }
     ),
     probe_size AS MATERIALIZED (SELECT count(*) AS n FROM probe)`,
      `grep_mode AS MATERIALIZED (
       SELECT CASE
         WHEN EXISTS (
                SELECT 1 FROM pg_index
                WHERE indexrelid = to_regclass('${GREP_TRGM_INDEX}')
                  AND indisvalid
              )${
                withFunction
                  ? ""
                  : `
              -- Under row-level security the index cannot serve the
              -- pattern: the probe would read every blob of the workspace.
              AND NOT row_security_active('fs_blobs')`
              }
         THEN (SELECT n FROM probe_size) <= ${limit}
         ELSE false
       END AS inverted
     )`,
      ...invPathsCtes()
    );
    inverted = "(SELECT inverted FROM grep_mode)";
    // The visible entry at V of each in-scope path that has an entry
    // pointing at a matching blob, when it is that blob.
    invFiles = `SELECT p.path, v.blob_hash
       FROM inv_paths p
       CROSS JOIN LATERAL (
         SELECT e.blob_hash, e.node_type
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
         WHERE e.workspace_id = $1
           AND a.descendant_id = ${versionIdSql(2)}
           AND e.path = p.path
         ORDER BY a.depth
         LIMIT 1
       ) v
       WHERE v.node_type = 'file'
         AND (v.blob_hash IN (SELECT hash FROM probe)) IS TRUE`;
  }
  const withCtes = (extra: string[] = []) => {
    const all = [...ctes, ...extra];
    return all.length > 0 ? `WITH ${all.join(",\n     ")}\n` : "";
  };
  /**
   * The whole content as lines: without the empty piece after a final
   * newline, which is not a line, when an empty line would match (`^$`
   * must not match "a\n"). Otherwise the content as is, not copied.
   */
  const wholeContent = () =>
    `CASE WHEN ${pred.line("''::text")} AND right(b.content, 1) = E'\\n'
          THEN left(b.content, -1) ELSE b.content END`;
  /**
   * In the scan branch: a blob may hold a selected line, without -v. A
   * CASE, so the planner runs it after `workspace_id = $1` (as a bare
   * operator it may test every tenant's blobs before the workspace).
   */
  const blobMayMatch = () =>
    opts.invert
      ? "true"
      : `CASE WHEN octet_length(b.content) > 0 THEN ${pred.content(wholeContent())} ELSE false END`;
  /**
   * The blobs of the entries in scope, any version: a superset to scan.
   * `scanBlobs` reads them one of two ways, picked at run time like
   * `grep_mode` (`scope_size` counts at most `GREP_SCOPE_LOOKUP_LIMIT + 1`
   * entries): a small scope as `b.hash = ANY (ARRAY(...))`, an index
   * condition on the primary key, so cost follows the scope; a large one as
   * a hashed membership filter (`IN ... IS TRUE`) over the workspace's
   * blobs, the cheaper way to read most of them. Neither is a join: as a
   * semi-join, a low estimate of the workspace's entries runs a nested loop
   * that rescans them per blob.
   */
  const scopeEntries = `SELECT e.blob_hash FROM fs_entries e
               WHERE e.workspace_id = $1 AND e.path <@ ANY (${scopes})
                 AND e.blob_hash IS NOT NULL`;
  const scopeSizeCte = () => {
    const limit = `${params.add(GREP_SCOPE_LOOKUP_LIMIT)}::int`;
    return `scope_size AS MATERIALIZED (
       SELECT count(*) <= ${limit} AS small
       FROM (${scopeEntries} LIMIT ${limit} + 1) s
     )`;
  };
  /**
   * `select(where)` over the blobs in scope, `where` added first to its
   * filter (a one-time filter that turns the branch off before the scope
   * is read).
   */
  const scanBlobs = (select: (where: string) => string, where = "true") =>
    `${select(`${where} AND (SELECT small FROM scope_size)
             AND b.hash = ANY (ARRAY(${scopeEntries}))`)}
         UNION ALL
         ${select(`${where} AND NOT (SELECT small FROM scope_size)
             AND (b.hash IN (${scopeEntries})) IS TRUE`)}`;

  if (mode.kind === "count" || mode.kind === "files") {
    const result =
      mode.kind === "files" && !opts.invert
        ? await client.query<{ path: string; v: boolean | string }>(
            filesWithMatchSql(),
            params.values
          )
        : await client.query<{ path: string; v: boolean | string | number }>(
            perBlobSql(),
            params.values
          );
    if (mode.kind === "count") {
      return result.rows.map((r) => ({
        path: ltreeToPath(r.path),
        count: Number(r.v),
      }));
    }
    const want = mode.withMatch;
    return result.rows
      .filter((r) => (r.v === true || r.v === "t") === want)
      .map((r) => ltreeToPath(r.path));
  }

  /**
   * -l / -L without -v: a file has a selected line when its content
   * matches (no line split). Every text file in scope, with `v`.
   */
  function filesWithMatchSql(): string {
    // With -l, only matching files are needed: the inverted branch
    // starts from the matches. With -L every text file is listed.
    const withMatch = mode.kind === "files" && mode.withMatch;
    const scanMatches = (where?: string) =>
      scanBlobs(
        (w) => `SELECT b.hash FROM fs_blobs b
           WHERE b.workspace_id = $1
             AND ${w}
             AND ${blobMayMatch()}`,
        where
      );
    // The matching blobs are computed once (MATERIALIZED) and tested by
    // membership: the planner estimates the visible files at about one
    // row, and as a join it would rescan the matches once per file.
    if (withMatch) {
      return `${withCtes([scopeSizeCte(), `scan_matches AS MATERIALIZED (${scanMatches()})`])}SELECT path::text AS path, ${cap()} > 0 AS v FROM (
         SELECT f.path FROM (${invFiles}) f WHERE ${inverted}
         UNION ALL
         SELECT v.path FROM (${files}) v
         WHERE NOT ${inverted}
           AND (v.blob_hash IN (SELECT hash FROM scan_matches)) IS TRUE
       ) r
       ORDER BY path`;
    }
    const matches =
      probe === "none"
        ? scanMatches()
        : `SELECT hash FROM probe WHERE ${inverted}
         UNION ALL
         ${scanMatches(`NOT ${inverted}`)}`;
    return `${withCtes([scopeSizeCte(), `matches AS MATERIALIZED (${matches})`])}SELECT v.path::text AS path,
              ${cap()} > 0 AND (v.blob_hash IN (SELECT hash FROM matches)) IS TRUE AS v
       FROM (SELECT * FROM (${files}) f ORDER BY f.path OFFSET 0) v
       WHERE ${textFile("v.blob_hash")}
       ORDER BY v.path`;
  }

  /**
   * -c, and -l / -L with -v: selected lines per blob, every text file in
   * scope listed with its count (capped by -m) or whether it has one.
   */
  function perBlobSql(): string {
    // Counts capped at one without -v: whether the content matches.
    const contentOnly = !opts.invert && opts.maxPerFile === 1;
    // Otherwise, the phantom flag (the empty piece after a final newline,
    // counted as a selected line) is computed per blob in the function
    // scan, so it runs in the workers; at the aggregate it would run in the
    // leader's Finalize.
    const agg = (where: string) =>
      contentOnly
        ? `SELECT b.hash, 1::bigint AS c FROM fs_blobs b
           WHERE b.workspace_id = $1 AND ${where} AND ${blobMayMatch()}`
        : `SELECT b.hash,
                  count(*) - CASE WHEN bool_or(t.nl) THEN 1 ELSE 0 END AS c
           FROM fs_blobs b,
                unnest(ARRAY[CASE WHEN ${emptySelected()}
                                  THEN right(b.content, 1) = E'\\n'
                                  ELSE false END]) AS t(nl),
                string_to_table(b.content, E'\\n') AS l(line)
           WHERE b.workspace_id = $1 AND ${where}
             AND ${blobMayMatch()}
             AND ${selectedOn("l.line")}
           GROUP BY b.workspace_id, b.hash`;
    const counts =
      probe === "none"
        ? scanBlobs(agg)
        : `${agg(`(b.hash IN (SELECT hash FROM probe)) IS TRUE AND ${inverted}`)}
         UNION ALL
         ${scanBlobs(agg, `NOT ${inverted}`)}`;
    // Computed once (MATERIALIZED): the visible files are estimated at
    // about one row, and the aggregate would otherwise be the inner side
    // of a nested loop, re-run per file.
    // FULL JOIN: a nested loop cannot run one, so counts is hashed or
    // merged whatever the estimates (a LEFT JOIN with both sides estimated
    // at one row rescans counts per file). A row of counts alone has no
    // file and fails textFile (an EXISTS, not strict, so the planner keeps
    // the join FULL).
    const count = `least(coalesce(m.c, 0), ${cap()})`;
    const value = mode.kind === "count" ? count : `${count} > 0`;
    return `${withCtes([scopeSizeCte(), `counts AS MATERIALIZED (${counts})`])}SELECT v.path::text AS path, ${value} AS v
       FROM (${files}) v
       FULL JOIN counts m ON m.hash = v.blob_hash
       WHERE ${textFile("v.blob_hash")}
       ORDER BY v.path`;
  }

  /**
   * The blob is text: binary files are skipped, as GNU grep's -I. OFFSET 0
   * keeps the EXISTS a lookup per file on the primary key: as a semi-join,
   * a low estimate of the workspace's blobs scans them all per file.
   */
  function textFile(hash: string): string {
    return `EXISTS (SELECT 1 FROM fs_blobs t
              WHERE t.workspace_id = $1 AND t.hash = ${hash}
                AND t.content IS NOT NULL
              OFFSET 0)`;
  }

  // -- Lines mode.
  const limit = params.add(opts.limit);
  const plain = mode.before === 0 && mode.after === 0 && !mode.byteOffsets;
  const before = plain ? "" : params.add(mode.before);
  const after = plain ? "" : params.add(mode.after);
  /** The phantom piece after a final newline, dropped where it could show. */
  const dropPhantom = plain ? emptySelected() : "true";

  const offsetCol = mode.byteOffsets
    ? `sum(octet_length(l.line) + 1) OVER (ORDER BY l.n) - octet_length(l.line) - 1`
    : `NULL::bigint`;

  const partsCol = mode.onlyMatching
    ? `(SELECT coalesce(json_agg(json_build_array(m.s, m.p) ORDER BY m.k), '[]')::text
        FROM generate_series(1, regexp_count(x.line, ${pred.are()}, 1, ${pred.flags()})) AS k(k)
        CROSS JOIN LATERAL (
          SELECT k.k,
                 regexp_substr(x.line, ${pred.are()}, 1, k.k, ${pred.flags()}) AS s,
                 regexp_instr(x.line, ${pred.are()}, 1, k.k, 0, ${pred.flags()}) AS p
        ) m
        WHERE m.s <> '')`
    : `NULL::text`;

  const lines = `(
         SELECT l.n, l.line
         FROM string_to_table(b.content, E'\\n') WITH ORDINALITY AS l(line, n)
         WHERE l.n <> p.phantom
       )`;

  // Per file: the output lines. Plain: the selected lines, first `cap`.
  // Otherwise every line with `sel` (selected and within the cap), then
  // the lines within `before` / `after` of a selected one.
  const perFile = plain
    ? `CROSS JOIN LATERAL (
       SELECT x.n, x.line, false AS ctx, NULL::bigint AS off, ${partsCol} AS parts
       FROM (
         SELECT l.n, l.line FROM ${lines} l
         WHERE ${selectedOn("l.line")}
         LIMIT ${cap()}
       ) x
     ) o`
    : `CROSS JOIN LATERAL (
       SELECT x.n, x.line, NOT x.sel AS ctx, x.off, ${partsCol} AS parts
       FROM (
         SELECT y.*,
                max(CASE WHEN y.sel THEN y.n END) OVER (
                  ORDER BY y.n ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS prev_sel,
                min(CASE WHEN y.sel THEN y.n END) OVER (
                  ORDER BY y.n ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING
                ) AS next_sel
         FROM (
           SELECT z.n, z.line, z.off,
                  z.raw AND count(*) FILTER (WHERE z.raw) OVER (
                    ORDER BY z.n ROWS UNBOUNDED PRECEDING
                  ) <= ${cap()} AS sel
           FROM (
             SELECT l.n, l.line, ${selectedOn("l.line")} AS raw, ${offsetCol} AS off
             FROM ${lines} l
           ) z
         ) y
       ) x
       WHERE x.sel
          OR x.n - x.prev_sel <= ${after}::int
          OR x.next_sel - x.n <= ${before}::int
     ) o`;

  /** False for a blob known to hold no match without reading it (no -v). */
  let mayMatch = "true";
  if (!opts.invert) {
    mayMatch =
      probe === "none"
        ? pred.content()
        : `CASE WHEN ${inverted}
              THEN (f.blob_hash IN (SELECT hash FROM probe)) IS TRUE
              ELSE ${pred.content()} END`;
  }

  const select = (
    fileSource: string
  ) => `SELECT f.path::text AS path, o.n, o.line, o.ctx, o.off, o.parts
       FROM (${fileSource}) f
       CROSS JOIN LATERAL (
         -- OFFSET 0: a lookup per file in path order, never flattened
         -- into a join that a low estimate drives from the blobs.
         SELECT b.content FROM fs_blobs b
         WHERE b.workspace_id = $1 AND b.hash = f.blob_hash
           AND b.content IS NOT NULL
           AND ${mayMatch}
         OFFSET 0
       ) b
       CROSS JOIN LATERAL (
         -- The number of the phantom piece, or 0: one pass, once per file.
         SELECT CASE WHEN ${dropPhantom} AND right(b.content, 1) = E'\\n'
                     THEN octet_length(b.content)
                          - octet_length(replace(b.content, E'\\n', '')) + 1
                     ELSE 0 END AS phantom
       ) p
       ${perFile}`;

  const branches: string[] = [];
  if (probe !== "none") {
    branches.push(`(${select(`${invFiles} ORDER BY path`)}
        WHERE ${inverted}
        ORDER BY f.path, o.n
        LIMIT ${limit}::int)`);
  }
  branches.push(`(${select("SELECT path, blob_hash FROM scope_files ORDER BY path")}
        WHERE NOT ${inverted}
        ORDER BY f.path, o.n
        LIMIT ${limit}::int)`);
  const sql = `${withCtes([
    `scope_files AS MATERIALIZED (
       ${files}
     )`,
  ])}
     SELECT path, n, line, ctx, off, parts FROM (
       ${branches.join("\n       UNION ALL\n       ")}
     ) r`;

  const result = await client.query<{
    path: string;
    n: string | number;
    line: string;
    ctx: boolean | string;
    off: string | number | null;
    parts: string | null;
  }>(sql, params.values);

  return result.rows.map((r) => {
    const byteOffset = r.off === null ? null : Number(r.off);
    let parts: GrepPartRow[] | null = null;
    if (r.parts !== null) {
      parts = (JSON.parse(r.parts) as [string, number][]).map(
        ([text, pos]) => ({
          text,
          byteOffset:
            byteOffset === null
              ? null
              : byteOffset +
                Buffer.byteLength(
                  r.line.slice(0, codeUnitIndex(r.line, pos - 1))
                ),
        })
      );
    }
    return {
      path: ltreeToPath(r.path),
      line: Number(r.n),
      text: r.line,
      context: r.ctx === true || r.ctx === "t",
      byteOffset,
      parts,
    };
  });
}

/**
 * Settings for the transaction of a count or file-list grep, which the
 * planner may run in parallel workers: the per-blob work is CPU bound and
 * the planner does not see it (it costs LIKE and regex matching as
 * ordinary operators, and sizes workers from the heap, not the TOAST
 * table that holds the content).
 */
export const GREP_PARALLEL_SETTINGS: readonly (readonly [string, string])[] = [
  ["max_parallel_workers_per_gather", "4"],
  ["parallel_setup_cost", "10"],
];

/** UTF-16 index of the `chars`-th code point of `s` (Postgres counts characters). */
function codeUnitIndex(s: string, chars: number): number {
  let i = 0;
  for (let c = 0; c < chars && i < s.length; c++) {
    i += s.codePointAt(i)! > 0xff_ff ? 2 : 1;
  }
  return i;
}

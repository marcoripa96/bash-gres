import { excludeWhereSql } from "../../exclude.js";
import type { CompiledExcludes } from "../../exclude.js";
import { mountWhereSql } from "../../mounts.js";
import type { CompiledMounts } from "../../mounts.js";
import { pathToLtree } from "../../path-encoding.js";
import type { SqlClient, SqlParam } from "../../types.js";
import type { EntryRow, FileReadRow } from "./rows.js";
import { versionIdSql } from "./version-sql.js";
import type { VersionIdParam } from "./version-sql.js";
import { STAT_READ_TAG } from "./write-clock.js";

/** Printable ASCII: the characters of the targets the statement resolves. */
const PRINTABLE_ASCII = String.fromCodePoint(
  ...Array.from({ length: 95 }, (_, i) => 32 + i)
);

/**
 * `encodeLabel` over the segments of a `/`-separated path of printable
 * ASCII (SQL text `expr`), labels joined by `.`: `_` first (the escape
 * itself), then every other character outside [A-Za-z0-9-] and `/`, then
 * `/` to `.`. Characters go in as `chr(n)`: no quoting to get wrong.
 */
function encodeSql(expr: string): string {
  let out = `replace(${expr}, chr(95), '_x5F_')`;
  for (let c = 32; c < 127; c++) {
    if (!/[A-Za-z0-9\-/_]/u.test(String.fromCodePoint(c))) {
      out = `replace(${out}, chr(${c}), '_x${c.toString(16).toUpperCase()}_')`;
    }
  }
  return `replace(${out}, '/', '.')`;
}

/** One visible entry of a chain: an entry row, with its blob for a file. */
export type ChainRow = EntryRow & FileReadRow;

/**
 * The visible entries a chain lookup read, by ltree path: null where the
 * path has no entry. A path absent from the map was not looked up.
 */
export type ChainHops = ReadonlyMap<string, ChainRow | null>;

export interface SymlinkChainOptions {
  workspaceId: string;
  versionId: VersionIdParam;
  /** Internal path to start from. */
  path: string;
  /** Internal root directory: where absolute link targets start. */
  rootDir: string;
  /** Links followed at most (the hops after the first lookup). */
  maxHops: number;
  excludes: CompiledExcludes;
  mounts: CompiledMounts;
  /** Ship the blob of a file the chain ends at (`blob_content`, `blob_binary_data`). */
  content: boolean;
}

/**
 * The visible entry at `path`, and, while it is a symlink, the entry its
 * target names, up to `maxHops` links, in one statement (a recursive CTE,
 * one primary-key lookup per hop). The caller still walks the links itself,
 * with its own checks and errors in their order, and reads each next entry
 * from `hops` when the statement got there (`ChainHops`); anything else it
 * looks up as before. So the SQL resolution of a target need not handle
 * every case: it gives up (no next hop) on a `..` after a name, an encoded
 * name over 255 characters, or a target the handle cannot see (outside
 * `rootDir` or the mounts, or excluded), which the caller refuses without a
 * lookup. A target it does resolve is checked against the caller's own
 * resolution: hops are keyed by the ltree the statement computed, and the
 * caller looks up the one it computes.
 */
export async function fetchSymlinkChain(
  tx: SqlClient,
  o: SymlinkChainOptions
): Promise<{ first: ChainRow | null; hops: ChainHops }> {
  const root = pathToLtree(o.rootDir, o.workspaceId);
  // $1 workspace, $2 path, $3 version (named through versionIdSql(3)),
  // $4 root, $5 hop limit.
  const params: SqlParam[] = [
    o.workspaceId,
    pathToLtree(o.path, o.workspaceId),
    o.versionId,
    root,
    o.maxHops,
  ];
  const exc = excludeWhereSql(o.excludes, "n.next", params.length + 1);
  params.push(...exc.params);
  const mnt = mountWhereSql(o.mounts, "n.next", params.length + 1);
  params.push(...mnt.params);
  // A target outside the root (or the mounts) is refused by the caller.
  const boundary =
    o.mounts.empty && o.rootDir !== "/" ? "n.next <@ $4::ltree" : "TRUE";
  /**
   * The visible entry at `at`: the nearest along the version's ancestors.
   * The path lookup is fenced (OFFSET 0), then one closure probe per
   * version that wrote the path.
   */
  const lookup = (at: string) => `SELECT e.workspace_id, e.version_id,
           e.blob_hash, e.node_type, e.symlink_target, e.mode, e.size_bytes,
           e.mtime, e.created_at
    FROM (
      SELECT * FROM fs_entries
      WHERE workspace_id = $1 AND path = ${at}
      OFFSET 0
    ) e
    JOIN version_ancestors a
      ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
    WHERE a.descendant_id = ${versionIdSql(3)}
    ORDER BY a.depth
    LIMIT 1`;
  params.push(PRINTABLE_ASCII);
  const printable = `$${params.length}::text`;
  /**
   * The ltree a link at `c.path` names, as `resolveLinkTargetPath` +
   * `pathToLtree` compute it, or NULL where this form gives up: empty and
   * `.` segments drop; leading `..` pop the base (the link's parent, or the
   * root for an absolute target), never its workspace label; names are
   * encoded as `encodeLabel` does, for printable ASCII targets only. Each
   * step is fenced (OFFSET 0): pulled up, the expressions would be copied
   * into every reference and the statement would take far longer to plan.
   */
  const next = `SELECT CASE
             WHEN translate(c.symlink_target, ${printable}, '') = ''
              AND r.rest !~ '(^|/)\\.\\.(/|$)'
              AND r.enc !~ '[^.]{255}[^.]'
             THEN CASE WHEN r.enc = '' THEN r.base
                       ELSE r.base || text2ltree(r.enc) END
           END AS next
    FROM (
      SELECT btrim(regexp_replace('/' || c.symlink_target || '/',
                                  '/(\\./|/)*', '/', 'g'), '/') AS s
      OFFSET 0
    ) n
    CROSS JOIN LATERAL (
      SELECT substring(n.s FROM '^(?:\\.\\.(?:/|$))*') AS lead
      OFFSET 0
    ) l
    CROSS JOIN LATERAL (
      SELECT subpath(b.b, 0,
               greatest(1, nlevel(b.b) - (length(l.lead) + 1) / 3)) AS base,
             b.rest,
             ${encodeSql("b.rest")} AS enc
      FROM (
        SELECT CASE WHEN left(c.symlink_target, 1) = '/' THEN $4::ltree
                    ELSE subpath(c.path, 0, greatest(1, nlevel(c.path) - 1))
               END AS b,
               substr(n.s, length(l.lead) + 1) AS rest
        OFFSET 0
      ) b
      OFFSET 0
    ) r`;
  const r = await tx.query<ChainRow & { hop: number }>(
    `${STAT_READ_TAG}
     WITH RECURSIVE chain AS (
       SELECT 0 AS hop, $2::ltree AS path, h.*
       FROM (SELECT 1) one
       LEFT JOIN LATERAL (${lookup("$2::ltree")}) h ON true
       UNION ALL
       SELECT c.hop + 1, n.next, h.*
       FROM chain c
       CROSS JOIN LATERAL (${next}) n
       LEFT JOIN LATERAL (${lookup("n.next")}) h ON true
       WHERE c.node_type = 'symlink' AND c.symlink_target <> ''
         AND c.hop < $5::int
         AND n.next IS NOT NULL
         AND ${boundary}
         AND ${exc.sql}
         AND ${mnt.sql}
     )
     SELECT c.hop, c.path::text AS path, c.workspace_id, c.version_id,
            c.blob_hash, c.node_type, c.symlink_target, c.mode, c.size_bytes,
            c.mtime, c.created_at,
            b.content AS blob_content, b.binary_data AS blob_binary_data
     FROM chain c
     -- OFFSET 0: a primary-key lookup, for the file the chain ends at.
     LEFT JOIN LATERAL (
       SELECT b.content, b.binary_data
       FROM fs_blobs b
       WHERE ${o.content ? "c.node_type = 'file'" : "false"}
         AND b.workspace_id = $1 AND b.hash = c.blob_hash
       OFFSET 0
     ) b ON true
     ORDER BY c.hop`,
    params
  );
  const hops = new Map<string, ChainRow | null>();
  let first: ChainRow | null = null;
  for (const { hop, ...row } of r.rows) {
    const found = row.node_type === null ? null : row;
    if (Number(hop) === 0) {
      first = found;
    }
    hops.set(row.path, found);
  }
  return { first, hops };
}

import { excludeWhereSql } from "../../exclude.js";
import type { CompiledExcludes } from "../../exclude.js";
import { mountWhereSql } from "../../mounts.js";
import type { CompiledMounts } from "../../mounts.js";
import { pathToLtree } from "../../path-encoding.js";
import type { SqlClient, SqlParam } from "../../types.js";
import type { EntryRow, FileReadRow } from "./rows.js";
import { versionIdSql } from "./version-sql.js";
import type { VersionIdParam } from "./version-sql.js";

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
  const params: SqlParam[] = [
    o.workspaceId, // $1
    pathToLtree(o.path, o.workspaceId), // $2
    o.versionId, // $3, named through versionIdSql(3)
    root, // $4
    o.maxHops, // $5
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
  /**
   * The ltree a link at `c.path` names, as `resolveLinkTargetPath` +
   * `pathToLtree` compute it, or NULL where this form gives up. Empty and
   * `.` segments drop; leading `..` pop the base (the link's parent, or the
   * root for an absolute target), never its workspace label; each name is
   * encoded as `encodeLabel` does (code points outside [A-Za-z0-9-] as
   * `_xHEX_`).
   */
  const next = `SELECT CASE WHEN l.ok THEN
             CASE WHEN l.labels IS NULL THEN k.base
                  ELSE k.base || text2ltree(l.labels) END
           END AS next
    FROM (
      SELECT array_remove(array_remove(
               string_to_array(c.symlink_target, '/'), ''), '.') AS segs
    ) s
    CROSS JOIN LATERAL (
      SELECT COALESCE(
               (SELECT min(u.o) - 1 FROM unnest(s.segs) WITH ORDINALITY u(x, o)
                WHERE u.x <> '..'),
               cardinality(s.segs))::int AS up
    ) u
    CROSS JOIN LATERAL (
      SELECT subpath(b.b, 0, greatest(1, nlevel(b.b) - u.up)) AS base
      FROM (
        SELECT CASE WHEN left(c.symlink_target, 1) = '/' THEN $4::ltree
                    ELSE subpath(c.path, 0, greatest(1, nlevel(c.path) - 1))
               END AS b
      ) b
    ) k
    CROSS JOIN LATERAL (
      SELECT bool_and(t.x <> '..' AND length(enc.label) <= 255)
               IS NOT FALSE AS ok,
             string_agg(enc.label, '.' ORDER BY t.o) AS labels
      FROM unnest(s.segs[u.up + 1:]) WITH ORDINALITY t(x, o)
      CROSS JOIN LATERAL (
        SELECT string_agg(
                 CASE WHEN ascii(r.ch) BETWEEN 48 AND 57
                        OR ascii(r.ch) BETWEEN 65 AND 90
                        OR ascii(r.ch) BETWEEN 97 AND 122
                        OR ascii(r.ch) = 45
                      THEN r.ch
                      ELSE '_x' || lpad(upper(to_hex(ascii(r.ch))), 2, '0') || '_'
                 END, '' ORDER BY r.i) AS label
        FROM regexp_split_to_table(t.x, '') WITH ORDINALITY r(ch, i)
      ) enc
    ) l`;
  const r = await tx.query<ChainRow & { hop: number }>(
    `WITH RECURSIVE chain AS (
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

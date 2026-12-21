import { pathToLtree } from "../../path-encoding.js";
import { FsError } from "../../types.js";
import type { SqlClient } from "../../types.js";
import type { FileReadRow } from "./rows.js";
import { versionIdSql } from "./version-sql.js";
import type { VersionIdParam } from "./version-sql.js";
import { STAT_READ_TAG } from "./write-clock.js";

/** A `FileReadRow` from `fetchReadRows`: content only where `shipped`. */
export type BatchReadRow = FileReadRow & { shipped: boolean };

/** How much content one `fetchReadRows` statement carries. */
export interface ReadBudget {
  /** Files larger than this never ship content: they fail before it is read. */
  maxShipSize: number | undefined;
  /** Content bytes per statement; the first shippable file always ships. */
  maxBytes: number;
}

/** No byte bound: every shippable file ships. */
export const UNBOUNDED = Number.MAX_SAFE_INTEGER;

/**
 * The visible entry of each internal path, keyed by that path, with blob
 * content for the files that fit `budget` in path order (`shipped`). Same
 * shape as resolveEntries (DISTINCT ON over the MATERIALIZED path lookup)
 * plus the blob join. `before` is the content bytes of the shippable files
 * ahead of a row, so the first one always ships and a batch always advances.
 */
export async function fetchReadRows(
  tx: SqlClient,
  workspaceId: string,
  versionId: VersionIdParam,
  internals: string[],
  budget: ReadBudget
): Promise<Map<string, BatchReadRow>> {
  const ltToInternal = new Map<string, string>();
  for (const p of internals) {
    ltToInternal.set(pathToLtree(p, workspaceId), p);
  }
  const r = await tx.query<BatchReadRow>(
    `${STAT_READ_TAG}
     WITH e AS MATERIALIZED (
       SELECT workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, size_bytes
       FROM fs_entries
       WHERE workspace_id = $1 AND path = ANY($2::ltree[])
     ),
     picked AS (
       SELECT DISTINCT ON (e.path)
              e.path, e.blob_hash, e.node_type, e.symlink_target, e.size_bytes,
              (e.node_type = 'file' AND e.blob_hash IS NOT NULL
                AND e.size_bytes <= $4::bigint) AS shippable
       FROM e
       JOIN version_ancestors a
         ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
       WHERE a.descendant_id = ${versionIdSql(3)}
       ORDER BY e.path, a.depth ASC
     ),
     budgeted AS (
       SELECT picked.*,
              shippable AND coalesce(sum(size_bytes) FILTER (WHERE shippable)
                OVER (ORDER BY path
                      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
              0) < $5::bigint AS shipped
       FROM picked
     )
     SELECT budgeted.path::text AS path,
            budgeted.blob_hash,
            budgeted.node_type,
            budgeted.symlink_target,
            budgeted.size_bytes,
            budgeted.shipped,
            b.content AS blob_content,
            b.binary_data AS blob_binary_data
     FROM budgeted
     -- OFFSET 0: a primary-key lookup per shipped file. As a join, a low
     -- estimate of the workspace's blobs scans them all per file.
     LEFT JOIN LATERAL (
       SELECT b.content, b.binary_data
       FROM fs_blobs b
       WHERE budgeted.shipped
         AND b.workspace_id = $1 AND b.hash = budgeted.blob_hash
       OFFSET 0
     ) b ON true`,
    [
      workspaceId,
      [...ltToInternal.keys()],
      versionId,
      budget.maxShipSize ?? UNBOUNDED,
      budget.maxBytes,
    ]
  );
  const out = new Map<string, BatchReadRow>();
  for (const row of r.rows) {
    const internal = ltToInternal.get(row.path);
    if (internal !== undefined) {
      out.set(internal, row);
    }
  }
  return out;
}

/** Where a looked-up row sends a read: a symlink to follow, or a file. */
export type ReadRowStep<R extends FileReadRow> =
  | { follow: string }
  | { file: R };

/**
 * readFile's checks on a looked-up row, in order: missing or tombstone
 * (`ENOENT`), symlink (returned to follow), directory (`EISDIR`), size past
 * `maxReadSize` (`E2BIG`; `undefined` skips it, as readFileBuffer does).
 */
export function checkReadRow<R extends FileReadRow>(
  row: R | null,
  userPath: string,
  maxReadSize: number | undefined
): ReadRowStep<R> {
  if (!row || row.node_type === "tombstone") {
    throw new FsError("ENOENT", "no such file or directory", userPath);
  }
  if (row.node_type === "symlink" && row.symlink_target) {
    return { follow: row.symlink_target };
  }
  if (row.node_type === "directory") {
    throw new FsError(
      "EISDIR",
      "illegal operation on a directory, read",
      userPath
    );
  }
  const size = Number(row.size_bytes);
  if (maxReadSize !== undefined && size > maxReadSize) {
    throw new FsError(
      "E2BIG",
      `file too large to read (${size} bytes, max ${maxReadSize}). Use readFileRange with { offset, limit } to read in chunks`,
      userPath
    );
  }
  return { file: row };
}

/** The error for a symlink followed with no hops left. */
export function symlinkLoopError(userPath: string): FsError {
  return new FsError("ELOOP", "too many levels of symbolic links", userPath);
}

/** A file row's content as text; binary content decodes as UTF-8. */
export function rowText(row: FileReadRow): string {
  if (!row.blob_hash) {
    return "";
  }
  if (row.blob_content !== null) {
    return row.blob_content;
  }
  if (row.blob_binary_data !== null) {
    return new TextDecoder().decode(row.blob_binary_data);
  }
  return "";
}

/** A file row's content as bytes; text content encodes as UTF-8. */
export function rowBytes(row: FileReadRow): Uint8Array {
  if (!row.blob_hash) {
    return new Uint8Array(0);
  }
  if (row.blob_binary_data !== null) {
    return row.blob_binary_data;
  }
  if (row.blob_content !== null) {
    return new TextEncoder().encode(row.blob_content);
  }
  return new Uint8Array(0);
}

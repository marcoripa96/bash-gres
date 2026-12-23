import { chunkMarkdown } from "../../chunking.js";
import type { MarkdownChunk } from "../../chunking.js";
import {
  fileName,
  ltreeToPath,
  parentPath,
  pathToLtree,
} from "../../path-encoding.js";
import { validateEmbedding } from "../../search.js";
import { PLAN_APPLIED_SQL } from "../../tx-settings.js";
import type {
  CpOptions,
  MkdirOptions,
  SqlClient,
  SqlParam,
} from "../../types.js";
import { FsError, FsQuotaError, SqlError } from "../../types.js";
import { QUOTA_LOCK_KEY } from "../internals/blob-guard.js";
import {
  VERSION_LOCKED_CTE,
  versionExistsColumn,
} from "../internals/bump-version.js";
import type { BumpedRow } from "../internals/bump-version.js";
import { TOMBSTONE, nodeLimitError } from "../internals/constants.js";
import type { InternalEntryShape } from "../internals/entry-shapes.js";
import { bytesKey, prepareBlob, sha256 } from "../internals/hashes.js";
import type { PreparedBlob } from "../internals/hashes.js";
import type { FastWriteTarget } from "../ops/context.js";
import { FsVisibilityBase } from "./visibility.js";

/**
 * How far below `maxFiles` the cached node count must stay for a write to
 * skip the COUNT(*) and bump the cache instead.
 */
export const NODE_COUNT_HEADROOM = 16;

/** Payload bytes one multi-row INSERT carries at most (one item may exceed it). */
const MAX_INSERT_BYTES = 16 * 1024 * 1024;

/**
 * Split `items` into runs of at most `maxRows` items and, past the first
 * item of a run, at most MAX_INSERT_BYTES of `bytesOf`.
 *
 * @yields {T[]} Each run, in input order.
 */
export function* boundedBatches<T>(
  items: T[],
  maxRows: number,
  bytesOf: (item: T) => number
): Generator<T[]> {
  let batch: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = bytesOf(item);
    if (
      batch.length > 0 &&
      (batch.length >= maxRows || bytes + size > MAX_INSERT_BYTES)
    ) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += size;
  }
  if (batch.length > 0) {
    yield batch;
  }
}

/** The result row of the fused validation + blob + entry write. */
interface FusedWriteRow extends BumpedRow {
  status: string;
  inserted: boolean | null;
  version_exists: boolean;
}

/** See `statementNodeCheck`. */
export interface StatementNodeCheck {
  optimistic: boolean;
  cte: string;
  atLimit: (adds: string) => string;
  column: (when: string) => string;
}

export class FsWriteOpsBase extends FsVisibilityBase {
  // -- Validation -------------------------------------------------------------

  protected validateFileSize(content: string | Uint8Array): void {
    const size =
      typeof content === "string"
        ? new TextEncoder().encode(content).byteLength
        : content.byteLength;
    if (size > this.maxFileSize) {
      throw new Error(
        `File too large: ${size} bytes exceeds maximum of ${this.maxFileSize} bytes`
      );
    }
  }

  protected async validateNodeCount(tx: SqlClient): Promise<void> {
    // Headroom: as long as the cached count plus this margin is still under
    // `maxFiles`, skip the COUNT(*) and bump the cache optimistically. Once
    // we're inside the margin we re-query on every call so the limit stays
    // strictly enforced near the boundary.
    if (this.tryOptimisticNodeCountIncrement()) {
      return;
    }

    const versionId = await this.getCurrentVersionId(tx);
    const baseParams: SqlParam[] = [this.workspaceId, versionId, TOMBSTONE];
    const exc = this.buildExcludeClause("e.path", baseParams.length + 1);
    const mnt = this.buildMountClause(
      "e.path",
      baseParams.length + 1 + exc.params.length
    );
    const r = await tx.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM (
         SELECT DISTINCT ON (e.path) e.node_type
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
          WHERE e.workspace_id = $1 AND a.descendant_id = $2
            AND ${exc.sql}
            AND ${mnt.sql}
          ORDER BY e.path, a.depth ASC
        ) v WHERE node_type != $3`,
      [...baseParams, ...exc.params, ...mnt.params]
    );
    const actual = Number(r.rows[0]?.count ?? 0);
    this.cachedNodeCount = actual + 1;
    if (r.rows[0] && r.rows[0].count >= this.maxFiles) {
      throw nodeLimitError(this.maxFiles);
    }
  }

  protected validatePathDepth(path: string): void {
    const depth = path.split("/").filter(Boolean).length;
    if (depth > this.maxDepth) {
      throw new Error(
        `Path too deep: ${depth} levels exceeds maximum of ${this.maxDepth}`
      );
    }
  }

  // -- Internal write paths --------------------------------------------------

  /**
   * Take the workspace byte quota lock (no-op without `maxWorkspaceBytes`).
   * Ops that lock the version row and then store blobs call this first: the
   * quota check takes the same lock, and `writeFile` takes it before the
   * version row, so taking it second would close a deadlock cycle.
   */
  protected async lockWorkspaceQuota(tx: SqlClient): Promise<void> {
    if (this.maxWorkspaceBytes === undefined) {
      return;
    }
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtext($1), ${QUOTA_LOCK_KEY})`,
      [this.workspaceId]
    );
  }

  protected async validateWorkspaceBytes(
    tx: SqlClient,
    hash: Uint8Array,
    sizeBytes: number,
    userPath: string
  ): Promise<void> {
    await this.checkWorkspaceBytes(tx, [
      { userPath, blob: { hash, sizeBytes } },
    ]);
  }

  /**
   * Workspace byte quota for a set of blobs (no-op when `maxWorkspaceBytes`
   * is unset): each distinct hash not yet stored counts once. Throws
   * `FsQuotaError` naming the first path that crosses the limit.
   */
  private async checkWorkspaceBytes(
    tx: SqlClient,
    items: {
      userPath: string;
      blob: Pick<PreparedBlob, "hash" | "sizeBytes">;
    }[]
  ): Promise<void> {
    if (this.maxWorkspaceBytes === undefined || items.length === 0) {
      return;
    }
    await this.lockWorkspaceQuota(tx);
    const r = await tx.query<{
      hash: Uint8Array | null;
      stored_blob_bytes: number | string | null;
    }>(
      `SELECT b.hash, NULL AS stored_blob_bytes
       FROM fs_blobs b
       WHERE b.workspace_id = $1
         AND b.hash IN (SELECT decode(unnest($2::text[]), 'hex'))
       UNION ALL
       SELECT NULL, COALESCE(SUM(size_bytes), 0)
       FROM fs_blobs WHERE workspace_id = $1`,
      [this.workspaceId, items.map((i) => bytesKey(i.blob.hash))]
    );
    const counted = new Set<string>();
    let current = 0;
    for (const row of r.rows) {
      if (row.hash === null) {
        current = Number(row.stored_blob_bytes);
      } else {
        counted.add(bytesKey(row.hash));
      }
    }
    let added = 0;
    for (const { userPath, blob } of items) {
      const key = bytesKey(blob.hash);
      if (counted.has(key)) {
        continue;
      }
      counted.add(key);
      if (current + added + blob.sizeBytes > this.maxWorkspaceBytes) {
        throw new FsQuotaError(
          "workspace byte quota exceeded",
          userPath,
          this.maxWorkspaceBytes,
          current + added,
          blob.sizeBytes
        );
      }
      added += blob.sizeBytes;
    }
  }

  protected async upsertEntry(
    tx: SqlClient,
    versionId: number,
    posixPath: string,
    nodeType: string,
    blobHash: Uint8Array | null,
    sizeBytes: number,
    mode: number,
    symlinkTarget: string | null
  ): Promise<void> {
    const lt = pathToLtree(posixPath, this.workspaceId);
    // Inline the last_write_at bump as a CTE so the entry write and the
    // version bookkeeping land in one round-trip. Data-modifying CTEs run
    // unconditionally; we only call upsertEntry as part of an actual write,
    // so it's safe to bump regardless of whether the INSERT is a fresh row
    // or an overwrite.
    const r = await tx.query<BumpedRow>(
      `WITH version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = $2
         RETURNING 1
       ),
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, $2, $3::ltree, $4, $5, $6, $7, $8, now()
         FROM version_locked WHERE bumped > 0
         ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = EXCLUDED.blob_hash,
           node_type = EXCLUDED.node_type,
           symlink_target = EXCLUDED.symlink_target,
           mode = EXCLUDED.mode,
           size_bytes = EXCLUDED.size_bytes,
           mtime = now()
       )
       SELECT bumped FROM version_locked`,
      [
        this.workspaceId,
        versionId,
        lt,
        blobHash,
        nodeType,
        symlinkTarget,
        mode,
        sizeBytes,
      ]
    );
    this.assertBumped(r.rows);
  }

  protected async writeTombstone(
    tx: SqlClient,
    versionId: number,
    posixPath: string
  ): Promise<void> {
    const lt = pathToLtree(posixPath, this.workspaceId);
    const r = await tx.query<BumpedRow>(
      `WITH version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = $2
         RETURNING 1
       ),
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type, mode, size_bytes, mtime)
         SELECT $1, $2, $3::ltree, NULL, $4, 0, 0, now()
         FROM version_locked WHERE bumped > 0
         ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = NULL,
           node_type = $4,
           symlink_target = NULL,
           mode = 0,
           size_bytes = 0,
           mtime = now()
       )
       SELECT bumped FROM version_locked`,
      [this.workspaceId, versionId, lt, TOMBSTONE]
    );
    this.assertBumped(r.rows);
  }

  protected async writeTombstonesForVisibleSubtree(
    tx: SqlClient,
    versionId: number,
    rootPosix: string,
    includeRoot: boolean
  ): Promise<void> {
    const lt = pathToLtree(rootPosix, this.workspaceId);
    const filter = includeRoot ? "" : "AND e.path != $3::ltree";
    const baseParams: SqlParam[] = [this.workspaceId, versionId, lt, TOMBSTONE];
    const exc = this.buildExcludeClause("e.path", baseParams.length + 1);
    const mnt = this.buildMountClause(
      "e.path",
      baseParams.length + 1 + exc.params.length
    );
    const r = await tx.query<BumpedRow>(
      `WITH version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = $2
         RETURNING 1
       ),
       ${VERSION_LOCKED_CTE},
       written AS (
       INSERT INTO fs_entries
         (workspace_id, version_id, path, blob_hash, node_type, mode, size_bytes, mtime)
       SELECT $1, $2, visible.path, NULL, $4, 0, 0, now()
       FROM (
         SELECT DISTINCT ON (e.path)
           e.path,
           e.node_type
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
         WHERE e.workspace_id = $1
            AND a.descendant_id = $2
            AND e.path <@ $3::ltree
            ${filter}
            AND ${exc.sql}
            AND ${mnt.sql}
          ORDER BY e.path, a.depth ASC
        ) visible
       CROSS JOIN version_locked
       WHERE visible.node_type != $4 AND version_locked.bumped > 0
       ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
         blob_hash = NULL,
         node_type = $4,
         symlink_target = NULL,
         mode = 0,
          size_bytes = 0,
          mtime = now()
       )
       SELECT bumped FROM version_locked`,
      [...baseParams, ...exc.params, ...mnt.params]
    );
    this.assertBumped(r.rows);
  }

  protected async copyVisibleSubtreeEntries(
    tx: SqlClient,
    versionId: number,
    srcPosix: string,
    destPosix: string,
    includeRoot: boolean
  ): Promise<void> {
    const srcLt = pathToLtree(srcPosix, this.workspaceId);
    const destLt = pathToLtree(destPosix, this.workspaceId);
    const rootFilter = includeRoot ? "" : "AND visible.path != $3::ltree";
    const baseParams: SqlParam[] = [
      this.workspaceId,
      versionId,
      srcLt,
      destLt,
      TOMBSTONE,
    ];
    const exc = this.buildExcludeClause("e.path", baseParams.length + 1);
    const mnt = this.buildMountClause(
      "e.path",
      baseParams.length + 1 + exc.params.length
    );
    const r = await tx.query<BumpedRow>(
      `WITH version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = $2
         RETURNING 1
       ),
       ${VERSION_LOCKED_CTE},
       written AS (
       INSERT INTO fs_entries
         (workspace_id, version_id, path, blob_hash, node_type,
          symlink_target, mode, size_bytes, mtime)
       SELECT
         $1,
         $2,
         CASE
           WHEN visible.path = $3::ltree THEN $4::ltree
           ELSE $4::ltree || subpath(visible.path, nlevel($3::ltree))
         END,
         visible.blob_hash,
         visible.node_type,
         visible.symlink_target,
         visible.mode,
         visible.size_bytes,
         now()
       FROM (
         SELECT DISTINCT ON (e.path)
           e.path,
           e.node_type,
           e.blob_hash,
           e.symlink_target,
           e.mode,
           e.size_bytes
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
          WHERE e.workspace_id = $1
            AND a.descendant_id = $2
            AND e.path <@ $3::ltree
            AND ${exc.sql}
            AND ${mnt.sql}
           ORDER BY e.path, a.depth ASC
         ) visible
        CROSS JOIN version_locked
        WHERE visible.node_type != $5 AND version_locked.bumped > 0
          ${rootFilter}
        ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
          blob_hash = EXCLUDED.blob_hash,
          node_type = EXCLUDED.node_type,
         symlink_target = EXCLUDED.symlink_target,
         mode = EXCLUDED.mode,
          size_bytes = EXCLUDED.size_bytes,
          mtime = now()
       )
       SELECT bumped FROM version_locked`,
      [...baseParams, ...exc.params, ...mnt.params]
    );
    this.assertBumped(r.rows);
  }

  protected async countVisibleSubtreeNodes(
    tx: SqlClient,
    versionId: number,
    rootPosix: string
  ): Promise<{ total: number; files: number }> {
    const lt = pathToLtree(rootPosix, this.workspaceId);
    const baseParams: SqlParam[] = [this.workspaceId, versionId, lt, TOMBSTONE];
    const exc = this.buildExcludeClause("e.path", baseParams.length + 1);
    const mnt = this.buildMountClause(
      "e.path",
      baseParams.length + 1 + exc.params.length
    );
    const r = await tx.query<{ total: number; files: number }>(
      `WITH visible AS (
         SELECT DISTINCT ON (e.path)
           e.path,
           e.node_type
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
         WHERE e.workspace_id = $1
            AND a.descendant_id = $2
            AND e.path <@ $3::ltree
            AND ${exc.sql}
            AND ${mnt.sql}
          ORDER BY e.path, a.depth ASC
        )
       SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE node_type = 'file')::int AS files
        FROM visible
        WHERE node_type != $4`,
      [...baseParams, ...exc.params, ...mnt.params]
    );
    return {
      total: Number(r.rows[0]?.total ?? 0),
      files: Number(r.rows[0]?.files ?? 0),
    };
  }

  /**
   * Apply a pre-fetched entry shape to the destination version's `fs_entries`.
   * Used by batch operations (merge, cherry-pick, revert, detach) to copy
   * within the same workspace without rehashing content. A `null` shape writes
   * a tombstone.
   */
  protected async writeEntryShape(
    tx: SqlClient,
    versionId: number,
    posixPath: string,
    shape: InternalEntryShape | null
  ): Promise<void> {
    if (shape === null) {
      await this.writeTombstone(tx, versionId, posixPath);
      return;
    }
    await this.upsertEntry(
      tx,
      versionId,
      posixPath,
      shape.type,
      shape.blobHash,
      shape.sizeBytes,
      shape.mode,
      shape.symlinkTarget
    );
  }

  protected async writeEntryShapes(
    tx: SqlClient,
    versionId: number,
    writes: { internalPath: string; shape: InternalEntryShape | null }[]
  ): Promise<void> {
    if (writes.length === 0) {
      return;
    }

    const CHUNK_SIZE = 4000;
    for (let start = 0; start < writes.length; start += CHUNK_SIZE) {
      const chunk = writes.slice(start, start + CHUNK_SIZE);
      const params: SqlParam[] = [this.workspaceId, versionId];
      const values: string[] = [];
      for (const w of chunk) {
        const { shape } = w;
        const idx = params.length + 1;
        values.push(
          `($${idx}::ltree, $${idx + 1}::bytea, $${idx + 2}::text, $${idx + 3}::text, $${idx + 4}::int, $${idx + 5}::bigint)`
        );
        params.push(
          pathToLtree(w.internalPath, this.workspaceId),
          shape?.blobHash ?? null,
          shape?.type ?? TOMBSTONE,
          shape?.symlinkTarget ?? null,
          shape?.mode ?? 0,
          shape?.sizeBytes ?? 0
        );
      }

      const r = await tx.query<BumpedRow>(
        `WITH input(path, blob_hash, node_type, symlink_target, mode, size_bytes) AS (
           VALUES ${values.join(", ")}
         ),
         version_bump AS (
           UPDATE fs_versions SET last_write_at = now()
           WHERE workspace_id = $1 AND id = $2
           RETURNING 1
         ),
         ${VERSION_LOCKED_CTE},
         written AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, $2, path, blob_hash, node_type, symlink_target, mode, size_bytes, now()
           FROM input CROSS JOIN version_locked
           WHERE version_locked.bumped > 0
           ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
             blob_hash = EXCLUDED.blob_hash,
             node_type = EXCLUDED.node_type,
             symlink_target = EXCLUDED.symlink_target,
             mode = EXCLUDED.mode,
             size_bytes = EXCLUDED.size_bytes,
             mtime = now()
         )
         SELECT bumped FROM version_locked`,
        params
      );
      this.assertBumped(r.rows);
    }
  }

  protected async internalWriteFile(
    tx: SqlClient,
    versionId: number,
    path: string,
    content: string | Uint8Array,
    parentKnownMissing = false
  ): Promise<void> {
    this.validateFileSize(content);
    this.validatePathDepth(path);

    const {
      hash,
      sizeBytes,
      text: textContent,
      binary: binaryData,
    } = prepareBlob(content);

    // Workspace-byte quota check (no-op when maxWorkspaceBytes is unset).
    // Runs before the fused query so a quota refusal never persists either
    // the blob row or the entry row.
    await this.validateWorkspaceBytes(tx, hash, sizeBytes, path);

    const parentPosix = parentPath(path);

    // First attempt: skip mkdir entirely. The fused query validates the
    // parent itself and reports 'enoent' if missing — at which point we
    // create the parent and retry. The hot path (parent already exists)
    // avoids the wasted resolveEntry that internalMkdir(parent, recursive)
    // would otherwise issue.
    let outcome: { status: string; inserted: boolean | null } =
      parentKnownMissing && parentPosix !== "/"
        ? { status: "enoent", inserted: null }
        : await this.attemptFusedWrite(
            tx,
            versionId,
            path,
            parentPosix,
            hash,
            textContent,
            binaryData,
            sizeBytes
          );

    if (outcome.status === "enoent" && parentPosix !== "/") {
      // Parent missing — create it then retry. The retry's validateNodeCount
      // increment is paired with the same decrement-on-failure semantics.
      await this.internalMkdirForWriteParent(tx, versionId, parentPosix);
      outcome = await this.attemptFusedWrite(
        tx,
        versionId,
        path,
        parentPosix,
        hash,
        textContent,
        binaryData,
        sizeBytes
      );
    }

    if (outcome.status !== "ok") {
      if (outcome.status === "enoent") {
        throw new FsError("ENOENT", "no such file or directory, open", path);
      }
      if (outcome.status === "enotdir") {
        throw new FsError("ENOTDIR", "not a directory, open", path);
      }
      if (outcome.status === "eisdir") {
        throw new FsError(
          "EISDIR",
          "illegal operation on a directory, open",
          path
        );
      }
      throw new Error(
        `internalWriteFile: unexpected status '${outcome.status}'`
      );
    }

    await this.maybeChunk(tx, hash, textContent);
  }

  /**
   * Store a prepared blob (size limit, workspace byte quota, chunk index)
   * without writing any entry, for batch writers such as `merge()` that
   * place the entry themselves through `writeEntryShapes`.
   */
  protected async storeBlob(
    tx: SqlClient,
    userPath: string,
    blob: PreparedBlob
  ): Promise<void> {
    this.validateFileSize(blob.text ?? blob.binary!);
    await this.storeBlobs(tx, [{ userPath, blob }]);
  }

  /**
   * `storeBlob` for many blobs at once: one quota check for the set, then
   * multi-row inserts and one chunk-index pass. Sizes are the caller's to
   * validate. `userPath` is what a quota refusal reports. Writes no entry.
   */
  protected async storeBlobs(
    tx: SqlClient,
    items: { userPath: string; blob: PreparedBlob }[]
  ): Promise<void> {
    const unique = new Map<string, { userPath: string; blob: PreparedBlob }>();
    for (const item of items) {
      const key = bytesKey(item.blob.hash);
      if (!unique.has(key)) {
        unique.set(key, item);
      }
    }
    const blobs = [...unique.values()];
    if (blobs.length === 0) {
      return;
    }

    await this.checkWorkspaceBytes(tx, blobs);

    for (const batch of boundedBatches(blobs, 1000, (b) => b.blob.sizeBytes)) {
      const params: SqlParam[] = [this.workspaceId];
      const values: string[] = [];
      for (const { blob } of batch) {
        const idx = params.length + 1;
        values.push(
          `($1, $${idx}::bytea, $${idx + 1}::text, $${idx + 2}::bytea, $${idx + 3}::bigint)`
        );
        params.push(blob.hash, blob.text, blob.binary, blob.sizeBytes);
      }
      await tx.query(
        `INSERT INTO fs_blobs (workspace_id, hash, content, binary_data, size_bytes)
         VALUES ${values.join(", ")}
         ON CONFLICT (workspace_id, hash) DO NOTHING`,
        params
      );
    }

    await this.chunkBlobs(
      tx,
      blobs.flatMap(({ blob }) =>
        blob.text === null ? [] : [{ hash: blob.hash, text: blob.text }]
      )
    );
  }

  /**
   * Node-count check for a write that adds `added` visible entries at once.
   * Inside the cached headroom it only bumps the cache; otherwise it counts
   * the visible tree and throws past `maxFiles`, before anything is written.
   * Returns the undo for the cache bump, for a write that then fails.
   */
  protected async reserveNodes(
    tx: SqlClient,
    versionId: number,
    added: number
  ): Promise<() => void> {
    if (added <= 0) {
      return noUndo;
    }
    if (
      this.cachedNodeCount === null ||
      this.cachedNodeCount + added + NODE_COUNT_HEADROOM >= this.maxFiles
    ) {
      const count = await this.globalVisibleCount(tx, versionId);
      if (count + added > this.maxFiles) {
        throw nodeLimitError(this.maxFiles);
      }
      this.cachedNodeCount = count;
    }
    this.cachedNodeCount += added;
    return () => {
      if (this.cachedNodeCount !== null) {
        this.cachedNodeCount = Math.max(0, this.cachedNodeCount - added);
      }
    };
  }

  /**
   * Maintain the chunk-level index for a just-written blob. Chunks key off
   * the blob hash, so an unchanged rewrite (or the same content at another
   * path) costs a single existence probe. Runs in the write's transaction:
   * a failed write never leaves chunks behind, and the fs_blobs row the FK
   * needs is already in place.
   */
  protected async maybeChunk(
    tx: SqlClient,
    hash: Uint8Array,
    text: string | null
  ): Promise<void> {
    if (text === null) {
      return;
    }
    await this.chunkBlobs(tx, [{ hash, text }]);
  }

  /**
   * `maybeChunk` for many text blobs: one probe for the hashes already
   * chunked, then the rest's chunk rows in multi-row inserts. No-op unless
   * `chunking` is on.
   */
  protected async chunkBlobs(
    tx: SqlClient,
    blobs: { hash: Uint8Array; text: string }[]
  ): Promise<void> {
    if (!this.chunking) {
      return;
    }
    const wanted = new Map<string, { hash: Uint8Array; text: string }>();
    for (const b of blobs) {
      if (b.text.length > 0) {
        wanted.set(bytesKey(b.hash), b);
      }
    }
    if (wanted.size === 0) {
      return;
    }
    let existing;
    try {
      existing = await tx.query<{ blob_hash: Uint8Array }>(
        `SELECT DISTINCT blob_hash FROM fs_blob_chunks
         WHERE workspace_id = $1
           AND blob_hash IN (SELECT decode(unnest($2::text[]), 'hex'))`,
        [this.workspaceId, [...wanted.keys()]]
      );
    } catch (error) {
      rethrowMissingChunkTable(error);
    }
    for (const row of existing.rows) {
      wanted.delete(bytesKey(row.blob_hash));
    }
    const { chunking } = this;
    await this.insertChunkRowsFor(
      tx,
      [...wanted.values()].map((b) => ({
        hash: b.hash,
        chunks: chunkMarkdown(b.text, chunking),
      }))
    );
  }

  /** Batched insert of one blob's chunk rows (no-op on an empty set). */
  protected async insertChunkRows(
    tx: SqlClient,
    hash: Uint8Array,
    chunks: MarkdownChunk[]
  ): Promise<void> {
    await this.insertChunkRowsFor(tx, [{ hash, chunks }]);
  }

  /** Chunk rows of many blobs in multi-row inserts (no-op on an empty set). */
  protected async insertChunkRowsFor(
    tx: SqlClient,
    blobs: { hash: Uint8Array; chunks: MarkdownChunk[] }[]
  ): Promise<void> {
    for (const s of chunkInsertStatements(this.workspaceId, blobs)) {
      await tx.query(s.text, s.params);
    }
  }

  /**
   * Client and version for a one-statement write (`writeFileWithBase`), or
   * `null` when the write must take the transactional path. On a transaction
   * facade the client is its transaction. On a handle that has not resolved
   * its version (outside a facade), a client whose version statement finds
   * and locks the version row ahead of the statement (`resolvingWriteClient`),
   * with `versionId` null.
   */
  protected fastWriteTarget(): FastWriteTarget | null {
    if (
      !this.permissions.write ||
      this.maxWorkspaceBytes !== undefined ||
      this.chunking
    ) {
      return null;
    }
    if (this.cachedVersionId === null) {
      return this.txClient
        ? null
        : {
            client: this.resolvingWriteClient(false),
            versionId: null,
          };
    }
    return {
      // Outside a transaction the statement carries its settings, the blob
      // guard (shared, ahead of the statement's snapshot) and a write plan:
      // the adapter settles it after COMMIT, so a read that follows (on any
      // connection, or the stat cache) sees the write. In a facade the
      // transaction's first statement took the guard.
      client:
        this.txClient ??
        this.readClientWith([], { write: true, blobGuard: "shared" }),
      versionId: this.cachedVersionId,
    };
  }

  /**
   * Store `blob` and point the file at `path` to it, keeping `mode`: the
   * blob insert and the entry upsert in one statement behind the version
   * lock (VERSION_LOCKED_CTE). The caller knows a regular file is visible at
   * `path` (own or inherited), so there is no parent or node-count work.
   */
  protected async overwriteFile(
    tx: SqlClient,
    versionId: number,
    path: string,
    blob: PreparedBlob,
    mode: number
  ): Promise<void> {
    const content = blob.text ?? blob.binary!;
    this.validateFileSize(content);
    await this.validateWorkspaceBytes(tx, blob.hash, blob.sizeBytes, path);
    const r = await tx.query<BumpedRow>(
      `WITH version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = $2
         RETURNING 1
       ),
       ${VERSION_LOCKED_CTE},
       blob_upsert AS (
         INSERT INTO fs_blobs (workspace_id, hash, content, binary_data, size_bytes)
         SELECT $1, $4, $5, $6, $7 FROM version_locked WHERE bumped > 0
         ON CONFLICT (workspace_id, hash) DO NOTHING
         RETURNING 1
       ),
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, $2, $3::ltree, $4, 'file', NULL, $8, $7, now()
         FROM version_locked WHERE bumped > 0
         ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = EXCLUDED.blob_hash,
           node_type = EXCLUDED.node_type,
           symlink_target = NULL,
           mode = EXCLUDED.mode,
           size_bytes = EXCLUDED.size_bytes,
           mtime = now()
       )
       SELECT bumped FROM version_locked`,
      [
        this.workspaceId,
        versionId,
        pathToLtree(path, this.workspaceId),
        blob.hash,
        blob.text,
        blob.binary,
        blob.sizeBytes,
        mode,
      ]
    );
    this.assertBumped(r.rows);
    await this.maybeChunk(tx, blob.hash, blob.text);
  }

  /**
   * Run the fused validation+blob+entry upsert and return the status without
   * throwing. Manages the optimistic node-count cache: increments before the
   * write, decrements on validation failure, on overwrite (xmax != 0), or
   * on SQL error. Caller is responsible for translating a non-'ok' status
   * into an `FsError`.
   */
  private async attemptFusedWrite(
    tx: SqlClient,
    versionId: number,
    path: string,
    parentPosix: string,
    hash: Uint8Array,
    textContent: string | null,
    binaryData: Uint8Array | null,
    sizeBytes: number
  ): Promise<{ status: string; inserted: boolean | null }> {
    const parentLt = pathToLtree(parentPosix, this.workspaceId);
    const targetLt = pathToLtree(path, this.workspaceId);

    // Optimistic node-count check: assume we'll insert. If the upsert turns
    // out to be an overwrite (xmax != 0) or fails validation we undo the
    // increment below. validateNodeCount() throws at the boundary; if it
    // throws we never run the fused query.
    await this.validateNodeCount(tx);

    let result: { rows: FusedWriteRow[] };
    try {
      result = await tx.query<FusedWriteRow>(
        `WITH lookups AS MATERIALIZED (
           SELECT DISTINCT ON (e.path)
             e.path AS path,
             e.node_type
           FROM fs_entries e
           JOIN version_ancestors a
             ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
           WHERE e.workspace_id = $1
             AND e.path = ANY(ARRAY[$7::ltree, $8::ltree])
             AND a.descendant_id = $6
           ORDER BY e.path, a.depth ASC
         ),
         validation AS (
           SELECT
             CASE
               WHEN COALESCE(
                 (SELECT node_type FROM lookups WHERE path = $7::ltree),
                 'missing'
               ) IN ('missing', 'tombstone')
                 THEN 'enoent'
               WHEN (SELECT node_type FROM lookups WHERE path = $7::ltree) <> 'directory'
                 THEN 'enotdir'
               WHEN COALESCE(
                 (SELECT node_type FROM lookups WHERE path = $8::ltree),
                 ''
               ) = 'directory'
                 THEN 'eisdir'
               ELSE 'ok'
             END AS status
         ),
         version_bump AS (
           UPDATE fs_versions SET last_write_at = now()
           WHERE workspace_id = $1 AND id = $6
             AND EXISTS (SELECT 1 FROM validation WHERE status = 'ok')
           RETURNING 1
         ),
         ${VERSION_LOCKED_CTE},
         blob_upsert AS (
           INSERT INTO fs_blobs (workspace_id, hash, content, binary_data, size_bytes)
           SELECT $1, $2, $3, $4, $5
           FROM validation CROSS JOIN version_locked
           WHERE status = 'ok' AND bumped > 0
           ON CONFLICT (workspace_id, hash) DO NOTHING
           RETURNING 1
         ),
         entry_upsert AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, $6, $8::ltree, $2, 'file', NULL, $9, $5, now()
           FROM validation CROSS JOIN version_locked
           WHERE status = 'ok' AND bumped > 0
           ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
             blob_hash = EXCLUDED.blob_hash,
             node_type = EXCLUDED.node_type,
             symlink_target = EXCLUDED.symlink_target,
             mode = EXCLUDED.mode,
             size_bytes = EXCLUDED.size_bytes,
             mtime = now()
           RETURNING (xmax = 0) AS inserted
         )
         SELECT validation.status,
                (SELECT inserted FROM entry_upsert) AS inserted,
                version_locked.bumped,
                ${versionExistsColumn("$1", "$6")}
         FROM validation CROSS JOIN version_locked`,
        [
          this.workspaceId,
          hash,
          textContent,
          binaryData,
          sizeBytes,
          versionId,
          parentLt,
          targetLt,
          0o644,
        ]
      );
    } catch (error) {
      this.decrementCachedNodeCount();
      throw error;
    }

    const row = result.rows[0]!;
    if (row.status !== "ok" || row.inserted === false) {
      // Either validation rejected the write or it turned into an overwrite.
      // Either way, no new entry actually landed — undo the optimistic
      // increment so the cached count stays accurate.
      this.decrementCachedNodeCount();
    }
    this.assertFusedWriteVersion(row);
    return { status: row.status, inserted: row.inserted };
  }

  /**
   * After a fused write: throw when the version row is gone. A validated
   * write's gated inserts then wrote nothing (`bumped` 0), and a refusal
   * (no parent) comes from the missing version, not the path.
   */
  private assertFusedWriteVersion(row: FusedWriteRow): void {
    if (row.status === "ok") {
      this.assertBumped([row]);
    } else if (row.version_exists === false) {
      throw this.forgetVersionError();
    }
  }

  private async internalMkdirForWriteParent(
    tx: SqlClient,
    versionId: number,
    path: string
  ): Promise<void> {
    this.validatePathDepth(path);
    const segments = path.split("/").filter(Boolean);
    if (segments.length === 0) {
      return;
    }

    let current = "/";
    const paths = segments.map((segment) => {
      current = current === "/" ? `/${segment}` : `${current}/${segment}`;
      return current;
    });

    const params: SqlParam[] = [this.workspaceId, versionId];
    const values = paths.map((p, i) => {
      params.push(pathToLtree(p, this.workspaceId), i + 1);
      const pathParam = params.length - 1;
      const ordParam = params.length;
      return `($${pathParam}::ltree, $${ordParam}::int)`;
    });

    const r = await tx.query<
      BumpedRow & { status: string; bad_path: string | null }
    >(
      `WITH wanted(path, ord) AS (
         VALUES ${values.join(", ")}
       ),
       visible AS MATERIALIZED (
         SELECT DISTINCT ON (w.path)
           w.path,
           w.ord,
           e.node_type
         FROM wanted w
         JOIN fs_entries e
           ON e.workspace_id = $1 AND e.path = w.path
         JOIN version_ancestors a
           ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
         WHERE a.descendant_id = $2
         ORDER BY w.path, a.depth ASC
       ),
       invalid AS (
         SELECT path
         FROM visible
         WHERE node_type NOT IN ('directory', 'tombstone')
         ORDER BY ord
         LIMIT 1
       ),
       version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = $2
           AND NOT EXISTS (SELECT 1 FROM invalid)
         RETURNING 1
       ),
       ${VERSION_LOCKED_CTE},
       inserted AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, $2, w.path, NULL, 'directory', NULL, $${params.length + 1}, 0, now()
         FROM wanted w
         CROSS JOIN version_locked
         LEFT JOIN visible v ON v.path = w.path
         WHERE NOT EXISTS (SELECT 1 FROM invalid)
           AND version_locked.bumped > 0
           AND COALESCE(v.node_type, 'missing') != 'directory'
         ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = NULL,
           node_type = EXCLUDED.node_type,
           symlink_target = NULL,
           mode = EXCLUDED.mode,
           size_bytes = 0,
           mtime = now()
         RETURNING 1
       )
       SELECT
         CASE WHEN EXISTS (SELECT 1 FROM invalid) THEN 'enotdir' ELSE 'ok' END AS status,
         (SELECT path::text FROM invalid) AS bad_path,
         (SELECT bumped FROM version_locked) AS bumped`,
      [...params, 0o755]
    );

    const row = r.rows[0]!;
    if (row.status === "ok") {
      this.assertBumped(r.rows);
    }
    if (row.status === "enotdir") {
      throw new FsError(
        "ENOTDIR",
        "not a directory, mkdir",
        row.bad_path ? ltreeToPath(row.bad_path) : path
      );
    }
    if (row.status !== "ok") {
      throw new Error(
        `internalMkdirForWriteParent: unexpected status '${row.status}'`
      );
    }
  }

  /**
   * How many nodes a write may add without `reserveNodes`' exact count:
   * `null` when the count is not cached. A one-statement write that would
   * add this many or more takes the transactional path.
   */
  protected nodeBudget(): number | null {
    return this.cachedNodeCount === null
      ? null
      : this.maxFiles - this.cachedNodeCount - NODE_COUNT_HEADROOM;
  }

  /** Count `added` new visible nodes in the cached node count. */
  protected addCachedNodes(added: number): void {
    if (this.cachedNodeCount !== null && added > 0) {
      this.cachedNodeCount += added;
    }
  }

  protected decrementCachedNodeCount(): void {
    if (this.cachedNodeCount !== null && this.cachedNodeCount > 0) {
      this.cachedNodeCount--;
    }
  }

  protected tryOptimisticNodeCountIncrement(): boolean {
    if (
      this.cachedNodeCount !== null &&
      this.cachedNodeCount + NODE_COUNT_HEADROOM < this.maxFiles
    ) {
      this.cachedNodeCount++;
      return true;
    }
    return false;
  }

  /**
   * The node-count check of a one-statement write that may add one entry.
   * With headroom in the cached count it bumps the cache (`optimistic`:
   * the caller undoes it when nothing was added), as before. Otherwise (no
   * count cached yet, e.g. a new handle, or close to `maxFiles`) the
   * statement counts, lazily: `cte` is a `node_count` CTE, `atLimit(adds)`
   * a condition true when `adds` (the write adds an entry) holds and the
   * count is already `maxFiles` or more; the count runs only when that is
   * evaluated with `adds` true. `column(when)` returns the count when
   * `when` holds (else NULL) for `settleNodeCount`. `versionSql` names the
   * version, `params` takes the parameters. `optimistic`: the caller already
   * tried the optimistic bump (for a write that may send its statement
   * twice).
   */
  protected statementNodeCheck(
    versionSql: string,
    params: SqlParam[],
    optimistic: boolean = this.tryOptimisticNodeCountIncrement()
  ): StatementNodeCheck {
    if (optimistic) {
      return {
        optimistic: true,
        cte: "",
        atLimit: () => "false",
        column: () => "NULL::int AS node_count",
      };
    }
    const count = this.visibleCountSql(versionSql, params);
    params.push(this.maxFiles);
    const max = `$${params.length}::int`;
    return {
      optimistic: false,
      cte: `node_count AS MATERIALIZED (SELECT ${count} AS n),`,
      atLimit: (adds) =>
        `(CASE WHEN ${adds} THEN (SELECT n FROM node_count) >= ${max} ELSE false END)`,
      column: (when) =>
        `CASE WHEN ${when} THEN (SELECT n FROM node_count) END AS node_count`,
    };
  }

  /**
   * After a write that ran `statementNodeCheck`: undo the optimistic bump
   * when nothing was added, or cache the statement's count (plus the entry
   * it added).
   */
  protected settleNodeCount(
    check: StatementNodeCheck,
    added: boolean,
    counted: number | string | null | undefined
  ): void {
    if (check.optimistic) {
      if (!added) {
        this.decrementCachedNodeCount();
      }
    } else if (counted !== null && counted !== undefined) {
      this.cachedNodeCount = Number(counted) + (added ? 1 : 0);
    }
  }

  /** Embed a single text through the batch `embed` option and validate it. */
  protected async embedOne(text: string): Promise<number[]> {
    if (!this.embed) {
      throw new Error(
        "No embedding provider configured (set the `embed` option)"
      );
    }
    const vectors = await this.embed([text]);
    if (!Array.isArray(vectors) || vectors.length !== 1) {
      throw new Error(
        `embed returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for 1 text`
      );
    }
    validateEmbedding(vectors[0]!, this.embeddingDimensions);
    return vectors[0]!;
  }

  // -- Internal mkdir ---------------------------------------------------------

  protected async internalMkdir(
    tx: SqlClient,
    versionId: number,
    path: string,
    options?: MkdirOptions
  ): Promise<void> {
    this.validatePathDepth(path);
    const recursive = options?.recursive ?? false;

    if (recursive) {
      const segments = path.split("/").filter(Boolean);
      let current = "/";
      for (const segment of segments) {
        current = current === "/" ? `/${segment}` : `${current}/${segment}`;
        const visible = await this.resolveEntry(tx, current);
        if (visible) {
          if (visible.node_type !== "directory") {
            throw new FsError("ENOTDIR", "not a directory, mkdir", current);
          }
          // already a visible directory; nothing to do
          continue;
        }
        await this.upsertEntry(
          tx,
          versionId,
          current,
          "directory",
          null,
          0,
          0o755,
          null
        );
      }
    } else {
      const existing = await this.resolveEntry(tx, path);
      if (existing) {
        throw new FsError("EEXIST", "file already exists, mkdir", path);
      }
      const parent = await this.resolveEntry(tx, parentPath(path));
      if (!parent) {
        throw new FsError("ENOENT", "no such file or directory, mkdir", path);
      }
      if (parent.node_type !== "directory") {
        throw new FsError("ENOTDIR", "not a directory, mkdir", path);
      }
      await this.upsertEntry(
        tx,
        versionId,
        path,
        "directory",
        null,
        0,
        0o755,
        null
      );
    }
  }

  // -- Internal cp ------------------------------------------------------------

  protected async internalCp(
    tx: SqlClient,
    versionId: number,
    src: string,
    dest: string,
    options?: CpOptions,
    counter?: { count: number }
  ): Promise<void> {
    const nodeCounter = counter ?? { count: 0 };

    if (dest.startsWith(`${src}/`) || dest === src) {
      throw new FsError(
        "EINVAL",
        "cannot copy to a subdirectory of itself, cp",
        src
      );
    }

    const srcEntry = await this.resolveEntry(tx, src);
    if (!srcEntry) {
      throw new FsError("ENOENT", "no such file or directory, cp", src);
    }

    nodeCounter.count++;
    if (nodeCounter.count > this.maxCpNodes) {
      throw new Error(
        `cp: too many nodes (exceeds limit of ${this.maxCpNodes})`
      );
    }

    if (srcEntry.node_type === "directory") {
      if (!options?.recursive) {
        throw new FsError(
          "EISDIR",
          "illegal operation on a directory, cp",
          src
        );
      }
      const existingDest = await this.resolveEntry(tx, dest);
      if (!existingDest) {
        await this.internalMkdir(tx, versionId, dest, { recursive: true });
        const copied = await this.countVisibleSubtreeNodes(tx, versionId, src);
        if (copied.total > this.maxCpNodes) {
          throw new Error(
            `cp: too many nodes (exceeds limit of ${this.maxCpNodes})`
          );
        }
        if (copied.files > 0 && !this.nodesUnlimited) {
          const currentCount = await this.globalVisibleCount(tx, versionId);
          if (currentCount + copied.files > this.maxFiles) {
            throw nodeLimitError(this.maxFiles);
          }
          // The count is known: later copies can take the one-statement path.
          this.cachedNodeCount = currentCount + copied.total;
        }
        await this.copyVisibleSubtreeEntries(tx, versionId, src, dest, true);
        return;
      }
      if (existingDest.node_type === "directory") {
        const destChildren = await this.listVisibleChildren(tx, dest);
        if (destChildren.length === 0) {
          const copied = await this.countVisibleSubtreeNodes(
            tx,
            versionId,
            src
          );
          if (copied.total > this.maxCpNodes) {
            throw new Error(
              `cp: too many nodes (exceeds limit of ${this.maxCpNodes})`
            );
          }
          if (copied.files > 0 && !this.nodesUnlimited) {
            const currentCount = await this.globalVisibleCount(tx, versionId);
            if (currentCount + copied.files > this.maxFiles) {
              throw nodeLimitError(this.maxFiles);
            }
            this.cachedNodeCount = currentCount + copied.total;
          }
          await this.copyVisibleSubtreeEntries(tx, versionId, src, dest, false);
          return;
        }
      }
      await this.internalMkdir(tx, versionId, dest, { recursive: true });
      const children = await this.listVisibleChildren(tx, src);
      for (const child of children) {
        const name = fileName(ltreeToPath(child.path));
        const srcChild = src === "/" ? `/${name}` : `${src}/${name}`;
        const destChild = dest === "/" ? `/${name}` : `${dest}/${name}`;
        await this.internalCp(
          tx,
          versionId,
          srcChild,
          destChild,
          options,
          nodeCounter
        );
      }
      return;
    }

    if (srcEntry.node_type === "symlink") {
      // Recreate the symlink at dest. validatePathDepth happens via guard upstream;
      // re-validate target boundary.
      this.validatePathDepth(dest);
      const target = srcEntry.symlink_target ?? "";
      const sizeBytes = new TextEncoder().encode(target).byteLength;
      await this.upsertEntry(
        tx,
        versionId,
        dest,
        "symlink",
        null,
        sizeBytes,
        0o777,
        target
      );
      return;
    }

    // file: share the blob (same blob_hash), insert new entry at dest
    if (srcEntry.blob_hash) {
      // confirm parent dir exists
      const parentEntry = await this.resolveEntry(tx, parentPath(dest));
      if (!parentEntry) {
        throw new FsError("ENOENT", "no such file or directory, cp", dest);
      }
      if (parentEntry.node_type !== "directory") {
        throw new FsError("ENOTDIR", "not a directory, cp", dest);
      }
      const existing = await this.resolveEntry(tx, dest);
      if (existing?.node_type === "directory") {
        throw new FsError(
          "EISDIR",
          "illegal operation on a directory, cp",
          dest
        );
      }
      if (!existing) {
        await this.validateNodeCount(tx);
      }
      await this.upsertEntry(
        tx,
        versionId,
        dest,
        "file",
        srcEntry.blob_hash,
        Number(srcEntry.size_bytes),
        srcEntry.mode,
        null
      );
    } else {
      // Empty file (no blob_hash). Create empty entry.
      await this.internalWriteFile(tx, versionId, dest, "");
    }
  }
}

/**
 * Turn Postgres's "relation does not exist" for `fs_blob_chunks` into the
 * migration story. The table ships with newer `setup()` runs; a database
 * migrated by an older bash-gres doesn't have it, and the chunking feature
 * fails fast with instructions rather than a bare SQL error. Databases
 * that never enable `chunking` are untouched — the table is only queried
 * when the feature (or one of its explicit APIs) is used.
 */
export function rethrowMissingChunkTable(e: unknown): never {
  if (
    e instanceof SqlError &&
    e.code === "42P01" &&
    /fs_blob_chunks/u.test(e.message)
  ) {
    throw new Error(
      "the fs_blob_chunks table does not exist in this database — " +
        "re-run setup() (idempotent) to migrate it in, then " +
        "backfillChunks() once per workspace to index pre-existing content"
    );
  }
  throw e;
}

/** `reserveNodes`' undo when it reserved nothing. */
function noUndo(): void {
  // Nothing to undo.
}

/**
 * Like `rethrowMissingChunkTable`, but for the embedding cache: the table
 * only ships when setup() runs with vector search enabled.
 */
export function rethrowMissingEmbeddingTable(e: unknown): never {
  if (
    e instanceof SqlError &&
    e.code === "42P01" &&
    /fs_chunk_embeddings/u.test(e.message)
  ) {
    throw new Error(
      "the fs_chunk_embeddings table does not exist in this database — " +
        "re-run setup() (idempotent) with enableVectorSearch: true and " +
        "embeddingDimensions to migrate it in"
    );
  }
  throw e;
}

/**
 * The multi-row inserts of many blobs' chunk rows (none for an empty set):
 * 7 params a row, 4000 rows a statement, well under Postgres's 65535.
 * `gated`: the rows of a blob no longer stored are skipped (a blob read in
 * an earlier statement can be collected meanwhile), and the statement
 * selects `PLAN_APPLIED_SQL`, for a client whose plan takes the blob guard.
 */
export function chunkInsertStatements(
  workspaceId: string,
  blobs: { hash: Uint8Array; chunks: MarkdownChunk[] }[],
  opts: { gated?: boolean } = {}
): { text: string; params: SqlParam[] }[] {
  const rows = blobs.flatMap(({ hash, chunks }) =>
    chunks.map((chunk) => ({ hash, chunk }))
  );
  const columns = `(workspace_id, blob_hash, chunk_index, start_line, end_line,
            heading_path, content, content_hash)`;
  const statements: { text: string; params: SqlParam[] }[] = [];
  for (const batch of boundedBatches(
    rows,
    4000,
    (r) => r.chunk.content.length
  )) {
    const params: SqlParam[] = [workspaceId];
    const values: string[] = [];
    for (const { hash, chunk } of batch) {
      const n = params.length + 1;
      const p = (k: number) => `$${n + k}`;
      values.push(
        `($1, ${p(0)}::bytea, ${p(1)}::int, ${p(2)}::int, ${p(3)}::int, ${p(4)}::text, ${p(5)}::text, ${p(6)}::bytea)`
      );
      params.push(
        hash,
        chunk.index,
        chunk.startLine,
        chunk.endLine,
        chunk.headingPath,
        chunk.content,
        sha256(new TextEncoder().encode(chunk.content))
      );
    }
    // ON CONFLICT DO NOTHING: a concurrent writer of the same blob may have
    // raced past the existence probe; both compute identical rows.
    const text = opts.gated
      ? `WITH ins AS (
           INSERT INTO fs_blob_chunks ${columns}
           SELECT * FROM (VALUES ${values.join(", ")}) v ${columns}
           WHERE EXISTS (
             SELECT 1 FROM fs_blobs b
             WHERE b.workspace_id = $1 AND b.hash = v.blob_hash
             OFFSET 0
           )
           ON CONFLICT (workspace_id, blob_hash, chunk_index) DO NOTHING
         )
         SELECT ${PLAN_APPLIED_SQL} AS plan_applied`
      : `INSERT INTO fs_blob_chunks
           ${columns}
         VALUES ${values.join(", ")}
         ON CONFLICT (workspace_id, blob_hash, chunk_index) DO NOTHING`;
    statements.push({ text, params });
  }
  return statements;
}

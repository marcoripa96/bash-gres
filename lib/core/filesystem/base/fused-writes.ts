import { chunkMarkdown } from "../../chunking.js";
import { ltreeToPath, parentPath, pathToLtree } from "../../path-encoding.js";
import {
  BLOB_GUARD_HELD_SETTING,
  BLOB_GUARD_TRY_SETTING,
  WRITE_SETTING,
} from "../../tx-settings.js";
import type {
  CpOptions,
  MkdirOptions,
  SqlClient,
  SqlParam,
} from "../../types.js";
import { FsError, FsQuotaError, SqlError } from "../../types.js";
import { BLOB_GUARD_LOCK_KEY } from "../internals/blob-guard.js";
import {
  VERSION_LOCKED_CTE,
  versionExistsColumn,
} from "../internals/bump-version.js";
import { TOMBSTONE } from "../internals/constants.js";
import { bytesKey, sha256 } from "../internals/hashes.js";
import type { PreparedBlob } from "../internals/hashes.js";
import { versionIdSql } from "../internals/version-sql.js";
import type { VersionIdParam } from "../internals/version-sql.js";
import { frozenVersionError, readOnlyError } from "./state.js";
import {
  FsWriteOpsBase,
  NODE_COUNT_HEADROOM,
  boundedBatches,
  rethrowMissingChunkTable,
} from "./write-ops.js";

/**
 * The version every fused statement writes: `$2`, a `VersionIdParam` (NULL
 * on a handle that has not resolved its version, see `fusedTarget`).
 */
const V = versionIdSql(2);

/**
 * One-statement forms of the mutations: `writeFile` (missing parents
 * included), `writeFiles`, `mkdir [-p]`, `rm [-r] [-f]`, `mv`, `cp [-r]`,
 * `appendFile`, `symlink`, `link`, `chmod`, `utimes`.
 *
 * Each `tryFused*` method runs the whole operation as one statement when it
 * succeeds: a validation CTE computes a `status` from the visible rows, the
 * `last_write_at` bump is gated on `status = 'ok'` (so a refused or no-op
 * call never touches the version row, and a frozen version still answers
 * ENOENT/ENOTDIR/... before EPERM, as the transactional path does), and
 * every INSERT reads `version_locked` (VERSION_LOCKED_CTE), so the version
 * row is locked before any entry or blob row.
 *
 * A refused call writes nothing. When its status names the error the
 * transactional path raises (same code, message and path, checked in the
 * same order), the method throws that error itself: errors cost one
 * statement too. Paths as that path reports them: the caller's path for
 * rm, mv, symlink, link and writeFiles; the internal path (rootDir
 * included) for writeFile, mkdir, cp, chmod and utimes. A status that does not settle the error (a limit that
 * needs the exact node count, a symlink to follow, a refusal on a version
 * row that is gone) returns `false` and the caller runs the transactional
 * path, which decides. Also `false`, without a statement, when the handle
 * cannot take this path (version not resolved yet, read-only, a path hidden
 * by excludes or mounts, a batch past one statement's bounds).
 *
 * An error the transactional path raises only after a first write (a
 * `mkdir -p` step ahead of the failing check) is EPERM there on a frozen
 * version: the statement reports `frozen` and the method throws EPERM then.
 *
 * The statement goes through `lockedWriteClient()`: the shared blob guard
 * (cp and mv copy blob hashes they read), the quota lock when the write
 * stores blobs under `maxWorkspaceBytes`, and then the version row lock are
 * taken by statements sent ahead of it in the same round trip, so all are
 * held before its snapshot. Every write to the version bumps that row, so
 * the snapshot already shows every write that committed, and none can
 * commit while the statement runs: it never decides from a stale row, and
 * it stays one statement under concurrent writers. Its bump then always
 * hits the row it locked, unless the row was gone when the lock ran (the
 * version was dropped): a call whose status is 'ok' and whose bump hit no
 * row throws `forgetVersionError()`.
 */
interface FusedRow {
  status: string;
  bumped: number | string;
  version_exists: boolean;
}

/** Chunk rows one statement carries at most (7 parameters a row). */
const MAX_CHUNK_ROWS = 4000;
/** Chunk text one statement carries at most. */
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;

const FILE_MODE = 0o644;
const DIR_MODE = 0o755;
const SYMLINK_MODE = 0o777;

/** Proper ancestors of `path` and `path` itself, shallowest first, no `/`. */
function componentsOf(path: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const segment of path.split("/").filter(Boolean)) {
    current = `${current}/${segment}`;
    out.push(current);
  }
  return out;
}

/** The cp(1) node limit error (`internalCp`). */
function cpTooManyError(maxCpNodes: number): Error {
  return new Error(`cp: too many nodes (exceeds limit of ${maxCpNodes})`);
}

/** Text of a missing parent (`mkdir -p` step) result row's path, decoded. */
function rowPath(ltree: string | null, fallback: string): string {
  return ltree ? ltreeToPath(ltree) : fallback;
}

interface FusedWriteFileRow extends FusedRow {
  inserted: boolean | null;
  bad_path: string | null;
  quota_current: number | string | null;
  node_count?: number | string | null;
}

/** What `tryFusedWriteFiles` wrote: internal paths. */
export interface FusedWriteFilesResult {
  created: string[];
  directories: string[];
}

/** See `FsFusedWritesBase.versionOpClient`. */
export interface VersionOpOptions {
  lock?: boolean;
  quota?: boolean;
  tryBlobGuard?: boolean;
}

export class FsFusedWritesBase extends FsWriteOpsBase {
  private fusedTarget(
    quota = false
  ): { client: SqlClient; versionId: VersionIdParam } | null {
    if (!this.permissions.write) {
      return null;
    }
    if (quota && this.txClient) {
      return null;
    }
    if (this.cachedVersionId === null) {
      // A handle that has not resolved its version: the version statement
      // finds and locks the row by label, and sets the id the statement
      // reads (`V`, with `$2` NULL).
      if (this.txClient) {
        return null;
      }
      return { client: this.resolvingWriteClient(quota), versionId: null };
    }
    return {
      client: this.lockedWriteClient(this.cachedVersionId, quota),
      versionId: this.cachedVersionId,
    };
  }

  /**
   * The client for a version op that runs as one statement (`fork`,
   * `freeze`, `renameVersion`, `deleteVersion`, `promoteTo`, `merge`, ...):
   * outside a transaction facade, each statement is a transaction of its
   * own, sent with its settings in one round trip (`queryWithSettings`).
   * On a handle that has not resolved its version, the version statement
   * resolves it in the same round trip: the op names its ids only through
   * `versionIdParam` / `versionRootIdParam` and `versionIdSql` /
   * `versionRootIdSql`.
   *
   * `lock`: the handle's version row is locked FOR NO KEY UPDATE by a
   * statement sent ahead (after the shared blob guard and, with `quota` on
   * a handle with `maxWorkspaceBytes`, the quota lock), so the op's
   * snapshot comes after every write to it that committed and none commits
   * until it ends (`lockedWriteClient`, `resolvingWriteClient`). Without:
   * marked a write (WRITE_SETTING), so the adapter resolves it after its
   * COMMIT. In a facade: the open transaction, with the quota lock taken
   * once and the version row lock ahead of each statement.
   *
   * `tryBlobGuard` (not with `lock`): the blob guard is tried exclusive
   * ahead of the statements (BLOB_GUARD_TRY_SETTING; in a facade, a
   * statement of its own), and BLOB_GUARD_HELD_SETTING says whether it was
   * taken, for a statement that deletes blobs (`blobGuardHeldSql`).
   */
  protected async versionOpClient(
    opts: VersionOpOptions = {}
  ): Promise<SqlClient> {
    const tx = this.txClient;
    if (tx) {
      if (opts.tryBlobGuard) {
        await tx.query(
          `SELECT set_config('${BLOB_GUARD_HELD_SETTING}', pg_try_advisory_xact_lock(hashtext($1), ${BLOB_GUARD_LOCK_KEY})::text, true)`,
          [this.workspaceId]
        );
      }
      if (!opts.lock) {
        return tx;
      }
      if (opts.quota) {
        await this.lockWorkspaceQuota(tx);
      }
      return this.lockedWriteClient(await this.getCurrentVersionId(tx));
    }
    if (!opts.lock) {
      return this.resolvingClient([
        [WRITE_SETTING, "on"],
        ...(opts.tryBlobGuard
          ? ([[BLOB_GUARD_TRY_SETTING, this.workspaceId]] as const)
          : []),
      ]);
    }
    const quota = opts.quota === true && this.maxWorkspaceBytes !== undefined;
    return this.cachedVersionId === null
      ? this.resolvingWriteClient(quota)
      : this.lockedWriteClient(this.cachedVersionId, quota);
  }

  /**
   * Run a version op on `versionOpClient(opts)`, mapping SQLSTATE 25006
   * (read-only handle, frozen version) to EPERM as `withWorkspace` does.
   */
  protected async withVersionOp<T>(
    opts: VersionOpOptions,
    fn: (client: SqlClient) => Promise<T>
  ): Promise<T> {
    try {
      return await fn(await this.versionOpClient(opts));
    } catch (error) {
      if (error instanceof SqlError && error.code === "25006") {
        throw readOnlyError(error);
      }
      throw error;
    }
  }

  private anyHidden(paths: string[]): boolean {
    return paths.some((p) => this.isHiddenFromReads(p));
  }

  /**
   * Nearest-ancestor rows for the paths in `pathsSql` (an ltree[] expression),
   * tombstones included: `resolveEntries`' shape (MATERIALIZED path lookup
   * as the build side of the closure join). CTE names get `prefix`; `gate`,
   * when given, is a condition on earlier CTEs under which the lookup runs
   * at all (a one-time filter: false skips the scan).
   */
  private static lookupCtes(
    pathsSql: string,
    prefix = "",
    gate = "TRUE"
  ): string {
    return `${prefix}e AS MATERIALIZED (
         SELECT path, version_id, node_type, blob_hash, symlink_target,
                mode, size_bytes
         FROM fs_entries
         WHERE workspace_id = $1 AND path = ANY(${pathsSql}) AND ${gate}
       ),
       ${prefix}lookups AS MATERIALIZED (
         SELECT DISTINCT ON (e.path) e.*
         FROM ${prefix}e e
         JOIN version_ancestors a
           ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
         WHERE a.descendant_id = ${V}
         ORDER BY e.path, a.depth ASC
       ),
       ${prefix}live AS MATERIALIZED (
         SELECT * FROM ${prefix}lookups WHERE node_type <> '${TOMBSTONE}'
       )`;
  }

  /**
   * `mkdir -p` over the components in `componentsSql` (ltree[], shallowest
   * first), as `internalMkdir` walks them: `comp` (each component and its
   * visible type, NULL when missing or a tombstone), `bad` (the first
   * component that is not a directory) and `missing_before` (a missing
   * component ahead of `bad`, which the transactional walk writes before it
   * fails). Needs `${prefix}live` over the same components.
   */
  private static mkdirPCtes(
    componentsSql: string,
    prefix: string,
    gate = "TRUE"
  ): string {
    return `comp AS MATERIALIZED (
         SELECT w.path, w.ord, l.node_type
         FROM unnest(${componentsSql}) WITH ORDINALITY AS w(path, ord)
         LEFT JOIN ${prefix}live l ON l.path = w.path
         WHERE ${gate}
       ),
       bad AS MATERIALIZED (
         SELECT path, ord FROM comp
         WHERE node_type IS NOT NULL AND node_type <> 'directory'
         ORDER BY ord LIMIT 1
       ),
       missing_before AS MATERIALIZED (
         SELECT EXISTS (
           SELECT 1 FROM comp c, bad b
           WHERE c.node_type IS NULL AND c.ord < b.ord
         ) AS v
       )`;
  }

  /** The visible (non-tombstone) subtree of `rootSql`, shape columns. */
  private visibleSubtreeSql(rootSql: string, params: SqlParam[]): string {
    const exc = this.buildExcludeClause("e.path", params.length + 1);
    params.push(...exc.params);
    const mnt = this.buildMountClause("e.path", params.length + 1);
    params.push(...mnt.params);
    return `SELECT * FROM (
         SELECT DISTINCT ON (e.path)
           e.path, e.node_type, e.blob_hash, e.symlink_target, e.mode,
           e.size_bytes
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
         WHERE e.workspace_id = $1
           AND a.descendant_id = ${V}
           AND e.path <@ ${rootSql}
           AND ${exc.sql}
           AND ${mnt.sql}
         ORDER BY e.path, a.depth ASC
       ) sub WHERE sub.node_type <> '${TOMBSTONE}'`;
  }

  /** EXISTS over the visible children of `dirSql` (listVisibleChildren). */
  private hasVisibleChildrenSql(dirSql: string, params: SqlParam[]): string {
    const exc = this.buildExcludeClause("e.path", params.length + 1);
    params.push(...exc.params);
    const mnt = this.buildMountClause("e.path", params.length + 1);
    params.push(...mnt.params);
    return `EXISTS (
         SELECT 1 FROM (
           SELECT DISTINCT ON (e.path) e.node_type
           FROM fs_entries e
           JOIN version_ancestors a
             ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
           WHERE e.workspace_id = $1
             AND a.descendant_id = ${V}
             AND e.path <@ ${dirSql}
             AND e.path != ${dirSql}
             AND nlevel(e.path) = nlevel(${dirSql}) + 1
             AND ${exc.sql}
             AND ${mnt.sql}
           ORDER BY e.path, a.depth ASC
         ) c WHERE c.node_type <> '${TOMBSTONE}'
       )`;
  }

  private static readonly UPSERT_ENTRY = `ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = EXCLUDED.blob_hash,
           node_type = EXCLUDED.node_type,
           symlink_target = EXCLUDED.symlink_target,
           mode = EXCLUDED.mode,
           size_bytes = EXCLUDED.size_bytes,
           mtime = now()`;

  /**
   * The `last_write_at` bump, gated on `gate` (a refused or no-op call does
   * not touch the version row, so a frozen version answers its path errors
   * first). The row is already locked by this transaction.
   */
  private static bump(gate: string): string {
    return `version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = ${V} AND ${gate}
         RETURNING 1
       )`;
  }

  private static readonly BUMP_OK = FsFusedWritesBase.bump(
    "EXISTS (SELECT 1 FROM validation WHERE status = 'ok')"
  );

  /** Result columns every fused statement ends with. */
  private static readonly TAIL = `version_locked.bumped,
         ${versionExistsColumn("$1", V)}`;

  /** Whether the (locked) version row is frozen, read only on a refusal. */
  private static readonly FROZEN = `CASE WHEN validation.status = 'ok' THEN false
           ELSE COALESCE((SELECT frozen_at IS NOT NULL FROM fs_versions
                          WHERE workspace_id = $1 AND id = ${V}), false)
         END AS frozen`;

  /**
   * A fused statement that had something to write: it wrote, unless its
   * bump hit no row because the version row is gone (`forgetVersionError`).
   */
  private wrote(row: { bumped: number | string }): true {
    if (Number(row.bumped) > 0) {
      return true;
    }
    throw this.forgetVersionError();
  }

  private checkOk(row: FusedRow): boolean {
    return row.status === "ok" && this.wrote(row);
  }

  /**
   * The chunk index rows of `blobs` (text blobs this statement stores) as a
   * data-modifying CTE, `chunkBlobs`' work in the same statement: a blob
   * that already has chunk rows gets none (its probe), the rest get
   * `chunkMarkdown`'s rows, gated on the bump like every insert. Their
   * foreign key is checked at the end of the statement, after the blob
   * insert. "" when chunking is off or nothing is to chunk; `null` when the
   * rows pass one statement's bounds (the transactional path splits them).
   */
  private chunksCte(
    params: SqlParam[],
    blobs: { hash: Uint8Array; text: string | null }[]
  ): string | null {
    const { chunking } = this;
    if (!chunking) {
      return "";
    }
    const values: string[] = [];
    let bytes = 0;
    for (const { hash, text } of blobs) {
      if (!text) {
        continue;
      }
      for (const chunk of chunkMarkdown(text, chunking)) {
        bytes += chunk.content.length;
        const at = params.length + 1;
        values.push(
          `($${at}::bytea, $${at + 1}::int, $${at + 2}::int, $${at + 3}::int, $${at + 4}::text, $${at + 5}::text, $${at + 6}::bytea)`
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
    }
    if (values.length > MAX_CHUNK_ROWS || bytes > MAX_CHUNK_BYTES) {
      return null;
    }
    if (values.length === 0) {
      return "";
    }
    return `chunks_written AS (
         INSERT INTO fs_blob_chunks
           (workspace_id, blob_hash, chunk_index, start_line, end_line,
            heading_path, content, content_hash)
         SELECT $1, c.hash, c.chunk_index, c.start_line, c.end_line,
                c.heading_path, c.content, c.content_hash
         FROM (VALUES ${values.join(", ")})
           AS c(hash, chunk_index, start_line, end_line, heading_path,
                content, content_hash)
         CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
           AND NOT EXISTS (
             SELECT 1 FROM fs_blob_chunks x
             WHERE x.workspace_id = $1 AND x.blob_hash = c.hash
           )
         ON CONFLICT (workspace_id, blob_hash, chunk_index) DO NOTHING
       ),`;
  }

  /** `runFused`, with the chunk table's missing-table error explained. */
  private async runFusedChunked<T>(
    client: SqlClient,
    text: string,
    params: SqlParam[]
  ): Promise<T> {
    try {
      return await runFused<T>(client, text, params);
    } catch (error) {
      if (this.chunking) {
        rethrowMissingChunkTable(error);
      }
      throw error;
    }
  }

  // -- writeFile --------------------------------------------------------------

  /**
   * Directories this handle's one-statement writeFile saw as directories
   * (internal paths): a write into one of them sends the statement without
   * the ancestor lookups (less to plan). Only a hint: the statement still
   * checks the parent, and a parent that is gone since costs one more
   * statement, the full form.
   */
  private readonly knownDirs = new Set<string>();

  /**
   * `writeFile` in one statement: the blob, the entry (mode 0644) and, when
   * the parent is missing, every missing directory above it, as the
   * transactional path's `mkdir -p` of the parent does. The ancestors are
   * looked up only when the parent is not a visible directory, and are not
   * in the statement at all when the parent is a known directory
   * (`knownDirs`). Under `maxWorkspaceBytes` the quota lock is taken ahead
   * of the version row (`lockedWriteClient(.., true)`) and the quota check
   * comes first, as in `internalWriteFile`. With `chunking`, the chunk rows
   * go in the same statement (`chunksCte`). Throws every error that path
   * throws for a status; `false` when the transactional path must run (a
   * transaction facade, the node count near `maxFiles`, too many chunk
   * rows).
   *
   * `createOnly` (writeFileWithBase with a `null` base): write only when
   * nothing is visible at `path` and no ancestor the version reads through
   * can still change (every one frozen or deleted), else `false` with
   * nothing written. With a live ancestor, a write to it could make a file
   * visible after this statement's snapshot; the transactional path locks
   * the ancestors first.
   */
  protected async tryFusedWriteFile(
    path: string,
    content: string | Uint8Array,
    createOnly = false
  ): Promise<boolean> {
    if (this.txClient) {
      return false;
    }
    const quota = this.maxWorkspaceBytes;
    const target = this.fusedTarget(quota !== undefined);
    if (!target || path === "/") {
      return false;
    }
    this.validatePathDepth(path);
    const isText = typeof content === "string";
    const bytes = isText ? new TextEncoder().encode(content) : content;
    const sizeBytes = bytes.byteLength;
    if (sizeBytes > this.maxFileSize) {
      throw new Error(
        `File too large: ${sizeBytes} bytes exceeds maximum of ${this.maxFileSize} bytes`
      );
    }
    const parent = parentPath(path);
    const ancestors = parent === "/" ? [] : componentsOf(parent);
    if (this.anyHidden([path, ...ancestors])) {
      return false;
    }
    // Without headroom in a cached count (a new handle, or near maxFiles)
    // the statement counts the nodes itself (`statementNodeCheck`).
    const optimistic = this.tryOptimisticNodeCountIncrement();
    let row: FusedWriteFileRow;
    try {
      const hash = sha256(bytes);
      const blob = { hash, isText, content, sizeBytes };
      const known = parent === "/" || this.knownDirs.has(parent);
      const first = await this.fusedWriteFileStatement(
        target,
        path,
        blob,
        known ? null : ancestors,
        optimistic,
        createOnly
      );
      if (first === null) {
        if (optimistic) {
          this.decrementCachedNodeCount();
        }
        return false;
      }
      row = first;
      if (row.status === "missing") {
        // The known parent is gone: the form that creates it.
        this.knownDirs.delete(parent);
        row = (await this.fusedWriteFileStatement(
          target,
          path,
          blob,
          ancestors,
          optimistic,
          createOnly
        ))!;
      }
    } catch (error) {
      if (optimistic) {
        this.decrementCachedNodeCount();
      }
      throw error;
    }
    const added = row.status === "ok" && row.inserted === true;
    if (optimistic) {
      if (!added) {
        this.decrementCachedNodeCount();
      }
    } else if (row.node_count !== null && row.node_count !== undefined) {
      this.cachedNodeCount = Number(row.node_count) + (added ? 1 : 0);
    }
    if (row.status === "limit") {
      // At maxFiles: the transactional path counts again and refuses.
      return false;
    }
    if (row.status === "ok") {
      this.wrote(row);
      if (this.knownDirs.size >= 1024) {
        this.knownDirs.clear();
      }
      this.knownDirs.add(parent);
      return true;
    }
    // The fast path always reported a refusal on a dropped version itself.
    if (row.version_exists === false) {
      throw this.forgetVersionError();
    }
    switch (row.status) {
      case "quota": {
        throw new FsQuotaError(
          "workspace byte quota exceeded",
          path,
          quota!,
          Number(row.quota_current),
          sizeBytes
        );
      }
      case "eisdir": {
        throw new FsError(
          "EISDIR",
          "illegal operation on a directory, open",
          path
        );
      }
      case "enotdir": {
        throw new FsError("ENOTDIR", "not a directory, open", path);
      }
      case "enoent": {
        throw new FsError("ENOENT", "no such file or directory, open", path);
      }
      case "mkdir_enotdir": {
        throw new FsError(
          "ENOTDIR",
          "not a directory, mkdir",
          rowPath(row.bad_path, parent)
        );
      }
      default: {
        return false;
      }
    }
  }

  /**
   * The writeFile statement. `ancestors` (the parent's components): the
   * full form, which creates a missing parent; `null`: the parent is
   * expected to be a directory, and status 'missing' reports it is not
   * there (nothing written). `null` when the chunk rows do not fit.
   */
  private async fusedWriteFileStatement(
    target: { client: SqlClient; versionId: VersionIdParam },
    path: string,
    blob: {
      hash: Uint8Array;
      isText: boolean;
      content: string | Uint8Array;
      sizeBytes: number;
    },
    ancestors: string[] | null,
    optimistic: boolean,
    createOnly = false
  ): Promise<FusedWriteFileRow | null> {
    const ws = this.workspaceId;
    const quota = this.maxWorkspaceBytes;
    const parent = parentPath(path);
    const params: SqlParam[] = [
      ws,
      target.versionId,
      pathToLtree(parent, ws),
      pathToLtree(path, ws),
      blob.hash,
      blob.isText ? blob.content : null,
      blob.isText ? null : blob.content,
      blob.sizeBytes,
      FILE_MODE,
    ];
    let missingParent = `WHEN p IS NULL THEN '${parent === "/" ? "enoent" : "missing"}'`;
    let ancestorCtes = "";
    let dirsWritten = "";
    let badColumn = "NULL::text AS bad_path";
    if (ancestors !== null) {
      params.push(ancestors.map((a) => pathToLtree(a, ws)));
      const anc = `$${params.length}::ltree[]`;
      const gate = "(SELECT p FROM pt) IS NULL";
      ancestorCtes = `${FsFusedWritesBase.lookupCtes(anc, "a_", gate)},
         ${FsFusedWritesBase.mkdirPCtes(anc, "a_", gate)},`;
      missingParent = `WHEN cardinality(${anc}) = 0 THEN 'enoent'
             WHEN EXISTS (SELECT 1 FROM bad) THEN 'mkdir_enotdir'
             WHEN t = 'directory' THEN 'refused'`;
      dirsWritten = `dirs_written AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, ${V}, c.path, NULL, 'directory', NULL, ${DIR_MODE}, 0, now()
           FROM comp c CROSS JOIN version_locked
           WHERE version_locked.bumped > 0 AND c.node_type IS NULL
           ${FsFusedWritesBase.UPSERT_ENTRY}
         ),`;
      badColumn = "(SELECT path::text FROM bad) AS bad_path";
    }
    let quotaCtes = "";
    let quotaCheck = "";
    let quotaColumn = "NULL::bigint AS quota_current";
    if (quota !== undefined) {
      params.push(quota);
      quotaCtes = `quota AS MATERIALIZED (
           SELECT COALESCE(SUM(size_bytes), 0) AS current
           FROM fs_blobs WHERE workspace_id = $1
         ),
         quota_new AS MATERIALIZED (
           SELECT NOT EXISTS (
             SELECT 1 FROM fs_blobs WHERE workspace_id = $1 AND hash = $5
           ) AS v
         ),`;
      quotaCheck = `WHEN (SELECT v FROM quota_new)
               AND (SELECT current FROM quota) + $8::bigint > $${params.length}::bigint
             THEN 'quota'`;
      quotaColumn = "(SELECT current FROM quota) AS quota_current";
    }
    const nodes = this.statementNodeCheck(V, params, optimistic);
    // The file is new: no visible entry at the path.
    const limit = `WHEN ${nodes.atLimit("t IS NULL")} THEN 'limit'`;
    const chunks = this.chunksCte(params, [
      { hash: blob.hash, text: blob.isText ? (blob.content as string) : null },
    ]);
    if (chunks === null) {
      return null;
    }
    // Ahead of every other check: whatever else is wrong, the
    // transactional path decides.
    const existsCheck = createOnly
      ? `WHEN t IS NOT NULL THEN 'exists'
           WHEN EXISTS (
             SELECT 1 FROM version_ancestors a
             JOIN fs_versions v
               ON v.workspace_id = $1 AND v.id = a.ancestor_id
             WHERE a.workspace_id = $1 AND a.descendant_id = ${V}
               AND a.ancestor_id <> ${V}
               AND v.frozen_at IS NULL AND v.deleted_at IS NULL
           ) THEN 'exists'`
      : "";
    return this.runFusedChunked<FusedWriteFileRow>(
      target.client,
      `WITH ${FsFusedWritesBase.lookupCtes("ARRAY[$3::ltree, $4::ltree]")},
       pt AS MATERIALIZED (
         SELECT (SELECT node_type FROM live WHERE path = $3::ltree) AS p,
                (SELECT node_type FROM live WHERE path = $4::ltree) AS t
       ),
       ${ancestorCtes}
       ${quotaCtes}
       ${nodes.cte}
       validation AS MATERIALIZED (
         SELECT CASE
           ${existsCheck}
           ${quotaCheck}
           WHEN p = 'directory' THEN
             CASE WHEN t = 'directory' THEN 'eisdir' ${limit} ELSE 'ok' END
           WHEN p IS NOT NULL THEN 'enotdir'
           ${missingParent}
           ${limit}
           ELSE 'ok'
         END AS status
         FROM pt
       ),
       ${FsFusedWritesBase.BUMP_OK},
       ${VERSION_LOCKED_CTE},
       blob_upsert AS (
         INSERT INTO fs_blobs (workspace_id, hash, content, binary_data, size_bytes)
         SELECT $1, $5, $6, $7, $8
         FROM version_locked WHERE bumped > 0
         ON CONFLICT (workspace_id, hash) DO NOTHING
         RETURNING 1
       ),
       ${chunks}
       ${dirsWritten}
       entry_upsert AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, ${V}, $4::ltree, $5, 'file', NULL, $9, $8, now()
         FROM version_locked WHERE bumped > 0
         ${FsFusedWritesBase.UPSERT_ENTRY}
         RETURNING (xmax = 0) AS inserted
       )
       SELECT validation.status,
              (SELECT inserted FROM entry_upsert) AS inserted,
              ${badColumn},
              ${quotaColumn},
              ${nodes.column("validation.status = 'ok' AND (SELECT t FROM pt) IS NULL")},
              ${FsFusedWritesBase.TAIL}
       FROM validation CROSS JOIN version_locked`,
      params
    );
  }

  // -- writeFiles -------------------------------------------------------------

  /**
   * `writeFiles` after its argument checks, in one statement: lookups of
   * every target and ancestor, the per-path checks in the transactional
   * order (ENOTDIR for a non-directory ancestor, then EISDIR, first path
   * first), the node count against the cached headroom, the quota check,
   * blobs, missing parent directories and entries. `paths` are internal and
   * sorted; `ancestors` their missing-or-not ancestors. `null` when the
   * batch takes the transactional path: more than one statement's worth of
   * rows or bytes (`boundedBatches`, chunk rows), a hidden path, the node
   * count near `maxFiles`.
   */
  protected async tryFusedWriteFiles(
    paths: string[],
    targets: Map<string, PreparedBlob>,
    ancestors: string[]
  ): Promise<FusedWriteFilesResult | null> {
    const quota = this.maxWorkspaceBytes;
    if (paths.length > 4000) {
      return null;
    }
    // The nodes the batch may add: the cached headroom, or (no count cached,
    // e.g. a new handle) what is left past the statement's own count.
    const cachedBudget = this.nodeBudget();
    const counting = cachedBudget === null;
    const target = this.fusedTarget(quota !== undefined);
    if (!target || this.anyHidden([...ancestors, ...paths])) {
      return null;
    }
    const seen = new Set<string>();
    const firsts: boolean[] = paths.map((p) => {
      const key = bytesKey(targets.get(p)!.hash);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
    const blobs = paths.filter((_, i) => firsts[i]).map((p) => targets.get(p)!);
    let batches = 0;
    for (const _ of boundedBatches(blobs, 1000, (b) => b.sizeBytes)) {
      batches++;
    }
    if (batches > 1) {
      return null;
    }

    const ws = this.workspaceId;
    const ancestorLts = ancestors.map((a) => pathToLtree(a, ws));
    const params: SqlParam[] = [
      ws,
      target.versionId,
      [...paths.map((p) => pathToLtree(p, ws)), ...ancestorLts],
      ancestorLts,
      cachedBudget ?? this.maxFiles - NODE_COUNT_HEADROOM,
    ];
    const values = paths.map((p, i) => {
      const blob = targets.get(p)!;
      const at = params.length + 1;
      const first = firsts[i]!;
      params.push(
        pathToLtree(p, ws),
        blob.hash,
        first ? blob.text : null,
        first ? blob.binary : null,
        blob.sizeBytes
      );
      return `(${i + 1}, $${at}::ltree, $${at + 1}::bytea, $${at + 2}::text, $${at + 3}::bytea, $${at + 4}::bigint, ${first})`;
    });
    let quotaCtes = "";
    let quotaCheck = "";
    let quotaColumns =
      "NULL::int AS quota_ord, NULL::bigint AS quota_before, NULL::bigint AS quota_size";
    if (quota !== undefined) {
      params.push(quota);
      const q = `$${params.length}::bigint`;
      quotaCtes = `quota AS MATERIALIZED (
           SELECT COALESCE(SUM(size_bytes), 0) AS current
           FROM fs_blobs WHERE workspace_id = $1
         ),
         quota_over AS MATERIALIZED (
           SELECT x.ord, x.size_bytes,
                  (SELECT current FROM quota) + x.run - x.size_bytes AS before
           FROM (
             SELECT i.ord, i.size_bytes,
                    sum(i.size_bytes) OVER (ORDER BY i.ord) AS run
             FROM input i
             WHERE i.first AND NOT EXISTS (
               SELECT 1 FROM fs_blobs b
               WHERE b.workspace_id = $1 AND b.hash = i.hash
             )
           ) x
           WHERE (SELECT current FROM quota) + x.run > ${q}
           ORDER BY x.ord LIMIT 1
         ),`;
      quotaCheck = "WHEN EXISTS (SELECT 1 FROM quota_over) THEN 'quota'";
      quotaColumns = `(SELECT ord FROM quota_over) AS quota_ord,
                (SELECT before FROM quota_over) AS quota_before,
                (SELECT size_bytes FROM quota_over) AS quota_size`;
    }

    const budget = counting
      ? "($5::int - (SELECT n FROM node_count))"
      : "$5::int";
    const countCte = counting
      ? `node_count AS MATERIALIZED (SELECT ${this.visibleCountSql(V, params)} AS n),`
      : "";
    const countColumn = counting
      ? "CASE WHEN validation.status = 'ok' THEN (SELECT n FROM node_count) END"
      : "NULL::int";
    const chunks = this.chunksCte(
      params,
      blobs.map((b) => ({ hash: b.hash, text: b.text }))
    );
    if (chunks === null) {
      return null;
    }
    const row = await this.runFusedChunked<
      FusedRow & {
        bad_ord: number | null;
        created: number[] | null;
        dirs: string[] | null;
        quota_ord: number | null;
        quota_before: number | string | null;
        quota_size: number | string | null;
        node_count: number | string | null;
      }
    >(
      target.client,
      `WITH input(ord, path, hash, content, binary_data, size_bytes, first) AS (
         VALUES ${values.join(", ")}
       ),
       ${FsFusedWritesBase.lookupCtes("$3::ltree[]")},
       bad_anc AS MATERIALIZED (
         SELECT path FROM live
         WHERE node_type <> 'directory' AND path = ANY($4::ltree[])
       ),
       bad AS MATERIALIZED (
         SELECT i.ord,
                CASE WHEN EXISTS (SELECT 1 FROM bad_anc b WHERE b.path @> i.path)
                     THEN 'enotdir' ELSE 'eisdir' END AS kind
         FROM input i
         WHERE EXISTS (SELECT 1 FROM bad_anc b WHERE b.path @> i.path)
            OR EXISTS (
              SELECT 1 FROM live l
              WHERE l.path = i.path AND l.node_type = 'directory'
            )
         ORDER BY i.ord LIMIT 1
       ),
       missing_dirs AS MATERIALIZED (
         SELECT a.path FROM unnest($4::ltree[]) AS a(path)
         WHERE NOT EXISTS (SELECT 1 FROM live l WHERE l.path = a.path)
       ),
       created AS MATERIALIZED (
         SELECT i.ord FROM input i
         WHERE NOT EXISTS (SELECT 1 FROM live l WHERE l.path = i.path)
       ),
       ${quotaCtes}
       ${countCte}
       validation AS MATERIALIZED (
         SELECT CASE
           WHEN EXISTS (SELECT 1 FROM bad) THEN (SELECT kind FROM bad)
           WHEN (SELECT count(*) FROM created)
                + (SELECT count(*) FROM missing_dirs) >= GREATEST(${budget}, 1)
             THEN 'count'
           ${quotaCheck}
           ELSE 'ok'
         END AS status
       ),
       ${FsFusedWritesBase.BUMP_OK},
       ${VERSION_LOCKED_CTE},
       blob_upsert AS (
         INSERT INTO fs_blobs (workspace_id, hash, content, binary_data, size_bytes)
         SELECT $1, i.hash, i.content, i.binary_data, i.size_bytes
         FROM input i CROSS JOIN version_locked
         WHERE i.first AND version_locked.bumped > 0
         ON CONFLICT (workspace_id, hash) DO NOTHING
         RETURNING 1
       ),
       ${chunks}
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, ${V}, w.path, w.hash, w.node_type, NULL, w.mode, w.size_bytes,
                now()
         FROM (
           SELECT m.path, NULL::bytea AS hash, 'directory' AS node_type,
                  ${DIR_MODE} AS mode, 0::bigint AS size_bytes
           FROM missing_dirs m
           UNION ALL
           SELECT i.path, i.hash, 'file', ${FILE_MODE}, i.size_bytes
           FROM input i
         ) w
         CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ORDER BY w.path
         ${FsFusedWritesBase.UPSERT_ENTRY}
       )
       SELECT validation.status,
              (SELECT ord FROM bad) AS bad_ord,
              (SELECT array_agg(ord) FROM created) AS created,
              (SELECT array_agg(path::text) FROM missing_dirs) AS dirs,
              ${quotaColumns},
              ${countColumn} AS node_count,
              ${FsFusedWritesBase.TAIL}
       FROM validation CROSS JOIN version_locked`,
      params
    );
    if (row.status === "ok") {
      this.wrote(row);
      // Array.from: Bun SQL returns an int4[] as an Int32Array.
      const created = Array.from(
        row.created ?? [],
        (o) => paths[Number(o) - 1]!
      );
      const directories = Array.from(row.dirs ?? [], (d) => ltreeToPath(d));
      if (row.node_count !== null && row.node_count !== undefined) {
        this.cachedNodeCount = Number(row.node_count);
      }
      this.addCachedNodes(created.length + directories.length);
      return { created, directories };
    }
    // The transactional batch locks the version row before any check.
    if (row.version_exists === false) {
      throw this.forgetVersionError();
    }
    const at = (ord: number | null) => this.toUserPath(paths[Number(ord) - 1]!);
    switch (row.status) {
      case "enotdir": {
        throw new FsError("ENOTDIR", "not a directory, open", at(row.bad_ord));
      }
      case "eisdir": {
        throw new FsError(
          "EISDIR",
          "illegal operation on a directory, open",
          at(row.bad_ord)
        );
      }
      case "quota": {
        throw new FsQuotaError(
          "workspace byte quota exceeded",
          at(row.quota_ord),
          quota!,
          Number(row.quota_before),
          Number(row.quota_size)
        );
      }
      default: {
        return null;
      }
    }
  }

  // -- mkdir ------------------------------------------------------------------

  /**
   * `mkdir` (EEXIST/ENOENT/ENOTDIR checks + insert) or `mkdir -p` (every
   * missing component, or nothing when all exist) in one statement.
   */
  protected async tryFusedMkdir(
    path: string,
    options: MkdirOptions | undefined
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (!target || path === "/") {
      return false;
    }
    this.validatePathDepth(path);
    const recursive = options?.recursive ?? false;
    const ws = this.workspaceId;

    if (!recursive) {
      const parent = parentPath(path);
      if (this.anyHidden([path, parent])) {
        return false;
      }
      const row = await runFused<FusedRow>(
        target.client,
        `WITH ${FsFusedWritesBase.lookupCtes("ARRAY[$3::ltree, $4::ltree]")},
         validation AS MATERIALIZED (
           SELECT CASE
             WHEN EXISTS (SELECT 1 FROM live WHERE path = $4::ltree) THEN 'eexist'
             WHEN NOT EXISTS (SELECT 1 FROM live WHERE path = $3::ltree)
               THEN 'enoent'
             WHEN (SELECT node_type FROM live WHERE path = $3::ltree)
                  <> 'directory' THEN 'enotdir'
             ELSE 'ok'
           END AS status
         ),
         ${FsFusedWritesBase.BUMP_OK},
         ${VERSION_LOCKED_CTE},
         written AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, ${V}, $4::ltree, NULL, 'directory', NULL, ${DIR_MODE}, 0, now()
           FROM version_locked
           WHERE bumped > 0
           ${FsFusedWritesBase.UPSERT_ENTRY}
         )
         SELECT validation.status, ${FsFusedWritesBase.TAIL}
         FROM validation CROSS JOIN version_locked`,
        [ws, target.versionId, pathToLtree(parent, ws), pathToLtree(path, ws)]
      );
      if (row.status === "ok") {
        return this.wrote(row);
      }
      return refuse(
        row,
        {
          eexist: new FsError("EEXIST", "file already exists, mkdir", path),
          enoent: new FsError(
            "ENOENT",
            "no such file or directory, mkdir",
            path
          ),
          enotdir: new FsError("ENOTDIR", "not a directory, mkdir", path),
        }[row.status]
      );
    }

    const paths = componentsOf(path);
    if (this.anyHidden(paths)) {
      return false;
    }
    const row = await runFused<
      FusedRow & {
        needed: number | string;
        bad_path: string | null;
        missing_before: boolean;
        frozen: boolean;
      }
    >(
      target.client,
      `WITH ${FsFusedWritesBase.lookupCtes("$3::ltree[]")},
       ${FsFusedWritesBase.mkdirPCtes("$3::ltree[]", "")},
       validation AS MATERIALIZED (
         SELECT CASE WHEN EXISTS (SELECT 1 FROM bad) THEN 'enotdir'
                     ELSE 'ok' END AS status
       ),
       missing AS MATERIALIZED (
         SELECT c.path FROM comp c CROSS JOIN validation
         WHERE validation.status = 'ok' AND c.node_type IS NULL
       ),
       ${FsFusedWritesBase.bump("EXISTS (SELECT 1 FROM missing)")},
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, ${V}, m.path, NULL, 'directory', NULL, ${DIR_MODE}, 0, now()
         FROM missing m CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ${FsFusedWritesBase.UPSERT_ENTRY}
       )
       SELECT validation.status,
              (SELECT count(*) FROM missing) AS needed,
              (SELECT path::text FROM bad) AS bad_path,
              (SELECT v FROM missing_before) AS missing_before,
              ${FsFusedWritesBase.FROZEN},
              ${FsFusedWritesBase.TAIL}
       FROM validation CROSS JOIN version_locked`,
      [ws, target.versionId, paths.map((p) => pathToLtree(p, ws))]
    );
    if (row.status !== "ok") {
      const error = new FsError(
        "ENOTDIR",
        "not a directory, mkdir",
        rowPath(row.bad_path, path)
      );
      return refuse(row, row.missing_before ? afterWrite(row, error) : error);
    }
    return Number(row.needed) === 0 || this.wrote(row);
  }

  // -- rm ---------------------------------------------------------------------

  /**
   * `rm` without `deleteVersionRoot`: a missing path with `force` returns
   * without writing; a file, symlink or (non-recursive) empty directory gets
   * a tombstone; `recursive` tombstones the visible subtree.
   */
  protected async tryFusedRm(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    userPath: string
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (!target || path === "/" || this.anyHidden([path])) {
      return false;
    }
    const ws = this.workspaceId;
    const recursive = options?.recursive === true;
    const params: SqlParam[] = [ws, target.versionId, pathToLtree(path, ws)];
    const targets = recursive
      ? `SELECT s.path FROM (${this.visibleSubtreeSql("$3::ltree", params)}) s
         WHERE EXISTS (SELECT 1 FROM validation WHERE status = 'ok')`
      : `SELECT $3::ltree AS path FROM validation WHERE status = 'ok'`;
    const enotempty = recursive
      ? ""
      : `WHEN (SELECT node_type FROM live) = 'directory'
              AND ${this.hasVisibleChildrenSql("$3::ltree", params)}
           THEN 'enotempty'`;
    const row = await runFused<FusedRow>(
      target.client,
      `WITH ${FsFusedWritesBase.lookupCtes("ARRAY[$3::ltree]")},
       validation AS MATERIALIZED (
         SELECT CASE
           WHEN NOT EXISTS (SELECT 1 FROM live) THEN 'enoent'
           ${enotempty}
           ELSE 'ok'
         END AS status
       ),
       targets AS MATERIALIZED (${targets}),
       ${FsFusedWritesBase.BUMP_OK},
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type, mode,
            size_bytes, mtime)
         SELECT $1, ${V}, t.path, NULL, '${TOMBSTONE}', 0, 0, now()
         FROM targets t CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = NULL,
           node_type = '${TOMBSTONE}',
           symlink_target = NULL,
           mode = 0,
           size_bytes = 0,
           mtime = now()
       )
       SELECT validation.status, ${FsFusedWritesBase.TAIL}
       FROM validation CROSS JOIN version_locked`,
      params
    );
    if (row.status === "enoent" && options?.force) {
      return true;
    }
    if (row.status === "ok") {
      return this.wrote(row);
    }
    return refuse(
      row,
      {
        enoent: new FsError(
          "ENOENT",
          "no such file or directory, rm",
          userPath
        ),
        enotempty: new FsError(
          "ENOTEMPTY",
          "directory not empty, rm",
          userPath
        ),
      }[row.status]
    );
  }

  // -- mv ---------------------------------------------------------------------

  /**
   * `mv` in one statement: the destination gets the source's visible subtree
   * (the source itself for a file or symlink), the source subtree gets
   * tombstones, in one INSERT (the two path sets are disjoint once the
   * checks pass, so no row is written twice).
   */
  protected async tryFusedMv(
    src: string,
    dest: string,
    userSrc: string,
    userDest: string
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (!target) {
      return false;
    }
    if (dest === src || dest.startsWith(`${src}/`)) {
      throw new FsError(
        "EINVAL",
        "cannot move to a subdirectory of itself, mv",
        userSrc
      );
    }
    if (src === "/" || dest === "/") {
      return false;
    }
    const destParent = parentPath(dest);
    if (this.anyHidden([src, destParent, dest])) {
      return false;
    }
    const ws = this.workspaceId;
    const params: SqlParam[] = [
      ws,
      target.versionId,
      pathToLtree(src, ws),
      pathToLtree(destParent, ws),
      pathToLtree(dest, ws),
    ];
    const destHasChildren = this.hasVisibleChildrenSql("$5::ltree", params);
    const moved = this.visibleSubtreeSql("$3::ltree", params);
    const row = await runFused<FusedRow>(
      target.client,
      `WITH ${FsFusedWritesBase.lookupCtes(
        "ARRAY[$3::ltree, $4::ltree, $5::ltree]"
      )},
       types AS MATERIALIZED (
         SELECT (SELECT node_type FROM live WHERE path = $3::ltree) AS s,
                (SELECT node_type FROM live WHERE path = $4::ltree) AS p,
                (SELECT node_type FROM live WHERE path = $5::ltree) AS d
       ),
       validation AS MATERIALIZED (
         SELECT CASE
           WHEN s IS NULL THEN 'enoent_src'
           WHEN p IS NULL THEN 'enoent_dest'
           WHEN p <> 'directory' THEN 'enotdir_dest'
           WHEN d = 'directory' AND s <> 'directory' THEN 'eisdir_dest'
           WHEN d IS NOT NULL AND d <> 'directory' AND s = 'directory'
             THEN 'enotdir_over'
           WHEN d = 'directory' AND ${destHasChildren} THEN 'enotempty'
           ELSE 'ok'
         END AS status
         FROM types
       ),
       moved AS MATERIALIZED (
         SELECT m.* FROM (${moved}) m
         WHERE EXISTS (SELECT 1 FROM validation WHERE status = 'ok')
       ),
       ${FsFusedWritesBase.BUMP_OK},
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, ${V}, w.path, w.blob_hash, w.node_type, w.symlink_target,
                w.mode, w.size_bytes, now()
         FROM (
           SELECT CASE WHEN m.path = $3::ltree THEN $5::ltree
                       ELSE $5::ltree || subpath(m.path, nlevel($3::ltree))
                  END AS path,
                  m.blob_hash, m.node_type, m.symlink_target, m.mode,
                  m.size_bytes
           FROM moved m
           UNION ALL
           SELECT m.path, NULL, '${TOMBSTONE}', NULL, 0, 0 FROM moved m
         ) w
         CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ${FsFusedWritesBase.UPSERT_ENTRY}
       )
       SELECT validation.status, ${FsFusedWritesBase.TAIL}
       FROM validation CROSS JOIN version_locked`,
      params
    );
    if (row.status === "ok") {
      return this.wrote(row);
    }
    return refuse(
      row,
      {
        enoent_src: new FsError(
          "ENOENT",
          "no such file or directory, mv",
          userSrc
        ),
        enoent_dest: new FsError(
          "ENOENT",
          "no such file or directory, mv",
          userDest
        ),
        enotdir_dest: new FsError("ENOTDIR", "not a directory, mv", userDest),
        eisdir_dest: new FsError(
          "EISDIR",
          "cannot overwrite directory with non-directory, mv",
          userDest
        ),
        enotdir_over: new FsError(
          "ENOTDIR",
          "cannot overwrite non-directory with directory, mv",
          userDest
        ),
        enotempty: new FsError(
          "ENOTEMPTY",
          "directory not empty, mv",
          userDest
        ),
      }[row.status]
    );
  }

  // -- cp ---------------------------------------------------------------------

  /**
   * `cp` in one statement: a file (sharing its blob), a symlink, or with
   * `recursive` a directory's visible subtree (sharing blobs) onto a missing
   * destination (its missing parents created, as `internalCp`'s `mkdir -p`
   * does) or an empty directory. A non-empty destination directory (a
   * per-child merge), an empty file without a blob and a copy past the
   * cached node-count headroom take the transactional path. Node count as
   * `internalCp`: a file copied onto a missing destination counts one node;
   * a symlink copy counts none; a directory copy is checked against
   * `maxFiles` (and `maxCpNodes`) when it copies a file. Without
   * `recursive` the statement has no directory parts (less to plan).
   */
  protected async tryFusedCp(
    src: string,
    dest: string,
    options?: CpOptions
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (!target || this.maxCpNodes < 1) {
      return false;
    }
    if (dest === src || dest.startsWith(`${src}/`)) {
      throw new FsError(
        "EINVAL",
        "cannot copy to a subdirectory of itself, cp",
        src
      );
    }
    if (
      dest === "/" ||
      dest.split("/").filter(Boolean).length > this.maxDepth
    ) {
      return false;
    }
    const destParent = parentPath(dest);
    const components = componentsOf(dest);
    if (this.anyHidden([src, ...components])) {
      return false;
    }
    // Without headroom in a cached count (a new handle, or near maxFiles)
    // the statement counts the nodes itself (`statementNodeCheck`).
    const optimistic = this.tryOptimisticNodeCountIncrement();
    const ws = this.workspaceId;
    const recursive = options?.recursive === true;
    const params: SqlParam[] = [
      ws,
      target.versionId,
      pathToLtree(src, ws),
      pathToLtree(destParent, ws),
      pathToLtree(dest, ws),
    ];
    // The directory parts, with `recursive` only.
    let dirCtes = "";
    let dirStatus = "WHEN t.s = 'directory' THEN 'eisdir_src'";
    let dirRows = "";
    let dirColumns = `0 AS copied, NULL::text AS bad_path,
                NULL::boolean AS missing_before, false AS frozen`;
    let countsJoin = "";
    // The nodes a directory copy may add: the cached headroom, or what is
    // left under maxFiles past the statement's own count.
    let budget = "$8::int";
    if (recursive) {
      params.push(
        components.map((c) => pathToLtree(c, ws)),
        this.maxCpNodes,
        optimistic
          ? (this.nodeBudget() ?? 0)
          : this.maxFiles - 1 - NODE_COUNT_HEADROOM
      );
      if (!optimistic) {
        budget = "($8::int - (SELECT n FROM node_count))";
      }
      const gate = `(SELECT s FROM types) = 'directory'`;
      const compGate = `${gate} AND (SELECT d FROM types) IS DISTINCT FROM 'directory'`;
      const destHasChildren = this.hasVisibleChildrenSql("$5::ltree", params);
      const subtree = this.visibleSubtreeSql("$3::ltree", params);
      dirCtes = `${FsFusedWritesBase.lookupCtes("$6::ltree[]", "c_", compGate)},
         ${FsFusedWritesBase.mkdirPCtes("$6::ltree[]", "c_", compGate)},
         subtree AS MATERIALIZED (
           SELECT t.* FROM (${subtree}) t WHERE ${gate}
         ),
         counts AS MATERIALIZED (
           SELECT count(*) AS total,
                  count(*) FILTER (WHERE node_type = 'file') AS files
           FROM subtree
         ),`;
      dirStatus = `WHEN t.s = 'directory' AND t.d IS DISTINCT FROM 'directory' THEN
               CASE
                 WHEN EXISTS (SELECT 1 FROM bad) THEN 'mkdir_enotdir'
                 WHEN t.d IS NOT NULL THEN 'refused'
                 WHEN c.total > $7::int THEN 'toomany_after_mkdir'
                 WHEN c.files > 0 AND c.total >= ${budget} THEN 'count'
                 ELSE 'ok'
               END
             WHEN t.s = 'directory' THEN
               CASE
                 WHEN ${destHasChildren} THEN 'refused'
                 WHEN c.total > $7::int THEN 'toomany'
                 WHEN c.files > 0 AND c.total >= ${budget} THEN 'count'
                 ELSE 'ok'
               END`;
      countsJoin = "CROSS JOIN counts c";
      dirRows = `SELECT c.path, NULL::bytea AS blob_hash,
                    'directory' AS node_type, NULL::text AS symlink_target,
                    ${DIR_MODE} AS mode, 0::bigint AS size_bytes
             FROM comp c CROSS JOIN validation v
             WHERE v.s = 'directory' AND c.node_type IS NULL
               AND c.path <> $5::ltree
             UNION ALL
             SELECT CASE WHEN st.path = $3::ltree THEN $5::ltree
                         ELSE $5::ltree || subpath(st.path, nlevel($3::ltree))
                    END,
                    st.blob_hash, st.node_type, st.symlink_target, st.mode,
                    st.size_bytes
             FROM subtree st CROSS JOIN validation v
             WHERE v.s = 'directory' AND (v.d IS NULL OR st.path <> $3::ltree)
             UNION ALL`;
      dirColumns = `(SELECT CASE WHEN types.d IS NULL THEN counts.total
                             ELSE counts.total - 1 END
                 FROM types, counts) AS copied,
                (SELECT path::text FROM bad) AS bad_path,
                (SELECT v FROM missing_before) AS missing_before,
                ${FsFusedWritesBase.FROZEN}`;
    }
    const nodes = this.statementNodeCheck(V, params, optimistic);
    let row: FusedRow & {
      counted: boolean;
      node_count: number | string | null;
      copied: number | string | null;
      bad_path: string | null;
      missing_before: boolean | null;
      frozen: boolean;
    };
    try {
      row = await runFused(
        target.client,
        `WITH ${FsFusedWritesBase.lookupCtes(
          "ARRAY[$3::ltree, $4::ltree, $5::ltree]"
        )},
         s AS MATERIALIZED (SELECT * FROM live WHERE path = $3::ltree),
         types AS MATERIALIZED (
           SELECT (SELECT node_type FROM s) AS s,
                  (SELECT blob_hash IS NULL FROM s) AS no_blob,
                  (SELECT node_type FROM live WHERE path = $4::ltree) AS p,
                  (SELECT node_type FROM live WHERE path = $5::ltree) AS d
         ),
         ${dirCtes}
         ${nodes.cte}
         validation AS MATERIALIZED (
           SELECT CASE
             WHEN t.s IS NULL THEN 'enoent_src'
             ${dirStatus}
             WHEN t.s = 'symlink' THEN 'ok'
             WHEN t.s <> 'file' OR t.no_blob THEN 'refused'
             WHEN t.p IS NULL THEN 'enoent_dest'
             WHEN t.p <> 'directory' THEN 'enotdir_dest'
             WHEN t.d = 'directory' THEN 'eisdir_dest'
             WHEN ${nodes.atLimit("t.s = 'file' AND t.d IS NULL")} THEN 'count'
             ELSE 'ok'
           END AS status,
           t.s = 'file' AND t.d IS NULL AS counted,
           t.s, t.d
           FROM types t ${countsJoin}
         ),
         ${FsFusedWritesBase.BUMP_OK},
         ${VERSION_LOCKED_CTE},
         written AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, ${V}, w.path, w.blob_hash, w.node_type, w.symlink_target,
                  w.mode, w.size_bytes, now()
           FROM (
             ${dirRows}
             SELECT $5::ltree AS path,
                    CASE WHEN s.node_type = 'file' THEN s.blob_hash END
                      AS blob_hash,
                    s.node_type,
                    CASE WHEN s.node_type = 'symlink'
                         THEN COALESCE(s.symlink_target, '') END
                      AS symlink_target,
                    CASE WHEN s.node_type = 'symlink' THEN ${SYMLINK_MODE}
                         ELSE s.mode END AS mode,
                    CASE WHEN s.node_type = 'symlink'
                         THEN octet_length(COALESCE(s.symlink_target, ''))
                         ELSE s.size_bytes END AS size_bytes
             FROM s CROSS JOIN validation v
             WHERE v.s <> 'directory'
           ) w
           CROSS JOIN version_locked
           WHERE version_locked.bumped > 0
           ${FsFusedWritesBase.UPSERT_ENTRY}
         )
         SELECT validation.status,
                COALESCE(validation.counted, false) AS counted,
                ${dirColumns},
                ${nodes.column("validation.status = 'ok' AND (validation.counted OR validation.s = 'directory')")},
                ${FsFusedWritesBase.TAIL}
         FROM validation CROSS JOIN version_locked`,
        params
      );
    } catch (error) {
      this.settleNodeCount(nodes, false, null);
      throw error;
    }
    this.settleNodeCount(
      nodes,
      row.status === "ok" && row.counted,
      row.node_count
    );
    if (row.status === "ok") {
      this.wrote(row);
      this.addCachedNodes(Number(row.copied ?? 0));
      return true;
    }
    const tooMany = cpTooManyError(this.maxCpNodes);
    const mkdirError = new FsError(
      "ENOTDIR",
      "not a directory, mkdir",
      rowPath(row.bad_path, dest)
    );
    return refuse(
      row,
      {
        enoent_src: new FsError("ENOENT", "no such file or directory, cp", src),
        eisdir_src: new FsError(
          "EISDIR",
          "illegal operation on a directory, cp",
          src
        ),
        enoent_dest: new FsError(
          "ENOENT",
          "no such file or directory, cp",
          dest
        ),
        enotdir_dest: new FsError("ENOTDIR", "not a directory, cp", dest),
        eisdir_dest: new FsError(
          "EISDIR",
          "illegal operation on a directory, cp",
          dest
        ),
        toomany: tooMany,
        // dest is missing: the transactional mkdir -p wrote it first.
        toomany_after_mkdir: afterWrite(row, tooMany),
        mkdir_enotdir: row.missing_before
          ? afterWrite(row, mkdirError)
          : mkdirError,
      }[row.status]
    );
  }

  // -- symlink / link -----------------------------------------------------------

  /**
   * `symlink` in one statement: the parent checks, then the link entry
   * (mode 0777), replacing whatever is at the path, as the transactional
   * path does. A target that fails its depth or root-boundary check takes
   * the transactional path, which raises that error after the parent's.
   */
  protected async tryFusedSymlink(
    target: string,
    path: string,
    userPath: string
  ): Promise<boolean> {
    const fused = this.fusedTarget();
    if (!fused || path === "/") {
      return false;
    }
    const parent = parentPath(path);
    if (this.anyHidden([parent])) {
      return false;
    }
    try {
      const resolved = this.resolveLinkTargetPath(path, target);
      this.validatePathDepth(resolved);
    } catch {
      return false;
    }
    const ws = this.workspaceId;
    const row = await runFused<FusedRow>(
      fused.client,
      `WITH ${FsFusedWritesBase.lookupCtes("ARRAY[$3::ltree]")},
       validation AS MATERIALIZED (
         SELECT CASE
           WHEN NOT EXISTS (SELECT 1 FROM live) THEN 'enoent'
           WHEN (SELECT node_type FROM live) <> 'directory' THEN 'enotdir'
           ELSE 'ok'
         END AS status
       ),
       ${FsFusedWritesBase.BUMP_OK},
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, ${V}, $4::ltree, NULL, 'symlink', $5::text, ${SYMLINK_MODE},
                $6::bigint, now()
         FROM version_locked WHERE bumped > 0
         ${FsFusedWritesBase.UPSERT_ENTRY}
       )
       SELECT validation.status, ${FsFusedWritesBase.TAIL}
       FROM validation CROSS JOIN version_locked`,
      [
        ws,
        fused.versionId,
        pathToLtree(parent, ws),
        pathToLtree(path, ws),
        target,
        new TextEncoder().encode(target).byteLength,
      ]
    );
    if (row.status === "ok") {
      return this.wrote(row);
    }
    return refuse(
      row,
      {
        enoent: new FsError(
          "ENOENT",
          "no such file or directory, symlink",
          userPath
        ),
        enotdir: new FsError("ENOTDIR", "not a directory, symlink", userPath),
      }[row.status]
    );
  }

  /**
   * `link` in one statement: the source's entry (blob, mode, type) copied
   * to the new path after `link`'s checks. A new path counts one node.
   */
  protected async tryFusedLink(
    src: string,
    dest: string,
    userSrc: string,
    userDest: string
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (!target || dest === "/") {
      return false;
    }
    const destParent = parentPath(dest);
    if (this.anyHidden([src, destParent, dest])) {
      return false;
    }
    const ws = this.workspaceId;
    const params: SqlParam[] = [
      ws,
      target.versionId,
      pathToLtree(src, ws),
      pathToLtree(destParent, ws),
      pathToLtree(dest, ws),
    ];
    const nodes = this.statementNodeCheck(V, params);
    const adds = "NOT EXISTS (SELECT 1 FROM live WHERE path = $5::ltree)";
    let row: FusedRow & {
      counted: boolean;
      node_count: number | string | null;
    };
    try {
      row = await runFused(
        target.client,
        `WITH ${FsFusedWritesBase.lookupCtes(
          "ARRAY[$3::ltree, $4::ltree, $5::ltree]"
        )},
         s AS MATERIALIZED (SELECT * FROM live WHERE path = $3::ltree),
         ${nodes.cte}
         validation AS MATERIALIZED (
           SELECT CASE
             WHEN NOT EXISTS (SELECT 1 FROM s) THEN 'enoent_src'
             WHEN (SELECT node_type FROM s) = 'directory' THEN 'eperm_src'
             WHEN NOT EXISTS (SELECT 1 FROM live WHERE path = $4::ltree)
               THEN 'enoent_dest'
             WHEN (SELECT node_type FROM live WHERE path = $4::ltree)
                  <> 'directory' THEN 'enotdir_dest'
             WHEN (SELECT node_type FROM live WHERE path = $5::ltree)
                  = 'directory' THEN 'eisdir_dest'
             WHEN ${nodes.atLimit(adds)} THEN 'count'
             ELSE 'ok'
           END AS status,
           NOT EXISTS (SELECT 1 FROM live WHERE path = $5::ltree) AS counted
         ),
         ${FsFusedWritesBase.BUMP_OK},
         ${VERSION_LOCKED_CTE},
         written AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, ${V}, $5::ltree, s.blob_hash, s.node_type,
                  s.symlink_target, s.mode, s.size_bytes, now()
           FROM s CROSS JOIN version_locked
           WHERE version_locked.bumped > 0
           ${FsFusedWritesBase.UPSERT_ENTRY}
         )
         SELECT validation.status, validation.counted,
                ${nodes.column("validation.status = 'ok' AND validation.counted")},
                ${FsFusedWritesBase.TAIL}
         FROM validation CROSS JOIN version_locked`,
        params
      );
    } catch (error) {
      this.settleNodeCount(nodes, false, null);
      throw error;
    }
    this.settleNodeCount(
      nodes,
      row.status === "ok" && row.counted,
      row.node_count
    );
    if (row.status === "ok") {
      return this.wrote(row);
    }
    return refuse(
      row,
      {
        enoent_src: new FsError(
          "ENOENT",
          "no such file or directory, link",
          userSrc
        ),
        eperm_src: new FsError(
          "EPERM",
          "operation not permitted, link",
          userSrc
        ),
        enoent_dest: new FsError(
          "ENOENT",
          "no such file or directory, link",
          userDest
        ),
        enotdir_dest: new FsError("ENOTDIR", "not a directory, link", userDest),
        eisdir_dest: new FsError(
          "EISDIR",
          "illegal operation on a directory, link",
          userDest
        ),
      }[row.status]
    );
  }

  // -- chmod / utimes -------------------------------------------------------------

  /**
   * `chmod` (`set.mode`) or `utimes` (`set.mtime`) of the entry at `path`
   * in one statement: the entry is copied into this version with the new
   * mode or mtime. A symlink takes the transactional path, which follows it.
   */
  protected async tryFusedSetAttr(
    path: string,
    set: { mode: number } | { mtime: Date }
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (!target || this.anyHidden([path])) {
      return false;
    }
    const ws = this.workspaceId;
    const isMode = "mode" in set;
    const row = await runFused<FusedRow>(
      target.client,
      `WITH ${FsFusedWritesBase.lookupCtes("ARRAY[$3::ltree]")},
       validation AS MATERIALIZED (
         SELECT CASE
           WHEN NOT EXISTS (SELECT 1 FROM live) THEN 'enoent'
           WHEN (SELECT node_type = 'symlink'
                        AND COALESCE(symlink_target, '') <> '' FROM live)
             THEN 'refused'
           ELSE 'ok'
         END AS status
       ),
       ${FsFusedWritesBase.BUMP_OK},
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, ${V}, $3::ltree, l.blob_hash, l.node_type, l.symlink_target,
                ${isMode ? "$4::int" : "l.mode"}, l.size_bytes,
                ${isMode ? "now()" : "$4::timestamptz"}
         FROM live l CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = EXCLUDED.blob_hash,
           node_type = EXCLUDED.node_type,
           symlink_target = EXCLUDED.symlink_target,
           mode = EXCLUDED.mode,
           size_bytes = EXCLUDED.size_bytes,
           mtime = ${isMode ? "now()" : "EXCLUDED.mtime"}
       )
       SELECT validation.status, ${FsFusedWritesBase.TAIL}
       FROM validation CROSS JOIN version_locked`,
      [
        ws,
        target.versionId,
        pathToLtree(path, ws),
        isMode ? set.mode : set.mtime,
      ]
    );
    if (row.status === "ok") {
      return this.wrote(row);
    }
    return refuse(
      row,
      row.status === "enoent"
        ? new FsError("ENOENT", "no such file or directory", path)
        : null
    );
  }

  // -- appendFile ---------------------------------------------------------------

  /**
   * `appendFile` of text onto a text file (or a new file) in an existing
   * directory, in one statement: the new content is the stored text plus
   * the appended text, hashed in SQL (`sha256(convert_to(.., 'UTF8'))`,
   * which is `prepareBlob`'s hash on a UTF-8 database; any other server
   * encoding takes the transactional path), so the file is never
   * read into the client. Mode becomes 0644, as `internalWriteFile` sets it.
   * Under `maxWorkspaceBytes` the quota lock comes ahead of the version row
   * and a blob past the quota takes the transactional path, which raises it.
   *
   * Concurrent appends to one file serialize on the version row lock
   * (`lockedWriteClient`), each reading the content the previous one wrote.
   */
  protected async tryFusedAppend(
    path: string,
    content: string | Uint8Array
  ): Promise<boolean> {
    const quota = this.maxWorkspaceBytes;
    if (typeof content !== "string" || path === "/" || this.chunking) {
      return false;
    }
    const target = this.fusedTarget(quota !== undefined);
    if (!target) {
      return false;
    }
    const parent = parentPath(path);
    if (this.anyHidden([parent, path])) {
      return false;
    }
    this.validatePathDepth(path);
    const ws = this.workspaceId;
    const appendSize = new TextEncoder().encode(content).byteLength;
    const params: SqlParam[] = [
      ws,
      target.versionId,
      pathToLtree(parent, ws),
      pathToLtree(path, ws),
      content,
      appendSize,
      this.maxFileSize,
    ];
    let quotaCheck = "";
    if (quota !== undefined) {
      params.push(quota);
      quotaCheck = `WHEN NOT EXISTS (
               SELECT 1 FROM fs_blobs b, merged m
               WHERE b.workspace_id = $1 AND b.hash = sha256(m.bytes)
             ) AND (SELECT COALESCE(SUM(size_bytes), 0) FROM fs_blobs
                    WHERE workspace_id = $1)
                   + (SELECT octet_length(bytes) FROM merged) > $8::bigint
               THEN 'refused'`;
    }
    // Without headroom in a cached count (a new handle, or near maxFiles)
    // the statement counts the nodes itself (`statementNodeCheck`).
    const nodes = this.statementNodeCheck(V, params);
    let row: FusedRow & {
      existed: boolean;
      node_count: number | string | null;
    };
    try {
      row = await runFused(
        target.client,
        `WITH ${FsFusedWritesBase.lookupCtes("ARRAY[$3::ltree, $4::ltree]")},
         t AS MATERIALIZED (SELECT * FROM live WHERE path = $4::ltree),
         old AS MATERIALIZED (
           SELECT b.content, b.binary_data
           FROM t JOIN fs_blobs b ON b.workspace_id = $1 AND b.hash = t.blob_hash
         ),
         ${nodes.cte}
         checked AS MATERIALIZED (
           SELECT CASE
             WHEN current_setting('server_encoding') <> 'UTF8' THEN 'refused'
             WHEN (SELECT node_type FROM live WHERE path = $3::ltree)
                  IS DISTINCT FROM 'directory' THEN 'refused'
             WHEN NOT EXISTS (SELECT 1 FROM t) THEN
               CASE WHEN $6::bigint > $7::bigint THEN 'refused' ELSE 'ok' END
             WHEN (SELECT node_type FROM t) <> 'file' THEN 'refused'
             WHEN (SELECT binary_data IS NOT NULL FROM old) THEN 'refused'
             WHEN COALESCE((SELECT size_bytes FROM t), 0) + $6::bigint > $7::bigint
               THEN 'refused'
             ELSE 'ok'
           END AS status,
           EXISTS (SELECT 1 FROM t) AS existed
         ),
         merged AS MATERIALIZED (
           SELECT x.text, convert_to(x.text, 'UTF8') AS bytes
           FROM (
             SELECT COALESCE((SELECT content FROM old), '') || $5::text AS text
           ) x
           WHERE EXISTS (SELECT 1 FROM checked WHERE status = 'ok')
         ),
         validation AS MATERIALIZED (
           SELECT CASE
             WHEN c.status <> 'ok' THEN c.status
             ${quotaCheck}
             WHEN ${nodes.atLimit("NOT c.existed")} THEN 'refused'
             ELSE 'ok'
           END AS status,
           c.existed
           FROM checked c
         ),
         ${FsFusedWritesBase.BUMP_OK},
         ${VERSION_LOCKED_CTE},
         blob_upsert AS (
           INSERT INTO fs_blobs (workspace_id, hash, content, binary_data, size_bytes)
           SELECT $1, sha256(m.bytes), m.text, NULL, octet_length(m.bytes)
           FROM merged m CROSS JOIN version_locked
           WHERE version_locked.bumped > 0
           ON CONFLICT (workspace_id, hash) DO NOTHING
           RETURNING 1
         ),
         written AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, ${V}, $4::ltree, sha256(m.bytes), 'file', NULL, ${FILE_MODE},
                  octet_length(m.bytes), now()
           FROM merged m CROSS JOIN version_locked
           WHERE version_locked.bumped > 0
           ${FsFusedWritesBase.UPSERT_ENTRY}
         )
         SELECT validation.status, validation.existed,
                ${nodes.column("validation.status = 'ok' AND NOT validation.existed")},
                ${FsFusedWritesBase.TAIL}
         FROM validation CROSS JOIN version_locked`,
        params
      );
    } catch (error) {
      this.settleNodeCount(nodes, false, null);
      throw error;
    }
    const written = row.status === "ok" && Number(row.bumped) > 0;
    this.settleNodeCount(nodes, written && !row.existed, row.node_count);
    // Refused: nothing was written; the transactional path decides.
    return row.status === "ok" ? this.wrote(row) : false;
  }
}

async function runFused<T>(
  client: SqlClient,
  text: string,
  params: SqlParam[]
): Promise<T> {
  try {
    const r = await client.query<T>(text, params);
    return r.rows[0]!;
  } catch (error) {
    if (error instanceof SqlError && error.code === "25006") {
      throw readOnlyError(error);
    }
    throw error;
  }
}

/**
 * A refused call: throw `error`, the one the transactional path raises for
 * this status, or return `false` (that path decides) when there is none,
 * or when the version row is gone (that path reports it as it always did).
 */
function refuse(row: FusedRow, error?: Error | null): false {
  if (error && row.version_exists !== false) {
    throw error;
  }
  return false;
}

/**
 * The error of a check the transactional path makes after it has already
 * written (a `mkdir -p` step): EPERM there on a frozen version.
 */
function afterWrite(row: { frozen: boolean }, error: Error): Error {
  return row.frozen ? frozenVersionError() : error;
}

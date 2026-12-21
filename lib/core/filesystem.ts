import { chunkMarkdown } from "./chunking.js";
import { FsFusedWritesBase } from "./filesystem/base/fused-writes.js";
import {
  mapDirChildToDirent,
  mapDirChildToStatEntry,
  statFromEntry,
} from "./filesystem/base/visibility.js";
import { rethrowMissingChunkTable } from "./filesystem/base/write-ops.js";
import { VERSION_LOCKED_CTE } from "./filesystem/internals/bump-version.js";
import type { BumpedRow } from "./filesystem/internals/bump-version.js";
import { Coalescer } from "./filesystem/internals/coalescer.js";
import { TOMBSTONE } from "./filesystem/internals/constants.js";
import { blobLookup } from "./filesystem/internals/entry-shapes.js";
import {
  encodeBasenameForLtree,
  globToRegex,
  globLiteralPrefix,
  analyzeGlobPattern,
} from "./filesystem/internals/glob.js";
import { bytesKey, prepareBlob } from "./filesystem/internals/hashes.js";
import {
  checkReadRow,
  fetchReadRows,
  rowBytes,
  rowText,
  symlinkLoopError,
  UNBOUNDED,
} from "./filesystem/internals/read-rows.js";
import type {
  ChunkRow,
  DirChildRow,
  EntryRow,
  FileReadRow,
} from "./filesystem/internals/rows.js";
import { fetchSymlinkChain } from "./filesystem/internals/symlink-chain.js";
import type { ChainHops } from "./filesystem/internals/symlink-chain.js";
import { versionIdSql } from "./filesystem/internals/version-sql.js";
import type { VersionIdParam } from "./filesystem/internals/version-sql.js";
import { STAT_READ_TAG } from "./filesystem/internals/write-clock.js";
import { writtenContent } from "./filesystem/internals/written-content.js";
import { filesystemOpsContext } from "./filesystem/ops/context.js";
import type { FilesystemOpsContext } from "./filesystem/ops/context.js";
import {
  deleteVersionStatement,
  installFilesystemOps,
  removeVersionRoot,
} from "./filesystem/ops/index.js";
import type { FilesystemOpsApi } from "./filesystem/ops/index.js";
import { compileGrepPattern, GrepPatternError } from "./grep-pattern.js";
import {
  grepQuery,
  GREP_PARALLEL_SETTINGS,
  GREP_PROBE_FUNCTION,
} from "./grep.js";
import type {
  GrepCountMode,
  GrepCountRow,
  GrepFilesMode,
  GrepLineRow,
  GrepLinesMode,
  GrepMode,
  GrepRows,
} from "./grep.js";
import {
  pathToLtree,
  ltreeToPath,
  ltreeFileName,
  isDevNull,
  normalizePath,
  parentPath,
} from "./path-encoding.js";
import {
  chunkTextSearch,
  chunkSemanticSearch,
  chunkHybridSearch,
  validateEmbedding,
  visibleEntriesSql,
} from "./search.js";
import type { ChunkSearchOpts } from "./search.js";
import { isPlanDropped, PLAN_APPLIED_SQL } from "./tx-settings.js";
import type {
  SqlClient,
  TxPlan,
  FsStat,
  DirentEntry,
  DirentStatEntry,
  WalkEntry,
  MkdirOptions,
  RmOptions,
  CpOptions,
  ReadFileRangeOptions,
  ReadFileLinesOptions,
  ReadFileLinesResult,
  SearchOptions,
  ChunkSearchResult,
  PgFileSystemOptions,
  BlobChunk,
  BackfillChunksResult,
  ConvertTextBlobsOptions,
  ConvertTextBlobsResult,
  IndexChunkEmbeddingsResult,
  GrepOptions,
  GrepLinesOptions,
  GrepMatch,
  GrepCount,
  GrepFilesOptions,
  SqlParam,
} from "./types.js";
import { FsError, SqlError } from "./types.js";

const GREP_DEFAULT_LIMIT = 1000;

/** A read row, with the rows its symlinks lead to when fetched with it. */
type ChainedReadRow = FileReadRow & { hops?: ChainHops };
const GREP_MAX_LIMIT = 100_000;

/** The probe function's signature, as `to_regprocedure` takes it. */
const GREP_PROBE_SIGNATURE = `${GREP_PROBE_FUNCTION}(text,text,integer)`;

/**
 * Per database client (the `db` a handle was built on, shared by every
 * handle and transaction facade on it): whether the trigram probe function
 * exists. Absent until known. Outside a transaction, a grep that does not
 * know asks in its own settings statement (`TxPlan.probe`)
 * and runs inline meanwhile; in a transaction facade, it looks it up in a
 * statement first. Row-level security is not cached: the statement tests
 * it at run time (`row_security_active`), so roles may differ per
 * connection. A statement that finds the function gone records false.
 */
const grepProbeFunctionCache = new WeakMap<object, boolean>();

function rawClientKey(db: unknown): object | null {
  return (typeof db === "object" && db !== null) || typeof db === "function"
    ? (db as object)
    : null;
}

/** Context lines: GNU accepts any count; past the cap, the file is the limit anyway. */
function clampGrepContext(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.min(Math.max(0, Math.floor(value)), GREP_MAX_LIMIT);
}

function clampGrepCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(1, Math.floor(value)), GREP_MAX_LIMIT);
}

/**
 * just-bash discards `2>/dev/null` itself but sends `> /dev/null`,
 * `>> /dev/null`, `< /dev/null` and `cp x /dev/null` to the filesystem,
 * stat-ing the target first, so the device lives here, answered without a
 * query: writeFile/appendFile and cp's destination discard (on read-only
 * instances too), readFile/readFileBuffer are empty, exists/stat/lstat
 * report a character device. Nothing is stored at the path, and
 * readdir("/dev") doesn't list it. Checked on the caller's path, before
 * rootDir, mounts and permissions.
 */

/** Bytes of blobs `convertTextBlobs()` reads per transaction, at most. */
const CONVERT_BATCH_BYTES = 16 * 1024 * 1024;

const DEV_NULL_STAT: Readonly<FsStat> = {
  isFile: false,
  isDirectory: false,
  isSymbolicLink: false,
  // S_IFCHR | rw-rw-rw-
  mode: 0o2_0666,
  size: 0,
  mtime: new Date(0),
  identity: "bash-gres:/dev/null",
};

export class PgFileSystem extends FsFusedWritesBase {
  [filesystemOpsContext](): FilesystemOpsContext<this> {
    const self = this;
    return {
      get workspaceId() {
        return self.workspaceId;
      },
      get versionLabel() {
        return self.versionLabel;
      },
      get maxFiles() {
        return self.maxFiles;
      },
      get maxFileSize() {
        return self.maxFileSize;
      },
      get maxWorkspaceBytes() {
        return self.maxWorkspaceBytes;
      },
      get historyRetention() {
        return self.historyRetention;
      },
      get maxReadSize() {
        return self.maxReadSize;
      },
      get blobsNeedUpkeep() {
        return self.maxWorkspaceBytes !== undefined || self.chunking !== null;
      },
      get maxSymlinkDepth() {
        return self.maxSymlinkDepth;
      },
      guardRead: (userPath) => self.guardRead(userPath),
      isHiddenFromReads: (internalPath) => self.isHiddenFromReads(internalPath),
      resolveLinkTargetPath: (linkPath, target) =>
        self.resolveLinkTargetPath(linkPath, target),
      guardWrite: (userPath) => {
        const internal = self.guardWrite(userPath);
        self.guardExcludedWrite(internal, "open", userPath);
        return internal;
      },
      validateWrite: (internalPath, content) => {
        self.validateFileSize(content);
        self.validatePathDepth(internalPath);
      },
      fastWriteTarget: () => self.fastWriteTarget(),
      tryFusedCreateFile: (internalPath, content) =>
        self.tryFusedWriteFile(internalPath, content, true),
      tryFusedWriteFiles: (paths, targets, ancestors) =>
        self.tryFusedWriteFiles(paths, targets, ancestors),
      toInternalPath: (userPath) => self.toInternalPath(userPath),
      toUserPath: (internalPath) => self.toUserPath(internalPath),
      buildExcludeClause: (pathExpr, nextParamIdx) =>
        self.buildExcludeClause(pathExpr, nextParamIdx),
      buildMountClause: (pathExpr, nextParamIdx) =>
        self.buildMountClause(pathExpr, nextParamIdx),
      withWorkspace: (fn) => self.withWorkspace(fn),
      withVersionOp: (opts, fn) => self.withVersionOp(opts, fn),
      get inTransaction() {
        return self.txClient !== null;
      },
      withReadOnlyWorkspace: (fn) => self.withReadOnlyWorkspace(fn),
      transaction: (fn) => self.transaction(fn),
      getVersionRootId: (tx) => self.getVersionRootId(tx),
      forgetVersionError: () => self.forgetVersionError(),
      getCurrentVersionId: (tx) => self.getCurrentVersionId(tx),
      versionIdParam: (tx) => self.versionIdParam(tx),
      versionRootIdParam: (tx) => self.versionRootIdParam(tx),
      requireVersionIdByLabel: (tx, label) =>
        self.requireVersionIdByLabel(tx, label),
      lockVersions: (tx, versionIds) => self.lockVersions(tx, versionIds),
      findLCA: (tx, idA, idB) => self.findLCA(tx, idA, idB),
      globalVisibleCount: (tx, versionId) =>
        self.globalVisibleCount(tx, versionId),
      visibleCountSql: (versionSql, params) =>
        self.visibleCountSql(versionSql, params),
      fetchVisibleEntryMap: (tx, versionId, scopeLtree) =>
        self.fetchVisibleEntryMap(tx, versionId, scopeLtree),
      writeEntryShape: (tx, versionId, posixPath, shape) =>
        self.writeEntryShape(tx, versionId, posixPath, shape),
      writeEntryShapes: (tx, versionId, writes) =>
        self.writeEntryShapes(tx, versionId, writes),
      storeBlob: (tx, internalPath, blob) =>
        self.storeBlob(tx, internalPath, blob),
      storeBlobs: (tx, items) => self.storeBlobs(tx, items),
      resolveEntries: (tx, internalPaths) =>
        self.resolveEntries(tx, internalPaths),
      reserveNodes: (tx, versionId, added) =>
        self.reserveNodes(tx, versionId, added),
      lockWorkspaceQuota: (tx) => self.lockWorkspaceQuota(tx),
      overwriteFile: (tx, versionId, internalPath, blob, mode) =>
        self.overwriteFile(tx, versionId, internalPath, blob, mode),
      writeNewFile: (tx, versionId, internalPath, content) =>
        self.internalWriteFile(tx, versionId, internalPath, content),
      createVersionedFilesystem: (
        internalPath,
        version,
        versionRootId,
        versionId
      ) => {
        const Ctor = self.constructor as new (
          opts: PgFileSystemOptions
        ) => this;
        const scoped = new Ctor({
          ...self.baseOptions,
          // See note on `rawDb` in `FsStateBase`: opaque to the core, fed back
          // verbatim into whichever constructor the adapter exposes.
          db: self.rawDb as SqlClient,
          rootDir: internalPath,
          versionRoot: internalPath,
          // An exact version is read-only, like `new PgFileSystem({ versionId })`.
          ...(versionId === undefined
            ? { version, versionId: undefined }
            : {
                version: undefined,
                versionId,
                permissions: { ...self.baseOptions.permissions, write: false },
              }),
          // A versioned sub-fs re-roots at `internalPath`; the parent's mount
          // paths live in a different path space, so don't carry them over.
          mount: undefined,
        });
        scoped.cachedVersionRootId = versionRootId;
        if (self.txClient) {
          scoped.txClient = self.txClient;
          scoped.postCommitHooks = self.postCommitHooks;
          scoped.originInstance = self.originInstance ?? self;
        }
        return scoped;
      },
      createForkedFilesystem: (newVersion, ids) => {
        const Ctor = self.constructor as new (
          opts: PgFileSystemOptions
        ) => this;
        const child = new Ctor({
          ...self.baseOptions,
          // See note on `rawDb` in `FsStateBase`.
          db: self.rawDb as SqlClient,
          version: newVersion,
          versionId: undefined,
        });
        if (self.txClient) {
          child.txClient = self.txClient;
        }
        if (ids && !self.txClient) {
          // Not in a facade: its transaction could still roll back.
          child.cachedVersionId = ids.versionId;
          child.cachedVersionRootId = ids.versionRootId;
        }
        return child;
      },
      setVersionLabelAfterRename: (label) => {
        self.versionLabel = label;
        if (self.txClient && self.originInstance && self.postCommitHooks) {
          const origin = self.originInstance;
          self.postCommitHooks.push(() => {
            origin.versionLabel = label;
          });
        }
      },
    };
  }

  async init(): Promise<void> {
    if (await this.initInOneStatement()) {
      return;
    }
    // Resolve again rather than trust ids cached before the workspace may
    // have been dropped: init() on a dropped workspace recreates it.
    this.forgetCachedVersion();
    await this.withWorkspace(async (tx) => {
      const versionId = await this.ensureVersion(tx);
      const rootLtree = pathToLtree(this.versionRootPath, this.workspaceId);
      const rootInsert = await tx.query(
        `WITH ins AS (
           INSERT INTO fs_entries (workspace_id, version_id, path, node_type, mode)
           VALUES ($1, $2, $3::ltree, 'directory', $4)
           ON CONFLICT (workspace_id, version_id, path) DO NOTHING
           RETURNING 1
         ),
         version_bump AS (
           UPDATE fs_versions SET last_write_at = now()
           WHERE workspace_id = $1 AND id = $2 AND EXISTS (SELECT 1 FROM ins)
           RETURNING 1
         )
         SELECT 1 FROM ins`,
        [this.workspaceId, versionId, rootLtree, 0o755]
      );
      if (this.cachedNodeCount !== null && rootInsert.rows.length > 0) {
        this.cachedNodeCount++;
      }

      if (this.rootDir !== "/") {
        await this.internalMkdir(tx, versionId, this.rootDir, {
          recursive: true,
        });
      }
    });
  }

  /**
   * init() in one statement, when it can be: true when the version root,
   * the labeled version and a root entry owned by that version all exist
   * (the full path's root insert would hit ON CONFLICT DO NOTHING), or when
   * the statement created them. Apps that init() on every request skip a
   * write transaction with a no-op insert, and a new workspace is created
   * in one round trip. Writable top-level instances with rootDir "/" only:
   * a read-only init() must keep failing with EPERM, a rootDir also needs
   * its directory created, and a fork that doesn't own a root row yet gets
   * one. Any failure here falls through to the full path and its errors.
   */
  private async initInOneStatement(): Promise<boolean> {
    if (
      !this.permissions.write ||
      this.txClient ||
      this.rootDir !== "/" ||
      this.requestedVersionId !== null
    ) {
      return false;
    }
    try {
      const rootLtree = pathToLtree(this.versionRootPath, this.workspaceId);
      // The same statement creates what a new workspace (or a new label)
      // lacks: the version root, a parentless version with its closure
      // row, and its root entry, as the full path's ensureVersion and root
      // insert do. It writes only when the label has no live version, so
      // no existing version gets an entry without its row lock and bump.
      // A version created concurrently (the label's unique index) leaves
      // the insert empty: the full path then finds it. The settings take
      // the blob guard shared, as the full path's transaction does, so a
      // concurrent dropWorkspace waits for it.
      const client = this.readClientWith([], {
        blobGuard: "shared",
        write: true,
      });
      const r = await client.query<{
        root_id: number | string | null;
        version_id: number | string | null;
        had_entry: boolean;
        created: boolean;
      }>(
        `WITH r_found AS MATERIALIZED (
             SELECT id FROM fs_version_roots
             WHERE workspace_id = $1 AND path = $2::ltree
           ),
           v_found AS MATERIALIZED (
             SELECT id FROM fs_versions
             WHERE workspace_id = $1
               AND version_root_id = (SELECT id FROM r_found)
               AND label = $3 AND deleted_at IS NULL
             LIMIT 1
           ),
           e_found AS MATERIALIZED (
             SELECT 1 FROM fs_entries
             WHERE workspace_id = $1 AND version_id = (SELECT id FROM v_found)
               AND path = $2::ltree
           ),
           r_new AS (
             INSERT INTO fs_version_roots (workspace_id, path)
             SELECT $1, $2::ltree
             WHERE NOT EXISTS (SELECT 1 FROM r_found)
             ON CONFLICT (workspace_id, path) DO UPDATE SET path = EXCLUDED.path
             RETURNING id
           ),
           v_new AS (
             INSERT INTO fs_versions
               (workspace_id, version_root_id, label, parent_version_id)
             SELECT $1, COALESCE((SELECT id FROM r_found), (SELECT id FROM r_new)),
                    $3, NULL
             WHERE NOT EXISTS (SELECT 1 FROM v_found)
             ON CONFLICT (workspace_id, version_root_id, label)
               WHERE version_root_id IS NOT NULL AND deleted_at IS NULL
               DO NOTHING
             RETURNING id
           ),
           closure AS (
             INSERT INTO version_ancestors
               (workspace_id, descendant_id, ancestor_id, depth)
             SELECT $1, id, id, 0 FROM v_new
             ON CONFLICT DO NOTHING
           ),
           root_entry AS (
             INSERT INTO fs_entries
               (workspace_id, version_id, path, node_type, mode)
             SELECT $1, id, $2::ltree, 'directory', $4 FROM v_new
             ON CONFLICT (workspace_id, version_id, path) DO NOTHING
           )
           SELECT COALESCE((SELECT id FROM r_found), (SELECT id FROM r_new))
                    AS root_id,
                  COALESCE((SELECT id FROM v_found), (SELECT id FROM v_new))
                    AS version_id,
                  EXISTS (SELECT 1 FROM e_found) AS had_entry,
                  EXISTS (SELECT 1 FROM v_new) AS created,
                  ${PLAN_APPLIED_SQL} AS plan_applied`,
        [this.workspaceId, rootLtree, this.versionLabel, 0o755]
      );
      const row = r.rows[0];
      if (!row || row.version_id === null || row.root_id === null) {
        return false;
      }
      if (!row.created && !row.had_entry) {
        // A version without its root entry (a fork): the full path.
        return false;
      }
      this.cachedVersionRootId = Number(row.root_id);
      this.cachedVersionId = Number(row.version_id);
      if (row.created) {
        this.cachedNodeCount = 1;
      }
      return true;
    } catch (error) {
      // A dropped plan is the caller's wrapper, not a race: no fallback.
      if (isPlanDropped(error)) {
        throw error;
      }
      return false;
    }
  }

  /**
   * Delete this handle's version, as `deleteVersion` deletes another one:
   * one statement.
   */
  async dispose(): Promise<void> {
    const hard = this.historyRetention === "discard";
    await this.withVersionOp({ tryBlobGuard: hard }, async (client) =>
      deleteVersionStatement(
        this[filesystemOpsContext](),
        client,
        { handle: await this.versionIdParam(client) },
        hard
      )
    );
    this.cachedVersionId = null;
  }

  // -- Public API: File I/O ---------------------------------------------------

  async readFile(
    path: string,
    _options?: { encoding?: string | null } | string
  ): Promise<string> {
    if (isDevNull(path)) {
      return "";
    }
    const internal = this.guardRead(path);
    if (this.isHiddenFromReads(internal)) {
      throw new FsError("ENOENT", "no such file or directory", path);
    }
    // Before any await, so concurrent reads (grep -r, wc *) share a query.
    const hit = this.cachedRead(internal);
    const row = hit === undefined ? await this.fileReads.load(internal) : hit;
    return this.contentOfReadRow(row, internal, path, this.maxSymlinkDepth);
  }

  /**
   * Fetch `paths` in one statement for the reads that follow: with
   * `statCacheMs`, readFile / readFileBuffer of each then answer without a
   * query, under the stat cache's rule (within `statCacheMs`, on the same
   * version, with no write to the workspace since). A command given many
   * files reads them one at a time; `createReadCommands` (bash-gres/
   * just-bash) calls this with their operands first. Never fails for a
   * path: one that does not exist, is a directory, a symlink, over
   * `maxReadSize` or past the bounds (1000 paths, 1 MiB, no file over 512 KiB) is
   * left to its read. A no-op without `statCacheMs` or in `transaction()`.
   * Returns `release`: call it once the reads are done, to free the
   * content now rather than when a later prefetch or the cache bound
   * replaces it.
   */
  async prefetchFiles(paths: readonly string[]): Promise<() => void> {
    const internals: string[] = [];
    for (const path of paths) {
      if (isDevNull(path)) {
        continue;
      }
      try {
        internals.push(this.guardRead(path));
      } catch (error) {
        if (!(error instanceof FsError)) {
          throw error;
        }
      }
    }
    return this.prefetchReads(internals);
  }

  /** Coalesces concurrent `readFile` fetches; see `Coalescer`. */
  private readonly fileReads = new Coalescer<FileReadRow>({
    one: (internal) =>
      this.withReadOnlyWorkspace((tx) => this.fetchReadRow(tx, internal)),
    many: (internals) =>
      this.withReadOnlyWorkspace((tx) => this.fetchReadRows(tx, internals)),
    // Rows carry file content: keep one statement to a modest payload.
    maxBatch: 32,
    unbatched: () => this.txClient !== null,
  });

  private async internalReadFile(
    tx: SqlClient,
    internal: string,
    userPath: string,
    maxDepth: number = this.maxSymlinkDepth
  ): Promise<string> {
    if (this.isHiddenFromReads(internal)) {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }
    // Reached through a link: the rest of the chain comes with it.
    const row = await this.fetchReadRow(tx, internal, maxDepth);
    return this.contentOfReadRow(row, internal, userPath, maxDepth, tx);
  }

  /**
   * Turn a fetched row into file content, with readFile's checks in order
   * (`checkReadRow`); a symlink is followed from here, against `tx` when given.
   */
  private async contentOfReadRow(
    row: ChainedReadRow | null,
    internal: string,
    userPath: string,
    maxDepth: number,
    tx?: SqlClient
  ): Promise<string> {
    const step = checkReadRow(row, userPath, this.maxReadSize);
    if ("file" in step) {
      return rowText(step.file);
    }
    if (maxDepth <= 0) {
      throw symlinkLoopError(userPath);
    }
    const target = this.resolveLinkTargetPath(internal, step.follow);
    const hop = this.prefetchedHop(row, target, userPath);
    if (hop !== undefined) {
      return this.contentOfReadRow(hop, target, userPath, maxDepth - 1, tx);
    }
    return tx
      ? this.internalReadFile(tx, target, userPath, maxDepth - 1)
      : this.withReadOnlyWorkspace((t) =>
          this.internalReadFile(t, target, userPath, maxDepth - 1)
        );
  }

  /**
   * The row at `target` when the statement that fetched `row` followed the
   * link there (`fetchSymlinkChain`): null for no entry, undefined when it
   * did not get there. Throws ENOENT for a target hidden from reads, as
   * `internalReadFile` does before its lookup.
   */
  private prefetchedHop(
    row: ChainedReadRow | null,
    target: string,
    userPath: string
  ): ChainedReadRow | null | undefined {
    const hops = row?.hops;
    if (!hops) {
      return undefined;
    }
    if (this.isHiddenFromReads(target)) {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }
    const lt = pathToLtree(target, this.workspaceId);
    if (!hops.has(lt)) {
      return undefined;
    }
    const hop = hops.get(lt) ?? null;
    return hop === null ? null : { ...hop, hops };
  }

  /**
   * `fetchReadRow` for the coalescer's bursts, in one round-trip. Files over
   * `maxReadSize` come back without content (readFile fails them unread).
   * Lone reads use `fetchReadRow` and its tighter plan.
   */
  private async fetchReadRows(
    tx: SqlClient,
    internals: string[]
  ): Promise<Map<string, FileReadRow>> {
    const versionId = await this.versionIdParam(tx);
    return fetchReadRows(tx, this.workspaceId, versionId, internals, {
      maxShipSize: this.maxReadSize,
      maxBytes: UNBOUNDED,
    });
  }

  /**
   * The visible row at `internal` with its blob. With `chainHops` (a read
   * that already met a symlink), also the rows the links from there lead
   * to, up to that many, in the same statement (`fetchSymlinkChain`, as
   * `hops`): a read through any number of links costs two round trips.
   * A first lookup does not: the chain statement takes about 0.3 ms longer
   * to plan, which every plain read would pay.
   */
  private async fetchReadRow(
    tx: SqlClient,
    internal: string,
    chainHops: number | null = null
  ): Promise<ChainedReadRow | null> {
    const versionId = await this.versionIdParam(tx);
    if (chainHops === null) {
      const lt = pathToLtree(internal, this.workspaceId);
      // Same flip as resolveEntry, with the CTE materialized as a planner
      // fence so prepared-statement plan caching can't invert the join
      // order. The LEFT JOIN to fs_blobs runs once against the winning row
      // (after LIMIT 1).
      const r = await tx.query<FileReadRow>(
        `${STAT_READ_TAG}
         WITH e AS MATERIALIZED (
           SELECT workspace_id, version_id, path, blob_hash, node_type,
                  symlink_target, size_bytes
           FROM fs_entries
           WHERE workspace_id = $1 AND path = $2::ltree
         ),
         picked AS (
           SELECT e.path, e.blob_hash, e.node_type, e.symlink_target, e.size_bytes
           FROM e
           JOIN version_ancestors a
             ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
           WHERE a.descendant_id = ${versionIdSql(3)}
           ORDER BY a.depth ASC
           LIMIT 1
         )
         SELECT picked.path::text AS path,
                picked.blob_hash,
                picked.node_type,
                picked.symlink_target,
                picked.size_bytes,
                b.content AS blob_content,
                b.binary_data AS blob_binary_data
         FROM picked
         -- OFFSET 0: a primary-key lookup. As a join, a low estimate of
         -- the workspace's blobs (a new tenant) hashes them all.
         LEFT JOIN LATERAL (
           SELECT b.content, b.binary_data
           FROM fs_blobs b
           WHERE b.workspace_id = $1 AND b.hash = picked.blob_hash
           OFFSET 0
         ) b ON true`,
        [this.workspaceId, lt, versionId]
      );
      return r.rows[0] ?? null;
    }
    const { first, hops } = await fetchSymlinkChain(tx, {
      workspaceId: this.workspaceId,
      versionId,
      path: internal,
      rootDir: this.rootDir,
      maxHops: chainHops,
      excludes: this.excludes,
      mounts: this.mounts,
      content: true,
    });
    return first === null ? null : { ...first, hops };
  }

  async readFileRange(
    path: string,
    options?: ReadFileRangeOptions
  ): Promise<string> {
    const internal = this.guardRead(path);
    return this.withReadOnlyWorkspace(async (tx) =>
      this.internalReadFileRange(tx, internal, path, options)
    );
  }

  private async internalReadFileRange(
    tx: SqlClient,
    internal: string,
    userPath: string,
    options?: ReadFileRangeOptions,
    maxDepth: number = this.maxSymlinkDepth
  ): Promise<string> {
    if (this.isHiddenFromReads(internal)) {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }

    const versionId = await this.versionIdParam(tx);
    const lt = pathToLtree(internal, this.workspaceId);
    const sqlOffset = (options?.offset ?? 0) + 1;
    const sqlLimit = options?.limit;
    const hasLimit = sqlLimit !== undefined;
    // $1 workspace_id, $2 path, $3 versionId, $4 offset, [$5 limit]
    const textExpr = hasLimit
      ? `substr(b.content, $4, $5)`
      : `substr(b.content, $4)`;
    const binaryExpr = hasLimit
      ? `substring(b.binary_data FROM $4 FOR $5)`
      : `substring(b.binary_data FROM $4)`;
    const params: SqlParam[] = [this.workspaceId, lt, versionId, sqlOffset];
    if (hasLimit) {
      params.push(sqlLimit);
    }
    // Same fused path-anchored CTE as readFile, but the blob join projects a
    // computed slice instead of the whole content.
    const r = await tx.query<{
      node_type: string;
      symlink_target: string | null;
      blob_hash: Uint8Array | null;
      chunk_text: string | null;
      chunk_binary: Uint8Array | null;
    }>(
      `WITH e AS MATERIALIZED (
         SELECT workspace_id, version_id, path, blob_hash, node_type, symlink_target
         FROM fs_entries
         WHERE workspace_id = $1 AND path = $2::ltree
       ),
       picked AS (
         SELECT e.blob_hash, e.node_type, e.symlink_target
         FROM e
         JOIN version_ancestors a
           ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
         WHERE a.descendant_id = ${versionIdSql(3)}
         ORDER BY a.depth ASC
         LIMIT 1
       )
       SELECT picked.node_type,
              picked.symlink_target,
              picked.blob_hash,
              ${textExpr} AS chunk_text,
              ${binaryExpr} AS chunk_binary
       FROM picked
       ${blobLookup("b", "picked.blob_hash")}`,
      params
    );

    const row = r.rows[0];
    if (!row || row.node_type === "tombstone") {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }
    if (row.node_type === "symlink" && row.symlink_target) {
      if (maxDepth <= 0) {
        throw new FsError(
          "ELOOP",
          "too many levels of symbolic links",
          userPath
        );
      }
      return this.internalReadFileRange(
        tx,
        this.resolveLinkTargetPath(internal, row.symlink_target),
        userPath,
        options,
        maxDepth - 1
      );
    }
    if (row.node_type === "directory") {
      throw new FsError(
        "EISDIR",
        "illegal operation on a directory, read",
        userPath
      );
    }

    if (!row.blob_hash) {
      return "";
    }
    if (row.chunk_text !== null) {
      return row.chunk_text;
    }
    if (row.chunk_binary !== null) {
      return new TextDecoder().decode(row.chunk_binary);
    }
    return "";
  }

  async readFileLines(
    path: string,
    options?: ReadFileLinesOptions
  ): Promise<ReadFileLinesResult> {
    const internal = this.guardRead(path);
    const start = options?.offset ?? 1;
    if (start < 1) {
      throw new FsError(
        "EINVAL",
        `readFileLines: offset must be >= 1 (got ${start})`,
        path
      );
    }
    const limit = options?.limit;
    if (limit !== undefined && limit < 1) {
      throw new FsError(
        "EINVAL",
        `readFileLines: limit must be >= 1 (got ${limit})`,
        path
      );
    }
    return this.withReadOnlyWorkspace(async (tx) =>
      this.internalReadFileLines(tx, internal, path, start, limit)
    );
  }

  private async internalReadFileLines(
    tx: SqlClient,
    internal: string,
    userPath: string,
    start: number,
    limit: number | undefined,
    maxDepth: number = this.maxSymlinkDepth
  ): Promise<ReadFileLinesResult> {
    if (this.isHiddenFromReads(internal)) {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }

    const versionId = await this.versionIdParam(tx);
    const lt = pathToLtree(internal, this.workspaceId);
    const end = limit === undefined ? null : start + limit - 1;
    // $1 workspace_id, $2 path, $3 versionId, $4 start, [$5 end]
    const sliceExpr = end === null ? "lines[$4:]" : "lines[$4:$5]";
    const params: SqlParam[] = [this.workspaceId, lt, versionId, start];
    if (end !== null) {
      params.push(end);
    }

    const r = await tx.query<{
      node_type: string;
      symlink_target: string | null;
      blob_hash: Uint8Array | null;
      chunk: string | null;
      total: number | null;
      is_binary: boolean | null;
    }>(
      `WITH e AS MATERIALIZED (
         SELECT workspace_id, version_id, path, blob_hash, node_type, symlink_target
         FROM fs_entries
         WHERE workspace_id = $1 AND path = $2::ltree
       ),
       picked AS (
         SELECT e.blob_hash, e.node_type, e.symlink_target
         FROM e
         JOIN version_ancestors a
           ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
         WHERE a.descendant_id = ${versionIdSql(3)}
         ORDER BY a.depth ASC
         LIMIT 1
       ),
       blob AS (
         SELECT b.content, b.binary_data
         FROM picked
         ${blobLookup("b", "picked.blob_hash")}
       ),
       raw AS (
         SELECT string_to_array(content, E'\n') AS arr,
                (content LIKE '%' || E'\n') AS has_trail,
                (content IS NULL AND binary_data IS NOT NULL) AS is_binary
         FROM blob
       ),
       parts AS (
         SELECT
           CASE
             WHEN has_trail AND array_length(arr, 1) IS NOT NULL
               THEN arr[1:array_length(arr, 1) - 1]
             ELSE arr
           END AS lines,
           is_binary
         FROM raw
       )
       SELECT picked.node_type,
              picked.symlink_target,
              picked.blob_hash,
              array_to_string(${sliceExpr}, E'\n') AS chunk,
              coalesce(array_length(lines, 1), 0) AS total,
              is_binary
       FROM picked
       LEFT JOIN parts ON true`,
      params
    );

    const row = r.rows[0];
    if (!row || row.node_type === "tombstone") {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }
    if (row.node_type === "symlink" && row.symlink_target) {
      if (maxDepth <= 0) {
        throw new FsError(
          "ELOOP",
          "too many levels of symbolic links",
          userPath
        );
      }
      return this.internalReadFileLines(
        tx,
        this.resolveLinkTargetPath(internal, row.symlink_target),
        userPath,
        start,
        limit,
        maxDepth - 1
      );
    }
    if (row.node_type === "directory") {
      throw new FsError(
        "EISDIR",
        "illegal operation on a directory, read",
        userPath
      );
    }
    if (!row.blob_hash) {
      return { content: "", total: 0 };
    }
    if (row.is_binary) {
      throw new FsError(
        "EINVAL",
        "readFileLines is text-only; use readFileRange for binary files",
        userPath
      );
    }
    return { content: row.chunk ?? "", total: row.total ?? 0 };
  }

  /**
   * The stored chunk-level index rows for a file, in document order (empty
   * when the file's blob has no chunks — e.g. chunking was off when it was
   * written and `backfillChunks()` hasn't run). Line ranges address the
   * file's current content 1-indexed, so a chunk hydrates via
   * `readFileLines(path, { offset: startLine, limit: endLine - startLine + 1 })`.
   */
  async readFileChunks(path: string): Promise<BlobChunk[]> {
    const internal = this.guardRead(path);
    return this.withReadOnlyWorkspace(async (tx) =>
      this.internalReadFileChunks(tx, internal, path)
    );
  }

  private async internalReadFileChunks(
    tx: SqlClient,
    internal: string,
    userPath: string,
    maxDepth: number = this.maxSymlinkDepth
  ): Promise<BlobChunk[]> {
    if (this.isHiddenFromReads(internal)) {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }
    const { entry, chunks } = await this.fetchEntryWithChunks(tx, internal);
    if (!entry) {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }
    if (entry.node_type === "symlink" && entry.symlink_target) {
      if (maxDepth <= 0) {
        throw new FsError(
          "ELOOP",
          "too many levels of symbolic links",
          userPath
        );
      }
      return this.internalReadFileChunks(
        tx,
        this.resolveLinkTargetPath(internal, entry.symlink_target),
        userPath,
        maxDepth - 1
      );
    }
    if (entry.node_type === "directory") {
      throw new FsError(
        "EISDIR",
        "illegal operation on a directory, read",
        userPath
      );
    }
    if (!entry.blob_hash) {
      return [];
    }
    let rows = chunks;
    if (rows === null) {
      try {
        const r = await tx.query<ChunkRow>(
          `SELECT chunk_index, start_line, end_line, heading_path, content
           FROM fs_blob_chunks
           WHERE workspace_id = $1 AND blob_hash = $2
           ORDER BY chunk_index`,
          [this.workspaceId, entry.blob_hash]
        );
        ({ rows } = r);
      } catch (error) {
        rethrowMissingChunkTable(error);
      }
    }
    return rows.map((row) => ({
      chunkIndex: Number(row.chunk_index),
      startLine: Number(row.start_line),
      endLine: Number(row.end_line),
      headingPath: row.heading_path,
      content: row.content,
    }));
  }

  /**
   * resolveEntry + the entry's chunk rows in one statement (chunks only for
   * a file). `chunks` is null when they weren't fetched: a database without
   * `fs_blob_chunks` takes resolveEntry alone here, so a missing path or a
   * directory still fails with ENOENT/EISDIR before the chunk query raises
   * the setup error, as it did when these were two statements.
   */
  private async fetchEntryWithChunks(
    tx: SqlClient,
    internal: string
  ): Promise<{
    entry: Pick<EntryRow, "node_type" | "symlink_target" | "blob_hash"> | null;
    chunks: ChunkRow[] | null;
  }> {
    const versionId = await this.versionIdParam(tx);
    let r;
    try {
      r = await tx.query<
        Pick<EntryRow, "node_type" | "symlink_target" | "blob_hash"> & {
          [K in keyof ChunkRow]: ChunkRow[K] | null;
        }
      >(
        `WITH e AS MATERIALIZED (
           SELECT version_id, node_type, symlink_target, blob_hash
           FROM fs_entries
           WHERE workspace_id = $1 AND path = $2::ltree
         ),
         picked AS (
           SELECT e.node_type, e.symlink_target, e.blob_hash
           FROM e
           JOIN version_ancestors a
             ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
           WHERE a.descendant_id = ${versionIdSql(3)}
           ORDER BY a.depth ASC
           LIMIT 1
         )
         SELECT p.node_type, p.symlink_target, p.blob_hash,
                c.chunk_index, c.start_line, c.end_line, c.heading_path,
                c.content
         FROM picked p
         LEFT JOIN fs_blob_chunks c
           ON c.workspace_id = $1
          AND c.blob_hash = p.blob_hash
          AND p.node_type = 'file'
         ORDER BY c.chunk_index`,
        [this.workspaceId, pathToLtree(internal, this.workspaceId), versionId]
      );
    } catch (error) {
      if (
        error instanceof SqlError &&
        error.code === "42P01" &&
        /fs_blob_chunks/u.test(error.message)
      ) {
        return { entry: await this.resolveEntry(tx, internal), chunks: null };
      }
      throw error;
    }
    const first = r.rows[0];
    if (!first || first.node_type === "tombstone") {
      return { entry: null, chunks: [] };
    }
    const chunks: ChunkRow[] = [];
    for (const row of r.rows) {
      if (row.chunk_index === null) {
        continue;
      }
      chunks.push({
        chunk_index: row.chunk_index,
        start_line: row.start_line!,
        end_line: row.end_line!,
        heading_path: row.heading_path,
        content: row.content!,
      });
    }
    return { entry: first, chunks };
  }

  /**
   * Chunk every text blob that predates the `chunking` option: blobs
   * visible at this instance's current version (the same depth-resolved
   * projection the searches use — shadowed blobs and other versions' content
   * don't count) that have no chunk rows yet. Honors the instance's
   * excludes/mounts. Content-addressed, so it never re-chunks and is safe
   * to re-run; runs in one transaction. Requires the `chunking` option,
   * since the rows it writes must match what the write path would produce.
   */
  async backfillChunks(): Promise<BackfillChunksResult> {
    if (!this.chunking) {
      throw new Error(
        "backfillChunks requires the `chunking` option to be enabled"
      );
    }
    if (!this.permissions.write) {
      throw new FsError("EPERM", "read-only file system", "/");
    }
    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      const scopeLtree = pathToLtree(
        this.toInternalPath("/"),
        this.workspaceId
      );
      const vis = visibleEntriesSql(this.excludes, this.mounts, 4);
      let r;
      try {
        r = await tx.query<{ hash: Uint8Array; content: string }>(
          `WITH visible AS (
             ${vis.sql}
           )
           SELECT b.hash, b.content
           FROM fs_blobs b
           WHERE b.workspace_id = $1
             AND b.content IS NOT NULL AND b.content <> ''
             AND b.binary_data IS NULL
             AND EXISTS (
               SELECT 1 FROM visible v
               WHERE v.node_type = 'file' AND v.blob_hash = b.hash
             )
             AND NOT EXISTS (
               SELECT 1 FROM fs_blob_chunks c
               WHERE c.workspace_id = $1 AND c.blob_hash = b.hash
             )`,
          [this.workspaceId, versionId, scopeLtree, ...vis.params]
        );
      } catch (error) {
        rethrowMissingChunkTable(error);
      }
      // Every blob's rows in multi-row inserts: the statement count follows
      // the rows (4000 a statement), not the blobs.
      const blobs = r.rows.map((row) => ({
        hash: row.hash,
        chunks: chunkMarkdown(row.content, this.chunking ?? undefined),
      }));
      await this.insertChunkRowsFor(tx, blobs);
      const chunks = blobs.reduce((n, b) => n + b.chunks.length, 0);
      return { blobs: r.rows.length, chunks };
    });
  }

  /**
   * Store as text the workspace's binary blobs whose bytes are text (valid
   * UTF-8 without a NUL byte), as every write now stores them: earlier
   * releases stored bytes written as a `Uint8Array` as binary whatever they
   * held, so grep, search and the chunk index skipped them. The bytes, the
   * hash and every read stay the same. Workspace-wide (blobs are shared by
   * every version and path), so it needs a handle on the whole workspace:
   * no `mount`, `exclude` or `rootDir`. Each transaction reads up to
   * `batchSize` binary blobs, at most 16 MiB of them (one blob always),
   * and the next goes on after the last blob read, so a workspace of
   * binary files costs one read of each, never a stall. With `chunking`
   * on, the converted blobs are chunked in the same transaction. Safe to
   * re-run (a run reads every binary blob again) and beside writes.
   * Needs a UTF-8 database.
   */
  async convertTextBlobs(
    options: ConvertTextBlobsOptions = {}
  ): Promise<ConvertTextBlobsResult> {
    if (!this.permissions.write) {
      throw new FsError("EPERM", "read-only file system", "/");
    }
    if (!this.mounts.empty || !this.excludes.empty || this.rootDir !== "/") {
      throw new FsError(
        "EPERM",
        "convertTextBlobs changes blobs of the whole workspace: use a handle without mount, exclude or rootDir",
        "/"
      );
    }
    const batchSize = options.batchSize ?? 1000;
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new RangeError(
        `convertTextBlobs: batchSize must be a positive integer, got ${batchSize}`
      );
    }
    let after: Uint8Array = new Uint8Array(0);
    let blobs = 0;
    let bytes = 0;
    for (;;) {
      const from = after;
      const batch = await this.withWorkspace(async (tx) => {
        // The next binary blobs by hash, cut where their running size
        // passes the byte bound; the bytes are fetched for those only
        // (`binary_data IS NOT NULL` reads no value). Null bytes come back
        // when a concurrent run converted the blob meanwhile.
        const r = await tx.query<{
          hash: Uint8Array;
          binary_data: Uint8Array | null;
          utf8: boolean;
        }>(
          `SELECT w.hash, d.binary_data,
                  current_setting('server_encoding') = 'UTF8' AS utf8
           FROM (
             SELECT c.hash,
                    sum(c.size_bytes) OVER (ORDER BY c.hash) AS run,
                    row_number() OVER (ORDER BY c.hash) AS n
             FROM (
               SELECT hash, size_bytes
               FROM fs_blobs
               WHERE workspace_id = $1 AND hash > $2
                 AND binary_data IS NOT NULL
               ORDER BY hash
               LIMIT $3
             ) c
           ) w
           CROSS JOIN LATERAL (
             SELECT b.binary_data FROM fs_blobs b
             WHERE b.workspace_id = $1 AND b.hash = w.hash
             OFFSET 0
           ) d
           WHERE w.n = 1 OR w.run <= $4
           ORDER BY w.hash`,
          [this.workspaceId, from, batchSize, CONVERT_BATCH_BYTES]
        );
        if (r.rows.length > 0 && !r.rows[0]!.utf8) {
          throw new Error(
            "convertTextBlobs needs a UTF-8 database (server_encoding UTF8)"
          );
        }
        const text: { hash: Uint8Array; text: string; size: number }[] = [];
        for (const row of r.rows) {
          if (row.binary_data === null) {
            continue;
          }
          const blob = prepareBlob(row.binary_data);
          if (blob.text !== null) {
            text.push({
              hash: row.hash,
              text: blob.text,
              size: blob.sizeBytes,
            });
          }
        }
        if (text.length === 0) {
          return { last: r.rows.at(-1)?.hash ?? null, converted: 0, size: 0 };
        }
        // Still binary: a concurrent run may have converted it.
        const u = await tx.query<{ hash: Uint8Array }>(
          `UPDATE fs_blobs
           SET content = convert_from(binary_data, 'UTF8'), binary_data = NULL
           WHERE workspace_id = $1
             AND hash = ANY (ARRAY(SELECT decode(h, 'hex') FROM unnest($2::text[]) AS h))
             AND binary_data IS NOT NULL
           RETURNING hash`,
          [this.workspaceId, text.map((t) => bytesKey(t.hash))]
        );
        const done = new Set(u.rows.map((row) => bytesKey(row.hash)));
        const mine = text.filter((t) => done.has(bytesKey(t.hash)));
        await this.chunkBlobs(tx, mine);
        return {
          last: r.rows.at(-1)!.hash,
          converted: mine.length,
          size: mine.reduce((n, t) => n + t.size, 0),
        };
      });
      if (batch.last === null) {
        return { blobs, bytes };
      }
      blobs += batch.converted;
      bytes += batch.size;
      after = batch.last;
    }
  }

  /**
   * Embed every distinct chunk content visible at this instance's current
   * version that misses the per-content embedding cache
   * (`fs_chunk_embeddings`), in batches through the injected `embed`.
   * Version-scoped like every other operation on the handle — the target
   * flow is `fork("crawl")` → writes → `branch.indexChunkEmbeddings()` →
   * `promoteTo("main")`, so main is fully indexed the moment it becomes
   * visible and stale or abandoned versions never cost an embedding call.
   * Honors the instance's excludes/mounts. Content-addressed on top: an
   * edit to one section of a ten-section page costs one embedding call —
   * the other nine cache-hit (the cache itself stays workspace-wide and
   * append-only, which is what makes promotion free). Safe to re-run.
   */
  async indexChunkEmbeddings(): Promise<IndexChunkEmbeddingsResult> {
    const embedBatch = this.embed;
    if (!embedBatch) {
      throw new Error(
        "indexChunkEmbeddings requires the `embed` option (batch embedder)"
      );
    }
    if (!this.permissions.write) {
      throw new FsError("EPERM", "read-only file system", "/");
    }

    // Read the misses up front instead of holding one transaction across
    // the embedder's network calls; the cache is append-only and inserts
    // use ON CONFLICT DO NOTHING, so concurrent passes are safe.
    const { total, misses } = await this.withReadOnlyWorkspace(async (tx) => {
      const versionId = await this.versionIdParam(tx);
      const scopeLtree = pathToLtree(
        this.toInternalPath("/"),
        this.workspaceId
      );
      const vis = visibleEntriesSql(this.excludes, this.mounts, 4);
      const visParams = [
        this.workspaceId,
        versionId,
        scopeLtree,
        ...vis.params,
      ];
      try {
        // One statement: the visible chunks' keys (no content) once, their
        // distinct count, and the content of each distinct miss, fetched
        // back by primary key. Always one row: `total`, with the misses as
        // further rows (`content_hash` NULL when there are none).
        const r = await tx.query<{
          total: number | string;
          content_hash: Uint8Array | null;
          content: string | null;
        }>(
          `WITH visible AS (
             ${vis.sql}
           ),
           vc AS MATERIALIZED (
             SELECT c.content_hash, c.blob_hash, c.chunk_index
             FROM fs_blob_chunks c
             WHERE c.workspace_id = $1
               AND EXISTS (
                 SELECT 1 FROM visible v
                 WHERE v.node_type = 'file' AND v.blob_hash = c.blob_hash
               )
           ),
           misses AS (
             SELECT DISTINCT ON (vc.content_hash) vc.content_hash, c.content
             FROM vc
             JOIN fs_blob_chunks c
               ON c.workspace_id = $1 AND c.blob_hash = vc.blob_hash
              AND c.chunk_index = vc.chunk_index
             WHERE NOT EXISTS (
               SELECT 1 FROM fs_chunk_embeddings emb
               WHERE emb.workspace_id = $1 AND emb.content_hash = vc.content_hash
             )
             ORDER BY vc.content_hash
           )
           SELECT (SELECT COUNT(DISTINCT content_hash) FROM vc) AS total,
                  m.content_hash, m.content
           FROM (SELECT 1) one
           LEFT JOIN misses m ON true
           ORDER BY m.content_hash`,
          visParams
        );
        const found: { content_hash: Uint8Array; content: string }[] = [];
        for (const row of r.rows) {
          if (row.content_hash !== null && row.content !== null) {
            found.push({
              content_hash: row.content_hash,
              content: row.content,
            });
          }
        }
        return { total: Number(r.rows[0]?.total ?? 0), misses: found };
      } catch (error) {
        rethrowMissingEmbeddingTable(error);
      }
    });

    const BATCH = 64;
    let embedded = 0;
    for (let i = 0; i < misses.length; i += BATCH) {
      const batch = misses.slice(i, i + BATCH);
      const vectors = await embedBatch(batch.map((m) => m.content));
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error(
          `embed returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${batch.length} texts`
        );
      }
      for (const vector of vectors) {
        validateEmbedding(vector, this.embeddingDimensions);
      }
      const params: SqlParam[] = [this.workspaceId];
      const tuples: string[] = [];
      for (let j = 0; j < batch.length; j++) {
        params.push(batch[j]!.content_hash, `[${vectors[j]!.join(",")}]`);
        tuples.push(`($1, $${params.length - 1}, $${params.length}::vector)`);
      }
      // One statement, sent with its settings; they take the blob guard
      // shared, as a write transaction's first statement does (so
      // dropWorkspace waits for it). In a facade, its transaction.
      const client =
        this.txClient ?? this.readClientWith([], { blobGuard: "shared" });
      try {
        await client.query(
          // The select fails if the blob guard was not taken (a dropped
          // plan), which undoes the insert.
          `WITH ins AS (
             INSERT INTO fs_chunk_embeddings (workspace_id, content_hash, embedding)
             VALUES ${tuples.join(", ")}
             ON CONFLICT (workspace_id, content_hash) DO NOTHING
           )
           SELECT ${PLAN_APPLIED_SQL} AS plan_applied`,
          params
        );
      } catch (error) {
        rethrowMissingEmbeddingTable(error);
      }
      embedded += batch.length;
    }
    return { chunks: total, cacheHits: total - misses.length, embedded };
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    if (isDevNull(path)) {
      return new Uint8Array(0);
    }
    const internal = this.guardRead(path);
    const hit = this.cachedRead(internal);
    if (hit !== undefined) {
      // Never a symlink: checkReadRow returns the file or throws.
      const step = checkReadRow(hit, path, undefined);
      if ("file" in step) {
        return rowBytes(step.file);
      }
    }
    return this.withReadOnlyWorkspace(async (tx) =>
      this.internalReadFileBuffer(tx, internal, path)
    );
  }

  private async internalReadFileBuffer(
    tx: SqlClient,
    internal: string,
    userPath: string,
    maxDepth: number = this.maxSymlinkDepth,
    prefetched?: ChainedReadRow | null,
    followed = false
  ): Promise<Uint8Array> {
    if (this.isHiddenFromReads(internal)) {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }

    const row =
      prefetched === undefined
        ? await this.fetchReadRow(tx, internal, followed ? maxDepth : null)
        : prefetched;
    const step = checkReadRow(row, userPath, undefined);
    if ("file" in step) {
      return rowBytes(step.file);
    }
    if (maxDepth <= 0) {
      throw symlinkLoopError(userPath);
    }
    const target = this.resolveLinkTargetPath(internal, step.follow);
    const hop = this.prefetchedHop(row, target, userPath);
    return this.internalReadFileBuffer(
      tx,
      target,
      userPath,
      maxDepth - 1,
      hop,
      true
    );
  }

  async writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { encoding?: string } | string
  ): Promise<void> {
    if (isDevNull(path)) {
      return;
    }
    const content = writtenContent(data, options);
    const internal = this.guardWrite(path);
    this.guardExcludedWrite(internal, "open", path);

    if (await this.tryFusedWriteFile(internal, content)) {
      return;
    }

    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      // internalWriteFile handles missing-parent recovery itself: it tries
      // the fused upsert first, and if validation reports the parent is
      // missing it runs internalMkdir(parent, recursive: true) and retries.
      // Skipping the unconditional mkdir here saves a round-trip on the hot
      // path (parent already exists).
      await this.internalWriteFile(tx, versionId, internal, content);
    });
  }

  async appendFile(
    path: string,
    data: string | Uint8Array,
    options?: { encoding?: string } | string
  ): Promise<void> {
    if (isDevNull(path)) {
      return;
    }
    const content = writtenContent(data, options);
    const internal = this.guardWrite(path);
    this.guardExcludedWrite(internal, "open", path);
    if (await this.tryFusedAppend(internal, content)) {
      return;
    }
    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      // The mkdir below locks the version row and the write then checks the
      // quota: take the quota lock first, in writeFile's order.
      await this.lockWorkspaceQuota(tx);
      // Lock the version row before reading the file: every write to the
      // version bumps that row, so a concurrent append commits before the
      // read below (fresh snapshot) or waits for this one. Without it two
      // appends read the same content and one is lost. The fused path
      // (tryFusedAppend) takes the same lock ahead of its statement
      // (lockedWriteClient).
      await tx.query(
        `SELECT 1 FROM fs_versions
         WHERE workspace_id = $1 AND id = $2
         FOR NO KEY UPDATE`,
        [this.workspaceId, versionId]
      );
      const parent = parentPath(internal);
      if (parent !== "/") {
        await this.internalMkdir(tx, versionId, parent, { recursive: true });
      }
      const existing = await this.resolveEntry(tx, internal);
      if (!existing) {
        await this.internalWriteFile(tx, versionId, internal, content);
        return;
      }
      if (existing.node_type === "directory") {
        throw new FsError(
          "EISDIR",
          "illegal operation on a directory, append",
          path
        );
      }

      const appendSize =
        typeof content === "string"
          ? new TextEncoder().encode(content).byteLength
          : content.byteLength;

      if (Number(existing.size_bytes) + appendSize > this.maxFileSize) {
        throw new Error(
          `File too large: ${
            Number(existing.size_bytes) + appendSize
          } bytes exceeds maximum of ${this.maxFileSize} bytes`
        );
      }

      const blob = existing.blob_hash
        ? await this.getBlob(tx, existing.blob_hash)
        : null;
      const existingText = blob?.content ?? null;
      const existingBytes =
        blob?.binary_data ??
        (existingText === null ? null : new TextEncoder().encode(existingText));

      let merged: string | Uint8Array;
      if (
        existingBytes !== null &&
        (typeof content !== "string" || existingText === null)
      ) {
        const appendBytes =
          typeof content === "string"
            ? new TextEncoder().encode(content)
            : content;
        const bytes = new Uint8Array(
          existingBytes.byteLength + appendBytes.byteLength
        );
        bytes.set(new Uint8Array(existingBytes), 0);
        bytes.set(new Uint8Array(appendBytes), existingBytes.byteLength);
        merged = bytes;
      } else {
        merged = (existingText ?? "") + (content as string);
      }
      await this.internalWriteFile(tx, versionId, internal, merged);
    });
  }

  // -- Public API: Path queries -----------------------------------------------

  // exists/stat/lstat go through `lookupEntry` before any `await`, so
  // concurrent calls share one query (see FsVisibilityBase.lookupEntry).

  async exists(path: string): Promise<boolean> {
    if (isDevNull(path)) {
      return true;
    }
    if (this.isCommandDirPath(normalizePath(path))) {
      return false;
    }
    const internal = this.guardRead(path);
    return (await this.lookupEntry(internal)) !== null;
  }

  async stat(path: string): Promise<FsStat> {
    if (isDevNull(path)) {
      return { ...DEV_NULL_STAT };
    }
    const internal = this.guardRead(path);
    const first = await this.lookupEntry(internal);
    const node = await this.followSymlinkFrom(
      internal,
      first,
      this.maxSymlinkDepth
    );
    return {
      ...statFromEntry(node),
      isSymbolicLink: false,
      ...this.entryIdentity(node),
    };
  }

  async lstat(path: string): Promise<FsStat> {
    if (isDevNull(path)) {
      return { ...DEV_NULL_STAT };
    }
    const internal = this.guardRead(path);
    const node = await this.lookupEntry(internal);
    if (!node) {
      throw new FsError("ENOENT", "no such file or directory, lstat", path);
    }
    return { ...statFromEntry(node), ...this.entryIdentity(node) };
  }

  /**
   * `FsStat.identity` of an entry: the handle's version, not the row's
   * (an entry inherited from an ancestor is a different file in each
   * version that sees it).
   */
  private entryIdentity(node: DirChildRow): { identity?: string } {
    if (this.cachedVersionId === null) {
      return {};
    }
    return {
      identity: `bash-gres:${JSON.stringify([
        this.workspaceId,
        this.cachedVersionId,
        node.path,
      ])}`,
    };
  }

  async realpath(path: string): Promise<string> {
    if (isDevNull(path)) {
      return "/dev/null";
    }
    const internal = this.guardRead(path);
    // The first lookup goes through lookupEntry: cached, and coalesced with
    // the stat cp/mv send for the same path. Only a symlink reads further.
    const first = this.isHiddenFromReads(internal)
      ? null
      : await this.lookupEntry(internal);
    if (!first) {
      throw new FsError(
        "ENOENT",
        "no such file or directory, realpath",
        internal
      );
    }
    if (first.node_type !== "symlink" || !first.symlink_target) {
      return this.toUserPath(ltreeToPath(first.path));
    }
    const resolved = await this.withReadOnlyWorkspace((tx) =>
      this.internalRealpath(tx, internal, first)
    );
    return this.toUserPath(resolved);
  }

  /**
   * Where `path` leads, given its entry `first`: when that is a symlink, the
   * links from its target are read in one statement (`fetchSymlinkChain`),
   * so any number of links costs one round trip. A hop that statement did
   * not reach is looked up on its own.
   */
  private async internalRealpath(
    tx: SqlClient,
    path: string,
    first: DirChildRow,
    maxDepth: number = this.maxSymlinkDepth
  ): Promise<string> {
    let hops: ChainHops | null = null;
    /** `resolveEntry`, from the chain statement's rows where it got there. */
    const visible = async (
      at: string,
      hopsLeft: number
    ): Promise<DirChildRow | null> => {
      if (this.isHiddenFromReads(at)) {
        return null;
      }
      if (hops === null) {
        ({ hops } = await fetchSymlinkChain(tx, {
          workspaceId: this.workspaceId,
          versionId: await this.versionIdParam(tx),
          path: at,
          rootDir: this.rootDir,
          maxHops: hopsLeft,
          excludes: this.excludes,
          mounts: this.mounts,
          content: false,
        }));
      }
      const lt = pathToLtree(at, this.workspaceId);
      if (!hops.has(lt)) {
        return this.resolveEntry(tx, at);
      }
      const row = hops.get(lt) ?? null;
      return row === null || row.node_type === TOMBSTONE ? null : row;
    };
    let at = path;
    let depth = maxDepth;
    let node: DirChildRow | null = first;
    for (;;) {
      if (!node) {
        throw new FsError("ENOENT", "no such file or directory, realpath", at);
      }
      if (node.node_type !== "symlink" || !node.symlink_target) {
        return ltreeToPath(node.path);
      }
      if (depth <= 0) {
        throw new FsError(
          "ELOOP",
          "too many levels of symbolic links, realpath",
          at
        );
      }
      at = this.resolveLinkTargetPath(at, node.symlink_target);
      depth--;
      node = await visible(at, depth);
    }
  }

  // -- Public API: Directory operations ---------------------------------------

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    const internal = this.guardWrite(path);
    this.guardExcludedWrite(internal, "mkdir", path);
    if (!options?.versioned && (await this.tryFusedMkdir(internal, options))) {
      return;
    }
    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      if (options?.versioned) {
        const existing = await this.resolveEntry(tx, internal);
        if (existing && existing.node_type !== "directory") {
          throw new FsError("ENOTDIR", "not a directory, mkdir", path);
        }
        if (!existing) {
          await this.internalMkdir(tx, versionId, internal, {
            recursive: options.recursive,
          });
        }
        await this.ensureVersionRootInitialized(tx, internal);
        return;
      }
      await this.internalMkdir(tx, versionId, internal, options);
    });
  }

  /** The visible children of `path`, for readdir*: from the stat cache when it has them. */
  private readChildren(path: string): Promise<DirChildRow[]> {
    const internal = this.guardRead(path);
    const cached = this.cachedChildren(internal);
    if (cached) {
      return Promise.resolve(cached);
    }
    return this.withReadOnlyWorkspace((tx) =>
      this.listDirectory(tx, internal, path)
    );
  }

  async readdir(path: string): Promise<string[]> {
    const children = await this.readChildren(path);
    return children.map((c) => ltreeFileName(c.path));
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    const children = await this.readChildren(path);
    return children.map((c) => mapDirChildToDirent(c));
  }

  async readdirWithStats(path: string): Promise<DirentStatEntry[]> {
    const children = await this.readChildren(path);
    return children.map((c) => mapDirChildToStatEntry(c));
  }

  async walk(path: string): Promise<WalkEntry[]> {
    const internal = this.guardRead(path);
    return this.withReadOnlyWorkspace(async (tx) => {
      const rows = await this.listDirectory(tx, internal, path, "subtree");
      return rows.map((r) => this.mapSubtreeToWalk(r));
    });
  }

  // -- Public API: Mutation ---------------------------------------------------

  async rm(path: string, options?: RmOptions): Promise<void> {
    const internal = this.guardWrite(path);
    this.guardExcludedWrite(internal, "rm", path);
    if (
      options?.deleteVersionRoot !== true &&
      (await this.tryFusedRm(internal, options, path))
    ) {
      return;
    }
    return this.withWorkspace(async (tx) => {
      const deleteVersionRoot = options?.deleteVersionRoot === true;
      if (deleteVersionRoot && !options?.recursive) {
        throw new FsError(
          "EINVAL",
          "deleteVersionRoot requires recursive, rm",
          path
        );
      }
      if (
        deleteVersionRoot &&
        (internal === "/" || internal === this.versionRootPath)
      ) {
        throw new FsError(
          "EINVAL",
          "cannot delete active version root, rm",
          path
        );
      }

      const versionId = await this.getCurrentVersionId(tx);
      const node = await this.resolveEntry(tx, internal);
      if (!node) {
        if (deleteVersionRoot) {
          const removed = await removeVersionRoot(
            this[filesystemOpsContext](),
            tx,
            internal
          );
          if (removed || options?.force) {
            return;
          }
        }
        if (options?.force) {
          return;
        }
        throw new FsError("ENOENT", "no such file or directory, rm", path);
      }
      if (node.node_type === "directory") {
        if (options?.recursive) {
          await this.writeTombstonesForVisibleSubtree(
            tx,
            versionId,
            internal,
            true
          );
          if (deleteVersionRoot) {
            const removed = await removeVersionRoot(
              this[filesystemOpsContext](),
              tx,
              internal
            );
            if (!removed) {
              throw new FsError(
                "ENOTVERSIONED",
                "not a versioned directory, rm",
                path
              );
            }
          }
          return;
        }
        const children = await this.listVisibleChildren(tx, internal);
        if (children.length > 0) {
          throw new FsError("ENOTEMPTY", "directory not empty, rm", path);
        }
      } else if (deleteVersionRoot) {
        throw new FsError("ENOTDIR", "not a directory, rm", path);
      }
      await this.writeTombstone(tx, versionId, internal);
    });
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    if (isDevNull(dest)) {
      // Like cp(1): the source must exist and can't be a directory.
      const srcStat = await this.stat(src);
      if (srcStat.isDirectory) {
        throw new FsError(
          "EISDIR",
          "illegal operation on a directory, cp",
          src
        );
      }
      return;
    }
    const srcInternal = this.guardRead(src);
    const destInternal = this.guardWrite(dest);
    this.guardExcludedWrite(destInternal, "cp", dest);
    if (await this.tryFusedCp(srcInternal, destInternal, options)) {
      return;
    }
    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      await this.internalCp(tx, versionId, srcInternal, destInternal, options);
    });
  }

  async mv(src: string, dest: string): Promise<void> {
    const srcInternal = this.guardWrite(src);
    const destInternal = this.guardWrite(dest);
    this.guardExcludedWrite(srcInternal, "mv", src);
    this.guardExcludedWrite(destInternal, "mv", dest);
    if (await this.tryFusedMv(srcInternal, destInternal, src, dest)) {
      return;
    }
    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      const srcPath = srcInternal;
      const destPath = destInternal;

      if (destPath.startsWith(`${srcPath}/`) || destPath === srcPath) {
        throw new FsError(
          "EINVAL",
          "cannot move to a subdirectory of itself, mv",
          src
        );
      }

      const srcEntry = await this.resolveEntry(tx, srcPath);
      if (!srcEntry) {
        throw new FsError("ENOENT", "no such file or directory, mv", src);
      }

      const destParent = await this.resolveEntry(tx, parentPath(destPath));
      if (!destParent) {
        throw new FsError("ENOENT", "no such file or directory, mv", dest);
      }
      if (destParent.node_type !== "directory") {
        throw new FsError("ENOTDIR", "not a directory, mv", dest);
      }

      const destEntry = await this.resolveEntry(tx, destPath);
      if (destEntry) {
        if (
          destEntry.node_type === "directory" &&
          srcEntry.node_type !== "directory"
        ) {
          throw new FsError(
            "EISDIR",
            "cannot overwrite directory with non-directory, mv",
            dest
          );
        }
        if (
          destEntry.node_type !== "directory" &&
          srcEntry.node_type === "directory"
        ) {
          throw new FsError(
            "ENOTDIR",
            "cannot overwrite non-directory with directory, mv",
            dest
          );
        }
        if (destEntry.node_type === "directory") {
          const children = await this.listVisibleChildren(tx, destPath);
          if (children.length > 0) {
            throw new FsError("ENOTEMPTY", "directory not empty, mv", dest);
          }
        }
        // Tombstone destination first.
        await this.writeTombstone(tx, versionId, destPath);
      }

      if (srcEntry.node_type === "directory") {
        await this.copyVisibleSubtreeEntries(
          tx,
          versionId,
          srcPath,
          destPath,
          true
        );
        await this.writeTombstonesForVisibleSubtree(
          tx,
          versionId,
          srcPath,
          true
        );
      } else {
        // single-file or symlink: insert at dest with same blob_hash/symlink_target
        await this.upsertEntry(
          tx,
          versionId,
          destPath,
          srcEntry.node_type,
          srcEntry.blob_hash,
          Number(srcEntry.size_bytes),
          srcEntry.mode,
          srcEntry.symlink_target
        );
        await this.writeTombstone(tx, versionId, srcPath);
      }
    });
  }

  async chmod(path: string, mode: number): Promise<void> {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
      throw new Error(
        `Invalid mode: ${mode} (must be integer between 0 and 4095/0o7777)`
      );
    }
    const internal = this.guardWrite(path);
    this.guardExcludedWrite(internal, "chmod", path);
    if (await this.tryFusedSetAttr(internal, { mode })) {
      return;
    }
    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      const node = await this.resolveEntryFollowSymlink(tx, internal);
      await this.upsertEntry(
        tx,
        versionId,
        ltreeToPath(node.path),
        node.node_type,
        node.blob_hash,
        Number(node.size_bytes),
        mode,
        node.symlink_target
      );
    });
  }

  async utimes(path: string, _atime: Date, mtime: Date): Promise<void> {
    const internal = this.guardWrite(path);
    this.guardExcludedWrite(internal, "utimes", path);
    if (await this.tryFusedSetAttr(internal, { mtime })) {
      return;
    }
    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      const node = await this.resolveEntryFollowSymlink(tx, internal);
      const lt = pathToLtree(ltreeToPath(node.path), this.workspaceId);
      // Insert/update entry at current version preserving everything but mtime.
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
           SELECT $1, $2, $3::ltree, $4, $5, $6, $7, $8, $9
           FROM version_locked WHERE bumped > 0
           ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
             blob_hash = EXCLUDED.blob_hash,
             node_type = EXCLUDED.node_type,
             symlink_target = EXCLUDED.symlink_target,
             mode = EXCLUDED.mode,
             size_bytes = EXCLUDED.size_bytes,
             mtime = EXCLUDED.mtime
         )
         SELECT bumped FROM version_locked`,
        [
          this.workspaceId,
          versionId,
          lt,
          node.blob_hash,
          node.node_type,
          node.symlink_target,
          node.mode,
          Number(node.size_bytes),
          mtime,
        ]
      );
      this.assertBumped(r.rows);
    });
  }

  // -- Public API: Links ------------------------------------------------------

  async symlink(target: string, linkPath: string): Promise<void> {
    const internal = this.guardWrite(linkPath);
    this.guardExcludedWrite(internal, "symlink", linkPath);

    if (target.includes("\0")) {
      throw new Error("Paths cannot contain null bytes");
    }
    if (target.length > 4096) {
      throw new Error(
        "Symlink target exceeds maximum length of 4096 characters"
      );
    }
    if (await this.tryFusedSymlink(target, internal, linkPath)) {
      return;
    }

    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      const parent = await this.resolveEntry(tx, parentPath(internal));
      if (!parent) {
        throw new FsError(
          "ENOENT",
          "no such file or directory, symlink",
          linkPath
        );
      }
      if (parent.node_type !== "directory") {
        throw new FsError("ENOTDIR", "not a directory, symlink", linkPath);
      }

      const resolvedTarget = this.resolveLinkTargetPath(internal, target);
      this.validatePathDepth(resolvedTarget);
      this.guardRootBoundary(resolvedTarget);

      const sizeBytes = new TextEncoder().encode(target).byteLength;
      await this.upsertEntry(
        tx,
        versionId,
        internal,
        "symlink",
        null,
        sizeBytes,
        0o777,
        target
      );
    });
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    const srcInternal = this.guardRead(existingPath);
    const destInternal = this.guardWrite(newPath);
    this.guardExcludedWrite(destInternal, "link", newPath);
    if (
      await this.tryFusedLink(srcInternal, destInternal, existingPath, newPath)
    ) {
      return;
    }
    return this.withWorkspace(async (tx) => {
      const versionId = await this.getCurrentVersionId(tx);
      const srcEntry = await this.resolveEntry(tx, srcInternal);
      if (!srcEntry) {
        throw new FsError(
          "ENOENT",
          "no such file or directory, link",
          existingPath
        );
      }
      if (srcEntry.node_type === "directory") {
        throw new FsError(
          "EPERM",
          "operation not permitted, link",
          existingPath
        );
      }

      const parent = await this.resolveEntry(tx, parentPath(destInternal));
      if (!parent) {
        throw new FsError("ENOENT", "no such file or directory, link", newPath);
      }
      if (parent.node_type !== "directory") {
        throw new FsError("ENOTDIR", "not a directory, link", newPath);
      }

      const existing = await this.resolveEntry(tx, destInternal);
      if (existing?.node_type === "directory") {
        throw new FsError(
          "EISDIR",
          "illegal operation on a directory, link",
          newPath
        );
      }
      if (!existing) {
        await this.validateNodeCount(tx);
      }

      // Hard link semantics: same blob, new path. (Symlinks not "linkable" via link().)
      await this.upsertEntry(
        tx,
        versionId,
        destInternal,
        srcEntry.node_type,
        srcEntry.blob_hash,
        Number(srcEntry.size_bytes),
        srcEntry.mode,
        srcEntry.symlink_target
      );
    });
  }

  async readlink(path: string): Promise<string> {
    const internal = this.guardRead(path);
    return this.withReadOnlyWorkspace(async (tx) => {
      const node = await this.resolveEntry(tx, internal);
      if (!node) {
        throw new FsError(
          "ENOENT",
          "no such file or directory, readlink",
          path
        );
      }
      if (node.node_type !== "symlink") {
        throw new FsError("EINVAL", "invalid argument, readlink", path);
      }
      if (node.symlink_target === null) {
        throw new Error(
          `Corrupt symlink node at '${path}': symlink_target is null`
        );
      }
      return node.symlink_target;
    });
  }

  // -- Public API: Utility ----------------------------------------------------

  resolvePath(base: string, path: string): string {
    if (path.startsWith("/")) {
      return normalizePath(path);
    }
    if (base === "/") {
      return normalizePath(`/${path}`);
    }
    return normalizePath(`${base}/${path}`);
  }

  getAllPaths(): string[] {
    return [];
  }

  // -- Public API: Search -----------------------------------------------------
  //
  // All search is chunk-granular: hits are sections, each addressable as
  // `path:startLine-endLine` and hydratable via `readFileLines()`. Only
  // content indexed under the `chunking` option (or by `backfillChunks()`)
  // is searchable. At most `perFileCap` hits per file (default 3) keep one
  // long page from monopolizing the top-k.

  /**
   * Whether an `embed` option was injected — `semanticSearch()`,
   * `hybridSearch()` and `indexChunkEmbeddings()` work. Lets a host that
   * receives a configured handle (e.g. the `semgrep` command factory) pick
   * the strongest search the handle supports.
   */
  get hasEmbedder(): boolean {
    return this.embed !== undefined;
  }

  /**
   * BM25 lexical search. Requires the full-text-search setup
   * (`enableFullTextSearch`).
   */
  async textSearch(
    query: string,
    opts?: SearchOptions
  ): Promise<ChunkSearchResult[]> {
    return this.runChunkSearch(opts, (tx, versionId, searchOpts) =>
      chunkTextSearch(tx, this.workspaceId, versionId, query, searchOpts)
    );
  }

  /**
   * Vector search over the per-content embedding cache (filled by
   * `indexChunkEmbeddings()`). Nearest-neighbor: always ranks something, so
   * irrelevant queries return low-rank hits, not nothing. The query is
   * embedded through the `embed` option (a single-item batch). Requires the
   * vector setup (`enableVectorSearch`).
   */
  async semanticSearch(
    query: string,
    opts?: SearchOptions
  ): Promise<ChunkSearchResult[]> {
    const embedding = await this.embedOne(query);
    return this.runChunkSearch(opts, (tx, versionId, searchOpts) =>
      chunkSemanticSearch(
        tx,
        this.workspaceId,
        versionId,
        embedding,
        searchOpts
      )
    );
  }

  /**
   * The BM25 and vector rankings fused with reciprocal-rank fusion — an
   * exact rare token and a synonym-only paraphrase each still surface, and
   * chunks not yet embedded stay reachable through the lexical side.
   * Requires both the full-text-search and vector setups.
   */
  async hybridSearch(
    query: string,
    opts?: SearchOptions
  ): Promise<ChunkSearchResult[]> {
    const embedding = await this.embedOne(query);
    return this.runChunkSearch(opts, (tx, versionId, searchOpts) =>
      chunkHybridSearch(
        tx,
        this.workspaceId,
        versionId,
        query,
        embedding,
        searchOpts
      )
    );
  }

  /** The shared wrapper: read guard, scope mapping, missing-schema stories. */
  private async runChunkSearch(
    opts: SearchOptions | undefined,
    run: (
      tx: SqlClient,
      versionId: VersionIdParam,
      searchOpts: ChunkSearchOpts
    ) => Promise<ChunkSearchResult[]>
  ): Promise<ChunkSearchResult[]> {
    const scopePath = opts?.path ? normalizePath(opts.path) : "/";
    this.guardRead(scopePath);
    const internalScope = this.toInternalPath(scopePath);
    return this.withReadOnlyWorkspace(async (tx) => {
      const versionId = await this.versionIdParam(tx);
      let results;
      try {
        results = await run(tx, versionId, {
          ...opts,
          path: internalScope,
          excludes: this.excludes,
          mounts: this.mounts,
        });
      } catch (error) {
        if (
          error instanceof SqlError &&
          error.code === "42P01" &&
          /fs_chunk_embeddings/u.test(error.message)
        ) {
          rethrowMissingEmbeddingTable(error);
        }
        rethrowMissingChunkTable(error);
      }
      return results.map((r) => ({ ...r, path: this.toUserPath(r.path) }));
    });
  }

  // -- Public API: Grep -------------------------------------------------------
  //
  // GNU grep's semantics over the files visible at this handle's version:
  // substrings and regexes, not words. Each call is one statement, whatever
  // the number of files, and only the output leaves the database. With
  // `setup({ enableTrigramSearch: true })` a trigram index narrows the files
  // to read; without it, grep reads the files in scope. Several patterns
  // select a line when any one matches (grep's `-e`). Binary files are
  // skipped. Results are in path order. A malformed pattern throws
  // `GrepPatternError`.

  /**
   * The selected lines (`grep`), with context lines (`-A`/`-B`), matching
   * parts (`-o`) and byte offsets (`-b`) on request.
   */
  async grep(
    pattern: string | readonly string[],
    opts?: GrepLinesOptions
  ): Promise<GrepMatch[]> {
    const rows = await this.runGrep(
      pattern,
      opts,
      {
        kind: "lines",
        before: clampGrepContext(opts?.before),
        after: clampGrepContext(opts?.after),
        onlyMatching: opts?.onlyMatching ?? false,
        byteOffsets: opts?.byteOffsets ?? false,
      },
      clampGrepCount(opts?.limit, GREP_DEFAULT_LIMIT)
    );
    return rows.map((r) => {
      const match: GrepMatch = {
        path: this.toUserPath(r.path),
        line: r.line,
        text: r.text,
        context: r.context,
      };
      if (r.byteOffset !== null) {
        match.byteOffset = r.byteOffset;
      }
      if (r.parts !== null) {
        match.parts = r.parts.map((p) =>
          p.byteOffset === null
            ? { text: p.text }
            : { text: p.text, byteOffset: p.byteOffset }
        );
      }
      return match;
    });
  }

  /** Selected lines per file (`grep -c`), every text file in scope listed. */
  async grepCount(
    pattern: string | readonly string[],
    opts?: GrepOptions
  ): Promise<GrepCount[]> {
    const rows = await this.runGrep(pattern, opts, { kind: "count" }, 0);
    return rows.map((r) => ({ ...r, path: this.toUserPath(r.path) }));
  }

  /**
   * The files with a selected line (`grep -l`), or with `withMatch: false`
   * the text files without one (`grep -L`).
   */
  async grepFiles(
    pattern: string | readonly string[],
    opts?: GrepFilesOptions
  ): Promise<string[]> {
    const paths = await this.runGrep(
      pattern,
      opts,
      { kind: "files", withMatch: opts?.withMatch ?? true },
      0
    );
    return paths.map((p) => this.toUserPath(p));
  }

  /** One grep statement in `mode`; paths in the rows are internal. */
  private runGrep(
    pattern: string | readonly string[],
    opts: GrepOptions | undefined,
    mode: GrepLinesMode,
    limit: number
  ): Promise<GrepLineRow[]>;
  private runGrep(
    pattern: string | readonly string[],
    opts: GrepOptions | undefined,
    mode: GrepCountMode,
    limit: number
  ): Promise<GrepCountRow[]>;
  private runGrep(
    pattern: string | readonly string[],
    opts: GrepOptions | undefined,
    mode: GrepFilesMode,
    limit: number
  ): Promise<string[]>;
  private async runGrep(
    pattern: string | readonly string[],
    opts: GrepOptions | undefined,
    mode: GrepMode,
    limit: number
  ): Promise<GrepRows> {
    const compiled = compileGrepPattern(pattern, {
      syntax: opts?.syntax ?? "extended",
      wordMatch: opts?.wordMatch,
      lineMatch: opts?.lineMatch,
    });
    const maxPerFile =
      opts?.maxPerFile === undefined
        ? null
        : Math.max(0, Math.floor(opts.maxPerFile));
    const raw = opts?.path ?? "/";
    const userPaths = [
      ...new Set(
        (typeof raw === "string" ? [raw] : [...raw]).map(normalizePath)
      ),
    ];
    if (userPaths.length === 0) {
      return [];
    }
    for (const p of userPaths) {
      this.guardRead(p);
    }
    const internal = userPaths.map((p) => this.toInternalPath(p));
    const cacheKey = rawClientKey(this.rawDb);
    const inTransaction = this.txClient !== null;
    const run = async (tx: SqlClient): Promise<GrepRows> => {
      const versionId = await this.versionIdParam(tx);
      let probeFunction = cacheKey
        ? grepProbeFunctionCache.get(cacheKey)
        : undefined;
      if (probeFunction === undefined && inTransaction) {
        // In an open transaction a statement naming a missing function
        // would abort it, and there is no settings statement to ask in.
        const r = await tx.query<{ fn: boolean }>(
          `SELECT to_regprocedure($1) IS NOT NULL AS fn`,
          [GREP_PROBE_SIGNATURE]
        );
        probeFunction = r.rows[0]?.fn === true;
        if (cacheKey) {
          grepProbeFunctionCache.set(cacheKey, probeFunction);
        }
      }
      // Its own settings statement reports whether the function exists
      // (`probe_fn`, `TxPlan.probe`) when not known yet.
      const client: SqlClient =
        probeFunction === undefined
          ? {
              query: async <T>(text: string, params?: SqlParam[]) => {
                const r = await tx.query<T>(text, params);
                const fn = r.settingsRow?.["probe_fn"];
                if (cacheKey && typeof fn === "boolean") {
                  grepProbeFunctionCache.set(cacheKey, fn);
                }
                return r;
              },
              transaction: tx.transaction.bind(tx),
            }
          : tx;
      try {
        return await grepQuery(client, this.workspaceId, versionId, compiled, {
          paths: internal,
          ignoreCase: opts?.ignoreCase ?? false,
          invert: opts?.invert ?? false,
          maxPerFile,
          limit,
          mode,
          excludes: this.excludes,
          mounts: this.mounts,
          // With the SECURITY DEFINER probe function, the statement calls
          // it under row-level security (where the index cannot serve the
          // pattern inline); without it, it scans there.
          probe: probeFunction === true ? "function" : "inline",
        });
      } catch (error) {
        if (error instanceof SqlError && error.code === "2201B") {
          throw new GrepPatternError(error.message);
        }
        if (
          error instanceof SqlError &&
          error.code === "42883" &&
          probeFunction === true
        ) {
          // The probe function is gone since it was found.
          if (cacheKey) {
            grepProbeFunctionCache.set(cacheKey, false);
          }
          if (!inTransaction) {
            // Each statement ran in a transaction of its own: run again
            // in a new one, inline.
            return run(tx);
          }
        }
        throw error;
      }
    };
    const probeCheck: TxPlan | undefined =
      cacheKey && grepProbeFunctionCache.get(cacheKey) === undefined
        ? { probe: GREP_PROBE_SIGNATURE }
        : undefined;
    // Lines: one serial statement in path order, which a LIMIT ends early.
    // Counts and file lists read every file in scope: in a transaction of
    // their own, so the planner may spread the matching over workers.
    return this.withParallelRead(
      run,
      mode.kind === "lines" ? [] : GREP_PARALLEL_SETTINGS,
      probeCheck
    );
  }

  // -- Public API: Glob -------------------------------------------------------

  async glob(pattern: string, opts?: { cwd?: string }): Promise<string[]> {
    const userCwd = opts?.cwd ? normalizePath(opts.cwd) : "/";
    this.guardRead(userCwd);
    const literalPrefix = globLiteralPrefix(pattern);
    const queryScope = literalPrefix
      ? normalizePath(
          userCwd === "/" ? `/${literalPrefix}` : `${userCwd}/${literalPrefix}`
        )
      : userCwd;
    const internalScope = this.toInternalPath(queryScope);
    const queryPlan = analyzeGlobPattern(pattern, literalPrefix);

    return this.withReadOnlyWorkspace(async (tx) => {
      const versionId = await this.versionIdParam(tx);
      const scopeLtree = pathToLtree(internalScope, this.workspaceId);

      const where = [
        `e.workspace_id = $1`,
        `a.descendant_id = ${versionIdSql(2)}`,
        queryPlan.exact ? `e.path = $3::ltree` : `e.path <@ $3::ltree`,
      ];
      const params: SqlParam[] = [this.workspaceId, versionId, scopeLtree];

      if (!queryPlan.exact && queryPlan.fixedDepth !== null) {
        where.push(
          `nlevel(e.path) = nlevel($3::ltree) + ${queryPlan.fixedDepth}`
        );
      }

      if (queryPlan.basename !== null) {
        // basename match: the encoded last label
        where.push(
          `subltree(e.path, nlevel(e.path) - 1, nlevel(e.path)) = $${params.length + 1}::ltree`
        );
        params.push(encodeBasenameForLtree(queryPlan.basename));
      }

      const exc = this.buildExcludeClause("e.path", params.length + 1);
      where.push(exc.sql);
      params.push(...exc.params);

      const mnt = this.buildMountClause("e.path", params.length + 1);
      where.push(mnt.sql);
      params.push(...mnt.params);

      const sql = `
        WITH visible AS (
          SELECT DISTINCT ON (e.path)
            e.path::text AS path,
            e.node_type
          FROM fs_entries e
          JOIN version_ancestors a
            ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
          WHERE ${where.join(" AND ")}
          ORDER BY e.path, a.depth ASC
        )
        SELECT path FROM visible WHERE node_type = 'file' ORDER BY path
      `;
      const result = await tx.query<{ path: string }>(sql, params);

      const regex = globToRegex(pattern);
      return result.rows
        .map((r) => ltreeToPath(r.path))
        .map((p) => this.toUserPath(p))
        .filter((p) => {
          const relative =
            userCwd === "/" ? p.slice(1) : p.slice(userCwd.length + 1);
          return regex.test(relative);
        });
    });
  }
}

export interface PgFileSystem extends FilesystemOpsApi<PgFileSystem> {}

installFilesystemOps(PgFileSystem.prototype);

/**
 * Like `rethrowMissingChunkTable`, but for the embedding cache: the table
 * only ships when setup() runs with vector search enabled.
 */
function rethrowMissingEmbeddingTable(e: unknown): never {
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

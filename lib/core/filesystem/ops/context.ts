import type { ChunkingOptions, MarkdownChunk } from "../../chunking.js";
import type {
  PromoteOptions,
  PromoteResult,
  RenameVersionResult,
  SqlClient,
  SqlParam,
} from "../../types.js";
import type { VersionOpOptions } from "../base/fused-writes.js";
import type { InternalEntryShape } from "../internals/entry-shapes.js";
import type { PreparedBlob } from "../internals/hashes.js";
import type { EntryRow } from "../internals/rows.js";
import type { VersionIdParam } from "../internals/version-sql.js";

export const filesystemOpsContext: unique symbol = Symbol(
  "filesystemOpsContext"
);

/** Where a one-statement write runs: see `fastWriteTarget()`. */
export interface FastWriteTarget {
  client: SqlClient;
  /**
   * The version id, or null on a handle that has not resolved it: `client`
   * then resolves and locks the version row ahead of the statement, which
   * names the id through `versionIdSql`.
   */
  versionId: VersionIdParam;
}

export interface FilesystemOpsHost<TFs> {
  [filesystemOpsContext]: () => FilesystemOpsContext<TFs>;
}

export interface FilesystemTransactionOps {
  detach: () => Promise<void>;
  freeze: () => Promise<void>;
  renameVersion: (
    newLabel: string,
    opts?: { swap?: boolean }
  ) => Promise<RenameVersionResult>;
  deleteVersion: (version: string) => Promise<void>;
  promoteTo: (label: string, opts?: PromoteOptions) => Promise<PromoteResult>;
}

export interface FilesystemOpsContext<TFs> {
  readonly workspaceId: string;
  readonly versionLabel: string;
  readonly maxFiles: number;
  readonly maxFileSize: number;
  readonly maxWorkspaceBytes: number | undefined;
  readonly historyRetention: "retain" | "discard";
  readonly maxReadSize: number | undefined;
  /**
   * Storing a blob takes more than its INSERT (a workspace byte quota, or
   * the chunk index): store it with `storeBlobs`, not inside a statement.
   */
  readonly blobsNeedUpkeep: boolean;
  readonly maxSymlinkDepth: number;
  readonly writable: boolean;
  /** No `mount`, `exclude` or `rootDir`: the handle sees the whole workspace. */
  readonly wholeWorkspace: boolean;
  readonly chunking: ChunkingOptions | null;
  readonly embed: ((texts: string[]) => Promise<number[][]>) | undefined;
  readonly embeddingDimensions: number | undefined;
  /**
   * The search's `visible` CTE body for this handle (excludes and mounts
   * applied): `$1` workspace, `$2` version, `$3` scope, its own parameters
   * from `$paramStart`.
   */
  visibleEntriesSql: (paramStart: number) => {
    sql: string;
    params: SqlParam[];
  };
  /** Chunk rows for text blobs not chunked yet; no-op without `chunking`. */
  chunkBlobs: (
    tx: SqlClient,
    blobs: { hash: Uint8Array; text: string }[]
  ) => Promise<void>;
  /** Insert already-split chunk rows in multi-row statements. */
  insertChunkRows: (
    tx: SqlClient,
    blobs: { hash: Uint8Array; chunks: MarkdownChunk[] }[]
  ) => Promise<void>;
  /**
   * A client for one write statement sent alone: its settings take the
   * blob guard shared, as a write transaction's first statement does (its
   * statement must select PLAN_APPLIED_SQL). In a facade, its transaction.
   */
  guardedStatementClient: () => SqlClient;

  guardRead: (userPath: string) => string;
  /** True when excludes or mounts make the internal path invisible to reads. */
  isHiddenFromReads: (internalPath: string) => boolean;
  /** Internal path a symlink at `linkPath` points to; throws past the root. */
  resolveLinkTargetPath: (linkPath: string, target: string) => string;
  /** writeFile's guards (mounts, rootDir, excludes); returns the internal path. */
  guardWrite: (userPath: string) => string;
  /** writeFile's size and depth limits. */
  validateWrite: (internalPath: string, content: string | Uint8Array) => void;
  /**
   * The client and version for a one-statement write, or `null` when this
   * handle must take the transactional path: read-only, version id not yet
   * known, a workspace byte quota, or chunking. On an fs.transaction()
   * facade the client is the facade's transaction.
   */
  fastWriteTarget: () => FastWriteTarget | null;
  /**
   * writeFile's one-statement write of a new file, only when nothing is
   * visible at the path and no ancestor of the version can change (see
   * `tryFusedWriteFile`'s `createOnly`); `false` when nothing was written.
   */
  tryFusedCreateFile: (
    internalPath: string,
    content: string | Uint8Array
  ) => Promise<boolean>;
  /**
   * `writeFiles`' write as one statement (see `tryFusedWriteFiles`): the
   * internal paths it created, or `null` for the transactional path.
   */
  tryFusedWriteFiles: (
    paths: string[],
    targets: Map<string, PreparedBlob>,
    ancestors: string[]
  ) => Promise<{ created: string[]; directories: string[] } | null>;
  toInternalPath: (userPath: string) => string;
  toUserPath: (internalPath: string) => string;
  buildExcludeClause: (
    pathExpr: string,
    nextParamIdx: number
  ) => { sql: string; params: SqlParam[] };
  buildMountClause: (
    pathExpr: string,
    nextParamIdx: number
  ) => { sql: string; params: SqlParam[] };

  withWorkspace: <T>(fn: (tx: SqlClient) => Promise<T>) => Promise<T>;
  /**
   * A version op as statements sent with their settings, one round trip
   * each (see `FsFusedWritesBase.versionOpClient`); 25006 maps to EPERM.
   */
  withVersionOp: <T>(
    opts: VersionOpOptions,
    fn: (client: SqlClient) => Promise<T>
  ) => Promise<T>;
  /** `true` on an fs.transaction() facade. */
  readonly inTransaction: boolean;
  withReadOnlyWorkspace: <T>(fn: (tx: SqlClient) => Promise<T>) => Promise<T>;
  transaction: <T>(
    fn: (tx: TFs & FilesystemTransactionOps) => Promise<T>
  ) => Promise<T>;

  getVersionRootId: (tx: SqlClient) => Promise<number>;
  /**
   * The error for an op whose version row is gone (workspace dropped or
   * version root removed after the handle resolved it); resets the cache.
   */
  forgetVersionError: () => Error;
  getCurrentVersionId: (tx: SqlClient) => Promise<number>;
  /** See `FsVersionBase.versionIdParam`: null on a client that resolves the version itself. */
  versionIdParam: (tx: SqlClient) => Promise<VersionIdParam>;
  /** See `FsVersionBase.versionRootIdParam`. */
  versionRootIdParam: (tx: SqlClient) => Promise<VersionIdParam>;
  requireVersionIdByLabel: (tx: SqlClient, label: string) => Promise<number>;
  lockVersions: (tx: SqlClient, versionIds: number[]) => Promise<void>;
  findLCA: (tx: SqlClient, idA: number, idB: number) => Promise<number | null>;
  globalVisibleCount: (tx: SqlClient, versionId: number) => Promise<number>;
  /**
   * `globalVisibleCount` as a scalar subquery on the version `versionSql`
   * names; appends its parameters to `params` (`$1` is the workspace).
   */
  visibleCountSql: (versionSql: string, params: SqlParam[]) => string;
  fetchVisibleEntryMap: (
    tx: SqlClient,
    versionId: number,
    scopeLtree: string
  ) => Promise<Map<string, InternalEntryShape>>;
  writeEntryShape: (
    tx: SqlClient,
    versionId: number,
    posixPath: string,
    shape: InternalEntryShape | null
  ) => Promise<void>;
  writeEntryShapes: (
    tx: SqlClient,
    versionId: number,
    writes: { internalPath: string; shape: InternalEntryShape | null }[]
  ) => Promise<void>;
  storeBlob: (
    tx: SqlClient,
    internalPath: string,
    blob: PreparedBlob
  ) => Promise<void>;
  /** `storeBlob` for many: one quota check, multi-row inserts. */
  storeBlobs: (
    tx: SqlClient,
    items: { userPath: string; blob: PreparedBlob }[]
  ) => Promise<void>;
  /** Visible entry per path (`null`: missing, tombstoned or hidden), one query. */
  resolveEntries: (
    tx: SqlClient,
    internalPaths: string[]
  ) => Promise<Map<string, EntryRow | null>>;
  /**
   * Node-count check for `added` new visible entries; throws past
   * `maxFiles`. Returns the undo for its cache bump, for a write that fails.
   */
  reserveNodes: (
    tx: SqlClient,
    versionId: number,
    added: number
  ) => Promise<() => void>;
  /**
   * Take the workspace byte quota lock (no-op without a quota). Call it
   * before locking the version row in an op that stores blobs afterwards.
   */
  lockWorkspaceQuota: (tx: SqlClient) => Promise<void>;
  /**
   * Overwrite or shadow the file at `internalPath` with `blob`, keeping
   * `mode`, in one statement (plus quota and chunk upkeep when enabled).
   */
  overwriteFile: (
    tx: SqlClient,
    versionId: number,
    internalPath: string,
    blob: PreparedBlob,
    mode: number
  ) => Promise<void>;
  /** writeFile's transactional path: parents, node count, quota, chunks. */
  writeNewFile: (
    tx: SqlClient,
    versionId: number,
    internalPath: string,
    content: string | Uint8Array
  ) => Promise<void>;

  createVersionedFilesystem: (
    internalPath: string,
    version: string,
    /** Null: the handle resolves it with its first statement. */
    versionRootId: number | null,
    versionId?: number
  ) => TFs;
  /** A handle on `newVersion`; `ids` caches its version and root ids. */
  createForkedFilesystem: (
    newVersion: string,
    ids?: { versionId: number; versionRootId: number }
  ) => TFs;
  setVersionLabelAfterRename: (label: string) => void;
}

export function op<
  TOperation extends <TFs>(
    ctx: FilesystemOpsContext<TFs>,
    ...args: never[]
  ) => unknown,
>(operation: TOperation): TOperation {
  return operation;
}

import type { ChunkingOptions } from "./chunking.js";

export type SqlParam =
  | string
  | number
  | boolean
  | null
  | Uint8Array
  | Date
  | string[]
  | number[];

export interface QueryResult<T> {
  rows: T[];
  rowCount: number | null;
  /**
   * `queryWithSettings` only: the first row (null: none) of the last
   * statement sent ahead of the query
   * (`settingsStatements(settings, plan).at(-1)`). The core reads a new
   * handle's version ids from it (`TxPlan.version`), so an adapter that
   * implements `queryWithSettings` must set it, and a wrapper must return
   * it unchanged.
   */
  settingsRow?: Record<string, unknown> | null;
}

export interface SqlClient {
  query<T = Record<string, unknown>>(
    text: string,
    params?: SqlParam[]
  ): Promise<QueryResult<T>>;

  transaction<T>(fn: (client: SqlClient) => Promise<T>): Promise<T>;

  /**
   * Optional. Runs `text` alone in a transaction of its own, after the
   * statements that set `settings` transaction-locally and carry out
   * `plan` (locks, the version statement). Must give what the core's
   * fallback gives (`queryWithSettings` in `tx-settings.ts`: in
   * `transaction()`, each of `settingsStatements(settings, plan)`, then
   * `text`); an adapter implements it to send the exchange in fewer round
   * trips. Absent, the core runs that transaction. The statements may also
   * be sent as `settingsLiteralSql(settings, plan)`. The result carries the
   * first row of the last one as `settingsRow`. When `awaitsCommit(plan)`,
   * it resolves after COMMIT. An implementation or a wrapper must pass
   * `plan` on: without it no version row is locked and a new handle's
   * version is not resolved.
   */
  queryWithSettings?<T = Record<string, unknown>>(
    settings: TxSettings,
    text: string,
    params?: SqlParam[],
    plan?: TxPlan
  ): Promise<QueryResult<T>>;
}

/** Transaction-local settings: `[name, value]` for `set_config(name, value, true)`. */
export type TxSettings = readonly (readonly [name: string, value: string])[];

/**
 * What the statements sent ahead of a `queryWithSettings` query do besides
 * setting `settings` (`settingsStatements`). Every lock is on the workspace
 * the settings name in `app.workspace_id` and lasts until the transaction
 * ends. Lock order, that of the transactional writes: blob guard, quota
 * lock (both in the settings statement), version row (the version
 * statement after it).
 */
export interface TxPlan {
  /**
   * The workspace's blob guard, taken in the settings statement.
   * `"shared"`: in its FROM (`pg_advisory_xact_lock_shared`), so it is held
   * before the query takes its snapshot, which a `_ws` CTE inside the query
   * cannot do (the snapshot comes first). One-statement writes that copy a
   * blob hash from an entry they read (cp, mv) need that. `"try"`: tried
   * exclusive (`pg_try_advisory_xact_lock`, never waits), the outcome
   * ('true' / 'false') put in BLOB_GUARD_HELD_SETTING. A query that deletes
   * blobs reads it: when 'true', no other write transaction in the
   * workspace is open and none can start before it ends, so its snapshot
   * sees every entry that could reference a blob.
   */
  blobGuard?: "shared" | "try";
  /**
   * Take the workspace byte quota lock exclusive (the lock
   * `lockWorkspaceQuota` takes), after the blob guard, before the version
   * row.
   */
  quota?: boolean;
  /**
   * A function signature (`fs_grep_probe(...)`) whose existence every
   * statement sent ahead of the query reports, as the column `probe_fn`
   * (`to_regprocedure(...) IS NOT NULL`): it comes back in `settingsRow`
   * with the query's own round trip.
   */
  probe?: string;
  /**
   * The version statement: a statement of its own after the settings
   * statement (RLS reads `app.workspace_id`) and before the query.
   */
  version?: TxVersionStatement;
  /**
   * A write that locks no version row (`fork`, `freeze`, `renameVersion`,
   * ...): the adapter resolves it after its COMMIT, as it does a plan that
   * locks a version row (`awaitsCommit`), so a read on another connection
   * sees what it wrote.
   */
  write?: boolean;
}

/**
 * `TxPlan.version`.
 *
 * `lock`: lock the `fs_versions` row of `versionId` FOR NO KEY UPDATE. The
 * query's snapshot then comes after every write to the version that
 * committed before the lock was granted, and no other write to it commits
 * until the transaction ends: the one-statement mutations
 * (`FsFusedWritesBase`) never decide from a stale row.
 *
 * `label` / `id`, for a handle that has not resolved its version: look the
 * version root up by path (`root`, ltree text) and the version under it by
 * live label or by id; set VERSION_ID_SETTING and VERSION_ROOT_ID_SETTING
 * transaction-locally (empty when not found) and return `root_id`,
 * `version_id` and `label` (NULL where nothing was found) as the
 * statement's one row, the result's `settingsRow`. The query names its
 * version through `versionIdSql`. With `lock`, the version row is also
 * locked FOR NO KEY UPDATE, as `kind: "lock"` does for a known id: a
 * one-statement write on such a handle.
 */
export type TxVersionStatement =
  | { kind: "lock"; versionId: number }
  | { kind: "label"; root: string; label: string; lock: boolean }
  | { kind: "id"; root: string; versionId: number; lock: boolean };

export class SqlError extends Error {
  readonly code: string;
  readonly detail?: string;
  readonly constraint?: string;
  readonly cause?: Error;

  constructor(
    message: string,
    code: string,
    detail?: string,
    constraint?: string,
    cause?: Error
  ) {
    super(message);
    this.code = code;
    this.detail = detail;
    this.constraint = constraint;
    this.cause = cause;
    this.name = "SqlError";
  }
}

export class FsError extends Error {
  readonly code: string;
  readonly op: string;
  readonly path: string;

  constructor(code: string, op: string, path: string) {
    super(`${code}: ${op}, '${path}'`);
    this.code = code;
    this.op = op;
    this.path = path;
    this.name = "FsError";
  }
}

export class FsQuotaError extends FsError {
  readonly limit: number;
  readonly current: number;
  readonly attemptedDelta: number;

  constructor(
    op: string,
    path: string,
    limit: number,
    current: number,
    attemptedDelta: number
  ) {
    super("ENOSPC", op, path);
    this.limit = limit;
    this.current = current;
    this.attemptedDelta = attemptedDelta;
    this.name = "FsQuotaError";
  }
}

/**
 * `writeFileWithBase` refused to write: the file changed since the caller's
 * base and no resolver settled it, or the path is not a regular file.
 * Nothing was written.
 */
export class FsWriteConflictError extends FsError {
  /**
   * `"no-resolver"`: no `resolve` option. `"declined"`: the resolver
   * returned `null`/`undefined`. `"not-a-file"`: the path is a directory or
   * a symlink.
   */
  readonly reason: "no-resolver" | "declined" | "not-a-file";
  /** Hex sha256 of the stored file; `null` when absent or not a file. */
  readonly currentHash: string | null;
  /** What is stored at the path; `null` when nothing is. */
  readonly currentType: NodeType | null;

  constructor(
    path: string,
    reason: "no-resolver" | "declined" | "not-a-file",
    currentHash: string | null,
    currentType: NodeType | null
  ) {
    super(
      "ECONFLICT",
      reason === "not-a-file"
        ? "not a regular file, write"
        : "file changed since base, write",
      path
    );
    this.reason = reason;
    this.currentHash = currentHash;
    this.currentType = currentType;
    this.name = "FsWriteConflictError";
  }
}

/**
 * `writeFileWithBase` needed the text of a base named by hash (to call the
 * resolver) and that blob is no longer stored. Retry with the base's text:
 * `{ base: { content } }`. Nothing was written.
 */
export class FsBaseUnavailableError extends FsError {
  /** The hex sha256 the caller named as its base. */
  readonly baseHash: string;

  constructor(path: string, baseHash: string) {
    super("ENOBASE", "base content no longer stored, write", path);
    this.baseHash = baseHash;
    this.name = "FsBaseUnavailableError";
  }
}

export interface FsStat {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  mode: number;
  size: number;
  mtime: Date;
  /**
   * Which file this is: equal for two paths only when they name the same
   * file (just-bash's `cp` and `mv` compare it before overwriting). An
   * entry is its workspace, the handle's version and its path: a hard
   * link shares the blob, not the file, as a later write to one path
   * leaves the other unchanged. Absent when the handle has not resolved
   * its version.
   */
  identity?: string;
}

export interface DirentEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface DirentStatEntry extends DirentEntry {
  mode: number;
  size: number;
  mtime: Date;
  symlinkTarget: string | null;
}

export interface WalkEntry extends DirentStatEntry {
  path: string;
  depth: number;
}

/**
 * Options of `grep()`, `grepCount()` and `grepFiles()`: which files, how
 * the pattern reads, which lines are selected.
 */
export interface GrepOptions {
  /**
   * Where to search: directories (recursively) and files, one or several.
   * Default `/`. A file under two of them is searched once.
   */
  path?: string | readonly string[];
  /**
   * How the pattern reads, as grep's `-G` (`"basic"`), `-E` (`"extended"`)
   * and `-F` (`"fixed"`). Default `"extended"`. Regexes are GNU grep's
   * dialect, run as Postgres regexes (`\d`, `\w`, `\s` work).
   */
  syntax?: "basic" | "extended" | "fixed";
  /** `-i`. */
  ignoreCase?: boolean;
  /** `-w`: the match is bounded by non-word characters or line ends. */
  wordMatch?: boolean;
  /** `-x`: the match is the whole line. */
  lineMatch?: boolean;
  /** `-v`: select the lines that do not match. */
  invert?: boolean;
  /** `-m`: selected lines per file at most. */
  maxPerFile?: number;
}

/** Options of `grep()`. */
export interface GrepLinesOptions extends GrepOptions {
  /** `-B`: context lines before each selected line. */
  before?: number;
  /** `-A`: context lines after each selected line. */
  after?: number;
  /** `-o`: also return each output line's matching parts (`GrepMatch.parts`). */
  onlyMatching?: boolean;
  /** `-b`: also return byte offsets (`GrepMatch.byteOffset`). */
  byteOffsets?: boolean;
  /** Lines returned at most, context lines included. Default 1000, max 100000. */
  limit?: number;
}

/** One output line of `grep()`: a selected line, or a context line. */
export interface GrepMatch {
  path: string;
  /** 1-indexed. */
  line: number;
  /** The line, without its newline. */
  text: string;
  /** A context line (`before` / `after`), not a selected one. */
  context: boolean;
  /** Byte offset of the line in its file; only with `byteOffsets`. */
  byteOffset?: number;
  /**
   * The line's non-empty matching parts, in order; only with
   * `onlyMatching`. Empty for a selected line under `invert`, as for a
   * context line with no match.
   */
  parts?: { text: string; byteOffset?: number }[];
}

/** One file of `grepCount()`. */
export interface GrepCount {
  path: string;
  /** Selected lines, at most `maxPerFile`. */
  count: number;
}

/** Options of `grepFiles()`. */
export interface GrepFilesOptions extends GrepOptions {
  /** `false` (`-L`): the files with no selected line. Default true (`-l`). */
  withMatch?: boolean;
}

/** Options accepted by textSearch / semanticSearch / hybridSearch. */
export interface SearchOptions {
  path?: string;
  limit?: number;
  /** Max hits per file path (default 3) so one long page can't monopolize the top-k. */
  perFileCap?: number;
}

export interface MkdirOptions {
  recursive?: boolean;
  /** Initialize this directory as an independent version root. */
  versioned?: boolean;
}

export interface VersionedDirectoryOptions {
  /** Open an active version by label. Default `"main"`. Mutually exclusive with `versionId`. */
  version?: string;
  /**
   * Open one exact version of this version root by its numeric id (as
   * returned by `listHistory()`), including retained versions whose label was
   * deleted. The handle is read-only. Mutually exclusive with `version`.
   */
  versionId?: number;
}

export interface RmOptions {
  recursive?: boolean;
  /** Ignore a missing path. Does not delete version-root metadata. */
  force?: boolean;
  /** Permanently delete the version root mounted at this path. Requires recursive. */
  deleteVersionRoot?: boolean;
}

export interface CpOptions {
  recursive?: boolean;
}

export interface ReadFileRangeOptions {
  offset?: number;
  limit?: number;
}

export interface ReadFileLinesOptions {
  /** 1-indexed line number to start from. Default 1. */
  offset?: number;
  /** Maximum number of lines to return. Default: read to end. */
  limit?: number;
}

export interface ReadFileLinesResult {
  /** The requested slice of lines, joined by `\n`. No trailing newline. */
  content: string;
  /** Total number of lines in the file (excludes the empty element after a trailing newline). */
  total: number;
}

export interface SetupOptions {
  enableRLS?: boolean;
  enableFullTextSearch?: boolean;
  enableVectorSearch?: boolean;
  embeddingDimensions?: number;
  /**
   * Create the `pg_trgm` and `btree_gin` extensions and a trigram index on
   * file contents, which `grep()` uses on large scopes. Default false:
   * `grep()` works without it, by scanning the files in scope. Building it
   * on an existing database reads every blob and blocks writes meanwhile.
   */
  enableTrigramSearch?: boolean;
  skipExtensions?: boolean;
}

export interface DropWorkspaceOptions {
  /**
   * `statement_timeout` for each statement of the drop, the wait for open
   * write transactions included. Default 60000: the deletes cover the whole
   * workspace.
   */
  statementTimeoutMs?: number;
}

/** Rows `dropWorkspace()` deleted, per table. All zero for a missing workspace. */
export interface DropWorkspaceResult {
  versionRoots: number;
  /** `fs_versions` rows: live, deleted-but-retained, frozen, materialized. */
  versions: number;
  versionAncestors: number;
  versionMerges: number;
  entries: number;
  blobs: number;
  /** Sum of the deleted blobs' `size_bytes`. */
  bytes: number;
  chunks: number;
  /** 0 when vector search was never set up (no `fs_chunk_embeddings` table). */
  chunkEmbeddings: number;
}

export interface FsPermissions {
  read?: boolean;
  write?: boolean;
}

// -- Versioning primitives --------------------------------------------------

export type NodeType = "file" | "directory" | "symlink";

/** Public-facing shape of an entry at a single path in some version. */
export interface EntryShape {
  type: NodeType;
  mode: number;
  size: number;
  mtime: Date;
  /** Hex-encoded sha256 of the file's blob. `null` for directories and symlinks. */
  blobHash: string | null;
  /** Symlink target as stored. `null` for files and directories. */
  symlinkTarget: string | null;
}

export interface VersionDiffEntry {
  path: string;
  change: "added" | "removed" | "modified" | "type-changed";
  before: EntryShape | null;
  after: EntryShape | null;
  /**
   * File content on the parent side, populated only when the caller passes
   * `includeContent: true`. `null` for directories, symlinks, removed-side
   * absence, and files with no blob (empty). Binary blobs are decoded as
   * UTF-8 — callers needing raw bytes should fall back to `readFile`.
   */
  beforeContent?: string | null;
  /** File content on the version side. See `beforeContent`. */
  afterContent?: string | null;
  /**
   * Git-style unified diff of the file, populated only when the caller passes
   * `unifiedDiff`. `null` when there is no textual change to show: either
   * side a directory or symlink, a binary (non-UTF-8) blob, or a mode-only
   * change. Added and removed files diff against `/dev/null`.
   */
  unifiedDiff?: string | null;
}

export interface VersionDiffOptions {
  path?: string;
  /**
   * Populate `beforeContent` / `afterContent` on each entry by joining
   * `fs_blobs`. Off by default. Only meaningful for files; directories and
   * symlinks return `null` on the corresponding side.
   */
  includeContent?: boolean;
  /**
   * Populate `unifiedDiff` on each entry: a git-style patch per changed text
   * file (`--- a/path`, `+++ b/path`, `@@` hunks). `true` uses 3 context
   * lines; `{ context }` sets them. Independent of `includeContent`. Not
   * supported by `listHistory()`.
   */
  unifiedDiff?: boolean | { context?: number };
}

export interface VersionDiffStreamOptions extends VersionDiffOptions {
  batchSize?: number;
}

export interface VersionDiffCountOptions extends VersionDiffOptions {
  /** Count entries where either side has this node type. Omit to count all changed paths. */
  nodeType?: NodeType;
}

export interface VersionHistoryOptions extends VersionDiffOptions {
  /** Maximum number of versions to return from the current version backwards. */
  limit?: number;
  /** Cursor returned by a previous `listHistory()` page. */
  cursor?: string;
  /** Include the root version as additions from an empty tree. Default: true. */
  includeRoot?: boolean;
  /**
   * Per-version change detail. `false` (default): omit. `"paths"`: cheap
   * `{ path, change }` summary (path-level only; `before`/`after` are `null`).
   * `true`: full `VersionDiffEntry` with before/after shapes.
   */
  includeChanges?: boolean | "paths";
}

export interface VersionHistoryResult {
  entries: VersionHistoryEntry[];
  nextCursor: string | null;
}

export interface VersionHistoryEntry {
  versionId: number;
  version: string;
  parentVersionId: number | null;
  parentVersion: string | null;
  createdAt: Date;
  /** Set when the branch/ref label was deleted but history was retained. */
  deletedAt: Date | null;
  /** When the version was frozen (`freeze()`), or `null`. */
  frozenAt: Date | null;
  /** Versions recorded as merged into this one by a full `merge()` of a frozen source. */
  mergedFrom: number[];
  changes: VersionDiffEntry[];
}

export interface CompactHistoryResult {
  /** Settled versions materialized (they and every ancestor they read through are frozen or deleted-but-retained). */
  materializedVersions: number;
  /** Inherited entries copied into those versions. */
  copiedEntries: number;
  /** `version_ancestors` rows trimmed. */
  removedAncestorRows: number;
}

export interface SweepHistoryResult {
  /** Active versions retained as self-contained snapshots. */
  keptVersions: number;
  /** Hidden/deleted versions physically removed. */
  removedVersions: number;
  removedEntries: number;
  removedBlobs: number;
}

export type MergeStrategy = "fail" | "ours" | "theirs";

export interface ConflictEntry {
  path: string;
  base: EntryShape | null;
  ours: EntryShape | null;
  theirs: EntryShape | null;
  /**
   * File text on each side, populated only with `merge(..., { includeContent:
   * true })`. `null` for an absent side, a directory or symlink, or a blob
   * that is not valid UTF-8.
   */
  baseContent?: string | null;
  oursContent?: string | null;
  theirsContent?: string | null;
}

export interface MergeResult {
  applied: string[];
  conflicts: ConflictEntry[];
  skipped: string[];
  /**
   * Conflicting paths settled by the `resolve` callback. Each also appears in
   * `applied` (the destination changed) or `skipped` (the resolution equals
   * the destination). Empty when nothing was written because conflicts
   * remained under `strategy: "fail"`.
   */
  resolved: string[];
}

/** One side of a merge conflict as passed to a `MergeResolver`. */
export interface MergeSide extends EntryShape {
  /** The file's text; `null` for directories, symlinks and non-UTF-8 blobs. */
  content: string | null;
}

export interface MergeConflictInput {
  path: string;
  /** The side at the lowest common ancestor; `null` when absent there. */
  base: MergeSide | null;
  /** The destination (the version being merged into); `null` when absent. */
  ours: MergeSide | null;
  /** The merge source; `null` when absent. */
  theirs: MergeSide | null;
}

/**
 * How a resolver settles a conflict: `{ content }` writes that content as a
 * regular file (mode from ours, else theirs); `{ remove: true }` deletes the
 * path.
 */
export type MergeResolution =
  | { content: string | Uint8Array }
  | { remove: true };

/**
 * Called by `merge()` once per conflicting path whose present sides are all
 * regular files (modify/modify, add/add, modify/delete), in path order,
 * inside the merge transaction. Return a resolution, or `undefined`/`null`
 * to leave the path a conflict for `strategy` to handle. A throw aborts the
 * merge.
 */
export type MergeResolver = (
  conflict: MergeConflictInput
) =>
  | MergeResolution
  | null
  | undefined
  | Promise<MergeResolution | null | undefined>;

/**
 * What a `writeFileWithBase` caller started from: the content's hex sha256
 * (as `EntryShape.blobHash` and `contentHash()` report it), the content
 * itself, or `null` for "the file did not exist".
 */
export type WriteBase =
  | { hash: string }
  | { content: string | Uint8Array }
  | null;

export interface WriteFileWithBaseOptions {
  base: WriteBase;
  /**
   * Settles a change made since `base`. Called with `base` (what the caller
   * started from), `ours` (what is stored) and `theirs` (the incoming
   * content). Usually with nothing locked: the write lands only if the file
   * still holds `ours`. If another write landed meanwhile, it is called again
   * with the newer `ours`, that time with the version row locked (as it
   * always is with `chunking`, `maxWorkspaceBytes`, a `null` base, or a new
   * handle inside `transaction()`): there, keep it quick and do not write
   * through another handle (it would wait on that lock). A resolver must be
   * safe to call more than once. `textMergeResolver` works here.
   */
  resolve?: MergeResolver;
}

export interface WriteFileWithBaseResult {
  /**
   * `"written"`: the stored file was `base`, the content is stored as given.
   * `"unchanged"`: the stored file already holds the content; nothing written.
   * `"merged"`: the resolver's content is stored (or was already stored).
   * `"removed"`: the resolver returned `{ remove: true }`.
   */
  outcome: "written" | "unchanged" | "merged" | "removed";
  /** Hex sha256 of what is stored afterwards; `null` after a removal. */
  hash: string | null;
  /** The stored content, only when `outcome` is `"merged"`. */
  content?: string | Uint8Array;
}

/** One file for `writeFiles()`. */
export interface WriteFilesEntry {
  path: string;
  content: string | Uint8Array;
}

/** What `writeFiles()` did. Paths are user paths, sorted. */
export interface WriteFilesResult {
  /** Files that did not exist before. */
  created: string[];
  /** Files that existed and now hold the new content. */
  overwritten: string[];
  /** Missing parent directories created on the way. */
  directories: string[];
}

export interface CollectOrphanBlobsOptions {
  /**
   * Only blobs whose `created_at` is older than this many milliseconds go.
   * `created_at` is when that exact content was first stored in the
   * workspace; writing the same content again does not refresh it. So this
   * protects recently created content, not content that stopped being
   * referenced recently.
   */
  minAgeMs: number;
  /** Candidates deleted per locked batch. Default 1000, at most 10000. */
  batchSize?: number;
  /**
   * How long one batch keeps retrying the exclusive lock while write
   * transactions in the workspace are open, before the call gives up with
   * `complete: false`. Default 5000. Retries back off from 10 ms, doubling
   * to at most 250 ms.
   */
  lockTimeoutMs?: number;
}

export interface CollectOrphanBlobsResult {
  /** Blobs deleted (their chunk rows went with them). */
  blobs: number;
  /** Sum of the deleted blobs' `size_bytes`. */
  bytes: number;
  /**
   * `true`: every candidate was examined. `false`: a batch could not take
   * the lock within `lockTimeoutMs` because write transactions kept it held;
   * `blobs`/`bytes` count what earlier batches removed. Run it again later.
   */
  complete: boolean;
  /** Locked batches that ran (each one DELETE). */
  batches: number;
  /** Unreferenced, old-enough blobs left behind when `complete` is false. */
  pending: number;
}

export interface MergeOptions {
  strategy?: MergeStrategy;
  paths?: string[];
  pathScope?: string;
  dryRun?: boolean;
  /** Settle conflicting files before `strategy` applies. See `MergeResolver`. */
  resolve?: MergeResolver;
  /** Populate `baseContent` / `oursContent` / `theirsContent` on each conflict. */
  includeContent?: boolean;
}

export interface RenameVersionResult {
  label: string;
  displacedLabel?: string;
}

export interface PromoteOptions {
  /** Delete the version the label is taken from (retained or discarded per `historyRetention`). */
  dropPrevious?: boolean;
  /** Freeze the promoted version in the same transaction. See `freeze()`. */
  freeze?: boolean;
  /**
   * Materialize the promoted version (see `materialize()`) instead of
   * leaving it reading through its ancestors. Requires
   * `historyRetention: "retain"`; under `"discard"` promotion already
   * detaches the version.
   */
  materialize?: boolean;
}

export interface PromoteResult {
  label: string;
  displacedLabel?: string;
  droppedPrevious: boolean;
}

export interface WorkspaceUsage {
  workspaceId: string;
  /** Version used for visible/logical counts. */
  version: string;
  /** User path used for visible/logical counts. */
  path: string;
  /** Sum of visible file and symlink sizes in this version. */
  logicalBytes: number;
  /** Deduplicated blob bytes referenced by visible files under `path`. */
  referencedBlobBytes: number;
  /** Deduplicated bytes stored in fs_blobs for the whole workspace. */
  storedBlobBytes: number;
  /** Number of blobs stored for the whole workspace. */
  blobCount: number;
  /** Number of version labels in the active version root. */
  versions: number;
  /** Total fs_entries rows across the active version root, including tombstones. */
  entryRows: number;
  /** Tombstone rows across the active version root. */
  tombstoneRows: number;
  /** Visible non-tombstone nodes in this version, including root. */
  visibleNodes: number;
  visibleFiles: number;
  visibleDirectories: number;
  visibleSymlinks: number;
  /** Deduplicated blob stats across every live version in the version root, under `path`. Present when `includeAcrossVersions` was set. */
  acrossVersions?: {
    referencedBlobBytes: number;
    referencedBlobCount: number;
  };
  limits: {
    maxFiles: number;
    maxFileSize: number;
    maxWorkspaceBytes?: number;
  };
}

export interface WorkspaceUsageOptions {
  /** Scope visible/logical counts to this user path and its descendants. */
  path?: string;
  /** Also compute deduplicated blob bytes/count across every live version in the version root. Returned on `acrossVersions`. */
  includeAcrossVersions?: boolean;
}

export interface MountSpec {
  /** Absolute path (in this instance's path space) to expose. */
  path: string;
  /** When true, the subtree is read-only: writes under it are denied. */
  readonly?: boolean;
}

export interface PgFileSystemOptions {
  db: SqlClient;
  workspaceId?: string;
  /** Select an active version by label. Mutually exclusive with `versionId`. */
  version?: string;
  /**
   * Open one exact version by its immutable id, including retained history whose
   * label has been deleted. Mutually exclusive with `version` and requires
   * `permissions.write` to be false.
   */
  versionId?: number;
  /** Internal: version root path. Defaults to workspace root. */
  versionRoot?: string;
  /** Retain deleted version rows for git-like history, or physically discard them. Default: "discard". */
  historyRetention?: "retain" | "discard";
  permissions?: FsPermissions;
  rootDir?: string;
  /**
   * Gitignore-like patterns whose paths are hidden from this instance. Excluded
   * paths return `ENOENT` on read and write. Compiled once per instance and
   * pushed down as `WHERE NOT (...)` on every read query.
   *
   * Supported syntax (subset of gitignore): `name`, `name/`, `/name`, `*.ext`,
   * `dir/*.tmp`, `**\/foo`. Negation (`!pat`) and dir-only enforcement on
   * trailing slashes are not implemented.
   */
  exclude?: string[];
  /**
   * Restrict this instance to a set of mounted subtrees of the workspace. Only
   * paths inside a mount — plus the ancestor directories that lead down to them
   * — are visible; everything else reads as `ENOENT` (not "permission denied":
   * it simply isn't there). Writes are allowed only inside a non-readonly
   * mount. This is the single-workspace, scoped-per-view primitive: one version
   * graph, many restricted windows onto it.
   *
   * Omit (or pass `[]`) for an unrestricted view. A mount at `/` is treated as
   * no restriction.
   */
  mount?: MountSpec[];
  /** Maximum size of a single file write, in bytes. Default: 10 MiB. */
  maxFileSize?: number;
  /** If set, `readFile` rejects files larger than this many bytes. Default: unlimited. */
  maxReadSize?: number;
  /** Maximum number of entries (files + directories) per workspace, `Infinity` for no limit. Default: 10000. */
  maxFiles?: number;
  /** Maximum deduplicated blob bytes per workspace. Default: unlimited. */
  maxWorkspaceBytes?: number;
  /** Maximum path depth (number of `/`-separated segments). Default: 50. */
  maxDepth?: number;
  /** Maximum levels of symlink indirection before ELOOP. Default: 16. */
  maxSymlinkDepth?: number;
  /** Maximum number of nodes a single `cp -r` may traverse. Default: 10000. */
  maxCpNodes?: number;
  statementTimeoutMs?: number;
  /**
   * `false`: `/bin`, `/usr/bin` and every path under them do not exist for
   * this handle. Reads answer `ENOENT` (`exists` false) without a query,
   * writes there fail with `ENOENT`. just-bash looks every command up in
   * those directories before running it, a round trip each, and runs its
   * built-in command when `/usr/bin` does not exist: this saves 2 to 3 round
   * trips per command. Files already stored there stay in listings and
   * searches of their parents. Default: `true`.
   */
  commandDirs?: boolean;
  /**
   * Milliseconds that a directory listing (`readdir`,
   * `readdirWithFileTypes`, `readdirWithStats`) also answers
   * `exists` / `stat` / `lstat` of its children, and an `exists` / `stat` /
   * `lstat` answer is reused, without a query. A shell lists a directory,
   * then stats what it found (`du`, `ls *.ts`, `cp -r`), and stats the same
   * path twice (`cp`, `mv`): this turns one round trip per entry into none. Any write to the
   * workspace through a `PgFileSystem` in this process (or `dropWorkspace`)
   * drops the cached answers at once; a write from elsewhere (another process, raw SQL) is
   * seen once they expire. Not used inside `transaction()`. `0` (the
   * default) turns it off; at most 1000.
   */
  statCacheMs?: number;
  /**
   * The embedder: receives a batch of texts, returns one vector per text,
   * in order. Every embedding flows through it — the chunk-index pass
   * (`indexChunkEmbeddings()`, batches of 64) and query embeddings for
   * `semanticSearch`/`hybridSearch` (single-item batches). Never called by
   * the write path.
   */
  embed?: (texts: string[]) => Promise<number[][]>;
  embeddingDimensions?: number;
  /**
   * Maintain the chunk-level search index (`fs_blob_chunks`): every text file
   * write also stores its markdown-aware section chunks, keyed by the blob
   * hash — rewriting unchanged content costs one existence probe, never a
   * re-chunk. Pass `true` for the defaults or a `ChunkingOptions` to tune the
   * token budget/estimator. Off by default. For content written before this
   * was enabled, run `backfillChunks()`.
   */
  chunking?: boolean | ChunkingOptions;
  /**
   * Observability hook: receives one `query` event per SQL statement sent to
   * Postgres and one `op` event per public filesystem call when it settles.
   * Queries are attributed to the innermost op that issued them, also when a
   * caller (e.g. a just-bash session) runs ops concurrently. Inherited by
   * forks, `versioned()` children and `transaction()` facades. Off by
   * default; when unset nothing is wrapped. The sink runs synchronously on
   * the query path, so keep it cheap and non-throwing.
   */
  trace?: (event: TraceEvent) => void;
  /**
   * Runs each piece of driver I/O: every query, transaction and
   * `queryWithSettings` call, and every `embed()` call. Default: called
   * directly. Inside a just-bash `Bash`, pass `trustedIo` from
   * `bash-gres/just-bash`: just-bash blocks timers and `process.env` while
   * a script runs, and database drivers use both. Inherited by forks,
   * `versioned()` children and `transaction()` facades. Call `io` in the
   * order the calls arrive (synchronously, as `trustedIo` does): a
   * transaction's first statements are sent without waiting for its
   * settings statement, so reordering them would run one ahead of it.
   */
  runIo?: <T>(io: () => Promise<T>) => Promise<T>;
}

/** The public filesystem call a traced query ran under. */
export interface TraceOpRef {
  /** Unique per traced call within the process. */
  id: number;
  /** Method name, e.g. `readFile`, `readdirWithFileTypes`, `fork`. */
  name: string;
}

/** One SQL statement as it was sent to Postgres. */
export interface TraceQueryEvent {
  type: "query";
  /** Exact text sent, including any injected `set_config` CTE. */
  sql: string;
  /** Number of bound parameters (values are not included). */
  paramCount: number;
  durationMs: number;
  /** Rows returned; 0 when the statement failed. */
  rows: number;
  /** True when the statement ran inside an explicit transaction. */
  transaction: boolean;
  /**
   * Innermost traced op that issued it; null for untraced callers. A
   * statement shared by coalesced calls carries the op that enqueued first.
   */
  op: TraceOpRef | null;
  error?: unknown;
}

/** One public filesystem call, emitted when it settles. */
export interface TraceOpEvent {
  type: "op";
  id: number;
  name: string;
  /** The call's string arguments (paths, labels); other arguments omitted. */
  args: string[];
  durationMs: number;
  /**
   * Statements issued while this op was innermost (nested ops excluded).
   * Concurrent `exists`/`stat`/`lstat`/`readFile` calls share one coalesced
   * statement: it counts toward the op that enqueued first and the others
   * report 0, so sum across ops to count round-trips.
   */
  queries: number;
  /** Summed duration of those statements; can exceed `durationMs` when
   *  the op runs queries concurrently. */
  sqlMs: number;
  /** Enclosing traced op, e.g. the `transaction` a facade call ran in. */
  parentId: number | null;
  error?: unknown;
}

export type TraceEvent = TraceQueryEvent | TraceOpEvent;

/** One stored row of the chunk-level search index, in document order. */
export interface BlobChunk {
  chunkIndex: number;
  /** 1-indexed inclusive line range against the file's content. */
  startLine: number;
  endLine: number;
  /** Breadcrumb of the enclosing headings ("Title > H2 > H3"), if any. */
  headingPath: string | null;
  /** The indexed text: breadcrumb prefix + the section body. */
  content: string;
}

/**
 * One chunk-level search hit: a section of a visible file, addressable as
 * `path:startLine-endLine` and hydratable via `readFileLines()`.
 */
export interface ChunkSearchResult {
  path: string;
  /** 1-indexed inclusive line range against the file's content. */
  startLine: number;
  endLine: number;
  /** Breadcrumb of the enclosing headings ("Title > H2 > H3"), if any. */
  headingPath: string | null;
  /** The indexed text: breadcrumb prefix + the section body. */
  content: string;
  rank: number;
}

/** What `backfillChunks()` did, at the handle's current version. */
export interface BackfillChunksResult {
  /** Visible text blobs that were missing chunks and got chunked. */
  blobs: number;
  /** Chunk rows written for them. */
  chunks: number;
}

/** Options of `convertTextBlobs()`. */
export interface ConvertTextBlobsOptions {
  /** Blobs read per transaction at most (default 1000; also bounded to 16 MiB). */
  batchSize?: number;
}

/** What `convertTextBlobs()` did, across the workspace. */
export interface ConvertTextBlobsResult {
  /** Binary blobs whose bytes are text, now stored as text. */
  blobs: number;
  /** Their total size in bytes. */
  bytes: number;
}

/** What `indexChunkEmbeddings()` did, at the handle's current version.
 *  Counts are distinct chunk contents (by content hash), not chunk rows —
 *  duplicate sections share a vector. */
export interface IndexChunkEmbeddingsResult {
  /** Distinct chunk contents visible at the version. */
  chunks: number;
  /** Contents that already had a cached embedding — not re-embedded. */
  cacheHits: number;
  /** Contents newly embedded (and cached) by this pass. */
  embedded: number;
}

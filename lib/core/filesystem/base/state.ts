import { randomUUID } from "node:crypto";

import type { ChunkingOptions } from "../../chunking.js";
import { compileExcludes, excludeWhereSql, isExcluded } from "../../exclude.js";
import type { CompiledExcludes } from "../../exclude.js";
import {
  compileMounts,
  mountVisible,
  mountWritable,
  mountWhereSql,
} from "../../mounts.js";
import type { CompiledMounts } from "../../mounts.js";
import { normalizePath } from "../../path-encoding.js";
import { readonlySqlClient } from "../../readonly.js";
import { runIoSqlClient, sandboxHintSqlClient } from "../../run-io.js";
import { traceMethods, traceSqlClient } from "../../trace.js";
import {
  guardsWrite,
  isPlanDropped,
  PLAN_DROPPED_MESSAGE,
  planSettings,
  queryWithSettings,
} from "../../tx-settings.js";
import type {
  PgFileSystemOptions,
  SqlClient,
  SqlParam,
  TxPlan,
  TxSettings,
  WorkspaceUsage,
} from "../../types.js";
import { FsError, SqlError } from "../../types.js";
import { wrapSqlClient } from "../../wrap-sql-client.js";
import { blobGuardFrom } from "../internals/blob-guard.js";
import {
  DEFAULT_MAX_CP_NODES,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILE_SIZE,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_SYMLINK_DEPTH,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  DEFAULT_VERSION,
  MAX_INT4,
  FROZEN_VERSION_DETAIL,
} from "../internals/constants.js";
import {
  STAT_CACHE_MAX_MS,
  clockedSqlClient,
} from "../internals/write-clock.js";

export class FsStateBase {
  protected client: SqlClient;
  /**
   * The adapter's client before the read-only wrapper (tracing included).
   * Same as `client` on a writable instance. A read-only instance sends
   * single statements here, with their settings (see `statementClient`),
   * and transactions through `client`, so they still hit a READ ONLY
   * transaction.
   */
  private wireClient: SqlClient;
  /**
   * The value the adapter wants threaded back into its own constructor when the
   * core needs to reconstruct a sibling instance (fork, scope, tx facade). For
   * raw `CorePgFileSystem` consumers this is the same `SqlClient` as `client`;
   * for adapters (drizzle, node-postgres, postgres-js) it is the original
   * un-wrapped user db so the adapter constructor's `createXClient(options.db)`
   * runs exactly once per chain. Storing the wrapped `SqlClient` here would
   * make adapter forks wrap a `SqlClient` again, producing a client that
   * dispatches to a non-existent `db.execute` and crashes on first query.
   */
  protected rawDb: unknown;
  readonly workspaceId: string;
  /**
   * Mutable backing for the public `version` getter. Internal code that needs
   * to change the instance's label after a successful commit (e.g. `renameVersion()`)
   * writes here.
   */
  protected versionLabel: string;
  readonly permissions: { read: boolean; write: boolean };
  /** The limits as configured, for `getUsage()`. */
  protected limits: WorkspaceUsage["limits"];
  protected maxFileSize: number;
  protected maxReadSize: number | undefined;
  protected maxFiles: number;
  protected maxWorkspaceBytes: number | undefined;
  protected maxDepth: number;
  protected maxSymlinkDepth: number;
  protected maxCpNodes: number;
  protected statementTimeoutMs: number;
  /** `PgFileSystemOptions.commandDirs`. */
  protected commandDirs: boolean;
  /** `PgFileSystemOptions.statCacheMs`; 0 when off. */
  protected statCacheMs: number;
  protected embed?: (texts: string[]) => Promise<number[][]>;
  protected embeddingDimensions?: number;
  /** Chunk-level index options; null when the `chunking` option is off. */
  protected chunking: ChunkingOptions | null;
  protected historyRetention: "retain" | "discard";
  protected rootDir: string;
  protected versionRootPath: string;
  protected excludes: CompiledExcludes;
  protected mounts: CompiledMounts;
  protected readonly baseOptions: PgFileSystemOptions;
  protected requestedVersionId: number | null = null;
  protected cachedVersionId: number | null = null;
  protected cachedVersionRootId: number | null = null;
  /**
   * For a `versioned()` handle: its root as the parent handle's user named
   * it, for errors (its own user paths start at that root, `/`).
   */
  protected versionRootUserPath: string | null = null;
  /**
   * Optimistic visible-node count for `validateNodeCount`. Avoids running a
   * `COUNT(*)` over the COW-resolved view of the whole workspace on every
   * write while there's still comfortable headroom under `maxFiles`. May
   * drift upward when entries are removed (we never decrement); the drift
   * is self-correcting because as the cache approaches `maxFiles` we fall
   * back to the real `COUNT` and reset. `null`: not counted yet. Without a
   * node limit it starts at 0 (`uncountedNodes`), so nothing ever counts.
   */
  protected cachedNodeCount: number | null = null;
  /**
   * When non-null, this instance is a transaction-bound facade. All `withWorkspace()`
   * calls on the facade run `fn(txClient)` directly instead of opening a new
   * transaction. The outer `transaction()` call has already wired up RLS
   * (`app.workspace_id`) and `statement_timeout` on this client.
   */
  protected txClient: SqlClient | null = null;
  /**
   * Hooks queued by tx-bound facade methods (e.g. `renameVersion()`) to apply
   * instance-state mutations on the originating instance only after the outer
   * transaction commits. Set on the facade by `transaction()`; never mutated on
   * a top-level instance.
   */
  protected postCommitHooks: (() => void)[] | null = null;
  /**
   * The instance that produced this facade via `createTxFacade()`. Used so that
   * post-commit hooks (such as label updates) can target the surviving outer
   * instance rather than the transient facade.
   */
  protected originInstance: this | null = null;
  /** Lazily-built `statementClient()`. */
  private cachedStatementClient: SqlClient | null = null;
  private cachedLockedWriteClient: {
    versionId: number;
    quota: boolean;
    client: SqlClient;
  } | null = null;

  constructor(options: PgFileSystemOptions) {
    if (options.version !== undefined && options.versionId !== undefined) {
      throw new Error("version and versionId are mutually exclusive");
    }
    if (
      options.versionId !== undefined &&
      (!Number.isSafeInteger(options.versionId) || options.versionId <= 0)
    ) {
      throw new Error("versionId must be a positive safe integer");
    }
    if (
      options.versionId !== undefined &&
      options.permissions?.write !== false
    ) {
      throw new Error("versionId requires permissions.write to be false");
    }
    const perms = {
      read: options.permissions?.read ?? true,
      write: options.permissions?.write ?? true,
    };
    this.permissions = perms;
    this.rawDb = options.db;
    // Trace below the read-only wrapper so its extra statements show up too.
    // runIo (or the sandbox hint) sits under trace, so trace events and the
    // trace sink run in the caller's context.
    this.workspaceId = options.workspaceId ?? randomUUID();
    const io = options.runIo
      ? runIoSqlClient(options.db, options.runIo)
      : sandboxHintSqlClient(options.db);
    // Writable handles report their writes to the stat cache's write clock.
    const clocked = perms.write ? clockedSqlClient(io, this.workspaceId) : io;
    const wire = options.trace
      ? traceSqlClient(clocked, options.trace)
      : clocked;
    this.client = perms.write ? wire : readonlySqlClient(wire);
    this.wireClient = wire;
    if (options.trace) {
      traceMethods(this, options.trace);
    }
    this.versionLabel = options.version ?? DEFAULT_VERSION;
    this.requestedVersionId = options.versionId ?? null;
    if (this.versionLabel.length === 0) {
      throw new Error("version must be a non-empty string");
    }
    this.limits = {
      maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
      maxFileSize: options.maxFileSize ?? DEFAULT_MAX_FILE_SIZE,
      ...(options.maxWorkspaceBytes !== undefined && {
        maxWorkspaceBytes: options.maxWorkspaceBytes,
      }),
    };
    // Statements take these as `int` (node counts) and `bigint` (bytes)
    // parameters, which hold no `Infinity`: a limit past the type's range
    // becomes its maximum, an unlimited optional one is left out.
    this.maxFileSize = Math.min(
      this.limits.maxFileSize,
      Number.MAX_SAFE_INTEGER
    );
    this.maxReadSize =
      options.maxReadSize === Infinity ? undefined : options.maxReadSize;
    this.maxFiles = Math.min(this.limits.maxFiles, MAX_INT4);
    this.cachedNodeCount = this.uncountedNodes();
    this.maxWorkspaceBytes =
      options.maxWorkspaceBytes === Infinity
        ? undefined
        : options.maxWorkspaceBytes;
    this.maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    this.maxSymlinkDepth = Math.min(
      options.maxSymlinkDepth ?? DEFAULT_MAX_SYMLINK_DEPTH,
      MAX_INT4
    );
    this.maxCpNodes = Math.min(
      options.maxCpNodes ?? DEFAULT_MAX_CP_NODES,
      MAX_INT4
    );
    this.statementTimeoutMs =
      options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
    this.commandDirs = options.commandDirs ?? true;
    const statCacheMs = options.statCacheMs ?? 0;
    if (
      !Number.isFinite(statCacheMs) ||
      statCacheMs < 0 ||
      statCacheMs > STAT_CACHE_MAX_MS
    ) {
      throw new RangeError(
        `statCacheMs must be between 0 and ${STAT_CACHE_MAX_MS}`
      );
    }
    this.statCacheMs = statCacheMs;
    const { embed } = options;
    const { runIo } = options;
    this.embed = embed && runIo ? (texts) => runIo(() => embed(texts)) : embed;
    this.embeddingDimensions = options.embeddingDimensions;
    this.chunking = options.chunking === true ? {} : options.chunking || null;
    this.historyRetention = options.historyRetention ?? "discard";
    this.rootDir = normalizePath(options.rootDir ?? "/");
    this.versionRootPath = normalizePath(options.versionRoot ?? "/");
    this.excludes = compileExcludes(
      options.exclude,
      this.rootDir,
      this.workspaceId
    );
    this.mounts = compileMounts(options.mount, this.rootDir, this.workspaceId);
    this.baseOptions = {
      ...options,
      workspaceId: this.workspaceId,
      versionRoot: this.versionRootPath,
      historyRetention: this.historyRetention,
    };
  }

  /** No node limit: writes skip counting the workspace's nodes. */
  protected get nodesUnlimited(): boolean {
    return this.maxFiles >= MAX_INT4;
  }

  /** `cachedNodeCount` before any count: nothing to count without a limit. */
  protected uncountedNodes(): number | null {
    return this.nodesUnlimited ? 0 : null;
  }

  /**
   * The version label this instance is bound to. Backed by a mutable private field
   * so that operations like `renameVersion()` can update the label after commit.
   */
  get version(): string {
    return this.versionLabel;
  }

  /** Absolute workspace path that owns this instance's version graph. */
  get versionRoot(): string {
    return this.versionRootPath;
  }

  // -- Transaction wrapper (sets RLS context + timeout) -----------------------

  /**
   * Open a transaction on `client`, install the per-tx workspace + timeout
   * settings, and run `fn`. Used by both `withWorkspace()` and `transaction()`.
   */
  protected runInWorkspace<T>(
    client: SqlClient,
    fn: (tx: SqlClient) => Promise<T>
  ): Promise<T> {
    // A writable handle's transaction holds the blob guard shared from its
    // first statement to commit (see BLOB_GUARD_LOCK_KEY): taken before the
    // transaction reads anything, so a blob hash it reads stays stored until
    // it commits. Same statement as the settings, so no extra round trip.
    const guard = this.permissions.write;
    return client.transaction(async (tx) => {
      // A handle that has not resolved its version looks it up in the same
      // statement, after the settings (RLS reads them).
      const lookup = this.settingsVersionLookup(3);
      const settings = tx.query<Record<string, unknown>>(
        `SELECT
           set_config('app.workspace_id', $1, true),
           set_config('statement_timeout', $2, true)${
             lookup ? `,\n           ${lookup.columns}` : ""
           }${guard ? `\n         FROM ${blobGuardFrom("$1")}` : ""}`,
        [
          this.workspaceId,
          String(this.statementTimeoutMs),
          ...(lookup?.params ?? []),
        ]
      );
      if (lookup) {
        // fn's statements name the version ids the lookup returns.
        const r = await settings;
        lookup.apply(r.rows[0]);
        return fn(tx);
      }
      return pipelinedAfter(settings, tx, fn);
    });
  }

  /**
   * `withReadOnlyWorkspace` with more transaction-local settings (planner
   * knobs) on every statement `fn` sends. The settings go in a statement
   * of their own, so the read is free to run in parallel workers, which
   * inherit them. `plan` goes with them (`readClientWith`). In a
   * transaction facade, `fn` runs in the open transaction as is.
   */
  protected async withParallelRead<T>(
    fn: (tx: SqlClient) => Promise<T>,
    settings: TxSettings,
    plan?: TxPlan
  ): Promise<T> {
    try {
      if (this.txClient) {
        return await fn(this.txClient);
      }
      // Each statement carries the extra settings with the workspace ones:
      // one round trip, and the statement is free to run in parallel.
      return await fn(this.resolvingClient(settings, plan));
    } catch (error) {
      if (error instanceof SqlError && error.code === "25006") {
        throw readOnlyError(error);
      }
      throw error;
    }
  }

  /**
   * Run `fn` inside a workspace-scoped transaction. If this instance is a
   * transaction-bound facade (i.e. `txClient` is set), reuse the open
   * transaction directly. Maps PostgreSQL "read-only transaction" violations
   * (SQLSTATE 25006) into the public `EPERM` `FsError`.
   */
  protected async withWorkspace<T>(
    fn: (tx: SqlClient) => Promise<T>
  ): Promise<T> {
    try {
      if (this.txClient) {
        return await fn(this.txClient);
      }
      return await this.runInWorkspace(this.client, fn);
    } catch (error) {
      if (error instanceof SqlError && error.code === "25006") {
        throw readOnlyError(error);
      }
      throw error;
    }
  }

  /**
   * Read-only variant of `withWorkspace`. When not inside an outer transaction,
   * runs `fn` against a wrapper client that injects `set_config` for RLS and
   * statement timeout as a CTE on every query — saving the BEGIN/SET/COMMIT
   * round-trips that a normal `withWorkspace` would incur. Each query inside
   * `fn` runs in its own implicit transaction; callers must not depend on
   * cross-query snapshot atomicity (real filesystem reads aren't atomic across
   * calls either).
   */
  protected async withReadOnlyWorkspace<T>(
    fn: (tx: SqlClient) => Promise<T>
  ): Promise<T> {
    try {
      if (this.txClient) {
        return await fn(this.txClient);
      }
      return await fn(this.resolvingClient([]));
    } catch (error) {
      if (error instanceof SqlError && error.code === "25006") {
        throw readOnlyError(error);
      }
      throw error;
    }
  }

  /**
   * The client for a statement that runs alone, outside a transaction:
   * each statement is a transaction of its own with the workspace and
   * timeout settings sent ahead of it (`readClientWith`). Single-statement
   * reads and the one-statement write fast paths use it.
   */
  protected statementClient(): SqlClient {
    this.cachedStatementClient ??= this.readClientWith([]);
    return this.cachedStatementClient;
  }

  /**
   * The client for a one-statement write to `versionId` (the `tryFused*`
   * mutations): its statements see current rows, because the version row is
   * locked FOR NO KEY UPDATE before their snapshot and every write to the
   * version bumps that row. Outside a transaction facade, a `statementClient`
   * whose settings statement also takes the blob guard shared
   * (`TxPlan.blobGuard`) and is followed by the row lock
   * (`TxPlan.version`), all sent with the statement. In a facade (whose
   * first statement took the blob guard), the lock as a statement of its own
   * in the open transaction, then the statement. Writable handles only.
   * `quota` also takes the workspace byte quota lock (`TxPlan.quota`)
   * ahead of the row lock, as `lockWorkspaceQuota` does; not in a facade.
   */
  protected lockedWriteClient(versionId: number, quota = false): SqlClient {
    const tx = this.txClient;
    if (tx && quota) {
      throw new Error("lockedWriteClient: quota lock in a transaction facade");
    }
    if (tx) {
      const ws = this.workspaceId;
      return {
        query: async (text, params = []) => {
          await tx.query(
            `SELECT 1 FROM fs_versions
             WHERE workspace_id = $1 AND id = $2
             FOR NO KEY UPDATE`,
            [ws, versionId]
          );
          return tx.query(text, params);
        },
        transaction: tx.transaction.bind(tx),
      };
    }
    const cached = this.cachedLockedWriteClient;
    if (cached?.versionId === versionId && cached.quota === quota) {
      return cached.client;
    }
    const client = this.readClientWith([], {
      blobGuard: "shared",
      quota,
      version: { kind: "lock", versionId },
    });
    this.cachedLockedWriteClient = { versionId, quota, client };
    return client;
  }

  /**
   * Columns a transaction's settings statement adds to look the handle's
   * version up (parameters from `$firstParam`), and what to do with its
   * row; null when there is nothing to look up (see `FsVersionBase`).
   */
  protected settingsVersionLookup(_firstParam: number): {
    columns: string;
    params: SqlParam[];
    apply: (row: Record<string, unknown> | undefined) => void;
  } | null {
    return null;
  }

  /**
   * The client for statements that run alone with `extra` settings
   * (`statementClient`, `readClientWith`), made able to resolve the version
   * inside its statements while the handle has not cached it (see
   * `FsVersionBase`). The base class has nothing to resolve.
   */
  protected resolvingClient(extra: TxSettings, plan?: TxPlan): SqlClient {
    return extra.length === 0 && plan === undefined
      ? this.statementClient()
      : this.readClientWith(extra, plan);
  }

  /**
   * A client whose every statement is a transaction of its own: a settings
   * statement (workspace, timeout, `extra`, and what `plan` asks for), then
   * the statement, sent together (`queryWithSettings`). A read-only handle
   * adds `transaction_read_only`, which is what `readonlySqlClient` sets.
   * A plan that takes locks also sets PLAN_SETTING, which its statements
   * test (`PLAN_APPLIED_SQL`): a wrapper that drops the plan makes them
   * fail, with PLAN_DROPPED_MESSAGE, before they write anything.
   */
  protected readClientWith(extra: TxSettings, plan?: TxPlan): SqlClient {
    const guarded = this.client;
    const wire = this.wireClient;
    const settings: TxSettings = [
      ["app.workspace_id", this.workspaceId],
      ["statement_timeout", String(this.statementTimeoutMs)],
      ...(this.permissions.write
        ? []
        : ([["transaction_read_only", "on"]] as const)),
      ...extra,
      ...planSettings(plan),
    ];
    if (!guardsWrite(plan)) {
      return {
        query: (text, params = []) =>
          queryWithSettings(wire, settings, text, params, plan),
        transaction: guarded.transaction.bind(guarded),
      };
    }
    return {
      async query<T>(text: string, params: SqlParam[] = []) {
        try {
          return await queryWithSettings<T>(wire, settings, text, params, plan);
        } catch (error) {
          throw isPlanDropped(error)
            ? new Error(PLAN_DROPPED_MESSAGE, { cause: error })
            : error;
        }
      },
      transaction: guarded.transaction.bind(guarded),
    };
  }

  /**
   * Run `fn` inside a single database transaction. `fn` receives a
   * transaction-bound facade for the same workspace, version, permissions,
   * limits, and rootDir. Multiple operations on the facade share the same
   * transaction: if `fn` throws or rejects, every write rolls back; if `fn`
   * returns, the transaction commits and the return value is the
   * `transaction()` result.
   *
   * Re-entrant: calling `transaction()` on a facade that is already inside an
   * outer transaction reuses that outer transaction (no nested savepoints).
   *
   * Read-only instances still produce a read-only transaction; writes inside
   * `fn` raise `FsError(EPERM)`.
   *
   * The facade should not be retained after `fn` resolves — its underlying
   * SQL transaction has closed and further calls will fail.
   */
  async transaction<T>(fn: (tx: this) => Promise<T>): Promise<T> {
    if (this.txClient) {
      return fn(this);
    }
    const hooks: (() => void)[] = [];
    try {
      const value = await this.runInWorkspace(this.client, async (sqlTx) => {
        const facade = this.createTxFacade(sqlTx, hooks);
        return fn(facade);
      });
      // Outer tx committed — apply queued post-commit state mutations on this
      // instance. If the tx threw, we skip these and the instance's state is
      // unchanged.
      for (const hook of hooks) {
        hook();
      }
      return value;
    } catch (error) {
      if (error instanceof SqlError && error.code === "25006") {
        throw readOnlyError(error);
      }
      throw error;
    }
  }

  /**
   * Build a transaction-bound facade that shares this instance's configuration
   * and runs every operation against the supplied SQL transaction client.
   */
  protected createTxFacade(
    sqlTx: SqlClient,
    postCommitHooks: (() => void)[]
  ): this {
    const Ctor = this.constructor as new (opts: PgFileSystemOptions) => this;
    const facade = new Ctor({
      ...this.baseOptions,
      // `rawDb` is opaque to the core — it's whatever the adapter stored as the
      // input it wants to receive again. The cast satisfies the static
      // signature; the runtime type matches the adapter's constructor input.
      db: this.rawDb as SqlClient,
      // Use the live label, not the construction-time one, so a facade created
      // after a successful renameVersion() still points at the right version.
      version: this.requestedVersionId === null ? this.versionLabel : undefined,
      versionId: this.requestedVersionId ?? undefined,
    });
    facade.txClient = sqlTx;
    facade.cachedVersionId = this.cachedVersionId;
    facade.cachedVersionRootId = this.cachedVersionRootId;
    facade.versionRootUserPath = this.versionRootUserPath;
    facade.postCommitHooks = postCommitHooks;
    facade.originInstance = this;
    return facade;
  }

  // -- Path translation & access guards ---------------------------------------

  protected toInternalPath(userPath: string): string {
    const p = normalizePath(userPath);
    if (this.rootDir === "/") {
      return p;
    }
    return p === "/" ? this.rootDir : normalizePath(this.rootDir + p);
  }

  protected toUserPath(internalPath: string): string {
    if (this.rootDir === "/") {
      return internalPath;
    }
    if (internalPath === this.rootDir) {
      return "/";
    }
    return internalPath.slice(this.rootDir.length);
  }

  protected guardRead(userPath: string): string {
    const p = normalizePath(userPath);
    this.guardCommandDirs(p, userPath);
    return this.toInternalPath(p);
  }

  protected guardWrite(userPath: string): string {
    const p = normalizePath(userPath);
    this.guardCommandDirs(p, userPath);
    const internal = this.toInternalPath(p);
    if (!this.mounts.empty) {
      // Out-of-scope writes look like the path doesn't exist; in-scope but
      // read-only (a readonly mount, or an ancestor passthrough dir) is a
      // permission error.
      if (!mountVisible(this.mounts, internal)) {
        throw new FsError("ENOENT", "no such file or directory", userPath);
      }
      if (!mountWritable(this.mounts, internal)) {
        throw new FsError("EACCES", "permission denied", userPath);
      }
    }
    return internal;
  }

  /**
   * True when `commandDirs: false` makes the normalized user path `p`
   * (`/bin`, `/usr/bin` or below) not exist.
   */
  protected isCommandDirPath(p: string): boolean {
    return (
      !this.commandDirs &&
      (p === "/bin" ||
        p === "/usr/bin" ||
        p.startsWith("/bin/") ||
        p.startsWith("/usr/bin/"))
    );
  }

  private guardCommandDirs(p: string, userPath: string): void {
    if (this.isCommandDirPath(p)) {
      throw new FsError("ENOENT", "no such file or directory", userPath);
    }
  }

  /**
   * Build the SQL fragment that filters out excluded paths from a result set.
   * Returns `{ sql: "TRUE", params: [] }` when no patterns are configured.
   *
   * `pathExpr` names the ltree path column in the surrounding query
   * (e.g. `e.path`, `path`, `src.path`). `nextParamIdx` is the next free `$N`.
   */
  protected buildExcludeClause(
    pathExpr: string,
    nextParamIdx: number
  ): { sql: string; params: SqlParam[] } {
    return excludeWhereSql(this.excludes, pathExpr, nextParamIdx);
  }

  /**
   * Build the SQL fragment that restricts a result set to mounted subtrees and
   * the ancestor paths leading to them. `{ sql: "TRUE", params: [] }` when this
   * instance has no mounts. Threaded into every directory-listing, walk, glob,
   * and search query alongside `buildExcludeClause`.
   */
  protected buildMountClause(
    pathExpr: string,
    nextParamIdx: number
  ): { sql: string; params: SqlParam[] } {
    return mountWhereSql(this.mounts, pathExpr, nextParamIdx);
  }

  /**
   * Throw `ENOENT` if `internalPath` matches an exclude pattern. Used by every
   * public write method so that excluded paths are invisible to writers, not
   * merely shadowed at read time.
   */
  protected guardExcludedWrite(
    internalPath: string,
    op: string,
    userPath: string
  ): void {
    if (this.excludes.empty) {
      return;
    }
    if (isExcluded(this.excludes, internalPath)) {
      throw new FsError("ENOENT", `no such file or directory, ${op}`, userPath);
    }
  }

  protected guardRootBoundary(internalPath: string): void {
    if (!this.mounts.empty) {
      // With mounts, the boundary is the union of visible subtrees rather than
      // a single contiguous rootDir.
      if (!mountVisible(this.mounts, internalPath)) {
        throw new FsError(
          "EACCES",
          "symlink target outside mount boundary",
          this.toUserPath(internalPath)
        );
      }
      return;
    }
    if (this.rootDir === "/") {
      return;
    }
    if (
      internalPath !== this.rootDir &&
      !internalPath.startsWith(`${this.rootDir}/`)
    ) {
      throw new FsError(
        "EACCES",
        "symlink target outside root boundary",
        this.toUserPath(internalPath)
      );
    }
  }
}

/**
 * EPERM for a refused write: a read-only transaction, or a frozen version
 * (the `fs_versions_frozen_guard` trigger raises the same SQLSTATE and
 * marks its DETAIL).
 */
export function readOnlyError(e: SqlError): FsError {
  return e.detail === FROZEN_VERSION_DETAIL
    ? frozenVersionError()
    : new FsError("EPERM", "read-only file system", "/");
}

/** The EPERM every write to a frozen version gets. */
export function frozenVersionError(): FsError {
  return new FsError("EPERM", "version is frozen", "/");
}

/**
 * Run `fn` on `tx` while `settings` (already sent on it) is in flight: fn's
 * first statements go out behind it without waiting for its reply, which a
 * driver that pipelines on a transaction's connection (postgres.js, pg with
 * `pipeline`, Bun SQL) sends in the same round trip. The server runs them in
 * order, after the settings. Until the settings statement settles, each
 * statement's result waits for it, and its error comes first: a failed
 * settings statement aborts the transaction, so the statements behind it
 * fail with 25P02, which would hide the cause. A savepoint, or fn ending
 * before any statement, waits for it too.
 */
async function pipelinedAfter<T>(
  settings: Promise<unknown>,
  tx: SqlClient,
  fn: (tx: SqlClient) => Promise<T>
): Promise<T> {
  let pending = true;
  // Once it failed, later statements are not sent: they would only fail
  // with 25P02 and hide the cause.
  let failed: { error: unknown } | null = null;
  const settled = (async () => {
    try {
      await settings;
    } catch (error) {
      failed = { error };
      throw error;
    } finally {
      pending = false;
    }
  })();
  // Its error is handled where it is awaited (each statement, a savepoint,
  // fn's end); this keeps it from counting as unhandled meanwhile.
  settled.catch(ignoreHere);
  const result = await fn(
    wrapSqlClient(tx, {
      statement: async (send) => {
        if (failed) {
          throw failed.error;
        }
        if (!pending) {
          return send();
        }
        const sent = send();
        const [s, q] = await Promise.allSettled([settled, sent]);
        if (s.status === "rejected") {
          throw s.reason;
        }
        if (q.status === "rejected") {
          throw q.reason;
        }
        return q.value;
      },
      transaction: async (run) => {
        await settled;
        return run();
      },
      inTransaction: null,
    })
  );
  // fn resolved: the settings statement's failure, if any, is the error.
  // (fn rejecting for a reason of its own keeps that reason.)
  await settled;
  return result;
}

/** A rejection observed elsewhere. */
function ignoreHere(): undefined {
  return undefined;
}

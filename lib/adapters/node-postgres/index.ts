import { dropWorkspace as coreDropWorkspace } from "../../core/drop-workspace.js";
import { PgFileSystem as CorePgFileSystem } from "../../core/filesystem.js";
import { setup as coreSetup } from "../../core/setup.js";
import {
  firstRow,
  awaitsCommit,
  settingsLiteralSql,
  settingsStatements,
} from "../../core/tx-settings.js";
import type {
  SqlClient,
  QueryResult,
  SqlParam,
  SetupOptions,
  PgFileSystemOptions,
  DropWorkspaceOptions,
  DropWorkspaceResult,
  TxPlan,
  TxSettings,
} from "../../core/types.js";
import { SqlError } from "../../core/types.js";

export {
  FsQuotaError,
  FsWriteConflictError,
  FsBaseUnavailableError,
} from "../../core/types.js";
export type {
  DropWorkspaceOptions,
  DropWorkspaceResult,
  VersionDiffCountOptions,
  VersionDiffOptions,
  VersionDiffStreamOptions,
  WorkspaceUsage,
  WorkspaceUsageOptions,
} from "../../core/types.js";

/**
 * Structural interface matching `pg.PoolClient`.
 * Keeps `pg` as a peer dep: no direct import required.
 */
export interface NodePgPoolClient {
  query(
    text: string,
    values?: unknown[]
  ): Promise<{
    rows: Record<string, unknown>[];
    rowCount: number | null;
  }>;
  release(err?: Error | boolean): void;
  /** pg >= 8.23: true when the client pipelines queued queries. */
  pipeline?: boolean;
}

/**
 * Structural interface matching `pg.Pool`.
 */
export interface NodePgPool {
  query(
    text: string,
    values?: unknown[]
  ): Promise<{
    rows: Record<string, unknown>[];
    rowCount: number | null;
  }>;
  connect(): Promise<NodePgPoolClient>;
}

// -- Internal helpers ---------------------------------------------------------

let nextSavepointId = 0;

/**
 * Wrap a PoolClient (already inside a transaction) into a SqlClient.
 * Nested `transaction()` calls use SAVEPOINTs.
 */
function wrapPoolClient(poolClient: NodePgPoolClient): SqlClient {
  return {
    async query<T = Record<string, unknown>>(
      text: string,
      params: SqlParam[] = []
    ): Promise<QueryResult<T>> {
      try {
        const result = await poolClient.query(text, params as unknown[]);
        return {
          rows: result.rows as T[],
          rowCount: result.rowCount,
        };
      } catch (error: unknown) {
        throw wrapError(error);
      }
    },

    async transaction<U>(fn: (client: SqlClient) => Promise<U>): Promise<U> {
      const sp = `sp_${++nextSavepointId}`;
      await poolClient.query(`SAVEPOINT ${sp}`);
      try {
        const result = await fn(wrapPoolClient(poolClient));
        await poolClient.query(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (error: unknown) {
        try {
          await poolClient.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        } catch {
          // ignore rollback errors
        }
        throw error;
      }
    },
  };
}

/**
 * Creates a SqlClient backed by a node-postgres Pool.
 *
 * @example
 * ```ts
 * import pg from "pg";
 * import { createNodePgClient } from "bash-gres/node-postgres";
 *
 * const pool = new pg.Pool({ connectionString: "postgres://localhost:5432/mydb" });
 * const client = createNodePgClient(pool);
 * ```
 */
export function createNodePgClient(pool: NodePgPool): SqlClient {
  // Only a real pool gets the pipelined path: a single `pg.Client` (maybe
  // inside the caller's transaction) has no `totalCount`, and its reads take
  // the core fallback, a savepoint in whatever transaction it is in.
  const isPool =
    typeof (pool as { totalCount?: unknown }).totalCount === "number";
  return {
    async query<T = Record<string, unknown>>(
      text: string,
      params: SqlParam[] = []
    ): Promise<QueryResult<T>> {
      try {
        const result = await pool.query(text, params as unknown[]);
        return {
          rows: result.rows as T[],
          rowCount: result.rowCount,
        };
      } catch (error: unknown) {
        throw wrapError(error);
      }
    },

    async transaction<U>(fn: (client: SqlClient) => Promise<U>): Promise<U> {
      const poolClient = await pool.connect();
      try {
        await poolClient.query("BEGIN");
        const result = await fn(wrapPoolClient(poolClient));
        await poolClient.query("COMMIT");
        return result;
      } catch (error: unknown) {
        try {
          await poolClient.query("ROLLBACK");
        } catch {
          // ignore rollback errors
        }
        throw error;
      } finally {
        poolClient.release();
      }
    },

    ...(isPool
      ? {
          async queryWithSettings<T = Record<string, unknown>>(
            settings: TxSettings,
            text: string,
            params: SqlParam[] = [],
            plan?: TxPlan
          ): Promise<QueryResult<T>> {
            try {
              const result = await nodePgQueryWithSettings(
                pool,
                settings,
                plan,
                text,
                params
              );
              return {
                rows: result.rows as T[],
                rowCount: result.rowCount,
                settingsRow: result.settingsRow,
              };
            } catch (error: unknown) {
              throw wrapError(error);
            }
          },
        }
      : {}),
  };
}

interface PgResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

/**
 * [settings][query] as one transaction on a pooled client.
 * Pipelining client (pg >= 8.23, `pipeline: true`): BEGIN, settings (and
 * the version statement, `TxPlan.version`), query and COMMIT leave in one
 * write; the version statement's row comes back as `settingsRow`.
 * Otherwise: `BEGIN; settings[; version]` as one simple-protocol message,
 * the query, then COMMIT behind the result. A write (`awaitsCommit(plan)`)
 * resolves after its COMMIT, so a read on another connection sees it and a
 * failed COMMIT is reported; with the pipeline its reply comes in the same
 * round trip.
 */
/** Settings of a one-statement write (`awaitsCommit`). */
function isWrite(plan: TxPlan | undefined): boolean {
  return awaitsCommit(plan);
}

export async function nodePgQueryWithSettings(
  pool: NodePgPool,
  settings: TxSettings,
  plan: TxPlan | undefined,
  text: string,
  params: SqlParam[]
): Promise<PgResult & { settingsRow: Record<string, unknown> | null }> {
  const c = await pool.connect();
  const release = (): void => c.release();
  const drop = (e: Error): void => c.release(e);
  if (c.pipeline === true) {
    const head = [
      c.query("BEGIN"),
      ...settingsStatements(settings, plan).map((s) =>
        c.query(s.text, s.params)
      ),
    ];
    const query = c.query(text, params as unknown[]);
    const commit = c.query("COMMIT");
    void commit.then(release, drop);
    const settled = await Promise.allSettled([...head, query]);
    for (const one of settled) {
      if (one.status === "rejected") {
        throw one.reason;
      }
    }
    if (isWrite(plan)) {
      await commit;
    }
    const [lastHead, result] = (
      settled.slice(-2) as PromiseFulfilledResult<PgResult>[]
    ).map((one) => one.value);
    return { ...result!, settingsRow: firstRow(lastHead!.rows) };
  }
  let result: PgResult;
  let settingsRow: Record<string, unknown> | null;
  try {
    // A multi-statement message: one result per statement.
    const started: unknown = await c.query(
      `BEGIN; ${settingsLiteralSql(settings, plan)}`
    );
    const last: unknown = Array.isArray(started) ? started.at(-1) : started;
    settingsRow = firstRow((last as PgResult | undefined)?.rows);
    result = await c.query(text, params as unknown[]);
  } catch (error: unknown) {
    void c.query("ROLLBACK").then(release, drop);
    throw error;
  }
  const commit = c.query("COMMIT");
  void commit.then(release, drop);
  if (isWrite(plan)) {
    await commit;
  }
  return { ...result, settingsRow };
}

// -- setup (node-postgres-native) ---------------------------------------------

/**
 * node-postgres-native setup: accepts a `pg.Pool` instance directly.
 *
 * @example
 * ```ts
 * import pg from "pg";
 * import { setup } from "bash-gres/node-postgres";
 *
 * const pool = new pg.Pool({ connectionString: "postgres://localhost:5432/mydb" });
 * await setup(pool);
 * ```
 */
export function setup(pool: NodePgPool, options?: SetupOptions): Promise<void> {
  return coreSetup(createNodePgClient(pool), options);
}

/**
 * node-postgres-native `dropWorkspace`: delete everything stored for
 * `workspaceId`, in its own transaction on a client from `pool`.
 */
export function dropWorkspace(
  pool: NodePgPool,
  workspaceId: string,
  options?: DropWorkspaceOptions
): Promise<DropWorkspaceResult> {
  return coreDropWorkspace(createNodePgClient(pool), workspaceId, options);
}

// -- PgFileSystem (node-postgres-native) --------------------------------------

export type NodePgFileSystemOptions = Omit<PgFileSystemOptions, "db"> & {
  db: NodePgPool;
};

/**
 * PgFileSystem that accepts a `pg.Pool` instance directly.
 *
 * @example
 * ```ts
 * import pg from "pg";
 * import { PgFileSystem } from "bash-gres/node-postgres";
 *
 * const pool = new pg.Pool({ connectionString: "postgres://localhost:5432/mydb" });
 * const fs = new PgFileSystem({ db: pool, workspaceId: "ws-1" });
 * ```
 */
export class PgFileSystem extends CorePgFileSystem {
  constructor(options: NodePgFileSystemOptions) {
    super({ ...options, db: createNodePgClient(options.db) });
    // See drizzle adapter: keep the un-wrapped raw db here so child instances
    // produced by fork() / scope helpers re-wrap from the original source.
    this.rawDb = options.db;
  }
}

// -- Error handling -----------------------------------------------------------

interface PgErrorShape extends Error {
  code: string;
  detail?: string;
  constraint?: string;
}

function isPgError(e: unknown): e is PgErrorShape {
  return e instanceof Error && "code" in e && typeof e.code === "string";
}

function wrapError(e: unknown): Error {
  if (isPgError(e)) {
    return new SqlError(e.message, e.code, e.detail, e.constraint, e);
  }
  if (e instanceof Error) {
    return e;
  }
  return new Error(String(e));
}

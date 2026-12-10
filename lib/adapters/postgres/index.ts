import type postgres from "postgres";

import { dropWorkspace as coreDropWorkspace } from "../../core/drop-workspace.js";
import { PgFileSystem as CorePgFileSystem } from "../../core/filesystem.js";
import { arraysAsLiterals } from "../../core/pg-array.js";
import { setup as coreSetup } from "../../core/setup.js";
import {
  firstRow,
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

export interface PostgresClientOptions {
  /**
   * Send queries as named prepared statements. Off by default.
   *
   * postgres.js runs an unprepared parameterized query as two round-trips (a
   * Describe to learn the parameter types, then the execute); a prepared one
   * is described once per connection and then takes one round-trip. Against
   * a remote database this roughly halves the latency of every filesystem
   * call, and repeated statements also skip planning.
   *
   * Leave it off behind a transaction-mode pooler that doesn't support
   * prepared statements (PgBouncer before 1.21, or without
   * `max_prepared_statements`). A connection created with
   * `postgres(url, { prepare: false })` stays unprepared either way.
   *
   * Statements binding more than 32 parameters always run unprepared: those
   * are batch inserts whose text varies with the batch size, and postgres.js
   * keeps every prepared statement for the connection's lifetime.
   */
  prepare?: boolean;
}

/** Above this, statement text is data-shaped (a VALUES batch); see `prepare`. */
const MAX_PREPARED_PARAMS = 32;

type QueryOptions = (params: SqlParam[]) => { prepare: boolean };

function queryOptionsFor(options?: PostgresClientOptions): QueryOptions {
  const prepared = { prepare: true };
  const unprepared = { prepare: false };
  if (!options?.prepare) {
    return () => unprepared;
  }
  return (params) =>
    params.length <= MAX_PREPARED_PARAMS ? prepared : unprepared;
}

/**
 * Wrap a postgres.js TransactionSql into a SqlClient.
 * Nested calls use SAVEPOINTs via `tx.savepoint()`.
 */
function wrapTransactionSql<TTypes extends Record<string, unknown>>(
  tx: postgres.TransactionSql<TTypes>,
  queryOptions: QueryOptions
): SqlClient {
  return {
    async query<T = Record<string, unknown>>(
      text: string,
      params: SqlParam[] = []
    ): Promise<QueryResult<T>> {
      try {
        const result = await tx.unsafe<Record<string, unknown>[]>(
          text,
          arraysAsLiterals(params) as postgres.SerializableParameter[],
          queryOptions(params)
        );
        return {
          rows: [...result] as T[],
          rowCount: result.count,
        };
      } catch (error: unknown) {
        throw wrapError(error);
      }
    },

    async transaction<U>(fn: (client: SqlClient) => Promise<U>): Promise<U> {
      // postgres.js savepoint returns UnwrapPromiseArray<T>.
      // When T is non-array (our case), UnwrapPromiseArray<T> === T.
      // TypeScript cannot prove this statically, so we assert the result type.
      const result: unknown = await tx.savepoint((sp) =>
        fn(wrapTransactionSql(sp, queryOptions))
      );
      return result as U;
    },
  };
}

/**
 * Creates a SqlClient backed by a postgres.js connection.
 *
 * @example
 * ```ts
 * import postgres from "postgres";
 * import { createPostgresClient } from "bash-gres/postgres";
 *
 * const sql = postgres("postgres://localhost:5432/mydb");
 * const client = createPostgresClient(sql);
 * // or, when no transaction-mode pooler sits in between:
 * const fast = createPostgresClient(sql, { prepare: true });
 * ```
 */
export function createPostgresClient<
  TTypes extends Record<string, unknown> = Record<string, unknown>,
>(sql: postgres.Sql<TTypes>, options?: PostgresClientOptions): SqlClient {
  const queryOptions = queryOptionsFor(options);
  // A transaction-bound `sql` (from `sql.begin`, or reserved) has no
  // `reserve`/`begin` of its own: its reads take the core fallback, a
  // savepoint inside the caller's transaction. Sending BEGIN/COMMIT there
  // would end the caller's transaction.
  const top = isTopLevelSql(sql);
  const ready = top ? warmPostgresJs(sql) : Promise.resolve();
  return {
    async query<T = Record<string, unknown>>(
      text: string,
      params: SqlParam[] = []
    ): Promise<QueryResult<T>> {
      try {
        const result = await sql.unsafe<Record<string, unknown>[]>(
          text,
          arraysAsLiterals(params) as postgres.SerializableParameter[],
          queryOptions(params)
        );
        return {
          rows: [...result] as T[],
          rowCount: result.count,
        };
      } catch (error: unknown) {
        throw wrapError(error);
      }
    },

    async transaction<U>(fn: (client: SqlClient) => Promise<U>): Promise<U> {
      await ready;
      // See comment in wrapTransactionSql.transaction for UnwrapPromiseArray justification.
      const result: unknown = await sql.begin((tx) =>
        fn(wrapTransactionSql(tx, queryOptions))
      );
      return result as U;
    },

    ...(top
      ? {
          async queryWithSettings<T = Record<string, unknown>>(
            settings: TxSettings,
            text: string,
            params: SqlParam[] = [],
            plan?: TxPlan
          ): Promise<QueryResult<T>> {
            try {
              const { result, settingsRow } = await postgresJsQueryWithSettings(
                sql as unknown as PostgresJsLike,
                settings,
                plan,
                text,
                params,
                queryOptions(params).prepare
              );
              return {
                rows: [...result] as T[],
                rowCount: result.count,
                settingsRow,
              };
            } catch (error: unknown) {
              throw wrapError(error);
            }
          },
        }
      : {}),
  };
}

/**
 * Builds postgres.js's transaction statements once per process, before any
 * just-bash script runs. postgres.js writes `Error.stackTraceLimit` the first
 * time it builds each tagged statement it sends itself (`commit`,
 * `rollback`, `savepoint`, `rollback to`), then caches it; while a script
 * runs, just-bash makes that property read-only for the whole process, so
 * the write throws (on Bun) and the connection hangs. One transaction with a
 * savepoint rolled back, then one rolled back, builds all four. Best effort:
 * a failure (database unreachable) leaves the next client to try again.
 */
let warmUp: Promise<void> | null = null;
const WARM_UP_ROLLBACK = new Error("bash-gres warm-up rollback");

export function warmPostgresJs(raw: unknown): Promise<void> {
  if (warmUp) {
    return warmUp;
  }
  const sql = raw as {
    begin(
      fn: (tx: {
        savepoint(fn: () => Promise<never>): Promise<unknown>;
      }) => Promise<unknown>
    ): Promise<unknown>;
  };
  const rolledBack = (e: unknown): void => {
    if (e !== WARM_UP_ROLLBACK) {
      throw e;
    }
  };
  const run = async (): Promise<void> => {
    try {
      await sql.begin((tx) =>
        tx
          .savepoint(async () => {
            throw WARM_UP_ROLLBACK;
          })
          .catch(rolledBack)
      );
      await sql
        .begin(async () => {
          throw WARM_UP_ROLLBACK;
        })
        .catch(rolledBack);
    } catch {
      warmUp = null;
    }
  };
  warmUp = run();
  return warmUp;
}

/** A pool-level postgres.js `sql`: not a transaction or reserved connection. */
export function isTopLevelSql(raw: unknown): boolean {
  if (typeof raw !== "function") {
    return false;
  }
  const sql = raw as unknown as Record<string, unknown>;
  return (
    typeof sql["unsafe"] === "function" &&
    typeof sql["reserve"] === "function" &&
    typeof sql["begin"] === "function" &&
    typeof sql["release"] !== "function"
  );
}

// -- queryWithSettings ---------------------------------------------------------

interface Pending extends PromiseLike<
  Record<string, unknown>[] & { count: number }
> {
  execute(): Promise<Record<string, unknown>[] & { count: number }>;
}
export interface PostgresJsLike {
  unsafe(
    text: string,
    params?: unknown[],
    options?: { prepare?: boolean }
  ): Pending;
  reserve(): Promise<PostgresJsLike & { release(): void }>;
  batch?(
    queries: Pending[]
  ): Promise<(Record<string, unknown>[] & { count: number })[]>;
}

/**
 * [settings][query] as one transaction on postgres.js.
 * 4.x: `sql.batch`, one Sync, no reserved connection.
 * 3.x: a reserved connection with BEGIN .. COMMIT written back to back.
 * Queries are lazy: `.execute()` in order is what fixes the wire order.
 */
export async function postgresJsQueryWithSettings(
  sql: PostgresJsLike,
  settings: TxSettings,
  plan: TxPlan | undefined,
  text: string,
  params: SqlParam[],
  prepare: boolean
): Promise<{
  result: Record<string, unknown>[] & { count: number };
  settingsRow: Record<string, unknown> | null;
}> {
  const head = settingsStatements(settings, plan);
  if (typeof sql.batch === "function") {
    const rs = await sql.batch([
      ...head.map((s) => sql.unsafe(s.text, s.params, { prepare })),
      sql.unsafe(text, arraysAsLiterals(params), { prepare }),
    ]);
    return { result: rs.at(-1)!, settingsRow: firstRow(rs.at(-2)) };
  }
  const r = await sql.reserve();
  // Unprepared, a parameterized statement costs a Describe round trip and
  // holds the pipeline: send the settings (and the version-row lock) in
  // BEGIN's simple-protocol message.
  const started = prepare
    ? [
        r.unsafe("BEGIN").execute(),
        ...head.map((s) => r.unsafe(s.text, s.params, { prepare }).execute()),
      ]
    : [r.unsafe(`BEGIN; ${settingsLiteralSql(settings, plan)}`).execute()];
  const query = r.unsafe(text, arraysAsLiterals(params), { prepare }).execute();
  // COMMIT also ends a failed transaction (as a rollback). The connection is
  // released before this resolves: postgres.js 3.x `sql.end()` never returns
  // when a reserved connection is released after it was called.
  const commit = r.unsafe("COMMIT").execute();
  const settled = await Promise.allSettled([...started, query, commit]);
  r.release();
  settled.pop();
  for (const one of settled) {
    if (one.status === "rejected") {
      throw one.reason;
    }
  }
  const values = (
    settled as PromiseFulfilledResult<
      Record<string, unknown>[] & { count: number }
    >[]
  ).map((one) => one.value);
  // Unprepared, BEGIN and the settings came back as one multi-statement
  // result: one row array per statement.
  const lastHead: unknown = prepare ? values.at(-2) : values[0]!.at(-1);
  return { result: values.at(-1)!, settingsRow: firstRow(lastHead) };
}

// -- setup (postgres.js-native) -----------------------------------------------

/**
 * postgres.js-native setup: accepts a postgres.js `sql` instance directly.
 *
 * @example
 * ```ts
 * import postgres from "postgres";
 * import { setup } from "bash-gres/postgres";
 *
 * const sql = postgres("postgres://localhost:5432/mydb");
 * await setup(sql);
 * ```
 */
export function setup<
  TTypes extends Record<string, unknown> = Record<string, unknown>,
>(sql: postgres.Sql<TTypes>, options?: SetupOptions): Promise<void> {
  return coreSetup(createPostgresClient(sql), options);
}

/**
 * postgres.js-native `dropWorkspace`: delete everything stored for
 * `workspaceId`, in its own transaction on `sql`.
 */
export function dropWorkspace<
  TTypes extends Record<string, unknown> = Record<string, unknown>,
>(
  sql: postgres.Sql<TTypes>,
  workspaceId: string,
  options?: DropWorkspaceOptions
): Promise<DropWorkspaceResult> {
  return coreDropWorkspace(createPostgresClient(sql), workspaceId, options);
}

// -- PgFileSystem (postgres.js-native) ----------------------------------------

export type PostgresPgFileSystemOptions<
  TTypes extends Record<string, unknown> = Record<string, unknown>,
> = Omit<PgFileSystemOptions, "db"> &
  PostgresClientOptions & { db: postgres.Sql<TTypes> };

/**
 * PgFileSystem that accepts a postgres.js `sql` instance directly.
 *
 * @example
 * ```ts
 * import postgres from "postgres";
 * import { PgFileSystem } from "bash-gres/postgres";
 *
 * const sql = postgres("postgres://localhost:5432/mydb");
 * const fs = new PgFileSystem({ db: sql, workspaceId: "ws-1" });
 * ```
 *
 * `prepare: true` opts into prepared statements (see `PostgresClientOptions`);
 * forks and `versioned()` children inherit it.
 */
export class PgFileSystem extends CorePgFileSystem {
  constructor(options: PostgresPgFileSystemOptions) {
    super({
      ...options,
      db: createPostgresClient(options.db, { prepare: options.prepare }),
    });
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

import { sql, StringChunk } from "drizzle-orm";
import type { SQL, SQLChunk, SQLWrapper } from "drizzle-orm";

import { dropWorkspace as coreDropWorkspace } from "../../core/drop-workspace.js";
import { PgFileSystem as CorePgFileSystem } from "../../core/filesystem.js";
import { pgArrayLiteral } from "../../core/pg-array.js";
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
  PgFileSystemOptions,
  SetupOptions,
  DropWorkspaceOptions,
  DropWorkspaceResult,
  TxPlan,
  TxSettings,
} from "../../core/types.js";
import { SqlError } from "../../core/types.js";
import {
  isTopLevelSql,
  postgresJsQueryWithSettings,
  warmPostgresJs,
} from "../postgres/index.js";
import type { PostgresJsLike } from "../postgres/index.js";

/**
 * Structural interface for any Drizzle PG database or transaction: the two
 * methods the adapter calls. Matches PgDatabase / PgTransaction without
 * importing their higher-kinded type parameters.
 */
export interface DrizzleDb {
  execute(query: SQLWrapper): PromiseLike<unknown>;
  transaction<T>(transaction: (tx: DrizzleDb) => Promise<T>): Promise<T>;
}

// -- SQL builder --------------------------------------------------------------

/** A query text split at its `$n` placeholders: `strings[i]` precedes
 *  `params[slots[i] - 1]`, and the last string follows the last slot. */
interface ParsedText {
  strings: StringChunk[];
  slots: number[];
}

/**
 * Parsed texts by query text. The core sends a bounded set of query shapes
 * (texts vary with mount depth or batch width, not with values), so this
 * stays small; the cap only guards against a caller generating texts.
 */
const parsedTexts = new Map<string, ParsedText>();
const PARSED_TEXTS_MAX = 1000;

function parseText(text: string): ParsedText {
  const cached = parsedTexts.get(text);
  if (cached) {
    return cached;
  }
  const strings: StringChunk[] = [];
  const slots: number[] = [];
  const placeholder = /\$(?<n>\d+)/gu;
  let last = 0;
  for (let m = placeholder.exec(text); m !== null; m = placeholder.exec(text)) {
    strings.push(new StringChunk(text.slice(last, m.index)));
    slots.push(Number(m[1]));
    last = m.index + m[0].length;
  }
  strings.push(new StringChunk(text.slice(last)));
  const parsed = { strings, slots };
  if (parsedTexts.size >= PARSED_TEXTS_MAX) {
    parsedTexts.clear();
  }
  parsedTexts.set(text, parsed);
  return parsed;
}

function toDriverValue(value: SqlParam): unknown {
  // Arrays go as a pg array literal. Bun SQL (drizzle-orm/bun-sql, checked on
  // Bun 1.4.5) encodes a JS array as `a,b` without braces for types it does
  // not know, so the core's `$n::ltree[]` / `$n::lquery[]` casts fail with
  // 22P02 "malformed array literal"; the literal works on every driver.
  if (Array.isArray(value)) {
    return pgArrayLiteral(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return value;
}

/**
 * One flat SQL object: the text's literal pieces as `StringChunk`s and each
 * `$n` as a bound `sql.param`, so drizzle renders it back to `$1..$k` in a
 * single pass and hands every value to the driver as one parameter.
 */
function buildQuery(text: string, params: SqlParam[]): SQL {
  if (params.length === 0) {
    return sql.raw(text);
  }
  const { strings, slots } = parseText(text);
  const chunks: SQLChunk[] = [strings[0]];
  for (let i = 0; i < slots.length; i++) {
    const idx = slots[i] - 1;
    chunks.push(
      idx >= 0 && idx < params.length
        ? sql.param(toDriverValue(params[idx]))
        : new StringChunk(`$${slots[i]}`),
      strings[i + 1]
    );
  }
  return sql.fromList(chunks);
}

// -- Result normalization -----------------------------------------------------

interface ArrayWithCount extends Array<unknown> {
  count: number;
}

function normalizeResult<T>(result: unknown): QueryResult<T> {
  if (Array.isArray(result)) {
    return {
      rows: result as T[],
      rowCount:
        typeof (result as ArrayWithCount).count === "number"
          ? (result as ArrayWithCount).count
          : null,
    };
  }
  if (result !== null && typeof result === "object" && "rows" in result) {
    const shaped = result as { rows: unknown[]; rowCount?: number | null };
    return {
      rows: shaped.rows as T[],
      rowCount: shaped.rowCount ?? null,
    };
  }
  return { rows: [], rowCount: null };
}

// -- Error handling -----------------------------------------------------------

interface PgErrorShape extends Error {
  code: string;
  errno?: unknown;
  detail?: string;
  constraint?: string;
}

function isPgError(e: unknown): e is PgErrorShape {
  return e instanceof Error && "code" in e && typeof e.code === "string";
}

/**
 * Drizzle ≥0.44 wraps driver errors in `DrizzleQueryError` (no SQLSTATE on
 * the wrapper; the original pg error sits at `.cause`). Older Drizzle and
 * the raw `pg` / `postgres-js` paths surface the pg error directly. Check
 * the outer error first, then peek one level via `.cause` — that covers
 * both shapes without scanning a cause chain.
 *
 * Preserving the SQLSTATE is what lets the FsError mappings in
 * core/filesystem.ts (e.g. read-only `25006` → `EPERM`) keep firing
 * regardless of which adapter the caller chose.
 */
function findPgError(e: unknown): PgErrorShape | undefined {
  if (isPgError(e)) {
    return e;
  }
  const cause = (e as { cause?: unknown } | null)?.cause;
  return isPgError(cause) ? cause : undefined;
}

/**
 * `pg` and postgres.js carry the SQLSTATE in `code`. Bun SQL
 * (`drizzle-orm/bun-sql`) puts its own error kind there
 * (`ERR_POSTGRES_SERVER_ERROR`) and the SQLSTATE in `errno`.
 */
function sqlStateOf(pg: PgErrorShape): string {
  return typeof pg.errno === "string" ? pg.errno : pg.code;
}

function wrapError(e: unknown): Error {
  const pg = findPgError(e);
  if (pg) {
    return new SqlError(
      pg.message,
      sqlStateOf(pg),
      pg.detail,
      pg.constraint,
      pg
    );
  }
  if (e instanceof Error) {
    return e;
  }
  return new Error(String(e));
}

// -- queryWithSettings ---------------------------------------------------------

interface BunQuery extends PromiseLike<unknown> {
  execute(): BunQuery;
}
interface BunSqlLike {
  (strings: TemplateStringsArray, ...values: unknown[]): BunQuery;
  unsafe(text: string, params?: unknown[]): BunQuery;
  reserve(): Promise<BunSqlLike & { release(): void }>;
  options?: { prepare?: boolean };
}

function isBunSql(raw: unknown): raw is BunSqlLike {
  const bun = (globalThis as { Bun?: { SQL?: unknown } }).Bun;
  return (
    typeof bun?.SQL === "function" &&
    raw instanceof (bun.SQL as new () => object)
  );
}

function isPostgresJs(raw: unknown): raw is PostgresJsLike {
  return isTopLevelSql(raw);
}

/**
 * [settings][query] as one transaction on Bun SQL: a reserved connection,
 * BEGIN .. COMMIT started back to back with `.execute()` (queries are lazy,
 * and the first `.then()` would otherwise decide the wire order).
 * With prepared statements (Bun's default) BEGIN and COMMIT go as tagged
 * queries, which Bun pipelines with the statements between them (settings,
 * the version statement when the plan has one, query): one round trip.
 * `unsafe("BEGIN")` is a simple-protocol message, which Bun does not
 * pipeline. A write (`awaitsCommit(plan)`) resolves after its COMMIT, so a
 * read on another connection sees it and a failed COMMIT is reported; its
 * reply comes in the same round trip.
 */
async function bunQueryWithSettings(
  bunSql: BunSqlLike,
  settings: TxSettings,
  plan: TxPlan | undefined,
  text: string,
  values: unknown[]
): Promise<{ value: unknown; settingsRow: Record<string, unknown> | null }> {
  const r = await bunSql.reserve();
  const run = (q: BunQuery): Promise<unknown> => Promise.resolve(q.execute());
  const head =
    bunSql.options?.prepare === false
      ? [run(r.unsafe(`BEGIN; ${settingsLiteralSql(settings, plan)}`))]
      : [
          run(r`BEGIN`),
          ...settingsStatements(settings, plan).map((s) =>
            run(r.unsafe(s.text, s.params))
          ),
        ];
  const query = run(r.unsafe(text, values));
  const commit = run(
    bunSql.options?.prepare === false ? r.unsafe("COMMIT") : r`COMMIT`
  );
  void commit.then(
    () => r.release(),
    () => r.release()
  );
  const settled = await Promise.allSettled([...head, query]);
  for (const one of settled) {
    if (one.status === "rejected") {
      throw one.reason;
    }
  }
  if (awaitsCommit(plan)) {
    await commit;
  }
  const [lastHead, value] = (
    settled.slice(-2) as PromiseFulfilledResult<unknown>[]
  ).map((one) => one.value);
  // Unprepared, BEGIN and the settings came back as one multi-statement
  // result: one row array per statement.
  const rows: unknown =
    bunSql.options?.prepare === false && Array.isArray(lastHead)
      ? lastHead.at(-1)
      : lastHead;
  return { value, settingsRow: firstRow(rows) };
}

// -- Public -------------------------------------------------------------------

/**
 * Wraps a Drizzle PG database into the SqlClient interface.
 *
 * @example
 * ```ts
 * import { drizzle } from "drizzle-orm/postgres-js";
 * import { createDrizzleClient } from "bash-gres/drizzle";
 *
 * const db = drizzle({ client: sql });
 * const client = createDrizzleClient(db);
 * ```
 */
export function createDrizzleClient(db: DrizzleDb): SqlClient {
  // The driver under a top-level Drizzle db (a transaction has no `$client`,
  // and must not get one: its reads belong on its own connection).
  const raw: unknown = (db as { $client?: unknown }).$client;
  let driver: "bun" | "postgres-js" | null = null;
  if (isBunSql(raw)) {
    driver = "bun";
  } else if (isPostgresJs(raw)) {
    driver = "postgres-js";
  }
  // postgres.js under Drizzle: same one-time warm-up as createPostgresClient.
  const ready =
    driver === "postgres-js" ? warmPostgresJs(raw) : Promise.resolve();
  return {
    async queryWithSettings<T = Record<string, unknown>>(
      settings: TxSettings,
      text: string,
      params: SqlParam[] = [],
      plan?: TxPlan
    ): Promise<QueryResult<T>> {
      try {
        const values = params.map(toDriverValue);
        if (driver === "bun") {
          const { value, settingsRow } = await bunQueryWithSettings(
            raw as BunSqlLike,
            settings,
            plan,
            text,
            values
          );
          return { ...normalizeResult<T>(value), settingsRow };
        }
        if (driver === "postgres-js") {
          const postgresJs = raw as PostgresJsLike & {
            options?: { prepare?: boolean };
          };
          const { result, settingsRow } = await postgresJsQueryWithSettings(
            postgresJs,
            settings,
            plan,
            text,
            values as SqlParam[],
            postgresJs.options?.prepare !== false && values.length <= 32
          );
          return {
            rows: [...result] as T[],
            rowCount: result.count,
            settingsRow,
          };
        }
        // Any other driver: one Drizzle transaction, both statements started
        // before either is awaited (pipelined where the driver does that).
        const [lastHead, result] = await db.transaction(async (tx) => {
          const head = settingsStatements(settings, plan).map((s) =>
            Promise.resolve(tx.execute(buildQuery(s.text, s.params)))
          );
          const query = Promise.resolve(tx.execute(buildQuery(text, params)));
          const settled = await Promise.allSettled([...head, query]);
          for (const one of settled) {
            if (one.status === "rejected") {
              throw one.reason;
            }
          }
          return (settled.slice(-2) as PromiseFulfilledResult<unknown>[]).map(
            (one) => one.value
          );
        });
        return {
          ...normalizeResult<T>(result),
          settingsRow: firstRow(normalizeResult(lastHead).rows),
        };
      } catch (error: unknown) {
        throw wrapError(error);
      }
    },

    async query<T = Record<string, unknown>>(
      text: string,
      params: SqlParam[] = []
    ): Promise<QueryResult<T>> {
      try {
        const query = buildQuery(text, params);
        const result: unknown = await db.execute(query);
        return normalizeResult<T>(result);
      } catch (error: unknown) {
        throw wrapError(error);
      }
    },

    async transaction<U>(fn: (client: SqlClient) => Promise<U>): Promise<U> {
      await ready;
      return db.transaction((tx) => fn(createDrizzleClient(tx)));
    },
  };
}

// -- setup (Drizzle-native) ---------------------------------------------------

/**
 * Drizzle-native setup: accepts a Drizzle `db` instance directly.
 *
 * @example
 * ```ts
 * import { drizzle } from "drizzle-orm/postgres-js";
 * import { setup } from "bash-gres/drizzle";
 *
 * const db = drizzle({ client: sql });
 * await setup(db);
 * ```
 */
export function setup(db: DrizzleDb, options?: SetupOptions): Promise<void> {
  return coreSetup(createDrizzleClient(db), options);
}

// -- dropWorkspace (Drizzle-native) -------------------------------------------

/**
 * Drizzle-native `dropWorkspace`: delete everything stored for `workspaceId`.
 * Pass a Drizzle transaction to make the drop part of it (it runs in a
 * savepoint and commits or rolls back with the transaction).
 *
 * @example
 * ```ts
 * import { dropWorkspace } from "bash-gres/drizzle";
 *
 * await db.transaction(async (tx) => {
 *   await dropWorkspace(tx, tenant.workspaceId);
 *   await tx.delete(tenants).where(eq(tenants.id, tenant.id));
 * });
 * ```
 */
export function dropWorkspace(
  db: DrizzleDb,
  workspaceId: string,
  options?: DropWorkspaceOptions
): Promise<DropWorkspaceResult> {
  return coreDropWorkspace(createDrizzleClient(db), workspaceId, options);
}

// -- PgFileSystem (Drizzle-native) --------------------------------------------

export type DrizzlePgFileSystemOptions = Omit<PgFileSystemOptions, "db"> & {
  db: DrizzleDb;
};

/**
 * PgFileSystem that accepts a Drizzle `db` instance directly.
 *
 * @example
 * ```ts
 * import { drizzle } from "drizzle-orm/postgres-js";
 * import { PgFileSystem } from "bash-gres/drizzle";
 *
 * const db = drizzle({ client: sql });
 * const fs = new PgFileSystem({ db, workspaceId: "ws-1" });
 * ```
 */
export class PgFileSystem extends CorePgFileSystem {
  constructor(options: DrizzlePgFileSystemOptions) {
    super({ ...options, db: createDrizzleClient(options.db) });
    // The core stored the wrapped `SqlClient` as `rawDb` because that's what
    // it received. Replace it with the original Drizzle db so fork() and
    // createVersionedFilesystem() pass the un-wrapped value back into this
    // constructor for a fresh (single-level) wrap. Otherwise children get a
    // SqlClient-of-SqlClient whose `query` calls `db.execute` on a SqlClient.
    this.rawDb = options.db;
  }
}

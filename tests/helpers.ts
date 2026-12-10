import { drizzle } from "drizzle-orm/postgres-js";
import { Pool } from "pg";
import postgres from "postgres";

import { createDrizzleClient } from "../lib/adapters/drizzle/adapter.js";
import { createNodePgClient } from "../lib/adapters/node-postgres/index.js";
import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import type { SqlClient } from "../lib/core/types.js";
import { TEST_DB_URL } from "./test-db.js";

// Re-export for convenience
export type { SqlClient } from "../lib/core/types.js";

export { TEST_DB_URL, WORKER_TAG } from "./test-db.js";

export interface TestClient {
  client: SqlClient;
  teardown: () => Promise<void>;
}

export function createTestSql(): postgres.Sql {
  return postgres(TEST_DB_URL, { onnotice: () => {} });
}

function createPostgresTestClient(): TestClient {
  const sql = createTestSql();
  const client = createPostgresClient(sql);
  return { client, teardown: () => sql.end() };
}

function createPreparedPostgresTestClient(): TestClient {
  const sql = createTestSql();
  const client = createPostgresClient(sql, { prepare: true });
  return { client, teardown: () => sql.end() };
}

function createDrizzleTestClient(): TestClient {
  const sql = postgres(TEST_DB_URL, { onnotice: () => {} });
  const db = drizzle({ client: sql });
  const client = createDrizzleClient(db);
  return { client, teardown: () => sql.end() };
}

/**
 * Drizzle over Bun's SQL client (`drizzle-orm/bun-sql`), as deployed on
 * Bun: only when the suite runs under Bun (`npm run test:bun`). Prepared
 * statements stay on, Bun's default. Loaded dynamically: Node cannot
 * resolve the `bun` module those imports need.
 */
const bunSqlFactory: AdapterFactory | null = await (async () => {
  if ((globalThis as { Bun?: unknown }).Bun === undefined) {
    return null;
  }
  const { SQL } = await import("bun");
  const { drizzle: drizzleBun } = await import("drizzle-orm/bun-sql");
  return (url: string = TEST_DB_URL): TestClient => {
    const sql = new SQL({ url, max: 10 });
    const client = createDrizzleClient(drizzleBun({ client: sql }));
    return { client, teardown: () => sql.close() };
  };
})();

/** The Bun SQL factory for a given connection URL, when running under Bun. */
export function bunSqlTestClient(url: string): TestClient | null {
  return bunSqlFactory
    ? (bunSqlFactory as (url: string) => TestClient)(url)
    : null;
}

function createNodePgTestClient(): TestClient {
  const pool = new Pool({ connectionString: TEST_DB_URL, pipeline: true });
  const client = createNodePgClient(pool);
  return { client, teardown: () => pool.end() };
}

/** @deprecated Use TEST_ADAPTERS with describe.each instead */
export function createTestClient(): { sql: postgres.Sql; client: SqlClient } {
  const sql = createTestSql();
  const client = createPostgresClient(sql);
  return { sql, client };
}

export async function resetDb(client: SqlClient): Promise<void> {
  await client.query(
    "TRUNCATE fs_entries, version_ancestors, fs_version_merges, fs_versions, fs_version_roots, fs_blobs CASCADE"
  );
}

export async function resetWorkspace(
  client: SqlClient,
  workspaceId: string
): Promise<void> {
  await client.query("DELETE FROM fs_entries WHERE workspace_id = $1", [
    workspaceId,
  ]);
  await client.query("DELETE FROM version_ancestors WHERE workspace_id = $1", [
    workspaceId,
  ]);
  await client.query("DELETE FROM fs_version_merges WHERE workspace_id = $1", [
    workspaceId,
  ]);
  await client.query("DELETE FROM fs_versions WHERE workspace_id = $1", [
    workspaceId,
  ]);
  await client.query("DELETE FROM fs_version_roots WHERE workspace_id = $1", [
    workspaceId,
  ]);
  await client.query("DELETE FROM fs_blobs WHERE workspace_id = $1", [
    workspaceId,
  ]);
}

export type AdapterFactory = () => TestClient;

/**
 * `TEST_ADAPTERS=postgres,drizzle` runs only those adapters (a quick loop
 * while developing); unset, all of them.
 */
const adapterFilter = process.env["TEST_ADAPTERS"]
  ?.split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const ALL_ADAPTERS: [string, AdapterFactory][] = [
  ["postgres", createPostgresTestClient],
  ["postgres-prepared", createPreparedPostgresTestClient],
  ["drizzle", createDrizzleTestClient],
  ["node-postgres", createNodePgTestClient],
  ...(bunSqlFactory
    ? [["drizzle-bun-sql", () => bunSqlFactory()] as [string, AdapterFactory]]
    : []),
];

export const TEST_ADAPTERS: [string, AdapterFactory][] = adapterFilter
  ? ALL_ADAPTERS.filter(([name]) => adapterFilter.includes(name))
  : ALL_ADAPTERS;

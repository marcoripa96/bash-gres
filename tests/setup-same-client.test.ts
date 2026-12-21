/**
 * An app that calls `setup()` at startup with the client it then uses: the
 * client's connections opened before `setup()` created `ltree`, so drivers
 * that encode arrays from the types fetched at connect time (postgres.js,
 * Bun SQL) do not know `ltree[]`. Array parameters must still work.
 */
import { afterAll, describe, expect, it } from "bun:test";

import { SQL } from "bun";
import { drizzle as drizzleBun } from "drizzle-orm/bun-sql";
import { Pool } from "pg";
import postgres from "postgres";

import { createDrizzleClient } from "../lib/adapters/drizzle/adapter.js";
import { createNodePgClient } from "../lib/adapters/node-postgres/index.js";
import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { setup } from "../lib/core/setup.js";
import type { SqlClient } from "../lib/core/types.js";
import { BASE_TEST_DB_URL, WORKER_TAG, withDatabase } from "./test-db.js";

const admin = postgres(withDatabase(BASE_TEST_DB_URL, "postgres"), {
  max: 1,
  onnotice: () => {},
});
const created: string[] = [];

afterAll(async () => {
  for (const db of created) {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
  }
  await admin.end();
});

const CLIENTS: {
  name: string;
  open: (url: string) => { client: SqlClient; close: () => Promise<unknown> };
}[] = [
  {
    name: "postgres.js",
    open: (url) => {
      const sql = postgres(url, { onnotice: () => {} });
      return { client: createPostgresClient(sql), close: () => sql.end() };
    },
  },
  {
    name: "postgres.js prepared",
    open: (url) => {
      const sql = postgres(url, { onnotice: () => {} });
      return {
        client: createPostgresClient(sql, { prepare: true }),
        close: () => sql.end(),
      };
    },
  },
  {
    name: "node-postgres",
    open: (url) => {
      const pool = new Pool({ connectionString: url });
      return { client: createNodePgClient(pool), close: () => pool.end() };
    },
  },
  {
    name: "drizzle-bun-sql",
    open: (url) => {
      const sql = new SQL({ url });
      return {
        client: createDrizzleClient(drizzleBun({ client: sql })),
        close: () => sql.close(),
      };
    },
  },
];

describe("setup() on the client the app then uses", () => {
  it.each(CLIENTS)("$name: array parameters work", async ({ open }) => {
    const db = `bashgres_fresh_${WORKER_TAG}_${created.length}`;
    created.push(db);
    await admin.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE "${db}"`);
    const { client, close } = open(withDatabase(BASE_TEST_DB_URL, db));
    try {
      // Open connections before the extension exists.
      await Promise.all([1, 2, 3].map(() => client.query("SELECT 1")));
      await setup(client, {
        enableFullTextSearch: false,
        enableVectorSearch: false,
      });
      const fs = new PgFileSystem({ db: client, workspaceId: "w" });
      await fs.init();
      await fs.writeFiles([
        { path: "/a/one.txt", content: "1\n" },
        { path: "/a/b/two.txt", content: "2\n" },
      ]);
      await fs.mkdir("/x/y/z", { recursive: true });
      expect(await fs.readFiles(["/a/one.txt", "/a/b/two.txt"])).toEqual([
        "1\n",
        "2\n",
      ]);
      expect((await fs.walk("/a")).map((e) => e.path).sort()).toEqual([
        "/a/b",
        "/a/b/two.txt",
        "/a/one.txt",
      ]);
    } finally {
      await close();
    }
  });
});

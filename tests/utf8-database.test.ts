/**
 * bash-gres needs a UTF-8 database: setup() and the Drizzle pre-migration
 * refuse any other encoding before they create anything.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import postgres from "postgres";

import { preMigrationSQL } from "../lib/adapters/drizzle/migration.js";
import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { setup } from "../lib/core/setup.js";
import { TEST_DB_URL, WORKER_TAG } from "./helpers.js";
import { withDatabase } from "./test-db.js";

const NAME = `bashgres_latin1_${WORKER_TAG}`;

describe("a database not in UTF-8", () => {
  const admin = postgres(withDatabase(TEST_DB_URL, "postgres"), {
    onnotice: () => {},
  });
  let sql: postgres.Sql;

  beforeAll(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
    await admin.unsafe(
      `CREATE DATABASE ${NAME} ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`
    );
    sql = postgres(withDatabase(TEST_DB_URL, NAME), { onnotice: () => {} });
  });

  afterAll(async () => {
    await sql.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
    await admin.end();
  });

  it("is refused by setup(), with or without extensions, before any table", async () => {
    const db = createPostgresClient(sql);
    await expect(setup(db)).rejects.toThrow(
      "bash-gres needs a UTF-8 database, this one is LATIN1"
    );
    await expect(setup(db, { skipExtensions: true })).rejects.toThrow(
      "needs a UTF-8 database"
    );
    const tables = await sql`SELECT to_regclass('fs_blobs') AS t`;
    expect(tables[0]!["t"]).toBeNull();
  });

  it("is refused by the Drizzle pre-migration", async () => {
    await expect(sql.unsafe(preMigrationSQL())).rejects.toThrow(
      "needs a UTF-8 database"
    );
  });
});

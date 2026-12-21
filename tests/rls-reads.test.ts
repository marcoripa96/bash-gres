/**
 * The library as deployed with row-level security: connected as a login
 * role the `workspace_isolation` policy applies to (no superuser, no
 * BYPASSRLS), on every adapter. Every statement must carry
 * `app.workspace_id` (or the policy hides every row) and the handle's
 * `statement_timeout`, single-statement reads included.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";

import { drizzle } from "drizzle-orm/postgres-js";
import { Pool } from "pg";
import postgres from "postgres";

import { createDrizzleClient } from "../lib/adapters/drizzle/adapter.js";
import { createNodePgClient } from "../lib/adapters/node-postgres/index.js";
import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { RLS_TABLES, setup } from "../lib/core/setup.js";
import type { SqlClient } from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import {
  TEST_DB_URL,
  WORKER_TAG,
  bunSqlTestClient,
  createTestSql,
  resetWorkspace,
} from "./helpers.js";

const ROLE = `bashgres_rls_app_${WORKER_TAG}`;
const PASSWORD = "bashgres_rls_app";
const WS = "rls-reads";
const OTHER = "rls-reads-other";

function roleUrl(): string {
  const url = new URL(TEST_DB_URL);
  url.username = ROLE;
  url.password = PASSWORD;
  return url.toString();
}

type Factory = () => { client: SqlClient; teardown: () => Promise<void> };

const ADAPTERS: [string, Factory][] = [
  [
    "postgres",
    () => {
      const sql = postgres(roleUrl(), { onnotice: () => {} });
      return { client: createPostgresClient(sql), teardown: () => sql.end() };
    },
  ],
  [
    "postgres-prepared",
    () => {
      const sql = postgres(roleUrl(), { onnotice: () => {} });
      return {
        client: createPostgresClient(sql, { prepare: true }),
        teardown: () => sql.end(),
      };
    },
  ],
  [
    "drizzle",
    () => {
      const sql = postgres(roleUrl(), { onnotice: () => {} });
      return {
        client: createDrizzleClient(drizzle({ client: sql })),
        teardown: () => sql.end(),
      };
    },
  ],
  [
    "node-postgres",
    () => {
      const pool = new Pool({ connectionString: roleUrl(), pipeline: true });
      return { client: createNodePgClient(pool), teardown: () => pool.end() };
    },
  ],
  // Drizzle over Bun SQL, when the suite runs under Bun (bun run test).
  ...((globalThis as { Bun?: unknown }).Bun === undefined
    ? []
    : [
        ["drizzle-bun-sql", () => bunSqlTestClient(roleUrl())!] as [
          string,
          Factory,
        ],
      ]),
];

/** Exposes the read wrapper every single-statement read goes through. */
class ProbeFs extends PgFileSystem {
  readQuery<T>(text: string): Promise<T[]> {
    return this.withReadOnlyWorkspace(
      async (tx) => (await tx.query<T>(text)).rows
    );
  }
}

describe("reads under row-level security", () => {
  let admin: postgres.Sql;

  beforeAll(async () => {
    await ensureSetup();
    admin = createTestSql();
    const adminClient = createPostgresClient(admin);
    // RLS on (setup's own DDL), then a login role it applies to.
    await setup(adminClient, { enableRLS: true, enableFullTextSearch: false });
    await admin.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN
          CREATE ROLE ${ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${PASSWORD}';
        END IF;
      END $$;
    `);
    for (const table of RLS_TABLES) {
      await admin.unsafe(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${ROLE}`
      );
    }
    await admin.unsafe(
      `GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`
    );
    await resetWorkspace(adminClient, WS);
    await resetWorkspace(adminClient, OTHER);
  });

  afterAll(async () => {
    const adminClient = createPostgresClient(admin);
    try {
      for (const table of RLS_TABLES) {
        await admin.unsafe(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
        await admin.unsafe(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`);
      }
    } finally {
      await resetWorkspace(adminClient, WS);
      await resetWorkspace(adminClient, OTHER);
      for (const table of RLS_TABLES) {
        await admin
          .unsafe(`REVOKE ALL ON ${table} FROM ${ROLE}`)
          .catch(() => {});
      }
      await admin
        .unsafe(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${ROLE}`)
        .catch(() => {});
      await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
      await admin.end();
    }
  });

  describe.each(ADAPTERS)("%s", (name, factory) => {
    let client: SqlClient;
    let teardown: () => Promise<void>;
    const ws = `${WS}-${name}`;

    beforeAll(async () => {
      ({ client, teardown } = factory());
      await resetWorkspace(createPostgresClient(admin), ws);
    });

    afterAll(async () => {
      await resetWorkspace(createPostgresClient(admin), ws);
      await teardown();
    });

    it("runs as a role the policy applies to", async () => {
      const { rows } = await client.query<{ bypass: boolean; rls: boolean }>(
        `SELECT r.rolsuper OR r.rolbypassrls AS bypass, row_security_active('fs_entries') AS rls
         FROM pg_roles r WHERE r.rolname = current_user`
      );
      expect(rows[0]).toEqual({ bypass: false, rls: true });
    });

    it("reads see the workspace's files", async () => {
      const fs = new PgFileSystem({ db: client, workspaceId: ws });
      await fs.init();
      await fs.writeFile("/docs/a.md", "alpha\n");
      await fs.writeFile("/docs/b.md", "beta\n");

      // Fresh handle: nothing cached from the writes.
      const reader = new PgFileSystem({ db: client, workspaceId: ws });
      expect(await reader.exists("/docs/a.md")).toBe(true);
      expect(await reader.readFile("/docs/a.md")).toBe("alpha\n");
      expect((await reader.stat("/docs/b.md")).size).toBe(5);
      expect((await reader.readdir("/docs")).sort()).toEqual(["a.md", "b.md"]);
      expect(await reader.readFiles(["/docs/a.md", "/docs/b.md"])).toEqual([
        "alpha\n",
        "beta\n",
      ]);

      // The one-statement write paths (warm caches) under the policy too.
      await fs.writeFile("/docs/a.md", "alpha 2\n");
      const based = await fs.writeFileWithBase("/docs/b.md", "beta 2\n", {
        base: { content: "beta\n" },
      });
      expect(based.outcome).toBe("written");
      const fresh = new PgFileSystem({ db: client, workspaceId: ws });
      expect(await fresh.readFiles(["/docs/a.md", "/docs/b.md"])).toEqual([
        "alpha 2\n",
        "beta 2\n",
      ]);
      await fs.writeFile("/docs/a.md", "alpha\n");
      await fs.writeFile("/docs/b.md", "beta\n");

      const readOnly = new PgFileSystem({
        db: client,
        workspaceId: ws,
        permissions: { read: true, write: false },
      });
      expect(await readOnly.readFile("/docs/b.md")).toBe("beta\n");
    });

    it("a warm handle's transaction: its first statements, sent behind the settings, see the workspace", async () => {
      const fs = new PgFileSystem({ db: client, workspaceId: ws });
      await fs.init();
      await fs.writeFile("/tx/a.md", "a\n");
      // Warm: the transaction sends its settings without waiting for them.
      expect(await fs.exists("/tx/a.md")).toBe(true);
      const [read, list] = await fs.transaction((tx) =>
        Promise.all([tx.readFile("/tx/a.md"), tx.readdir("/tx")])
      );
      expect(read).toBe("a\n");
      expect(list).toEqual(["a.md"]);
      await fs.transaction(async (tx) => {
        await tx.writeFile("/tx/b.md", "b\n");
        expect(await tx.readFile("/tx/b.md")).toBe("b\n");
      });
      expect(await fs.readFile("/tx/b.md")).toBe("b\n");
    });

    it("reads carry the workspace and the statement timeout", async () => {
      const fs = new ProbeFs({
        db: client,
        workspaceId: ws,
        statementTimeoutMs: 250,
      });
      const [settings] = await fs.readQuery<{
        ws: string | null;
        timeout: string;
      }>(
        `SELECT current_setting('app.workspace_id', true) AS ws,
                current_setting('statement_timeout') AS timeout`
      );
      expect(settings).toEqual({ ws, timeout: "250ms" });
      await expect(fs.readQuery("SELECT pg_sleep(2)")).rejects.toMatchObject({
        code: "57014",
      });
    });
  });
});

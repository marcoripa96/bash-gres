/**
 * `bun run test [bun test args]`: builds the test databases, then runs
 * `bun test --parallel` over them.
 *
 * The template database gets `setup()` once; each worker then gets a file
 * copy of it (`<base>_w1` .. `<base>_wN`, see tests/test-db.ts), a few
 * milliseconds each. Needs the in-memory Postgres: `bun run test:db`.
 */
import postgres from "postgres";

import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { setup } from "../lib/core/setup.js";
import {
  BASE_TEST_DB_URL,
  TEMPLATE_DB,
  TEST_WORKERS,
  withDatabase,
  workerDatabase,
} from "../tests/test-db.js";

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

async function buildDatabases(): Promise<void> {
  const admin = postgres(withDatabase(BASE_TEST_DB_URL, "postgres"), {
    onnotice: () => {},
    max: 1,
  });
  try {
    await admin.unsafe(
      `DROP DATABASE IF EXISTS ${quote(TEMPLATE_DB)} WITH (FORCE)`
    );
    await admin.unsafe(`CREATE DATABASE ${quote(TEMPLATE_DB)}`);
    const tpl = postgres(withDatabase(BASE_TEST_DB_URL, TEMPLATE_DB), {
      onnotice: () => {},
      max: 1,
    });
    try {
      // Same options as `ensureSetup()`; files that need more run setup() again.
      await setup(createPostgresClient(tpl), {
        enableRLS: false,
        enableFullTextSearch: false,
        enableVectorSearch: false,
      });
    } finally {
      await tpl.end();
    }
    for (let i = 1; i <= TEST_WORKERS; i++) {
      const db = quote(workerDatabase(`w${i}`));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
      await admin.unsafe(
        `CREATE DATABASE ${db} TEMPLATE ${quote(TEMPLATE_DB)} STRATEGY FILE_COPY`
      );
    }
  } finally {
    await admin.end();
  }
}

await buildDatabases();
const args = process.argv.slice(2);
// Tests hit a real Postgres and some wait on locks on purpose: 30 s, unless
// the command line sets its own.
const timeout = args.some((a) => a.startsWith("--timeout"))
  ? []
  : ["--timeout=30000"];
const proc = Bun.spawn(
  ["bun", "test", `--parallel=${TEST_WORKERS}`, ...timeout, ...args],
  { stdio: ["inherit", "inherit", "inherit"] }
);
process.exit(await proc.exited);

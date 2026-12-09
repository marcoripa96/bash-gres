import { afterAll, describe, expect, it } from "bun:test";

import {
  generateDrizzleJson,
  generateMigration,
} from "drizzle-kit/api-postgres";
import postgres from "postgres";

import {
  postMigrationSQL,
  preMigrationSQL,
} from "../lib/adapters/drizzle/migration.js";
import { createSchema } from "../lib/adapters/drizzle/schema.js";
import type { SchemaOptions } from "../lib/adapters/drizzle/schema.js";
import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { setup } from "../lib/core/setup.js";
import { TEST_DB_URL, WORKER_TAG } from "./helpers.js";

// A database built by drizzle-kit from createSchema(), plus the pre/post
// custom migrations, must be the database setup() builds: same columns,
// constraints, indexes, policies, RLS flags, storage options and triggers.

function urlFor(database: string): string {
  const url = new URL(TEST_DB_URL);
  url.pathname = `/${database}`;
  return url.href;
}

const SNAPSHOT_SQL = `
SELECT 'column' AS kind, c.relname || '.' || a.attname AS name,
       format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull
       || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
       || ' identity=' || a.attidentity::text AS def
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL
SELECT 'constraint', c.relname || '.' || k.conname, pg_get_constraintdef(k.oid)
FROM pg_constraint k
JOIN pg_class c ON c.oid = k.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
UNION ALL
SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
UNION ALL
SELECT 'policy', tablename || '.' || policyname,
       cmd || ' ' || array_to_string(roles, ',') || ' ' || permissive
       || ' using=' || coalesce(qual, '') || ' check=' || coalesce(with_check, '')
FROM pg_policies WHERE schemaname = 'public'
UNION ALL
SELECT 'table', c.relname,
       'rls=' || c.relrowsecurity || ' force=' || c.relforcerowsecurity
       || ' options=' || coalesce(array_to_string(c.reloptions, ','), '')
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
WHERE c.relkind = 'r'
UNION ALL
SELECT 'trigger', c.relname || '.' || t.tgname, pg_get_triggerdef(t.oid)
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
WHERE NOT t.tgisinternal
UNION ALL
SELECT 'function', p.proname, pg_get_functiondef(p.oid)
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
WHERE p.proname LIKE 'fs\\_%'
ORDER BY 1, 2
`;

interface SnapshotRow {
  kind: string;
  name: string;
  def: string;
}

async function snapshot(database: string): Promise<SnapshotRow[]> {
  const sql = postgres(urlFor(database), { onnotice: () => {} });
  try {
    return [...(await sql.unsafe<SnapshotRow[]>(SNAPSHOT_SQL))];
  } finally {
    await sql.end();
  }
}

async function migrationStatements(options: SchemaOptions): Promise<string[]> {
  const empty = await generateDrizzleJson({});
  const current = await generateDrizzleJson({ ...createSchema(options) });
  return generateMigration(empty, current);
}

const admin = postgres(urlFor("postgres"), { onnotice: () => {} });
const created: string[] = [];

async function freshDatabase(name: string): Promise<postgres.Sql> {
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  created.push(name);
  return postgres(urlFor(name), { onnotice: () => {} });
}

afterAll(async () => {
  for (const name of created) {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  }
  await admin.end();
});

const CASES: { name: string; options: SchemaOptions }[] = [
  {
    name: "rls, full-text, vector and trigram search",
    options: {
      enableRLS: true,
      enableFullTextSearch: true,
      enableVectorSearch: true,
      embeddingDimensions: 3,
      enableTrigramSearch: true,
    },
  },
  {
    name: "no rls, no search",
    options: {
      enableRLS: false,
      enableFullTextSearch: false,
      enableVectorSearch: false,
    },
  },
];

describe("createSchema() + custom migrations match setup()", () => {
  it.each(CASES)("$name", async ({ options }) => {
    // Databases are server-wide: one set per worker.
    const suffix = `${WORKER_TAG}_${created.length}`;
    const viaSetup = await freshDatabase(`bashgres_parity_setup_${suffix}`);
    try {
      await setup(createPostgresClient(viaSetup), options);
    } finally {
      await viaSetup.end();
    }

    const viaKit = await freshDatabase(`bashgres_parity_kit_${suffix}`);
    try {
      await viaKit.unsafe(preMigrationSQL(options));
      for (const statement of await migrationStatements(options)) {
        await viaKit.unsafe(statement);
      }
      await viaKit.unsafe(postMigrationSQL(options));
    } finally {
      await viaKit.end();
    }

    const expected = await snapshot(`bashgres_parity_setup_${suffix}`);
    expect(expected.length).toBeGreaterThan(50);
    expect(await snapshot(`bashgres_parity_kit_${suffix}`)).toEqual(expected);
  });
});

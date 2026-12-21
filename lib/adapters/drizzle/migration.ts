// `createSchema()` declares every table, key, CHECK, FK, index, RLS flag and
// policy, so `drizzle-kit generate` emits them. Drizzle cannot declare the
// rest of what `setup()` creates; it goes in two custom migrations
// (`drizzle-kit generate --custom`), one on each side of the schema:
//
// 1. `preMigrationSQL()`: the extensions the tables use (ltree columns, the
//    bm25, hnsw and trigram indexes). Must run before the tables are created.
// 2. `postMigrationSQL()`: the frozen-version trigger, FORCE ROW LEVEL
//    SECURITY, and fs_entries' fillfactor. Must run after.
//
// Both are idempotent.

import {
  FREEZE_TRIGGER_DDL,
  REQUIRE_UTF8_SQL,
  RLS_TABLES,
} from "../../core/setup.js";
import type { SchemaOptions } from "./schema.js";

/** The `createSchema()` options that change the custom migrations. Pass the
 *  same values given to `createSchema()`. */
export type MigrationOptions = Pick<
  SchemaOptions,
  | "enableRLS"
  | "enableFullTextSearch"
  | "enableVectorSearch"
  | "enableTrigramSearch"
>;

/**
 * Extensions the schema needs. Put it in a custom migration that sorts before
 * the one creating the tables:
 *
 * ```sh
 * npx drizzle-kit generate --custom --name=bash-gres-pre
 * # paste preMigrationSQL() into it, then:
 * npx drizzle-kit generate
 * npx drizzle-kit generate --custom --name=bash-gres-post
 * # paste postMigrationSQL() into it
 * ```
 */
export function preMigrationSQL(options: MigrationOptions = {}): string {
  const {
    enableFullTextSearch = true,
    enableVectorSearch = false,
    enableTrigramSearch = false,
  } = options;
  const parts = [REQUIRE_UTF8_SQL, "CREATE EXTENSION IF NOT EXISTS ltree;"];
  if (enableTrigramSearch) {
    parts.push(
      "CREATE EXTENSION IF NOT EXISTS pg_trgm;",
      "CREATE EXTENSION IF NOT EXISTS btree_gin;"
    );
  }
  if (enableFullTextSearch) {
    parts.push("CREATE EXTENSION IF NOT EXISTS pg_textsearch;");
  }
  if (enableVectorSearch) {
    parts.push("CREATE EXTENSION IF NOT EXISTS vector;");
  }
  return parts.join("\n");
}

/**
 * What `setup()` adds to the tables and Drizzle cannot declare. Put it in a
 * custom migration that sorts after the one creating the tables.
 *
 * - The `fs_versions_frozen_guard` trigger: frozen versions refuse content
 *   writes.
 * - FORCE ROW LEVEL SECURITY: the `workspace_isolation` policy applies to
 *   the table owner too (`createSchema()` only enables RLS).
 * - `fillfactor = 100` on fs_entries, as `setup()` creates the table.
 */
export function postMigrationSQL(options: MigrationOptions = {}): string {
  const { enableRLS = true, enableVectorSearch = false } = options;
  const parts = [
    FREEZE_TRIGGER_DDL.trim(),
    "ALTER TABLE fs_entries SET (fillfactor = 100);",
  ];
  if (enableRLS) {
    const tables = enableVectorSearch
      ? [...RLS_TABLES, "fs_chunk_embeddings"]
      : RLS_TABLES;
    for (const table of tables) {
      parts.push(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
    }
  }
  return parts.join("\n\n");
}

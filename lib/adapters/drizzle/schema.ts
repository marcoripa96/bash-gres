import { sql } from "drizzle-orm";
import {
  pgTable,
  pgPolicy,
  bigint,
  text,
  integer,
  timestamp,
  customType,
  check,
  foreignKey,
  unique,
  uniqueIndex,
  index,
  primaryKey,
  vector,
} from "drizzle-orm/pg-core";
import type { PgPolicy } from "drizzle-orm/pg-core";

import { GREP_TRGM_INDEX } from "../../core/grep.js";

export const ltreeType = customType<{ data: string }>({
  dataType() {
    return "ltree";
  },
});

const byteaType = customType<{ data: Uint8Array }>({
  dataType() {
    return "bytea";
  },
});

export interface SchemaOptions {
  /** Row-level security on every table, with the `workspace_isolation`
   *  policy `setup()` creates. Default true, as in `setup()`. */
  enableRLS?: boolean;
  enableFullTextSearch?: boolean;
  enableVectorSearch?: boolean;
  embeddingDimensions?: number;
  /** The trigram index `grep()` uses, as `setup({ enableTrigramSearch })`.
   *  Default false. Needs `pg_trgm` and `btree_gin` (`preMigrationSQL()`). */
  enableTrigramSearch?: boolean;
}

export interface BashGresSchema {
  fsVersionRoots: ReturnType<typeof buildVersionRoots>;
  fsVersions: ReturnType<typeof buildVersions>;
  versionAncestors: ReturnType<typeof buildAncestors>;
  fsVersionMerges: ReturnType<typeof buildVersionMerges>;
  fsBlobs: ReturnType<typeof buildBlobs>;
  fsEntries: ReturnType<typeof buildEntries>;
  fsBlobChunks: ReturnType<typeof buildBlobChunks>;
}

/** The schema when vector search is on: the `fs_chunk_embeddings` cache
 *  table exists, concretely typed. */
export interface BashGresSchemaWithVector extends BashGresSchema {
  fsChunkEmbeddings: ReturnType<typeof buildChunkEmbeddings>;
}

/** `pgTable`, or `pgTable.withRLS` when RLS is on (the default). */
function pgTableFor(options: SchemaOptions): typeof pgTable.withRLS {
  return options.enableRLS === false ? pgTable : pgTable.withRLS;
}

/** The policy `setup()` creates on every table: a handle reads and writes
 *  only the rows of the workspace its transaction set in `app.workspace_id`. */
function workspacePolicies(options: SchemaOptions): PgPolicy[] {
  if (options.enableRLS === false) {
    return [];
  }
  const own = sql`workspace_id = current_setting('app.workspace_id', true)`;
  return [
    pgPolicy("workspace_isolation", { for: "all", using: own, withCheck: own }),
  ];
}

/** `setup()` declares `workspace_id ... CHECK (length(workspace_id) > 0)`
 *  inline; Postgres names it `<table>_workspace_id_check`. */
function workspaceIdCheck(tableName: string) {
  return check(
    `${tableName}_workspace_id_check`,
    sql`length(workspace_id) > 0`
  );
}

// Every table mirrors its `setup()` DDL (lib/core/setup.ts): same columns,
// keys, CHECKs, FKs, indexes and constraint names, so `drizzle-kit generate`
// builds the database `setup()` would. What drizzle cannot declare (the
// extensions, FORCE ROW LEVEL SECURITY, the freeze trigger, fs_entries'
// fillfactor) is in `preMigrationSQL()` / `postMigrationSQL()` (migration.ts).

function buildVersionRoots(options: SchemaOptions) {
  return pgTableFor(options)(
    "fs_version_roots",
    {
      id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
      workspaceId: text("workspace_id").notNull(),
      path: ltreeType("path").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      workspaceIdCheck("fs_version_roots"),
      unique("unique_workspace_version_root_path").on(
        table.workspaceId,
        table.path
      ),
      index("idx_fs_version_roots_path_gist").using(
        "gist",
        sql`${table.path} gist_ltree_ops(siglen=124)`
      ),
      ...workspacePolicies(options),
    ]
  );
}

function buildVersions(
  options: SchemaOptions,
  versionRoots: ReturnType<typeof buildVersionRoots>
) {
  return pgTableFor(options)(
    "fs_versions",
    {
      id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
      workspaceId: text("workspace_id").notNull(),
      versionRootId: bigint("version_root_id", { mode: "number" }),
      label: text().notNull(),
      parentVersionId: bigint("parent_version_id", { mode: "number" }),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      deletedAt: timestamp("deleted_at", { withTimezone: true }),
      lastWriteAt: timestamp("last_write_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
      frozenAt: timestamp("frozen_at", { withTimezone: true }),
    },
    (table) => [
      workspaceIdCheck("fs_versions"),
      check("fs_versions_label_check", sql`length(label) > 0`),
      foreignKey({
        name: "fs_versions_version_root_id_fkey",
        columns: [table.versionRootId],
        foreignColumns: [versionRoots.id],
      }).onDelete("restrict"),
      foreignKey({
        name: "fs_versions_parent_version_id_fkey",
        columns: [table.parentVersionId],
        foreignColumns: [table.id],
      }).onDelete("restrict"),
      uniqueIndex("unique_workspace_version_root_label")
        .on(table.workspaceId, table.versionRootId, table.label)
        .where(
          sql`${table.versionRootId} IS NOT NULL AND ${table.deletedAt} IS NULL`
        ),
      index("idx_fs_versions_parent").on(
        table.workspaceId,
        table.versionRootId,
        table.parentVersionId
      ),
      ...workspacePolicies(options),
    ]
  );
}

function buildAncestors(options: SchemaOptions) {
  return pgTableFor(options)(
    "version_ancestors",
    {
      workspaceId: text("workspace_id").notNull(),
      descendantId: bigint("descendant_id", { mode: "number" }).notNull(),
      ancestorId: bigint("ancestor_id", { mode: "number" }).notNull(),
      depth: integer().notNull(),
    },
    (table) => [
      primaryKey({
        columns: [table.workspaceId, table.descendantId, table.ancestorId],
      }),
      check("version_ancestors_depth_check", sql`depth >= 0`),
      index("idx_version_ancestors_depth_cover").on(
        table.workspaceId,
        table.descendantId,
        table.depth,
        table.ancestorId
      ),
      index("idx_version_ancestors_reverse").on(
        table.workspaceId,
        table.ancestorId
      ),
      ...workspacePolicies(options),
    ]
  );
}

function buildVersionMerges(options: SchemaOptions) {
  return pgTableFor(options)(
    "fs_version_merges",
    {
      workspaceId: text("workspace_id").notNull(),
      versionId: bigint("version_id", { mode: "number" }).notNull(),
      sourceId: bigint("source_id", { mode: "number" }).notNull(),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      primaryKey({
        columns: [table.workspaceId, table.versionId, table.sourceId],
      }),
      workspaceIdCheck("fs_version_merges"),
      index("idx_fs_version_merges_source").on(
        table.workspaceId,
        table.sourceId
      ),
      ...workspacePolicies(options),
    ]
  );
}

function buildBlobs(options: SchemaOptions) {
  return pgTableFor(options)(
    "fs_blobs",
    {
      workspaceId: text("workspace_id").notNull(),
      hash: byteaType("hash").notNull(),
      content: text(),
      binaryData: byteaType("binary_data"),
      sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      primaryKey({ columns: [table.workspaceId, table.hash] }),
      workspaceIdCheck("fs_blobs"),
      ...(options.enableTrigramSearch
        ? [
            index(GREP_TRGM_INDEX).using(
              "gin",
              table.workspaceId,
              table.content.op("gin_trgm_ops")
            ),
          ]
        : []),
      ...workspacePolicies(options),
    ]
  );
}

// Section-level slices of text blobs for chunk-granular search; content-
// addressed like fs_blobs (see lib/core/setup.ts for the column semantics).
// Chunk rows die with their blob (ON DELETE CASCADE).
function buildBlobChunks(
  options: SchemaOptions,
  blobs: ReturnType<typeof buildBlobs>
) {
  const { enableFullTextSearch = true } = options;
  return pgTableFor(options)(
    "fs_blob_chunks",
    {
      workspaceId: text("workspace_id").notNull(),
      blobHash: byteaType("blob_hash").notNull(),
      chunkIndex: integer("chunk_index").notNull(),
      startLine: integer("start_line").notNull(),
      endLine: integer("end_line").notNull(),
      headingPath: text("heading_path"),
      content: text().notNull(),
      contentHash: byteaType("content_hash").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      primaryKey({
        columns: [table.workspaceId, table.blobHash, table.chunkIndex],
      }),
      workspaceIdCheck("fs_blob_chunks"),
      check("fs_blob_chunks_chunk_index_check", sql`chunk_index >= 0`),
      check("fs_blob_chunks_start_line_check", sql`start_line >= 1`),
      // References two columns, so Postgres names setup()'s inline CHECK `<table>_check`.
      check("fs_blob_chunks_check", sql`end_line >= start_line`),
      foreignKey({
        name: "fs_blob_chunks_blob_fkey",
        columns: [table.workspaceId, table.blobHash],
        foreignColumns: [blobs.workspaceId, blobs.hash],
      }).onDelete("cascade"),
      ...(enableFullTextSearch
        ? [
            index("idx_fs_blob_chunks_content_bm25")
              .using("bm25", table.content)
              .with({ text_config: "english" }),
          ]
        : []),
      ...workspacePolicies(options),
    ]
  );
}

// Per-content embedding cache for chunk-level semantic search. Deliberately
// no FK to fs_blob_chunks — the cache outlives its chunk rows (see
// lib/core/setup.ts for the semantics).
function buildChunkEmbeddings(
  options: SchemaOptions,
  embeddingDimensions: number
) {
  return pgTableFor(options)(
    "fs_chunk_embeddings",
    {
      workspaceId: text("workspace_id").notNull(),
      contentHash: byteaType("content_hash").notNull(),
      embedding: vector("embedding", {
        dimensions: embeddingDimensions,
      }).notNull(),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      primaryKey({ columns: [table.workspaceId, table.contentHash] }),
      workspaceIdCheck("fs_chunk_embeddings"),
      index("idx_fs_chunk_embeddings_hnsw")
        .using("hnsw", table.embedding.op("vector_cosine_ops"))
        .with({ m: 16, ef_construction: 64 }),
      ...workspacePolicies(options),
    ]
  );
}

function buildEntries(options: SchemaOptions) {
  return pgTableFor(options)(
    "fs_entries",
    {
      workspaceId: text("workspace_id").notNull(),
      versionId: bigint("version_id", { mode: "number" }).notNull(),
      path: ltreeType("path").notNull(),
      blobHash: byteaType("blob_hash"),
      nodeType: text("node_type").notNull(),
      symlinkTarget: text("symlink_target"),
      mode: integer().notNull().default(420),
      sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
      mtime: timestamp({ withTimezone: true }).notNull().defaultNow(),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (table) => [
      primaryKey({
        columns: [table.workspaceId, table.versionId, table.path],
      }),
      workspaceIdCheck("fs_entries"),
      check(
        "fs_entries_node_type_check",
        sql`node_type IN ('file', 'directory', 'symlink', 'tombstone')`
      ),
      check(
        "fs_entries_symlink_target_check",
        sql`symlink_target IS NULL OR length(symlink_target) <= 4096`
      ),
      check("fs_entries_mode_check", sql`mode >= 0 AND mode <= 4095`),
      index("idx_fs_entries_path_version").on(
        table.workspaceId,
        table.path,
        table.versionId
      ),
      index("idx_fs_entries_path_gist").using(
        "gist",
        sql`${table.path} gist_ltree_ops(siglen=124)`
      ),
      index("idx_fs_entries_blob_hash")
        .on(table.workspaceId, table.blobHash)
        .where(sql`${table.blobHash} IS NOT NULL`),
      ...workspacePolicies(options),
    ]
  );
}

export function createSchema(
  options: SchemaOptions & { enableVectorSearch: true }
): BashGresSchemaWithVector;
export function createSchema(options?: SchemaOptions): BashGresSchema;
export function createSchema(
  options: SchemaOptions = {}
): BashGresSchema | BashGresSchemaWithVector {
  const { enableVectorSearch = false, embeddingDimensions } = options;

  if (enableVectorSearch && !embeddingDimensions) {
    throw new Error(
      "embeddingDimensions is required when enableVectorSearch is true"
    );
  }

  const fsVersionRoots = buildVersionRoots(options);
  const fsBlobs = buildBlobs(options);
  const base = {
    fsVersionRoots,
    fsVersions: buildVersions(options, fsVersionRoots),
    versionAncestors: buildAncestors(options),
    fsVersionMerges: buildVersionMerges(options),
    fsBlobs,
    fsEntries: buildEntries(options),
    fsBlobChunks: buildBlobChunks(options, fsBlobs),
  };
  if (enableVectorSearch && embeddingDimensions) {
    return {
      ...base,
      fsChunkEmbeddings: buildChunkEmbeddings(options, embeddingDimensions),
    };
  }
  return base;
}

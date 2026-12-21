import { chunkMarkdown } from "../../chunking.js";
import { pathToLtree } from "../../path-encoding.js";
import type { BackfillChunksResult } from "../../types.js";
import { FsError } from "../../types.js";
import {
  chunkInsertStatements,
  rethrowMissingChunkTable,
} from "../base/write-ops.js";
import { op } from "./context.js";

/**
 * Chunk every text blob that predates the `chunking` option: blobs
 * visible at this instance's current version (the same depth-resolved
 * projection the searches use — shadowed blobs and other versions' content
 * don't count) that have no chunk rows yet. Honors the instance's
 * excludes/mounts. Content-addressed, so it never re-chunks and is safe
 * to re-run. Requires the `chunking` option, since the rows it writes must
 * match what the write path would produce.
 *
 * One statement reads the blobs (nothing to chunk: one round trip); their
 * rows go in one more, sent with the blob guard shared, skipping a blob
 * collected meanwhile. Rows past one insert's bounds go in one
 * transaction: a blob left with part of its rows would never be chunked
 * again (the probe sees rows). The counts are of what the read found,
 * including a blob the insert then skipped.
 */
export const backfillChunks = op(async (ctx): Promise<BackfillChunksResult> => {
  if (!ctx.chunking) {
    throw new Error(
      "backfillChunks requires the `chunking` option to be enabled"
    );
  }
  if (!ctx.writable) {
    throw new FsError("EPERM", "read-only file system", "/");
  }
  const rows = await ctx.withReadOnlyWorkspace(async (tx) => {
    const versionId = await ctx.versionIdParam(tx);
    const scopeLtree = pathToLtree(ctx.toInternalPath("/"), ctx.workspaceId);
    const vis = ctx.visibleEntriesSql(4);
    let r;
    try {
      r = await tx.query<{ hash: Uint8Array; content: string }>(
        `WITH visible AS (
             ${vis.sql}
           )
           SELECT b.hash, b.content
           FROM (
             SELECT DISTINCT blob_hash FROM visible WHERE node_type = 'file'
           ) v
           -- From the visible files, not the workspace's blobs: one lookup
           -- per blob in scope, and the chunk probe (fenced, so it stays
           -- an index probe) per text blob.
           CROSS JOIN LATERAL (
             SELECT b.hash, b.content FROM fs_blobs b
             WHERE b.workspace_id = $1 AND b.hash = v.blob_hash
               AND b.content IS NOT NULL AND b.content <> ''
               AND b.binary_data IS NULL
             OFFSET 0
           ) b
           WHERE NOT EXISTS (
             SELECT 1 FROM fs_blob_chunks c
             WHERE c.workspace_id = $1 AND c.blob_hash = b.hash
             OFFSET 0
           )`,
        [ctx.workspaceId, versionId, scopeLtree, ...vis.params]
      );
    } catch (error) {
      rethrowMissingChunkTable(error);
    }
    return r.rows;
  });
  // Every blob's rows in multi-row inserts: the statement count follows
  // the rows (4000 a statement), not the blobs.
  const blobs = rows.map((row) => ({
    hash: row.hash,
    chunks: chunkMarkdown(row.content, ctx.chunking ?? undefined),
  }));
  const statements = chunkInsertStatements(ctx.workspaceId, blobs, {
    gated: true,
  });
  if (statements.length === 1) {
    const only = statements[0]!;
    await ctx.guardedStatementClient().query(only.text, only.params);
  } else if (statements.length > 1) {
    await ctx.withWorkspace(async (tx) => {
      for (const statement of statements) {
        await tx.query(statement.text, statement.params);
      }
    });
  }
  const chunks = blobs.reduce((n, b) => n + b.chunks.length, 0);
  return { blobs: rows.length, chunks };
});

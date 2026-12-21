import { pathToLtree } from "../../path-encoding.js";
import { validateEmbedding } from "../../search.js";
import { PLAN_APPLIED_SQL } from "../../tx-settings.js";
import type { IndexChunkEmbeddingsResult, SqlParam } from "../../types.js";
import { FsError } from "../../types.js";
import { rethrowMissingEmbeddingTable } from "../base/write-ops.js";
import { op } from "./context.js";

/**
 * Embed every distinct chunk content visible at this instance's current
 * version that misses the per-content embedding cache
 * (`fs_chunk_embeddings`), in batches through the injected `embed`.
 * Version-scoped like every other operation on the handle — the target
 * flow is `fork("crawl")` → writes → `branch.indexChunkEmbeddings()` →
 * `promoteTo("main")`, so main is fully indexed the moment it becomes
 * visible and stale or abandoned versions never cost an embedding call.
 * Honors the instance's excludes/mounts. Content-addressed on top: an
 * edit to one section of a ten-section page costs one embedding call —
 * the other nine cache-hit (the cache itself stays workspace-wide and
 * append-only, which is what makes promotion free). Safe to re-run.
 */
export const indexChunkEmbeddings = op(
  async (ctx): Promise<IndexChunkEmbeddingsResult> => {
    const embedBatch = ctx.embed;
    if (!embedBatch) {
      throw new Error(
        "indexChunkEmbeddings requires the `embed` option (batch embedder)"
      );
    }
    if (!ctx.writable) {
      throw new FsError("EPERM", "read-only file system", "/");
    }

    // Read the misses up front instead of holding one transaction across
    // the embedder's network calls; the cache is append-only and inserts
    // use ON CONFLICT DO NOTHING, so concurrent passes are safe.
    const { total, misses } = await ctx.withReadOnlyWorkspace(async (tx) => {
      const versionId = await ctx.versionIdParam(tx);
      const scopeLtree = pathToLtree(ctx.toInternalPath("/"), ctx.workspaceId);
      const vis = ctx.visibleEntriesSql(4);
      const visParams = [ctx.workspaceId, versionId, scopeLtree, ...vis.params];
      try {
        // One statement: the visible chunks' keys (no content) once, their
        // distinct count, and the content of each distinct miss, fetched
        // back by primary key. Always one row: `total`, with the misses as
        // further rows (`content_hash` NULL when there are none).
        const r = await tx.query<{
          total: number | string;
          content_hash: Uint8Array | null;
          content: string | null;
        }>(
          `WITH visible AS (
             ${vis.sql}
           ),
           vc AS MATERIALIZED (
             SELECT c.content_hash, c.blob_hash, c.chunk_index
             FROM fs_blob_chunks c
             WHERE c.workspace_id = $1
               AND (c.blob_hash IN (
                 SELECT blob_hash FROM visible WHERE node_type = 'file'
               )) IS TRUE
           ),
           miss_keys AS MATERIALIZED (
             SELECT DISTINCT ON (vc.content_hash)
               vc.content_hash, vc.blob_hash, vc.chunk_index
             FROM vc
             WHERE NOT EXISTS (
               SELECT 1 FROM fs_chunk_embeddings emb
               WHERE emb.workspace_id = $1 AND emb.content_hash = vc.content_hash
             )
             ORDER BY vc.content_hash
           ),
           misses AS (
             SELECT k.content_hash, c.content
             FROM miss_keys k
             CROSS JOIN LATERAL (
               SELECT c.content FROM fs_blob_chunks c
               WHERE c.workspace_id = $1 AND c.blob_hash = k.blob_hash
                 AND c.chunk_index = k.chunk_index
               OFFSET 0
             ) c
           )
           SELECT (SELECT COUNT(DISTINCT content_hash) FROM vc) AS total,
                  m.content_hash, m.content
           FROM (SELECT 1) one
           LEFT JOIN misses m ON true
           ORDER BY m.content_hash`,
          visParams
        );
        const found: { content_hash: Uint8Array; content: string }[] = [];
        for (const row of r.rows) {
          if (row.content_hash !== null && row.content !== null) {
            found.push({
              content_hash: row.content_hash,
              content: row.content,
            });
          }
        }
        return { total: Number(r.rows[0]?.total ?? 0), misses: found };
      } catch (error) {
        rethrowMissingEmbeddingTable(error);
      }
    });

    const BATCH = 64;
    let embedded = 0;
    for (let i = 0; i < misses.length; i += BATCH) {
      const batch = misses.slice(i, i + BATCH);
      const vectors = await embedBatch(batch.map((m) => m.content));
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error(
          `embed returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${batch.length} texts`
        );
      }
      for (const vector of vectors) {
        validateEmbedding(vector, ctx.embeddingDimensions);
      }
      const params: SqlParam[] = [ctx.workspaceId];
      const tuples: string[] = [];
      for (let j = 0; j < batch.length; j++) {
        params.push(batch[j]!.content_hash, `[${vectors[j]!.join(",")}]`);
        tuples.push(`($1, $${params.length - 1}, $${params.length}::vector)`);
      }
      // One statement, sent with its settings; they take the blob guard
      // shared, as a write transaction's first statement does (so
      // dropWorkspace waits for it). In a facade, its transaction.
      const client = ctx.guardedStatementClient();
      try {
        await client.query(
          // The select fails if the blob guard was not taken (a dropped
          // plan), which undoes the insert.
          `WITH ins AS (
             INSERT INTO fs_chunk_embeddings (workspace_id, content_hash, embedding)
             VALUES ${tuples.join(", ")}
             ON CONFLICT (workspace_id, content_hash) DO NOTHING
           )
           SELECT ${PLAN_APPLIED_SQL} AS plan_applied`,
          params
        );
      } catch (error) {
        rethrowMissingEmbeddingTable(error);
      }
      embedded += batch.length;
    }
    return { chunks: total, cacheHits: total - misses.length, embedded };
  }
);

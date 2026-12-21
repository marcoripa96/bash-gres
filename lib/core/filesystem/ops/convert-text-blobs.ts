import type {
  ConvertTextBlobsOptions,
  ConvertTextBlobsResult,
} from "../../types.js";
import { FsError } from "../../types.js";
import { bytesKey, prepareBlob } from "../internals/hashes.js";
import { op } from "./context.js";

/** Bytes of blobs `convertTextBlobs()` reads per transaction, at most. */
const CONVERT_BATCH_BYTES = 16 * 1024 * 1024;

/**
 * Store as text the workspace's binary blobs whose bytes are text (valid
 * UTF-8 without a NUL byte), as every write now stores them: earlier
 * releases stored bytes written as a `Uint8Array` as binary whatever they
 * held, so grep, search and the chunk index skipped them. The bytes, the
 * hash and every read stay the same. Workspace-wide (blobs are shared by
 * every version and path), so it needs a handle on the whole workspace:
 * no `mount`, `exclude` or `rootDir`. Each transaction reads up to
 * `batchSize` binary blobs, at most 16 MiB of them (one blob always),
 * and the next goes on after the last blob read, so a workspace of
 * binary files costs one read of each, never a stall. With `chunking`
 * on, the converted blobs are chunked in the same transaction. Safe to
 * re-run (a run reads every binary blob again) and beside writes.
 * Needs a UTF-8 database.
 */
export const convertTextBlobs = op(
  async (
    ctx,
    options: ConvertTextBlobsOptions = {}
  ): Promise<ConvertTextBlobsResult> => {
    if (!ctx.writable) {
      throw new FsError("EPERM", "read-only file system", "/");
    }
    if (!ctx.wholeWorkspace) {
      throw new FsError(
        "EPERM",
        "convertTextBlobs changes blobs of the whole workspace: use a handle without mount, exclude or rootDir",
        "/"
      );
    }
    const batchSize = options.batchSize ?? 1000;
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new RangeError(
        `convertTextBlobs: batchSize must be a positive integer, got ${batchSize}`
      );
    }
    let after: Uint8Array = new Uint8Array(0);
    let blobs = 0;
    let bytes = 0;
    for (;;) {
      const from = after;
      const batch = await ctx.withWorkspace(async (tx) => {
        // The next binary blobs by hash, cut where their running size
        // passes the byte bound; the bytes are fetched for those only
        // (`binary_data IS NOT NULL` reads no value). Null bytes come back
        // when a concurrent run converted the blob meanwhile.
        const r = await tx.query<{
          hash: Uint8Array;
          binary_data: Uint8Array | null;
          utf8: boolean;
        }>(
          `SELECT w.hash, d.binary_data,
                  current_setting('server_encoding') = 'UTF8' AS utf8
           FROM (
             SELECT c.hash,
                    sum(c.size_bytes) OVER (ORDER BY c.hash) AS run,
                    row_number() OVER (ORDER BY c.hash) AS n
             FROM (
               SELECT hash, size_bytes
               FROM fs_blobs
               WHERE workspace_id = $1 AND hash > $2
                 AND binary_data IS NOT NULL
               ORDER BY hash
               LIMIT $3
             ) c
           ) w
           CROSS JOIN LATERAL (
             SELECT b.binary_data FROM fs_blobs b
             WHERE b.workspace_id = $1 AND b.hash = w.hash
             OFFSET 0
           ) d
           WHERE w.n = 1 OR w.run <= $4
           ORDER BY w.hash`,
          [ctx.workspaceId, from, batchSize, CONVERT_BATCH_BYTES]
        );
        if (r.rows.length > 0 && !r.rows[0]!.utf8) {
          throw new Error(
            "convertTextBlobs needs a UTF-8 database (server_encoding UTF8)"
          );
        }
        const text: { hash: Uint8Array; text: string; size: number }[] = [];
        for (const row of r.rows) {
          if (row.binary_data === null) {
            continue;
          }
          const blob = prepareBlob(row.binary_data);
          if (blob.text !== null) {
            text.push({
              hash: row.hash,
              text: blob.text,
              size: blob.sizeBytes,
            });
          }
        }
        if (text.length === 0) {
          return { last: r.rows.at(-1)?.hash ?? null, converted: 0, size: 0 };
        }
        // Still binary: a concurrent run may have converted it.
        const u = await tx.query<{ hash: Uint8Array }>(
          `UPDATE fs_blobs
           SET content = convert_from(binary_data, 'UTF8'), binary_data = NULL
           WHERE workspace_id = $1
             AND hash = ANY (ARRAY(SELECT decode(h, 'hex') FROM unnest($2::text[]) AS h))
             AND binary_data IS NOT NULL
           RETURNING hash`,
          [ctx.workspaceId, text.map((t) => bytesKey(t.hash))]
        );
        const done = new Set(u.rows.map((row) => bytesKey(row.hash)));
        const mine = text.filter((t) => done.has(bytesKey(t.hash)));
        await ctx.chunkBlobs(tx, mine);
        return {
          last: r.rows.at(-1)!.hash,
          converted: mine.length,
          size: mine.reduce((n, t) => n + t.size, 0),
        };
      });
      if (batch.last === null) {
        return { blobs, bytes };
      }
      blobs += batch.converted;
      bytes += batch.size;
      after = batch.last;
    }
  }
);

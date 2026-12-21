import {
  BLOB_GUARD_HELD_SETTING,
  PLAN_APPLIED_SQL,
} from "../../tx-settings.js";
import type {
  CollectOrphanBlobsOptions,
  CollectOrphanBlobsResult,
} from "../../types.js";
import { bytesKey } from "../internals/hashes.js";
import { op } from "./context.js";
import type { FilesystemOpsContext } from "./context.js";

const DEFAULT_BATCH_SIZE = 1000;
const MAX_BATCH_SIZE = 10_000;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const BACKOFF_START_MS = 10;
const BACKOFF_MAX_MS = 250;

/**
 * Tells whether the handle's client runs inside a transaction someone else
 * opened (a handle built on a Drizzle transaction, say): a transaction-local
 * setting outlives its statement only inside an open transaction; outside
 * one, each statement commits on its own and the setting is gone by the
 * next. Set to "open" ahead of the first candidate query, which reads it
 * back; cleared again when it was found open.
 */
const PROBE_SETTING = "bash_gres.collector_probe";

const sleep = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Blob `b` (of workspace `$1`) is unreferenced and older than the minimum
 * age in `minAgeParam` (milliseconds). The scalar subquery is never pulled up
 * into a join, so each blob gets one (workspace_id, blob_hash) index probe
 * that stops at the first reference (see delete-version).
 */
function orphanSql(minAgeParam: string): string {
  return `b.created_at < now() - ${minAgeParam}::float8 * interval '1 millisecond'
    AND (
      SELECT 1 FROM fs_entries
      WHERE workspace_id = $1 AND blob_hash = b.hash
      LIMIT 1
    ) IS NULL`;
}

/**
 * Delete the workspace's blobs that no `fs_entries` row of any version
 * references and whose `created_at` is older than `minAgeMs`. Their
 * `fs_blob_chunks` rows go by FK cascade; `fs_chunk_embeddings` (keyed by
 * chunk content hash, no FK) keeps its own lifetime.
 *
 * Safe beside concurrent writes. Every write transaction holds the blob guard
 * (`internals/blob-guard.ts`) shared from its first statement to commit. Per
 * batch:
 *   1. candidates, without any lock: up to `batchSize` unreferenced,
 *      old-enough hashes, keyset by hash;
 *   2. a transaction whose settings statement takes the guard exclusive with
 *      `pg_try_advisory_xact_lock` (`TxPlan.blobGuard: "try"`, no shared hold),
 *      which succeeds only while no write transaction in the workspace is
 *      open. It never queues, so writers never wait behind a collector that
 *      is waiting; on failure it backs off and retries until `lockTimeoutMs`;
 *   3. in a new statement of that transaction (a snapshot that sees every
 *      committed write), sent with the settings in one round trip: DELETE
 *      the candidates still unreferenced and still old enough, only when the
 *      try succeeded (BLOB_GUARD_HELD_SETTING).
 * Writers that arrive during step 3 wait for that one DELETE. Cost per batch
 * does not depend on the number of versions: two round trips (the first
 * candidate query also reads the caller-transaction probe back), plus one
 * per retry.
 *
 * Writers on bash-gres 3.2 or earlier do not take the guard: upgrade every
 * process that writes to the workspace before the first call.
 */
export const collectOrphanBlobs = op(
  async <TFs>(
    ctx: FilesystemOpsContext<TFs>,
    opts: CollectOrphanBlobsOptions
  ): Promise<CollectOrphanBlobsResult> => {
    const minAgeMs = opts?.minAgeMs;
    if (
      typeof minAgeMs !== "number" ||
      !Number.isFinite(minAgeMs) ||
      minAgeMs < 0
    ) {
      throw new Error(
        "collectOrphanBlobs: minAgeMs must be a non-negative number"
      );
    }
    const batchSize = Math.min(
      Math.max(1, Math.floor(opts.batchSize ?? DEFAULT_BATCH_SIZE)),
      MAX_BATCH_SIZE
    );
    const lockTimeoutMs = Math.max(
      0,
      opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
    );
    // In a caller's transaction the exclusive lock would last until that
    // transaction commits (stalling every writer meanwhile), and a
    // REPEATABLE READ snapshot could miss references.
    const refuse = () =>
      new Error(
        "collectOrphanBlobs: cannot run inside a transaction (fs.transaction() or a handle built on one)"
      );
    if (ctx.inTransaction) {
      throw refuse();
    }
    // The probe (see `insideCallerTransaction`): set here, read back by the
    // first candidate query.
    await setProbe(ctx, "open");

    const result: CollectOrphanBlobsResult = {
      blobs: 0,
      bytes: 0,
      complete: true,
      batches: 0,
      pending: 0,
    };
    let after: Uint8Array = new Uint8Array(0);
    let first = true;

    for (;;) {
      const from: Uint8Array = after;
      const probe = first
        ? `current_setting('${PROBE_SETTING}', true) AS probe`
        : "NULL::text AS probe";
      // Always one row (the probe), the candidates as further rows.
      const found = await ctx.withReadOnlyWorkspace((tx) =>
        tx.query<{ probe: string | null; hash: Uint8Array | null }>(
          `SELECT ${probe}, c.hash
           FROM (SELECT 1) one
           LEFT JOIN (
             SELECT b.hash FROM fs_blobs b
             WHERE b.workspace_id = $1
               AND b.hash > $2::bytea
               AND ${orphanSql("$3")}
             ORDER BY b.hash
             LIMIT $4
           ) c ON true
           ORDER BY c.hash`,
          [ctx.workspaceId, from, minAgeMs, batchSize]
        )
      );
      if (first && found.rows[0]?.probe === "open") {
        // The setting outlived its statement: a transaction is open.
        await setProbe(ctx, "");
        throw refuse();
      }
      first = false;
      const hashes = found.rows.flatMap((r) => (r.hash ? [r.hash] : []));
      if (hashes.length === 0) {
        return result;
      }
      after = hashes.at(-1)!;

      const deleted = await deleteLocked(ctx, hashes, minAgeMs, lockTimeoutMs);
      if (deleted === null) {
        result.complete = false;
        result.pending = await countPending(ctx, minAgeMs);
        return result;
      }
      result.batches++;
      result.blobs += deleted.blobs;
      result.bytes += deleted.bytes;
      if (hashes.length < batchSize) {
        return result;
      }
    }
  }
);

/** One locked batch; `null` when the guard stayed held past the timeout. */
async function deleteLocked<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  hashes: Uint8Array[],
  minAgeMs: number,
  lockTimeoutMs: number
): Promise<{ blobs: number; bytes: number } | null> {
  const deadline = Date.now() + lockTimeoutMs;
  let backoff = BACKOFF_START_MS;
  for (;;) {
    // One round trip: the settings statement tries the guard exclusive
    // (never queues) without taking it shared, and the delete, a statement
    // of its own in the same transaction, takes its snapshot with the guard
    // held, so it sees every write transaction that could reference these
    // blobs. It deletes nothing when the try failed.
    const out = await ctx.withVersionOp(
      { tryBlobGuard: true },
      async (client) => {
        const r = await client.query<{
          held: boolean;
          n: number | string;
          bytes: number | string;
        }>(
          `WITH deleted AS (
             DELETE FROM fs_blobs b
             WHERE b.workspace_id = $1
               AND current_setting('${BLOB_GUARD_HELD_SETTING}', true) = 'true'
               -- An uncorrelated ARRAY(...) runs once (InitPlan), so this
               -- stays an index condition on fs_blobs_pkey (see delete-version).
               AND b.hash = ANY(
                 ARRAY(SELECT decode(h, 'hex') FROM unnest($2::text[]) AS h)
               )
               AND ${orphanSql("$3")}
             RETURNING b.size_bytes
           )
           SELECT current_setting('${BLOB_GUARD_HELD_SETTING}', true) = 'true'
                    AS held,
                  ${PLAN_APPLIED_SQL} AS plan_applied,
                  COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes
           FROM deleted`,
          [ctx.workspaceId, hashes.map(bytesKey), minAgeMs]
        );
        const row = r.rows[0];
        if (row?.held !== true) {
          return null;
        }
        return { blobs: Number(row.n), bytes: Number(row.bytes) };
      }
    );
    if (out !== null) {
      return out;
    }
    if (Date.now() + backoff > deadline) {
      return null;
    }
    await sleep(backoff);
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }
}

async function countPending<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  minAgeMs: number
): Promise<number> {
  const r = await ctx.withReadOnlyWorkspace((tx) =>
    tx.query<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM fs_blobs b
       WHERE b.workspace_id = $1
         AND ${orphanSql("$2")}`,
      [ctx.workspaceId, minAgeMs]
    )
  );
  return Number(r.rows[0]?.n ?? 0);
}

async function setProbe<TFs>(
  ctx: FilesystemOpsContext<TFs>,
  value: string
): Promise<void> {
  await ctx.withReadOnlyWorkspace((tx) =>
    tx.query(`SELECT set_config('${PROBE_SETTING}', $1, true)`, [value])
  );
}

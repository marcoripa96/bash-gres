import { monotonicNow } from "../../monotonic-now.js";
import { guardsWrite } from "../../tx-settings.js";
import type {
  QueryResult,
  SqlClient,
  SqlParam,
  TxPlan,
  TxSettings,
} from "../../types.js";

/**
 * When the stat cache (`statCacheMs`) may trust what a listing read: no
 * write to the workspace was in flight or finished since. Every writable
 * `PgFileSystem` in the process reports its writes here, per workspace
 * (`clockedSqlClient`), so a write through any handle, a fork or a
 * `versioned()` child included, drops every handle's cached listings of
 * that workspace. Writes from elsewhere (another process, raw SQL) are seen
 * once the cache entry expires.
 *
 * Order comes from `ticks`, a counter, not the clock: a listing taken at
 * tick `t` is valid while no write is in flight and the last one ended
 * before `t`. A workspace's record is dropped once its last write ended
 * longer ago than any cache entry can live (`STAT_CACHE_MAX_MS`), so the
 * map holds only recently written workspaces. A missing record therefore
 * means no write ended within that time, which every live entry postdates.
 */
export const STAT_CACHE_MAX_MS = 1000;

/** Statements tagged with this are reads: they never count as writes. */
export const STAT_READ_TAG = "/* bash-gres:read */";

interface Clock {
  inFlight: number;
  /** `ticks` when the last write ended. */
  lastEnd: number;
  /** `monotonicNow()` when the last write ended. */
  endedAt: number;
}

/** Records past which a finished write sweeps out the expired ones. */
const CLOCK_SWEEP_SIZE = 64;

let ticks = 0;
const clocks = new Map<string, Clock>();

/** A position in write order, taken before a listing's statement is sent. */
export function writeTick(): number {
  ticks += 1;
  return ticks;
}

/** True when no write to `workspaceId` is in flight or ended after `tick`. */
export function unwrittenSince(workspaceId: string, tick: number): boolean {
  const clock = clocks.get(workspaceId);
  return clock === undefined || (clock.inFlight === 0 && clock.lastEnd < tick);
}

function writeStarted(workspaceId: string): void {
  let clock = clocks.get(workspaceId);
  if (!clock) {
    clock = { inFlight: 0, lastEnd: 0, endedAt: 0 };
    clocks.set(workspaceId, clock);
  }
  clock.inFlight += 1;
}

function writeEnded(workspaceId: string): void {
  const clock = clocks.get(workspaceId);
  if (!clock) {
    return;
  }
  clock.inFlight -= 1;
  clock.lastEnd = writeTick();
  clock.endedAt = monotonicNow();
  if (clocks.size > CLOCK_SWEEP_SIZE) {
    const cutoff = clock.endedAt - STAT_CACHE_MAX_MS;
    for (const [ws, c] of clocks) {
      if (c.inFlight === 0 && c.endedAt < cutoff) {
        clocks.delete(ws);
      }
    }
  }
}

/**
 * Run `run` as a write to `workspaceId`: stat caches of the workspace stop
 * trusting their listings from now until it settles. For writes that do
 * not go through a `PgFileSystem` client (`dropWorkspace`).
 */
export async function tracked<T>(
  workspaceId: string,
  run: () => Promise<T>
): Promise<T> {
  writeStarted(workspaceId);
  try {
    return await run();
  } finally {
    writeEnded(workspaceId);
  }
}

/** A statement that cannot write: tagged a read, sent with no write plan. */
function isRead(text: string, plan?: TxPlan): boolean {
  return (
    text.startsWith(STAT_READ_TAG) && plan?.write !== true && !guardsWrite(plan)
  );
}

/**
 * `client` reporting to the write clock: every transaction, and every
 * statement not tagged `STAT_READ_TAG`, counts as a write to `workspaceId`
 * from when it is sent until it settles (after COMMIT). An untagged read
 * only costs cache hits, never correctness. Forwards `queryWithSettings`
 * with its plan.
 */
export function clockedSqlClient(
  client: SqlClient,
  workspaceId: string
): SqlClient {
  const wrapped: SqlClient = {
    query: <T = Record<string, unknown>>(text: string, params?: SqlParam[]) =>
      isRead(text)
        ? client.query<T>(text, params)
        : tracked(workspaceId, () => client.query<T>(text, params)),
    transaction: <U>(fn: (tx: SqlClient) => Promise<U>) =>
      tracked(workspaceId, () => client.transaction(fn)),
  };
  const withSettings = client.queryWithSettings?.bind(client);
  if (withSettings) {
    wrapped.queryWithSettings = <T = Record<string, unknown>>(
      settings: TxSettings,
      text: string,
      params?: SqlParam[],
      plan?: TxPlan
    ): Promise<QueryResult<T>> =>
      isRead(text, plan)
        ? withSettings<T>(settings, text, params, plan)
        : tracked(workspaceId, () =>
            withSettings<T>(settings, text, params, plan)
          );
  }
  return wrapped;
}

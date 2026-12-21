import { AsyncLocalStorage } from "node:async_hooks";

import { monotonicNow } from "./monotonic-now.js";
import type { SqlClient, TraceEvent, TraceOpRef } from "./types.js";
import { wrapSqlClient } from "./wrap-sql-client.js";
import type { SqlClientWrapper } from "./wrap-sql-client.js";

/**
 * Opt-in tracing for `PgFileSystemOptions.trace`. Nothing here runs unless a
 * sink is configured: the constructor only wraps the client and the public
 * methods when one is.
 *
 * Op attribution rides an `AsyncLocalStorage` frame rather than a per-call
 * view object, so concurrent calls on one instance stay apart without
 * splitting the instance's caches (a view would re-resolve the version id and
 * change the very query counts being measured).
 */

type TraceSink = (event: TraceEvent) => void;

interface OpFrame extends TraceOpRef {
  parent: OpFrame | null;
  queries: number;
  sqlMs: number;
}

const currentOp = new AsyncLocalStorage<OpFrame>();

let nextOpId = 1;

function newOpId(): number {
  return nextOpId++;
}

/** Public methods reported as `op` events. Sync helpers are left out. */
const TRACED_METHODS = [
  "init",
  "transaction",
  "readFile",
  "readFiles",
  "readFilesBuffer",
  "readFileBuffer",
  "readFileRange",
  "readFileLines",
  "readFileChunks",
  "writeFile",
  "writeFiles",
  "appendFile",
  "exists",
  "stat",
  "lstat",
  "realpath",
  "mkdir",
  "readdir",
  "readdirWithFileTypes",
  "readdirWithStats",
  "walk",
  "glob",
  "rm",
  "cp",
  "mv",
  "chmod",
  "utimes",
  "symlink",
  "link",
  "readlink",
  "textSearch",
  "semanticSearch",
  "hybridSearch",
  "backfillChunks",
  "convertTextBlobs",
  "indexChunkEmbeddings",
  "getLastModified",
  "getUsage",
  "versioned",
  "diff",
  "diffCount",
  "diffVersions",
  "fork",
  "detach",
  "listHistory",
  "listVersions",
  "deleteVersion",
  "renameVersion",
  "promoteTo",
  "merge",
  "cherryPick",
  "revert",
  "sweepHistory",
  "versionDiff",
] as const;

function emit(sink: TraceSink, event: TraceEvent): void {
  try {
    sink(event);
  } catch {
    // A broken sink must not break the filesystem call it observes.
  }
}

export function traceSqlClient(
  inner: SqlClient,
  sink: TraceSink,
  inTransaction = false
): SqlClient {
  return wrapSqlClient(inner, traceWrapper(sink, inTransaction));
}

function traceWrapper(
  sink: TraceSink,
  inTransaction: boolean
): SqlClientWrapper {
  return {
    async statement(send, { text, params }) {
      const frame = currentOp.getStore() ?? null;
      const op = frame ? { id: frame.id, name: frame.name } : null;
      const t0 = monotonicNow();
      let rows = 0;
      let error: unknown;
      try {
        const r = await send();
        rows = r.rows.length;
        return r;
      } catch (error_) {
        error = error_;
        throw error_;
      } finally {
        const durationMs = monotonicNow() - t0;
        if (frame) {
          frame.queries++;
          frame.sqlMs += durationMs;
        }
        emit(sink, {
          type: "query",
          sql: text,
          paramCount: params.length,
          durationMs,
          rows,
          transaction: inTransaction,
          op,
          ...(error === undefined ? {} : { error }),
        });
      }
    },
    inTransaction: inTransaction ? undefined : traceWrapper(sink, true),
  };
}

/**
 * Shadow each traced public method with an own-property wrapper that opens an
 * op frame for the duration of the call. Methods returning a non-promise
 * (async iterators such as `diffStream`) pass through untraced.
 */
export function traceMethods(target: object, sink: TraceSink): void {
  const record = target as Record<string, unknown>;
  for (const name of TRACED_METHODS) {
    const method = record[name];
    if (typeof method !== "function") {
      continue;
    }
    const original = method as (...args: unknown[]) => unknown;
    record[name] = function traced(this: unknown, ...args: unknown[]) {
      const parent = currentOp.getStore() ?? null;
      const frame: OpFrame = {
        id: newOpId(),
        name,
        parent,
        queries: 0,
        sqlMs: 0,
      };
      const t0 = monotonicNow();
      const finish = (error?: unknown) =>
        emit(sink, {
          type: "op",
          id: frame.id,
          name,
          args: args.filter((a): a is string => typeof a === "string"),
          durationMs: monotonicNow() - t0,
          queries: frame.queries,
          sqlMs: frame.sqlMs,
          parentId: parent?.id ?? null,
          ...(error === undefined ? {} : { error }),
        });
      const result = currentOp.run(frame, () => original.apply(this, args));
      if (!(result instanceof Promise)) {
        return result;
      }
      return result.then(
        (value) => {
          finish();
          return value;
        },
        (error: unknown) => {
          finish(error);
          throw error;
        }
      );
    };
  }
}

import type { SqlClient } from "./types.js";
import { wrapSqlClient } from "./wrap-sql-client.js";

/**
 * Runs one piece of driver I/O. See `PgFileSystemOptions.runIo`.
 */
export type RunIo = <T>(io: () => Promise<T>) => Promise<T>;

/** `client` with every call run through `runIo`, transactions included. */
export function runIoSqlClient(client: SqlClient, runIo: RunIo): SqlClient {
  return wrapSqlClient(client, {
    statement: (send) => runIo(send),
    transaction: (run) => runIo(run),
  });
}

const SANDBOX_HINT =
  "bash-gres: a sandbox blocked the database driver. Inside just-bash, " +
  "pass `runIo: trustedIo` (from bash-gres/just-bash) to PgFileSystem.";

/**
 * A just-bash `SecurityViolationError` raised by the driver, rethrown with
 * the fix in its message (the original stays as `cause`). Anything else is
 * returned unchanged. Core never imports just-bash: the error is matched by
 * name.
 */
export function withSandboxHint(e: unknown): unknown {
  if (e instanceof Error && e.name === "SecurityViolationError") {
    const hinted = new Error(`${SANDBOX_HINT} (${e.message})`, { cause: e });
    hinted.name = "SecurityViolationError";
    return hinted;
  }
  return e;
}

/**
 * `client` with a driver-raised sandbox violation rethrown with the hint.
 * Used when no `runIo` is set; cost is one `.catch` per call.
 */
export function sandboxHintSqlClient(client: SqlClient): SqlClient {
  const hint = <T>(p: Promise<T>): Promise<T> =>
    p.catch((error: unknown) => {
      throw withSandboxHint(error);
    });
  return wrapSqlClient(client, {
    statement: (send) => hint(send()),
    transaction: (run) => hint(run()),
  });
}

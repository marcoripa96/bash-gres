import type {
  QueryResult,
  SqlClient,
  SqlParam,
  TxPlan,
  TxSettings,
} from "./types.js";

/** One statement a wrapped client is asked to send. */
export interface SqlStatementInfo {
  text: string;
  params: SqlParam[];
  /** The plan it is sent with (`queryWithSettings`), if any. */
  plan?: TxPlan;
}

/** What a `wrapSqlClient` wrapper does around the calls it forwards. */
export interface SqlClientWrapper {
  /**
   * Runs one statement: `send` sends it to the wrapped client as asked,
   * through `query` or `queryWithSettings` with its plan.
   */
  statement: <T>(
    send: () => Promise<QueryResult<T>>,
    info: SqlStatementInfo
  ) => Promise<QueryResult<T>>;
  /** Runs one transaction (`run` opens it); default: as is. */
  transaction?: <U>(run: () => Promise<U>) => Promise<U>;
  /**
   * The wrapper for the statements inside a transaction: default, this one;
   * null, the transaction's client unwrapped.
   */
  inTransaction?: SqlClientWrapper | null;
}

/**
 * `client` with `wrapper` around its statements and transactions. It
 * forwards `queryWithSettings` (when the client has it) with all four
 * arguments, plan included, and returns its result as is (`settingsRow`
 * too): a wrapper that drops either makes every read take the slower path,
 * or fails its writes (`PLAN_DROPPED_MESSAGE`). Build SqlClient wrappers on
 * this, not by hand.
 */
export function wrapSqlClient(
  client: SqlClient,
  wrapper: SqlClientWrapper
): SqlClient {
  const inner =
    wrapper.inTransaction === undefined ? wrapper : wrapper.inTransaction;
  const wrapped: SqlClient = {
    query: <T = Record<string, unknown>>(
      text: string,
      params: SqlParam[] = []
    ) =>
      wrapper.statement(() => client.query<T>(text, params), { text, params }),
    transaction: <U>(fn: (tx: SqlClient) => Promise<U>) => {
      const run = () =>
        client.transaction((tx) =>
          fn(inner === null ? tx : wrapSqlClient(tx, inner))
        );
      return wrapper.transaction ? wrapper.transaction(run) : run();
    },
  };
  const withSettings = client.queryWithSettings?.bind(client);
  if (withSettings) {
    wrapped.queryWithSettings = <T = Record<string, unknown>>(
      settings: TxSettings,
      text: string,
      params: SqlParam[] = [],
      plan?: TxPlan
    ): Promise<QueryResult<T>> =>
      wrapper.statement(() => withSettings<T>(settings, text, params, plan), {
        text,
        params,
        plan,
      });
  }
  return wrapped;
}

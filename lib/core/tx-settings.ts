import type { QueryResult, SqlClient, SqlParam, TxSettings } from "./types.js";

/** `SELECT set_config($1, $2, true), ...`: one constant text per setting count. */
export function settingsStatement(settings: TxSettings): {
  text: string;
  params: string[];
} {
  return {
    text: `SELECT ${settings
      .map((_, i) => `set_config($${2 * i + 1}, $${2 * i + 2}, true)`)
      .join(", ")}`,
    params: settings.flat(),
  };
}

const hex = (s: string): string =>
  Array.from(new TextEncoder().encode(s), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");

/**
 * The same statement without parameters, for the simple protocol (so it can
 * share a message with BEGIN). Names and values travel hex-encoded: only
 * [0-9a-f] from the caller reaches the SQL text, whatever the server's
 * quoting settings.
 */
export function settingsLiteralSql(settings: TxSettings): string {
  const lit = (s: string) => `convert_from(decode('${hex(s)}', 'hex'), 'UTF8')`;
  return `SELECT ${settings
    .map(([name, value]) => `set_config(${lit(name)}, ${lit(value)}, true)`)
    .join(", ")}`;
}

/** `client.queryWithSettings`, or the plain transaction when the client has none. */
export function queryWithSettings<T>(
  client: SqlClient,
  settings: TxSettings,
  text: string,
  params: SqlParam[] = []
): Promise<QueryResult<T>> {
  if (client.queryWithSettings) {
    return client.queryWithSettings<T>(settings, text, params);
  }
  const s = settingsStatement(settings);
  return client.transaction(async (tx) => {
    await tx.query(s.text, s.params);
    return tx.query<T>(text, params);
  });
}

import {
  BLOB_GUARD_LOCK_KEY,
  QUOTA_LOCK_KEY,
} from "./filesystem/internals/blob-guard.js";
import type { QueryResult, SqlClient, SqlParam, TxSettings } from "./types.js";

/**
 * Pseudo-setting: its value names a workspace whose blob guard the settings
 * statement takes shared (`FROM (SELECT pg_advisory_xact_lock_shared(...))`),
 * besides setting it as a harmless custom GUC. The guard is then held before
 * the statement sent with the settings takes its snapshot, which a `_ws` CTE
 * inside that statement cannot do (the snapshot comes first). One-statement
 * writes that copy a blob hash from an entry they read (cp, mv) need that.
 */
export const BLOB_GUARD_SETTING = "bash_gres.blob_guard";

/**
 * Pseudo-setting, never sent to `set_config`: its value is a version id of
 * the `app.workspace_id` workspace, whose `fs_versions` row a statement of
 * its own locks FOR NO KEY UPDATE after the settings statement (it needs
 * them: RLS reads `app.workspace_id`) and before the statement sent with the
 * settings. That statement's snapshot then comes after every write to the
 * version that committed before the lock was granted, and no other write to
 * it commits until the transaction ends: the one-statement mutations
 * (`FsFusedWritesBase`) never decide from a stale row. Lock order: blob
 * guard (settings statement), version row, then the statement's entry and
 * blob rows. Adapters send the three in one round trip where they pipeline.
 */
export const VERSION_LOCK_SETTING = "bash_gres.lock_version";

/**
 * Pseudo-setting: its value names a workspace whose byte quota lock
 * (`pg_advisory_xact_lock(hashtext(ws), -1)`, the lock `lockWorkspaceQuota`
 * takes) the settings statement takes exclusive, in its select list, so
 * after the blob guard in its FROM and before the version row lock
 * (VERSION_LOCK_SETTING): the order of the transactional writes (blob
 * guard, quota lock, version row). Set as a harmless custom GUC as well.
 */
export const QUOTA_LOCK_SETTING = "bash_gres.quota_lock";

export interface SettingsStatement {
  text: string;
  params: string[];
}

/** The quota lock (QUOTA_LOCK_SETTING) as a select-list item, or "". */
function quotaItem(settings: TxSettings, value: (i: number) => string): string {
  const i = settings.findIndex(([name]) => name === QUOTA_LOCK_SETTING);
  return i < 0
    ? ""
    : `, pg_advisory_xact_lock(hashtext(${value(i)}), ${QUOTA_LOCK_KEY}) IS NULL`;
}

function guardFrom(settings: TxSettings, value: (i: number) => string): string {
  const i = settings.findIndex(([name]) => name === BLOB_GUARD_SETTING);
  return i < 0
    ? ""
    : ` FROM (SELECT pg_advisory_xact_lock_shared(hashtext(${value(i)}), ${BLOB_GUARD_LOCK_KEY})) AS blob_guard`;
}

/** The settings, and the version row to lock (VERSION_LOCK_SETTING), apart. */
function splitLock(settings: TxSettings): {
  set: TxSettings;
  lock: { workspace: string; versionId: string } | null;
} {
  const at = settings.findIndex(([name]) => name === VERSION_LOCK_SETTING);
  if (at === -1) {
    return { set: settings, lock: null };
  }
  const [, versionId] = settings[at]!;
  const workspace = settings.find(([name]) => name === "app.workspace_id")?.[1];
  // Only digits reach the literal form's SQL text.
  if (workspace === undefined || !/^[1-9]\d{0,18}$/u.test(versionId)) {
    throw new Error(`invalid ${VERSION_LOCK_SETTING} setting`);
  }
  return {
    set: settings.filter((_, i) => i !== at),
    lock: { workspace, versionId },
  };
}

const lockSql = (workspace: string, versionId: string): string =>
  `SELECT 1 FROM fs_versions WHERE workspace_id = ${workspace} AND id = ${versionId} FOR NO KEY UPDATE`;

/**
 * The statements that open a settings transaction, in order: `SELECT
 * set_config($1, $2, true), ...` (one constant text per setting count),
 * then the version-row lock when VERSION_LOCK_SETTING is present.
 */
export function settingsStatements(settings: TxSettings): SettingsStatement[] {
  const { set, lock } = splitLock(settings);
  const statements: SettingsStatement[] = [
    {
      text: `SELECT ${set
        .map((_, i) => `set_config($${2 * i + 1}, $${2 * i + 2}, true)`)
        .join(", ")}${quotaItem(set, (i) => `$${2 * i + 2}`)}${guardFrom(
        set,
        (i) => `$${2 * i + 2}`
      )}`,
      params: set.flat(),
    },
  ];
  if (lock) {
    statements.push({
      text: lockSql("$1", "$2::bigint"),
      params: [lock.workspace, lock.versionId],
    });
  }
  return statements;
}

const hex = (s: string): string =>
  Array.from(new TextEncoder().encode(s), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");

/**
 * The same statements without parameters, `;`-separated, for the simple
 * protocol (so they can share a message with BEGIN). Names and values
 * travel hex-encoded: only [0-9a-f] from the caller reaches the SQL text,
 * whatever the server's quoting settings (a version id is checked to be
 * digits).
 */
export function settingsLiteralSql(settings: TxSettings): string {
  const { set, lock } = splitLock(settings);
  const lit = (s: string) => `convert_from(decode('${hex(s)}', 'hex'), 'UTF8')`;
  const text = `SELECT ${set
    .map(([name, value]) => `set_config(${lit(name)}, ${lit(value)}, true)`)
    .join(", ")}${quotaItem(set, (i) => lit(set[i]![1]))}${guardFrom(set, (i) =>
    lit(set[i]![1])
  )}`;
  return lock
    ? `${text}; ${lockSql(lit(lock.workspace), lock.versionId)}`
    : text;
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
  return client.transaction(async (tx) => {
    for (const s of settingsStatements(settings)) {
      await tx.query(s.text, s.params);
    }
    return tx.query<T>(text, params);
  });
}

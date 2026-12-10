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

/**
 * Pseudo-setting: its value names a workspace whose blob guard the settings
 * statement tries to take exclusive (`pg_try_advisory_xact_lock`, never
 * waits), after the set_config calls; the outcome ('true' / 'false') goes
 * to BLOB_GUARD_HELD_SETTING, transaction-locally. A statement sent with
 * the settings that deletes blobs reads it: when 'true', no other write
 * transaction in the workspace is open and none can start before it ends,
 * so its snapshot (taken after the settings statement) sees every entry
 * that could reference a blob. Also set as a harmless custom GUC.
 */
export const BLOB_GUARD_TRY_SETTING = "bash_gres.blob_guard_try";

/** Where the settings statement puts BLOB_GUARD_TRY_SETTING's outcome. */
export const BLOB_GUARD_HELD_SETTING = "bash_gres.blob_guard_held";

/**
 * Setting that marks a statement sent with its settings as a write that
 * locks no version row (`fork`, `freeze`, `renameVersion`, ...; see
 * `FsFusedWritesBase.versionOpClient`). Set as a harmless custom GUC; an
 * adapter resolves such a statement after its COMMIT, as it does a write
 * that locks its version row (`awaitsCommit`), so a read on another
 * connection sees what it wrote.
 */
export const WRITE_SETTING = "bash_gres.write";

/**
 * Pseudo-setting: its value names a function signature (`fs_grep_probe(...)`)
 * whose existence every statement the settings send ahead of the query
 * reports, as the column `probe_fn` (`to_regprocedure(value) IS NOT NULL`),
 * so it comes back in `settingsRow` with the query's own round trip. Set as
 * a harmless custom GUC as well. grep learns from it whether it may name the
 * function in its next statements.
 */
export const PROBE_FUNCTION_CHECK_SETTING = "bash_gres.probe_function";

/**
 * Settings that carry the handle's version and version root ids to the
 * statement sent with the settings when the handle has not resolved them (a
 * new handle). That statement names its version through `versionIdSql`
 * (`COALESCE($n::bigint, <setting>)`) and sends NULL in `$n`. The version
 * statement (VERSION_RESOLVE_*) sets them; a handle that has resolved the
 * ids sends them as plain settings to run such a statement again. Empty
 * when the version statement found no row.
 */
export const VERSION_ID_SETTING = "bash_gres.version_id";
export const VERSION_ROOT_ID_SETTING = "bash_gres.version_root_id";

/**
 * Pseudo-settings, never sent to `set_config`: they ask for the version
 * statement, a statement of its own after the settings statement (RLS reads
 * `app.workspace_id`) and before the statement sent with the settings. It
 * looks up the version root by path (VERSION_RESOLVE_ROOT_SETTING, ltree
 * text), and the version under it by live label
 * (VERSION_RESOLVE_LABEL_SETTING) or by id (VERSION_RESOLVE_ID_SETTING); it
 * sets VERSION_ID_SETTING and VERSION_ROOT_ID_SETTING transaction-locally
 * and returns `root_id`, `version_id` and `label` (NULL where nothing was
 * found) as its one row, which `queryWithSettings` returns as
 * `settingsRow`. With VERSION_RESOLVE_LOCK_SETTING ("on") it also locks the
 * version row FOR NO KEY UPDATE, as VERSION_LOCK_SETTING does for a known
 * id: a one-statement write on a handle that has not resolved its version.
 */
export const VERSION_RESOLVE_ROOT_SETTING = "bash_gres.resolve_root";
export const VERSION_RESOLVE_LABEL_SETTING = "bash_gres.resolve_label";
export const VERSION_RESOLVE_ID_SETTING = "bash_gres.resolve_id";
export const VERSION_RESOLVE_LOCK_SETTING = "bash_gres.resolve_lock";

const VERSION_PSEUDO_SETTINGS = new Set([
  VERSION_LOCK_SETTING,
  VERSION_RESOLVE_ROOT_SETTING,
  VERSION_RESOLVE_LABEL_SETTING,
  VERSION_RESOLVE_ID_SETTING,
  VERSION_RESOLVE_LOCK_SETTING,
]);

export interface SettingsStatement {
  text: string;
  params: string[];
}

/** The quota lock (QUOTA_LOCK_SETTING) as a select-list item, or "". */
function quotaItem(settings: TxSettings, value: (i: number) => string): string {
  const i = settings.findIndex(([name]) => name === QUOTA_LOCK_SETTING);
  return i === -1
    ? ""
    : `, pg_advisory_xact_lock(hashtext(${value(i)}), ${QUOTA_LOCK_KEY}) IS NULL`;
}

/** The exclusive try (BLOB_GUARD_TRY_SETTING) as a select-list item, or "". */
function guardTryItem(
  settings: TxSettings,
  value: (i: number) => string
): string {
  const i = settings.findIndex(([name]) => name === BLOB_GUARD_TRY_SETTING);
  return i === -1
    ? ""
    : `, set_config('${BLOB_GUARD_HELD_SETTING}', pg_try_advisory_xact_lock(hashtext(${value(i)}), ${BLOB_GUARD_LOCK_KEY})::text, true)`;
}

/** The probe function check (PROBE_FUNCTION_CHECK_SETTING) as a select-list item, or "". */
function probeItem(settings: TxSettings, value: (i: number) => string): string {
  const i = settings.findIndex(
    ([name]) => name === PROBE_FUNCTION_CHECK_SETTING
  );
  return i === -1
    ? ""
    : `, to_regprocedure(${value(i)}) IS NOT NULL AS probe_fn`;
}

function guardFrom(settings: TxSettings, value: (i: number) => string): string {
  const i = settings.findIndex(([name]) => name === BLOB_GUARD_SETTING);
  return i === -1
    ? ""
    : ` FROM (SELECT pg_advisory_xact_lock_shared(hashtext(${value(i)}), ${BLOB_GUARD_LOCK_KEY})) AS blob_guard`;
}

/**
 * Whether `settings` lock a version row (by id, or as the version statement
 * resolves it): the settings of a one-statement write, which an adapter
 * resolves after its COMMIT.
 */
export function locksVersionRow(settings: TxSettings): boolean {
  return settings.some(
    ([name]) =>
      name === VERSION_LOCK_SETTING || name === VERSION_RESOLVE_LOCK_SETTING
  );
}

/**
 * Whether `settings` belong to a write (`locksVersionRow`, or
 * WRITE_SETTING): an adapter resolves the statement after its COMMIT.
 */
export function awaitsCommit(settings: TxSettings): boolean {
  return (
    locksVersionRow(settings) ||
    settings.some(([name]) => name === WRITE_SETTING)
  );
}

interface ResolveStatement {
  workspace: string;
  root: string;
  by: "label" | "id";
  key: string;
  lock: boolean;
}

type VersionStatement =
  | { kind: "lock"; workspace: string; versionId: string }
  | ({ kind: "resolve" } & ResolveStatement);

// Only digits reach the literal form's SQL text.
const isId = (v: string | undefined): v is string =>
  v !== undefined && /^[1-9]\d{0,18}$/u.test(v);

/** The settings, and the version statement (VERSION_LOCK_*, VERSION_RESOLVE_*), apart. */
function splitVersionStatement(settings: TxSettings): {
  set: TxSettings;
  version: VersionStatement | null;
} {
  if (!settings.some(([name]) => VERSION_PSEUDO_SETTINGS.has(name))) {
    return { set: settings, version: null };
  }
  const value = (name: string) => settings.find(([n]) => n === name)?.[1];
  const set = settings.filter(([name]) => !VERSION_PSEUDO_SETTINGS.has(name));
  const workspace = value("app.workspace_id");
  const lockId = value(VERSION_LOCK_SETTING);
  const root = value(VERSION_RESOLVE_ROOT_SETTING);
  const label = value(VERSION_RESOLVE_LABEL_SETTING);
  const id = value(VERSION_RESOLVE_ID_SETTING);
  const lock = value(VERSION_RESOLVE_LOCK_SETTING);
  if (workspace !== undefined && root === undefined) {
    if (
      label === undefined &&
      id === undefined &&
      lock === undefined &&
      isId(lockId)
    ) {
      return { set, version: { kind: "lock", workspace, versionId: lockId } };
    }
  } else if (
    workspace !== undefined &&
    root !== undefined &&
    lockId === undefined &&
    (lock === undefined || lock === "on")
  ) {
    if (label !== undefined && id === undefined) {
      return {
        set,
        version: {
          kind: "resolve",
          workspace,
          root,
          by: "label",
          key: label,
          lock: lock === "on",
        },
      };
    }
    if (label === undefined && isId(id)) {
      return {
        set,
        version: {
          kind: "resolve",
          workspace,
          root,
          by: "id",
          key: id,
          lock: lock === "on",
        },
      };
    }
  }
  throw new Error("invalid version statement settings");
}

const lockSql = (workspace: string, versionId: string, probe: string): string =>
  `SELECT 1${probe} FROM fs_versions WHERE workspace_id = ${workspace} AND id = ${versionId} FOR NO KEY UPDATE`;

/**
 * The version statement of a handle that has not resolved its version (see
 * VERSION_RESOLVE_ROOT_SETTING): one row, always. `workspace`, `root` and
 * `key` are SQL expressions (text; `key` a bigint for an id).
 */
function resolveSql(
  r: ResolveStatement,
  workspace: string,
  root: string,
  key: string,
  probe: string
): string {
  const match =
    r.by === "label" ? `label = ${key} AND deleted_at IS NULL` : `id = ${key}`;
  return `WITH r AS MATERIALIZED (
  SELECT id FROM fs_version_roots WHERE workspace_id = ${workspace} AND path = ${root}::ltree
), v AS MATERIALIZED (
  SELECT id, label FROM fs_versions
  WHERE workspace_id = ${workspace} AND version_root_id = (SELECT id FROM r) AND ${match}${
    r.lock ? "\n  FOR NO KEY UPDATE" : ""
  }
)
SELECT ids.root_id, ids.version_id, ids.label,
       set_config('${VERSION_ROOT_ID_SETTING}', COALESCE(ids.root_id::text, ''), true) AS root_setting,
       set_config('${VERSION_ID_SETTING}', COALESCE(ids.version_id::text, ''), true) AS version_setting${probe}
FROM (SELECT (SELECT id FROM r) AS root_id, (SELECT id FROM v) AS version_id,
             (SELECT label FROM v) AS label) AS ids`;
}

/**
 * The statements that open a settings transaction, in order: `SELECT
 * set_config($1, $2, true), ...` (one constant text per setting count),
 * then the version statement when the settings ask for one (the version-row
 * lock, VERSION_LOCK_SETTING, or the resolution, VERSION_RESOLVE_*).
 */
export function settingsStatements(settings: TxSettings): SettingsStatement[] {
  const { set, version } = splitVersionStatement(settings);
  const statements: SettingsStatement[] = [
    {
      text: `SELECT ${set
        .map((_, i) => `set_config($${2 * i + 1}, $${2 * i + 2}, true)`)
        .join(", ")}${quotaItem(set, (i) => `$${2 * i + 2}`)}${guardTryItem(
        set,
        (i) => `$${2 * i + 2}`
      )}${probeItem(set, (i) => `$${2 * i + 2}`)}${guardFrom(
        set,
        (i) => `$${2 * i + 2}`
      )}`,
      params: set.flat(),
    },
  ];
  // The probe check goes in the version statement too: settingsRow is the
  // last statement's row.
  const probeAt = (n: number) => probeItem(set, () => `$${n}`);
  const probeParam = probeAt(1) === "" ? [] : [probeValue(set)];
  if (version?.kind === "lock") {
    statements.push({
      text: lockSql("$1", "$2::bigint", probeAt(3)),
      params: [version.workspace, version.versionId, ...probeParam],
    });
  } else if (version) {
    statements.push({
      text: resolveSql(
        version,
        "$1",
        "$2",
        version.by === "label" ? "$3::text" : "$3::bigint",
        probeAt(4)
      ),
      params: [version.workspace, version.root, version.key, ...probeParam],
    });
  }
  return statements;
}

/** The value of PROBE_FUNCTION_CHECK_SETTING in `set` (present). */
function probeValue(set: TxSettings): string {
  return set.find(([name]) => name === PROBE_FUNCTION_CHECK_SETTING)![1];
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
  const { set, version } = splitVersionStatement(settings);
  const lit = (s: string) => `convert_from(decode('${hex(s)}', 'hex'), 'UTF8')`;
  const value = (i: number) => lit(set[i]![1]);
  const probe = probeItem(set, value);
  const text = `SELECT ${set
    .map(([name, v]) => `set_config(${lit(name)}, ${lit(v)}, true)`)
    .join(
      ", "
    )}${quotaItem(set, value)}${guardTryItem(set, value)}${probe}${guardFrom(set, value)}`;
  if (version?.kind === "lock") {
    return `${text}; ${lockSql(lit(version.workspace), version.versionId, probe)}`;
  }
  if (version) {
    return `${text}; ${resolveSql(
      version,
      lit(version.workspace),
      lit(version.root),
      version.by === "label" ? lit(version.key) : version.key,
      probe
    )}`;
  }
  return text;
}

/**
 * The first row of `rows` (a driver's row array), or null: an adapter's
 * `settingsRow` from the last statement it sent ahead of the query.
 */
export function firstRow(rows: unknown): Record<string, unknown> | null {
  const first: unknown = Array.isArray(rows) ? rows[0] : undefined;
  return typeof first === "object" && first !== null
    ? (first as Record<string, unknown>)
    : null;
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
    let settingsRow: Record<string, unknown> | null = null;
    for (const s of settingsStatements(settings)) {
      const r = await tx.query(s.text, s.params);
      settingsRow = firstRow(r.rows);
    }
    const result = await tx.query<T>(text, params);
    return { ...result, settingsRow };
  });
}

import {
  BLOB_GUARD_LOCK_KEY,
  blobGuardFrom,
  QUOTA_LOCK_KEY,
} from "./filesystem/internals/blob-guard.js";
import type {
  QueryResult,
  SqlClient,
  SqlParam,
  TxPlan,
  TxSettings,
  TxVersionStatement,
} from "./types.js";

/** Where the settings statement puts the outcome of `TxPlan.blobGuard: "try"`. */
export const BLOB_GUARD_HELD_SETTING = "bash_gres.blob_guard_held";

/**
 * Settings that carry the handle's version and version root ids to the
 * statement sent with the settings when the handle has not resolved them (a
 * new handle). That statement names its version through `versionIdSql`
 * (`COALESCE($n::bigint, <setting>)`) and sends NULL in `$n`. The version
 * statement (`TxPlan.version`, `label` / `id`) sets them; a handle that has
 * resolved the ids sends them as plain settings to run such a statement
 * again. Empty when the version statement found no row.
 */
export const VERSION_ID_SETTING = "bash_gres.version_id";
export const VERSION_ROOT_ID_SETTING = "bash_gres.version_root_id";

const WORKSPACE_SETTING = "app.workspace_id";

/**
 * Plan check. A plan that takes a lock or the blob guard (`guardsWrite`)
 * goes with PLAN_SETTING among the settings (`planSettings`, added by the
 * core ahead of any wrapper), and its rendered SQL sets
 * PLAN_APPLIED_SETTING. A statement that depends on the plan tests both
 * (`PLAN_APPLIED_SQL`): a wrapper that forwards the settings but drops the
 * plan leaves the first set and the second not, and the statement fails
 * before it writes anything.
 */
export const PLAN_SETTING = "bash_gres.plan";
const PLAN_APPLIED_SETTING = "bash_gres.plan_applied";

/** The error a statement raises when its plan was dropped. */
export const PLAN_DROPPED_MESSAGE =
  "queryWithSettings dropped its plan: a SqlClient wrapper must forward the 4th argument";

/**
 * SQL boolean for a write's gate: true unless the settings expect a plan
 * that was not applied; then it raises (a text that is not a boolean, cast
 * at run time: the ELSE branch is not a constant, so a generic plan never
 * evaluates it), which aborts the statement and everything it wrote. True
 * in a transaction, where neither setting is set.
 */
export const PLAN_APPLIED_SQL = `CASE WHEN COALESCE(current_setting('${PLAN_SETTING}', true), '') = ''
              OR COALESCE(current_setting('${PLAN_APPLIED_SETTING}', true), '') <> ''
            THEN true
            ELSE concat(current_setting('${PLAN_APPLIED_SETTING}', true), '${PLAN_DROPPED_MESSAGE}')::boolean END`;

/**
 * Whether `plan` takes a lock or the blob guard, which the statements sent
 * with it rely on (they test PLAN_APPLIED_SQL).
 */
export function guardsWrite(plan: TxPlan | undefined): boolean {
  return (
    plan !== undefined &&
    (plan.blobGuard !== undefined ||
      plan.quota === true ||
      locksVersionRow(plan))
  );
}

/** The settings that make a statement sent with `plan` check it was applied. */
export function planSettings(plan: TxPlan | undefined): TxSettings {
  return guardsWrite(plan) ? [[PLAN_SETTING, "on"]] : [];
}

/** Whether `error` is a statement's PLAN_APPLIED_SQL refusing a dropped plan. */
export function isPlanDropped(error: unknown): boolean {
  return error instanceof Error && error.message.includes(PLAN_DROPPED_MESSAGE);
}

/**
 * Try the blob guard exclusive without waiting and record the outcome
 * ('true' / 'false') in BLOB_GUARD_HELD_SETTING; `workspace` is a SQL
 * expression.
 */
export function blobGuardTrySql(workspace: string): string {
  return `set_config('${BLOB_GUARD_HELD_SETTING}', pg_try_advisory_xact_lock(hashtext(${workspace}), ${BLOB_GUARD_LOCK_KEY})::text, true)`;
}

/** `TxPlan.probe` as a select-list item; `fn` is a SQL expression. */
const probeItem = (fn: string): string =>
  `, to_regprocedure(${fn}) IS NOT NULL AS probe_fn`;

/**
 * The plan's parts of the settings statement, in statement order (select
 * list, then FROM): each takes one value (`value`: undefined when the plan
 * does not ask for it; `ws` reads the workspace from the settings) and renders
 * it from its SQL expression.
 */
const PLAN_ITEMS: readonly {
  value: (plan: TxPlan, ws: () => string) => string | undefined;
  sql: (expr: string) => string;
}[] = [
  {
    value: (p) => (guardsWrite(p) ? "on" : undefined),
    sql: (x) => `, set_config('${PLAN_APPLIED_SETTING}', ${x}, true)`,
  },
  {
    value: (p, ws) => (p.quota === true ? ws() : undefined),
    sql: (x) =>
      `, pg_advisory_xact_lock(hashtext(${x}), ${QUOTA_LOCK_KEY}) IS NULL`,
  },
  {
    value: (p, ws) => (p.blobGuard === "try" ? ws() : undefined),
    sql: (x) => `, ${blobGuardTrySql(x)}`,
  },
  { value: (p) => p.probe, sql: probeItem },
  {
    value: (p, ws) => (p.blobGuard === "shared" ? ws() : undefined),
    sql: (x) => ` FROM ${blobGuardFrom(x)}`,
  },
];

/** The workspace the plan acts on: the settings' `app.workspace_id`. */
function workspaceOf(settings: TxSettings): string {
  const value = settings.find(([name]) => name === WORKSPACE_SETTING)?.[1];
  if (value === undefined) {
    throw new Error(`TxPlan: ${WORKSPACE_SETTING} is not among the settings`);
  }
  return value;
}

/** The plan's parts of the settings statement; `expr` spells each value. */
function planSql(
  settings: TxSettings,
  plan: TxPlan,
  expr: (value: string) => string
): string {
  const ws = () => workspaceOf(settings);
  let sql = "";
  for (const item of PLAN_ITEMS) {
    const value = item.value(plan, ws);
    if (value !== undefined) {
      sql += item.sql(expr(value));
    }
  }
  return sql;
}

/**
 * Whether `plan` locks a version row (by id, or as the version statement
 * resolves it): a one-statement write, which an adapter resolves after its
 * COMMIT.
 */
export function locksVersionRow(plan: TxPlan | undefined): boolean {
  const v = plan?.version;
  return v !== undefined && (v.kind === "lock" || v.lock);
}

/**
 * Whether `plan` belongs to a write (`locksVersionRow`, or `write`): an
 * adapter resolves the statement after its COMMIT.
 */
export function awaitsCommit(plan: TxPlan | undefined): boolean {
  return plan?.write === true || locksVersionRow(plan);
}

/** A version id as SQL text: only digits reach the literal form. */
function idText(id: number): string {
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new Error(`TxPlan: invalid version id ${id}`);
  }
  return String(id);
}

const lockSql = (workspace: string, versionId: string, probe: string): string =>
  `SELECT 1${probe} FROM fs_versions WHERE workspace_id = ${workspace} AND id = ${versionId} FOR NO KEY UPDATE`;

/**
 * The version statement of a handle that has not resolved its version
 * (`TxPlan.version`, `label` / `id`): one row, always. `workspace`, `root`
 * and `key` are SQL expressions (text; `key` a bigint for an id).
 */
function resolveSql(
  v: Exclude<TxVersionStatement, { kind: "lock" }>,
  workspace: string,
  root: string,
  key: string,
  probe: string
): string {
  const match =
    v.kind === "label"
      ? `label = ${key} AND deleted_at IS NULL`
      : `id = ${key}`;
  return `WITH r AS MATERIALIZED (
  SELECT id FROM fs_version_roots WHERE workspace_id = ${workspace} AND path = ${root}::ltree
), v AS MATERIALIZED (
  SELECT id, label FROM fs_versions
  WHERE workspace_id = ${workspace} AND version_root_id = (SELECT id FROM r) AND ${match}${
    v.lock ? "\n  FOR NO KEY UPDATE" : ""
  }
)
SELECT ids.root_id, ids.version_id, ids.label,
       set_config('${VERSION_ROOT_ID_SETTING}', COALESCE(ids.root_id::text, ''), true) AS root_setting,
       set_config('${VERSION_ID_SETTING}', COALESCE(ids.version_id::text, ''), true) AS version_setting${probe}
FROM (SELECT (SELECT id FROM r) AS root_id, (SELECT id FROM v) AS version_id,
             (SELECT label FROM v) AS label) AS ids`;
}

export interface SettingsStatement {
  text: string;
  params: string[];
}

/**
 * The statements that open a settings transaction, in order: `SELECT
 * set_config($1, $2, true), ...` (one constant text per setting count and
 * plan shape) with the plan's locks and probe check, then the version
 * statement when the plan has one (`TxPlan.version`).
 */
export function settingsStatements(
  settings: TxSettings,
  plan?: TxPlan
): SettingsStatement[] {
  const params = settings.flat();
  let text = `SELECT ${settings
    .map((_, i) => `set_config($${2 * i + 1}, $${2 * i + 2}, true)`)
    .join(", ")}`;
  if (plan === undefined) {
    return [{ text, params }];
  }
  text += planSql(settings, plan, (value) => {
    params.push(value);
    return `$${params.length}`;
  });
  const statements: SettingsStatement[] = [{ text, params }];
  const v = plan.version;
  if (v === undefined) {
    return statements;
  }
  // The probe check goes in the version statement too: settingsRow is the
  // last statement's row.
  const probeParam = plan.probe === undefined ? [] : [plan.probe];
  const probeAt = (n: number) =>
    plan.probe === undefined ? "" : probeItem(`$${n}`);
  const workspace = workspaceOf(settings);
  if (v.kind === "lock") {
    statements.push({
      text: lockSql("$1", "$2::bigint", probeAt(3)),
      params: [workspace, idText(v.versionId), ...probeParam],
    });
  } else {
    statements.push({
      text: resolveSql(
        v,
        "$1",
        "$2",
        v.kind === "label" ? "$3::text" : "$3::bigint",
        probeAt(4)
      ),
      params: [
        workspace,
        v.root,
        v.kind === "label" ? v.label : idText(v.versionId),
        ...probeParam,
      ],
    });
  }
  return statements;
}

const hex = (s: string): string =>
  Array.from(new TextEncoder().encode(s), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");

/** `s` as a SQL text literal built from hex digits only. */
const lit = (s: string): string =>
  `convert_from(decode('${hex(s)}', 'hex'), 'UTF8')`;

/**
 * The same statements without parameters, `;`-separated, for the simple
 * protocol (so they can share a message with BEGIN). Names and values
 * travel hex-encoded: only [0-9a-f] from the caller reaches the SQL text,
 * whatever the server's quoting settings (a version id is checked to be
 * an integer).
 */
export function settingsLiteralSql(
  settings: TxSettings,
  plan?: TxPlan
): string {
  const text = `SELECT ${settings
    .map(([name, v]) => `set_config(${lit(name)}, ${lit(v)}, true)`)
    .join(", ")}${plan === undefined ? "" : planSql(settings, plan, lit)}`;
  const v = plan?.version;
  if (v === undefined) {
    return text;
  }
  const probe = plan?.probe === undefined ? "" : probeItem(lit(plan.probe));
  const workspace = lit(workspaceOf(settings));
  if (v.kind === "lock") {
    return `${text}; ${lockSql(workspace, idText(v.versionId), probe)}`;
  }
  return `${text}; ${resolveSql(
    v,
    workspace,
    lit(v.root),
    v.kind === "label" ? lit(v.label) : idText(v.versionId),
    probe
  )}`;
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

/**
 * The values of statements an adapter sent together (`Promise.allSettled`
 * over them, in wire order); throws the first one's error that failed.
 */
export function settledValues<T>(
  settled: readonly PromiseSettledResult<T>[]
): T[] {
  return settled.map((one) => {
    if (one.status === "rejected") {
      throw one.reason;
    }
    return one.value;
  });
}

/**
 * BEGIN and the statements that open a settings transaction as one
 * simple-protocol message, for an adapter that sends the query
 * unprepared: there a parameterized statement costs a Describe round trip
 * and holds the pipeline, while this message has no parameters.
 */
export function beginWithSettingsSql(
  settings: TxSettings,
  plan?: TxPlan
): string {
  return `BEGIN; ${settingsLiteralSql(settings, plan)}`;
}

/**
 * `settingsRow` from the reply to `beginWithSettingsSql`: drivers return a
 * multi-statement message as one result per statement (a row array, or an
 * object with `rows`), and the row is the first of the last one.
 */
export function beginWithSettingsRow(
  results: unknown
): Record<string, unknown> | null {
  const last: unknown = Array.isArray(results) ? results.at(-1) : results;
  if (Array.isArray(last)) {
    return firstRow(last);
  }
  return typeof last === "object" && last !== null && "rows" in last
    ? firstRow(last.rows)
    : null;
}

/** `client.queryWithSettings`, or the plain transaction when the client has none. */
export function queryWithSettings<T>(
  client: SqlClient,
  settings: TxSettings,
  text: string,
  params: SqlParam[] = [],
  plan?: TxPlan
): Promise<QueryResult<T>> {
  if (client.queryWithSettings) {
    return client.queryWithSettings<T>(settings, text, params, plan);
  }
  return client.transaction(async (tx) => {
    let settingsRow: Record<string, unknown> | null = null;
    for (const s of settingsStatements(settings, plan)) {
      const r = await tx.query(s.text, s.params);
      settingsRow = firstRow(r.rows);
    }
    const result = await tx.query<T>(text, params);
    return { ...result, settingsRow };
  });
}

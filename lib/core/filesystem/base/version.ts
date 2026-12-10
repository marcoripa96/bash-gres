import { pathToLtree } from "../../path-encoding.js";
import {
  BLOB_GUARD_SETTING,
  QUOTA_LOCK_SETTING,
  VERSION_ID_SETTING,
  VERSION_LOCK_SETTING,
  VERSION_RESOLVE_ID_SETTING,
  VERSION_RESOLVE_LABEL_SETTING,
  VERSION_RESOLVE_LOCK_SETTING,
  VERSION_RESOLVE_ROOT_SETTING,
  VERSION_ROOT_ID_SETTING,
} from "../../tx-settings.js";
import type { SqlClient, SqlParam, TxSettings } from "../../types.js";
import { FsError } from "../../types.js";
import type { BumpedRow } from "../internals/bump-version.js";
import { DEFAULT_VERSION, TOMBSTONE } from "../internals/constants.js";
import type { VersionRootRow } from "../internals/rows.js";
import { versionRootIdSql } from "../internals/version-sql.js";
import type { VersionIdParam } from "../internals/version-sql.js";
import { FsStateBase } from "./state.js";

/**
 * What `getVersionRootId` returns on a writable handle when the `/` root
 * record does not exist yet: an id no row has (identity ids start at 1).
 */
const MISSING_VERSION_ROOT_ID = 0;

/** A call on a version that does not exist (never created, or dropped). */
function missingVersionError(label: string, workspaceId: string): Error {
  return new Error(
    `Version '${label}' does not exist in workspace '${workspaceId}'. Call init() or fork() first.`
  );
}

/** Which ids a client's statements name (see `FsVersionBase.resolvingClient`). */
interface VersionUse {
  version: boolean;
  root: boolean;
}

/** Clients made to resolve the version in their statements, and what they named. */
const coldClients = new WeakMap<SqlClient, VersionUse>();

const toId = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);

/**
 * `findLCA`'s CTEs (for a `WITH RECURSIVE`), ending in `lca`: the merge
 * base of the versions `a` and `b` (SQL expressions, bigint; NULL gives
 * none) as zero or one row `(id)`. `$1` is the workspace. Shared with the
 * apply statement (`ops/apply-changes.ts`).
 */
export function mergeBaseCtes(a: string, b: string): string {
  return `up(side, id) AS (
         SELECT side, id FROM (VALUES (1, ${a}), (2, ${b})) AS s(side, id)
         WHERE id IS NOT NULL
         UNION
         SELECT up.side, p.id
         FROM up
         CROSS JOIN LATERAL (
           SELECT v.parent_version_id AS id
           FROM fs_versions v
           WHERE v.workspace_id = $1 AND v.id = up.id
             AND v.parent_version_id IS NOT NULL
           UNION ALL
           SELECT m.source_id
           FROM fs_version_merges m
           WHERE m.workspace_id = $1 AND m.version_id = up.id
         ) p
       ),
       common AS MATERIALIZED (
         SELECT id FROM up GROUP BY id HAVING COUNT(DISTINCT side) = 2
       ),
       dominated AS (
         SELECT v.parent_version_id AS id
         FROM common c
         JOIN fs_versions v ON v.workspace_id = $1 AND v.id = c.id
         WHERE v.parent_version_id IS NOT NULL
         UNION
         SELECT m.source_id
         FROM common c
         JOIN fs_version_merges m ON m.workspace_id = $1 AND m.version_id = c.id
       ),
       lca AS MATERIALIZED (
         SELECT id FROM common
         WHERE id NOT IN (SELECT id FROM dominated)
         ORDER BY id DESC
         LIMIT 1
       )`;
}

export class FsVersionBase extends FsStateBase {
  protected async getVersionRootId(tx: SqlClient): Promise<number> {
    if (this.cachedVersionRootId !== null) {
      return this.cachedVersionRootId;
    }
    if (this.requestedVersionId === null) {
      // The labeled version comes with the root at no extra cost; the
      // caller usually asks for it next (fork, merge, diff, ...).
      const id = await this.lookupLabeledVersionId(tx, false);
      if (this.cachedVersionRootId !== null) {
        if (id !== null) {
          this.cachedVersionId ??= id;
        }
        return this.cachedVersionRootId;
      }
    } else {
      const rootLtree = pathToLtree(this.versionRootPath, this.workspaceId);
      const r = await tx.query<{ id: number }>(
        `SELECT id FROM fs_version_roots
         WHERE workspace_id = $1 AND path = $2::ltree
         LIMIT 1`,
        [this.workspaceId, rootLtree]
      );
      if (r.rows.length > 0) {
        this.cachedVersionRootId = Number(r.rows[0]!.id);
        return this.cachedVersionRootId;
      }
    }

    if (this.versionRootPath !== "/") {
      throw new FsError(
        "ENOTVERSIONED",
        "not a versioned directory",
        this.toUserPath(this.versionRootPath)
      );
    }

    // A writable handle's reads run outside a transaction, so creating the
    // `/` root here would commit a root row for a workspace that has no
    // version (a never-created or dropped one). Only `ensureVersion` (init)
    // creates it; until then lookups run against an id no row has, and find
    // nothing. A read-only handle tries the insert as before, which its READ
    // ONLY transaction refuses (EPERM).
    if (this.permissions.write) {
      return MISSING_VERSION_ROOT_ID;
    }
    this.cachedVersionRootId = await this.createVersionRootRecord(tx, "/");
    return this.cachedVersionRootId;
  }

  /** `getVersionRootId`, creating the `/` root record when it is missing. */
  private async ensureVersionRootId(tx: SqlClient): Promise<number> {
    const id = await this.getVersionRootId(tx);
    if (id !== MISSING_VERSION_ROOT_ID) {
      return id;
    }
    this.cachedVersionRootId = await this.createVersionRootRecord(tx, "/");
    return this.cachedVersionRootId;
  }

  /**
   * The error for a write whose version row is gone, after forgetting the
   * cached ids: the workspace was
   * dropped (`dropWorkspace`) or the version root removed after this handle
   * resolved its version. Forgets the cached ids (on the facade's origin
   * too), so from here on the handle behaves as on a workspace never
   * created: calls fail with the same error, and `init()` recreates it.
   */
  protected forgetVersionError(): Error {
    for (const fs of [this, this.originInstance]) {
      if (!fs) {
        continue;
      }
      fs.forgetCachedVersion();
      fs.cachedNodeCount = null;
    }
    return missingVersionError(this.versionLabel, this.workspaceId);
  }

  /** Drop the cached version and root ids; the next call resolves them again. */
  protected forgetCachedVersion(): void {
    this.cachedVersionId = null;
    this.cachedVersionRootId = null;
  }

  /**
   * The version id as a parameter of a statement sent through `tx`: the
   * cached id, or, on a client that resolves the version itself
   * (`resolvingClient`), null, and the statement must name the version as
   * `versionIdSql(n)`, which reads it from the setting the version
   * statement sets ahead of it. Elsewhere `getCurrentVersionId`. Only a
   * builder whose parameter type is `VersionIdParam` may take the result.
   */
  protected async versionIdParam(tx: SqlClient): Promise<VersionIdParam> {
    if (this.cachedVersionId !== null) {
      return this.cachedVersionId;
    }
    const use = coldClients.get(tx);
    if (use) {
      use.version = true;
      return null;
    }
    return await this.getCurrentVersionId(tx);
  }

  /** `versionIdParam` for the version root id (`versionRootIdSql`). */
  protected async versionRootIdParam(tx: SqlClient): Promise<VersionIdParam> {
    if (this.cachedVersionRootId !== null) {
      return this.cachedVersionRootId;
    }
    const use = coldClients.get(tx);
    if (use) {
      use.root = true;
      return null;
    }
    return await this.getVersionRootId(tx);
  }

  /**
   * The client for statements that run alone with `extra` settings
   * (`readClientWith`). While the handle has not cached its version, a
   * client whose statements resolve it themselves: `versionIdParam` and
   * `versionRootIdParam` give it null, and every statement it sends after
   * one of them was called carries the version statement
   * (VERSION_RESOLVE_*) between its settings and itself, which sets the
   * ids for `versionIdSql` / `versionRootIdSql` and returns them, so the
   * handle caches them from the same round trip.
   *
   * When the version statement finds no row (no root, no live version under
   * the label) and the statement needed it, the result is dropped and the
   * ids are resolved the usual way, which throws the usual error
   * (`missingVersionError`, ENOTVERSIONED, EPERM on a read-only handle with
   * no root), or, in a race with a version just created, returns the ids:
   * the statement then runs again with them as settings. A statement whose
   * version is missing changes nothing: every write gates its inserts on
   * the version row's bump.
   */
  protected override resolvingClient(extra: TxSettings): SqlClient {
    if (this.cachedVersionId !== null && this.cachedVersionRootId !== null) {
      return super.resolvingClient(extra);
    }
    return this.coldClient(extra, false, { version: false, root: false });
  }

  /**
   * `resolvingClient` for a one-statement write (`FsFusedWritesBase`) on a
   * handle that has not resolved its version: the version statement also
   * locks the version row (VERSION_RESOLVE_LOCK_SETTING), after the blob
   * guard and, with `quota`, the quota lock, as `lockedWriteClient` does by
   * id. The statement names its version through `versionIdSql`.
   */
  protected resolvingWriteClient(quota: boolean): SqlClient {
    return this.coldClient(
      [
        [BLOB_GUARD_SETTING, this.workspaceId],
        ...(quota ? ([[QUOTA_LOCK_SETTING, this.workspaceId]] as const) : []),
      ],
      true,
      { version: true, root: false }
    );
  }

  private coldClient(
    extra: TxSettings,
    lock: boolean,
    use: VersionUse
  ): SqlClient {
    const resolve: TxSettings = [
      ...extra,
      [
        VERSION_RESOLVE_ROOT_SETTING,
        pathToLtree(this.versionRootPath, this.workspaceId),
      ],
      this.requestedVersionId === null
        ? [VERSION_RESOLVE_LABEL_SETTING, this.versionLabel]
        : [VERSION_RESOLVE_ID_SETTING, String(this.requestedVersionId)],
      ...(lock ? ([[VERSION_RESOLVE_LOCK_SETTING, "on"]] as const) : []),
    ];
    const resolving = this.readClientWith(resolve);
    const plain = this.readClientWith(extra);
    const client: SqlClient = {
      query: async <T>(text: string, params: SqlParam[] = []) => {
        if (!use.version && !use.root) {
          // Nothing in it names the version (yet).
          return plain.query<T>(text, params);
        }
        const result = await resolving.query<T>(text, params);
        if (this.cacheResolved(result.settingsRow, use)) {
          return result;
        }
        // Not found: resolve the usual way, for its errors (or a race).
        const lookup = this.statementClient();
        const rootId = use.root ? await this.getVersionRootId(lookup) : null;
        const versionId = use.version
          ? await this.getCurrentVersionId(lookup)
          : null;
        const ids: TxSettings = [
          [VERSION_ROOT_ID_SETTING, String(rootId ?? "")],
          [VERSION_ID_SETTING, String(versionId ?? "")],
        ];
        const rerun = this.readClientWith([
          ...extra,
          ...ids,
          ...(lock && versionId !== null
            ? ([[VERSION_LOCK_SETTING, String(versionId)]] as const)
            : []),
        ]);
        return rerun.query<T>(text, params);
      },
      transaction: plain.transaction.bind(plain),
    };
    coldClients.set(client, use);
    return client;
  }

  /**
   * Cache the ids a version statement returned (`settingsRow`); true when
   * the statement had what it needed (`use`).
   */
  private cacheResolved(
    row: Record<string, unknown> | null | undefined,
    use: VersionUse
  ): boolean {
    if (row === undefined) {
      // Without it the handle cannot tell a missing version from a found one.
      throw new Error(
        "queryWithSettings must return settingsRow (see QueryResult.settingsRow)"
      );
    }
    const rootId = toId(row?.["root_id"]);
    const versionId = toId(row?.["version_id"]);
    if (rootId === null) {
      return false;
    }
    this.cachedVersionRootId ??= rootId;
    if (versionId === null) {
      return !use.version;
    }
    if (this.cachedVersionId === null) {
      this.cachedVersionId = versionId;
      const label = row?.["label"];
      if (this.requestedVersionId !== null && typeof label === "string") {
        this.versionLabel = label;
      }
    }
    return true;
  }

  /**
   * A transaction's settings statement, on a handle that has not resolved
   * its version, also looks up the version root and the version (by label,
   * or the requested id), as scalar subqueries placed after the
   * `set_config` calls so they run under the workspace setting: the
   * transaction's own lookups then hit the cache. A miss caches nothing
   * and leaves the usual lookups (and errors) to the transaction.
   */
  protected override settingsVersionLookup(firstParam: number): {
    columns: string;
    params: SqlParam[];
    apply: (row: Record<string, unknown> | undefined) => void;
  } | null {
    if (this.cachedVersionId !== null && this.cachedVersionRootId !== null) {
      return null;
    }
    const ws = "$1";
    const root = `$${firstParam}::ltree`;
    const key = `$${firstParam + 1}`;
    const byId = this.requestedVersionId !== null;
    const versionFrom = `FROM fs_version_roots r
              JOIN fs_versions v
                ON v.workspace_id = r.workspace_id AND v.version_root_id = r.id
             WHERE r.workspace_id = ${ws} AND r.path = ${root}
               AND ${byId ? `v.id = ${key}::bigint` : `v.label = ${key}::text AND v.deleted_at IS NULL`}
             LIMIT 1`;
    return {
      columns: `(SELECT r.id FROM fs_version_roots r
              WHERE r.workspace_id = ${ws} AND r.path = ${root}) AS __bg_rid,
           (SELECT v.id ${versionFrom}) AS __bg_vid${
             byId
               ? `,\n           (SELECT v.label ${versionFrom}) AS __bg_label`
               : ""
           }`,
      params: [
        pathToLtree(this.versionRootPath, this.workspaceId),
        this.requestedVersionId ?? this.versionLabel,
      ],
      apply: (row) => {
        const rootId = row?.["__bg_rid"];
        const versionId = row?.["__bg_vid"];
        if (rootId === null || rootId === undefined) {
          return;
        }
        if (versionId === null || versionId === undefined) {
          this.cachedVersionRootId ??= Number(rootId);
          return;
        }
        if (this.cachedVersionId === null) {
          this.cachedVersionId = Number(versionId);
          this.cachedVersionRootId = Number(rootId);
          const label = row?.["__bg_label"];
          if (byId && typeof label === "string") {
            this.versionLabel = label;
          }
        }
      },
    };
  }

  /**
   * The count of visible (non-tombstone) entries in the version `versionSql`
   * names, under the handle's excludes and mounts, as a scalar subquery;
   * appends its parameters to `params` (`$1` is the workspace). The count
   * `globalVisibleCount` and the node-count checks use. Driven from the
   * closure, each ancestor's entries by primary key (LATERAL, OFFSET 0):
   * joined plainly, a new tenant's low estimate scans the workspace's
   * entries and rescans the closure per entry.
   */
  protected visibleCountSql(versionSql: string, params: SqlParam[]): string {
    const exc = this.buildExcludeClause("e.path", params.length + 1);
    params.push(...exc.params);
    const mnt = this.buildMountClause("e.path", params.length + 1);
    params.push(...mnt.params);
    return `(SELECT COUNT(*)::int FROM (
         SELECT DISTINCT ON (e.path) e.node_type
         FROM version_ancestors a
         CROSS JOIN LATERAL (
           SELECT e.path, e.node_type FROM fs_entries e
           WHERE e.workspace_id = $1 AND e.version_id = a.ancestor_id
             AND ${exc.sql}
             AND ${mnt.sql}
           OFFSET 0
         ) e
          WHERE a.workspace_id = $1 AND a.descendant_id = ${versionSql}
          ORDER BY e.path, a.depth ASC
        ) v WHERE node_type != '${TOMBSTONE}')`;
  }

  /** Throw `forgetVersionError()` when a write statement's bump hit no row. */
  protected assertBumped(rows: BumpedRow[]): void {
    if (Number(rows[0]?.bumped ?? 0) === 0) {
      throw this.forgetVersionError();
    }
  }

  protected async createVersionRootRecord(
    tx: SqlClient,
    internalPath: string
  ): Promise<number> {
    const rootLtree = pathToLtree(internalPath, this.workspaceId);
    const existing = await tx.query<{ id: number }>(
      `SELECT id FROM fs_version_roots
       WHERE workspace_id = $1 AND path = $2::ltree
       LIMIT 1`,
      [this.workspaceId, rootLtree]
    );
    if (existing.rows.length > 0) {
      return Number(existing.rows[0]!.id);
    }

    const created = await tx.query<{ id: number }>(
      `INSERT INTO fs_version_roots (workspace_id, path)
       VALUES ($1, $2::ltree)
       ON CONFLICT (workspace_id, path) DO UPDATE SET path = EXCLUDED.path
       RETURNING id`,
      [this.workspaceId, rootLtree]
    );
    return Number(created.rows[0]!.id);
  }

  /**
   * Make `internalPath` a version root with a "main" version holding a copy
   * of the subtree the handle's version shows there, in one statement: the
   * nesting check (EINVAL when a version root sits above or below it), the
   * root row (kept when it exists), and, when the root has no live "main",
   * the version, its closure row and the copied entries. The new version is
   * this statement's own, so its entries need no row lock or bump.
   */
  protected async ensureVersionRootInitialized(
    tx: SqlClient,
    internalPath: string
  ): Promise<void> {
    const sourceVersionId = await this.getCurrentVersionId(tx);
    const targetLtree = pathToLtree(internalPath, this.workspaceId);
    const nested =
      internalPath === "/"
        ? "false"
        : `EXISTS (
             SELECT 1 FROM fs_version_roots
             WHERE workspace_id = $1
               AND path != $5::ltree
               AND path != $2::ltree
               AND (path @> $2::ltree OR path <@ $2::ltree)
           )`;
    const r = await tx.query<{ nested: boolean }>(
      `WITH guard AS MATERIALIZED (SELECT ${nested} AS nested),
       r_found AS MATERIALIZED (
         SELECT id FROM fs_version_roots
         WHERE workspace_id = $1 AND path = $2::ltree
       ),
       r_new AS (
         INSERT INTO fs_version_roots (workspace_id, path)
         SELECT $1, $2::ltree
         WHERE NOT (SELECT nested FROM guard)
           AND NOT EXISTS (SELECT 1 FROM r_found)
         ON CONFLICT (workspace_id, path) DO UPDATE SET path = EXCLUDED.path
         RETURNING id
       ),
       root AS MATERIALIZED (
         SELECT COALESCE((SELECT id FROM r_found), (SELECT id FROM r_new)) AS id
       ),
       v_new AS (
         INSERT INTO fs_versions
           (workspace_id, version_root_id, label, parent_version_id)
         SELECT $1, root.id, $3, NULL
         FROM root
         WHERE root.id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM fs_versions
             WHERE workspace_id = $1 AND version_root_id = root.id
               AND label = $3 AND deleted_at IS NULL
           )
         RETURNING id
       ),
       closure AS (
         INSERT INTO version_ancestors
           (workspace_id, descendant_id, ancestor_id, depth)
         SELECT $1, id, id, 0 FROM v_new
       ),
       copied AS (
         INSERT INTO fs_entries (
           workspace_id, version_id, path, blob_hash, node_type,
           symlink_target, mode, size_bytes, mtime, created_at
         )
         SELECT
           $1, v_new.id,
           src.path, src.blob_hash, src.node_type,
           src.symlink_target, src.mode, src.size_bytes, src.mtime, now()
         FROM v_new
         CROSS JOIN (
           SELECT DISTINCT ON (e.path)
                  e.path, e.blob_hash, e.node_type, e.symlink_target,
                  e.mode, e.size_bytes, e.mtime
           FROM fs_entries e
           JOIN version_ancestors a
             ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
           WHERE e.workspace_id = $1
             AND a.descendant_id = $4
             AND e.path <@ $2::ltree
           ORDER BY e.path, a.depth ASC
         ) src
         WHERE src.node_type <> 'tombstone'
         ON CONFLICT (workspace_id, version_id, path) DO NOTHING
       )
       SELECT nested FROM guard`,
      [
        this.workspaceId,
        targetLtree,
        DEFAULT_VERSION,
        sourceVersionId,
        // Only when referenced: an unreferenced parameter has no type.
        ...(internalPath === "/" ? [] : [pathToLtree("/", this.workspaceId)]),
      ]
    );
    if (r.rows[0]?.nested === true) {
      throw new FsError(
        "EINVAL",
        "nested versioned directories are not supported",
        this.toUserPath(internalPath)
      );
    }
  }

  // -- Version resolution -----------------------------------------------------

  protected async getCurrentVersionId(tx: SqlClient): Promise<number> {
    if (this.cachedVersionId !== null) {
      return this.cachedVersionId;
    }
    if (this.requestedVersionId !== null) {
      const rootLtree = pathToLtree(this.versionRootPath, this.workspaceId);
      const requested = await tx.query<{
        id: number;
        label: string;
        version_root_id: number;
      }>(
        `SELECT v.id, v.label, v.version_root_id
           FROM fs_versions v
           JOIN fs_version_roots r
             ON r.workspace_id = v.workspace_id
            AND r.id = v.version_root_id
          WHERE v.workspace_id = $1
            AND v.id = $2
            AND r.path = $3::ltree
          LIMIT 1`,
        [this.workspaceId, this.requestedVersionId, rootLtree]
      );
      const row = requested.rows[0];
      if (!row) {
        throw new Error(
          `Version id '${this.requestedVersionId}' does not exist in version root '${this.versionRootPath}' of workspace '${this.workspaceId}'.`
        );
      }
      this.cachedVersionId = Number(row.id);
      this.cachedVersionRootId = Number(row.version_root_id);
      this.versionLabel = row.label;
      return this.cachedVersionId;
    }
    const id = await this.lookupLabeledVersionId(tx);
    if (id === null) {
      throw missingVersionError(this.versionLabel, this.workspaceId);
    }
    this.cachedVersionId = id;
    return this.cachedVersionId;
  }

  /**
   * The id of this instance's labeled version, or null when the label has no
   * live version; caches the version root id on the way. A fresh instance
   * resolves both with one join instead of a root lookup and then a label
   * lookup. A missing root takes `getVersionRootId`'s path, which may create
   * the `/` root record or throw ENOTVERSIONED; with `viaRoot` false it
   * returns null instead (`getVersionRootId` takes that path itself).
   */
  private async lookupLabeledVersionId(
    tx: SqlClient,
    viaRoot = true
  ): Promise<number | null> {
    if (this.cachedVersionRootId === null) {
      const r = await tx.query<{ root_id: number; version_id: number | null }>(
        `SELECT r.id AS root_id, v.id AS version_id
           FROM fs_version_roots r
           LEFT JOIN fs_versions v
             ON v.workspace_id = r.workspace_id
            AND v.version_root_id = r.id
            AND v.label = $3
            AND v.deleted_at IS NULL
          WHERE r.workspace_id = $1 AND r.path = $2::ltree
          LIMIT 1`,
        [
          this.workspaceId,
          pathToLtree(this.versionRootPath, this.workspaceId),
          this.versionLabel,
        ]
      );
      const row = r.rows[0];
      if (row) {
        this.cachedVersionRootId = Number(row.root_id);
        return row.version_id === null ? null : Number(row.version_id);
      }
      if (!viaRoot) {
        return null;
      }
    }
    const versionRootId = await this.getVersionRootId(tx);
    const r = await tx.query<{ id: number }>(
      `SELECT id FROM fs_versions
        WHERE workspace_id = $1 AND version_root_id = $2 AND label = $3
          AND deleted_at IS NULL
        LIMIT 1`,
      [this.workspaceId, versionRootId, this.versionLabel]
    );
    return r.rows.length > 0 ? Number(r.rows[0]!.id) : null;
  }

  protected async ensureVersion(tx: SqlClient): Promise<number> {
    if (this.cachedVersionId !== null) {
      return this.cachedVersionId;
    }
    if (this.requestedVersionId !== null) {
      return this.getCurrentVersionId(tx);
    }
    const existing = await this.lookupLabeledVersionId(tx);
    if (existing !== null) {
      this.cachedVersionId = existing;
      return this.cachedVersionId;
    }
    const versionRootId = await this.ensureVersionRootId(tx);
    const created = await tx.query<{ id: number }>(
      `INSERT INTO fs_versions (workspace_id, version_root_id, label, parent_version_id)
       VALUES ($1, $2, $3, NULL)
       RETURNING id`,
      [this.workspaceId, versionRootId, this.versionLabel]
    );
    const id = Number(created.rows[0]!.id);
    await tx.query(
      `INSERT INTO version_ancestors (workspace_id, descendant_id, ancestor_id, depth)
       VALUES ($1, $2, $2, 0)
       ON CONFLICT DO NOTHING`,
      [this.workspaceId, id]
    );
    this.cachedVersionId = id;
    this.cachedNodeCount = 0;
    return id;
  }

  /** Resolve a label to a version ID in this workspace, or null if missing. */
  protected async getVersionIdByLabel(
    tx: SqlClient,
    label: string
  ): Promise<number | null> {
    const versionRootId = await this.versionRootIdParam(tx);
    const r = await tx.query<{ id: number }>(
      `SELECT id FROM fs_versions
        WHERE workspace_id = $1 AND version_root_id = ${versionRootIdSql(2)}
          AND label = $3 AND deleted_at IS NULL
        LIMIT 1`,
      [this.workspaceId, versionRootId, label]
    );
    return r.rows.length > 0 ? Number(r.rows[0]!.id) : null;
  }

  protected async requireVersionIdByLabel(
    tx: SqlClient,
    label: string
  ): Promise<number> {
    const id = await this.getVersionIdByLabel(tx, label);
    if (id === null) {
      throw new Error(
        `Version '${label}' does not exist in workspace '${this.workspaceId}'.`
      );
    }
    return id;
  }

  /**
   * Acquire transaction-scoped advisory locks for the given version IDs in
   * deterministic order (sorted ascending) to avoid deadlocks. Released at end
   * of transaction.
   */
  protected async lockVersions(
    tx: SqlClient,
    versionIds: number[]
  ): Promise<void> {
    if (versionIds.length === 0) {
      return;
    }
    const sorted = [...new Set(versionIds)].sort((a, b) => a - b);
    if (sorted.length === 1) {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1), $2::int)`, [
        this.workspaceId,
        sorted[0]!,
      ]);
      return;
    }
    // One statement whatever the count: the aggregate takes the locks row by
    // row, in the sorted subquery's order.
    await tx.query(
      `SELECT count(pg_advisory_xact_lock(hashtext($1), s.id))
       FROM (SELECT unnest($2::int[]) AS id ORDER BY 1) s`,
      [this.workspaceId, sorted]
    );
  }

  /**
   * Find the merge base of `idA` and `idB`, or `null` if they share no
   * ancestor. The history graph is `parent_version_id` plus recorded merge
   * parents (`fs_version_merges`), so it survives `materialize()` (which cuts
   * the ancestor closure but keeps parent links). As in git: of the common
   * ancestors, the best are those that are not a parent or merge source of
   * another common ancestor; on a plain chain that is the nearest one (the
   * same answer the closure gave). Ancestor sets are collected without
   * depth, so cost is linear in the ancestors visited even when merges join
   * paths. Ties (criss-cross merges) go to the newest version.
   */
  protected async findLCA(
    tx: SqlClient,
    idA: number,
    idB: number
  ): Promise<number | null> {
    const r = await tx.query<{ id: number }>(
      `WITH RECURSIVE ${mergeBaseCtes("$2::bigint", "$3::bigint")}
       SELECT id FROM lca`,
      [this.workspaceId, idA, idB]
    );
    return r.rows.length > 0 ? Number(r.rows[0]!.id) : null;
  }

  /**
   * Count of visible (non-tombstone) entries across the entire workspace at
   * `versionId`. Used by batch operations to validate `maxFiles` once before
   * committing many writes, instead of re-checking after every write.
   */
  protected async globalVisibleCount(
    tx: SqlClient,
    versionId: number
  ): Promise<number> {
    const baseParams: SqlParam[] = [this.workspaceId, versionId, TOMBSTONE];
    const exc = this.buildExcludeClause("e.path", baseParams.length + 1);
    const mnt = this.buildMountClause(
      "e.path",
      baseParams.length + 1 + exc.params.length
    );
    const r = await tx.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM (
         SELECT DISTINCT ON (e.path) e.node_type
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
          WHERE e.workspace_id = $1 AND a.descendant_id = $2
            AND ${exc.sql}
            AND ${mnt.sql}
          ORDER BY e.path, a.depth ASC
        ) v WHERE node_type != $3`,
      [...baseParams, ...exc.params, ...mnt.params]
    );
    return Number(r.rows[0]?.count ?? 0);
  }
}

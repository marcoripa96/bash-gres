import { pathToLtree } from "../../path-encoding.js";
import type { QueryResult, SqlClient, SqlParam } from "../../types.js";
import { FsError } from "../../types.js";
import type { BumpedRow } from "../internals/bump-version.js";
import { DEFAULT_VERSION, TOMBSTONE } from "../internals/constants.js";
import type { VersionRootRow } from "../internals/rows.js";
import {
  VERSION_ID_PLACEHOLDER,
  VERSION_ROOT_ID_PLACEHOLDER,
  placeholdersIn,
  substitutePlaceholders,
  takeResolution,
  withVersionResolution,
} from "../internals/version-resolve.js";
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

/** Clients made by `resolvingClient`: version lookups hand them placeholders. */
const resolvingClients = new WeakSet<SqlClient>();

export class FsVersionBase extends FsStateBase {
  protected async getVersionRootId(tx: SqlClient): Promise<number> {
    if (this.cachedVersionRootId !== null) {
      return this.cachedVersionRootId;
    }
    if (resolvingClients.has(tx)) {
      return VERSION_ROOT_ID_PLACEHOLDER;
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
   * While the handle has not cached its version, a client whose statements
   * resolve it themselves: version lookups against it (`getCurrentVersionId`,
   * `getVersionRootId`) return placeholders instead of running a statement,
   * and a statement carrying one is rewritten (`withVersionResolution`) to
   * look the version up by label (or requested id) in a first CTE and
   * return the ids, which the handle caches. A first call then costs what a
   * warm one does. Once cached, placeholders are replaced by the ids.
   *
   * When the lookup finds no row (no root, no live version under the
   * label), the result is dropped and the ids are resolved the usual way,
   * which throws the usual error (`missingVersionError`, ENOTVERSIONED,
   * EPERM on a read-only handle with no root), or, in a race with a
   * version just created, returns the ids and the statement runs again
   * with them, through `rerun(versionId)` (default: `client`). A statement
   * whose version is missing changes nothing: every write gates its
   * inserts on the version row's bump.
   */
  protected override resolvingClient(
    client: SqlClient,
    rerun: (versionId: number) => SqlClient = () => client
  ): SqlClient {
    if (this.cachedVersionId !== null && this.cachedVersionRootId !== null) {
      return client;
    }
    const resolving: SqlClient = {
      query: <T>(text: string, params: SqlParam[] = []) =>
        this.queryResolving<T>(client, rerun, text, params),
      transaction: client.transaction.bind(client),
    };
    resolvingClients.add(resolving);
    return resolving;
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

  private async queryResolving<T>(
    client: SqlClient,
    rerun: (versionId: number) => SqlClient,
    text: string,
    params: SqlParam[]
  ): Promise<QueryResult<T>> {
    const use = placeholdersIn(params);
    if (!use.version && !use.root) {
      return client.query<T>(text, params);
    }
    const run = (versionId: number | null, rootId: number | null) =>
      (versionId === null ? client : rerun(versionId)).query<T>(
        text,
        substitutePlaceholders(params, versionId, rootId)
      );
    if (
      (!use.version || this.cachedVersionId !== null) &&
      (!use.root || this.cachedVersionRootId !== null)
    ) {
      return run(
        use.version ? this.cachedVersionId : null,
        this.cachedVersionRootId
      );
    }
    const rootLtree = pathToLtree(this.versionRootPath, this.workspaceId);
    const rewritten = withVersionResolution(
      text,
      params,
      this.requestedVersionId === null
        ? {
            kind: "label",
            workspaceId: this.workspaceId,
            rootLtree,
            label: this.versionLabel,
          }
        : {
            kind: "id",
            workspaceId: this.workspaceId,
            rootLtree,
            versionId: this.requestedVersionId,
          }
    );
    const { resolved, result } = takeResolution<T>(
      await client.query(rewritten.text, rewritten.params)
    );
    if (resolved.versionId !== null && resolved.rootId !== null) {
      if (this.cachedVersionId === null) {
        this.cachedVersionId = resolved.versionId;
        this.cachedVersionRootId = resolved.rootId;
        if (this.requestedVersionId !== null && resolved.label !== null) {
          this.versionLabel = resolved.label;
        }
      }
      return result;
    }
    if (resolved.rootId !== null) {
      this.cachedVersionRootId ??= resolved.rootId;
      if (!use.version) {
        return result;
      }
    }
    // Not found: resolve the usual way, for its errors (or a race).
    const rootId = use.root ? await this.getVersionRootId(client) : null;
    const versionId = use.version
      ? await this.getCurrentVersionId(client)
      : null;
    return run(versionId, rootId);
  }

  /**
   * The count of visible (non-tombstone) entries in the version `versionSql`
   * names, under the handle's excludes and mounts, as a scalar subquery;
   * appends its parameters to `params` (`$1` is the workspace). The count
   * `globalVisibleCount` and the node-count checks use.
   */
  protected visibleCountSql(versionSql: string, params: SqlParam[]): string {
    const exc = this.buildExcludeClause("e.path", params.length + 1);
    params.push(...exc.params);
    const mnt = this.buildMountClause("e.path", params.length + 1);
    params.push(...mnt.params);
    return `(SELECT COUNT(*)::int FROM (
         SELECT DISTINCT ON (e.path) e.node_type
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
          WHERE e.workspace_id = $1 AND a.descendant_id = ${versionSql}
            AND ${exc.sql}
            AND ${mnt.sql}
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

  protected async assertCanCreateVersionRoot(
    tx: SqlClient,
    internalPath: string
  ): Promise<void> {
    if (internalPath === "/") {
      return;
    }
    const rootLtree = pathToLtree("/", this.workspaceId);
    const targetLtree = pathToLtree(internalPath, this.workspaceId);
    const r = await tx.query<VersionRootRow>(
      `SELECT id, path::text AS path
       FROM fs_version_roots
       WHERE workspace_id = $1
         AND path != $2::ltree
         AND path != $3::ltree
         AND (path @> $3::ltree OR path <@ $3::ltree)
       LIMIT 1`,
      [this.workspaceId, rootLtree, targetLtree]
    );
    if (r.rows.length > 0) {
      throw new FsError(
        "EINVAL",
        "nested versioned directories are not supported",
        this.toUserPath(internalPath)
      );
    }
  }

  protected async ensureVersionRootInitialized(
    tx: SqlClient,
    internalPath: string
  ): Promise<void> {
    await this.assertCanCreateVersionRoot(tx, internalPath);
    const versionRootId = await this.createVersionRootRecord(tx, internalPath);

    const existingVersion = await tx.query<{ id: number }>(
      `SELECT id FROM fs_versions
        WHERE workspace_id = $1 AND version_root_id = $2 AND label = $3
          AND deleted_at IS NULL
        LIMIT 1`,
      [this.workspaceId, versionRootId, DEFAULT_VERSION]
    );
    if (existingVersion.rows.length > 0) {
      return;
    }

    const created = await tx.query<{ id: number }>(
      `INSERT INTO fs_versions (workspace_id, version_root_id, label, parent_version_id)
       VALUES ($1, $2, $3, NULL)
       RETURNING id`,
      [this.workspaceId, versionRootId, DEFAULT_VERSION]
    );
    const versionId = Number(created.rows[0]!.id);
    await tx.query(
      `INSERT INTO version_ancestors (workspace_id, descendant_id, ancestor_id, depth)
       VALUES ($1, $2, $2, 0)`,
      [this.workspaceId, versionId]
    );

    const sourceVersionId = await this.getCurrentVersionId(tx);
    const mountLtree = pathToLtree(internalPath, this.workspaceId);
    await tx.query(
      `INSERT INTO fs_entries (
         workspace_id, version_id, path, blob_hash, node_type,
         symlink_target, mode, size_bytes, mtime, created_at
       )
       SELECT
         $1, $2,
         src.path, src.blob_hash, src.node_type,
         src.symlink_target, src.mode, src.size_bytes, src.mtime, now()
       FROM (
         SELECT DISTINCT ON (e.path)
                e.path, e.blob_hash, e.node_type, e.symlink_target,
                e.mode, e.size_bytes, e.mtime
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
         WHERE e.workspace_id = $1
           AND a.descendant_id = $3
           AND e.path <@ $4::ltree
         ORDER BY e.path, a.depth ASC
       ) src
       WHERE src.node_type <> 'tombstone'
       ON CONFLICT (workspace_id, version_id, path) DO NOTHING`,
      [this.workspaceId, versionId, sourceVersionId, mountLtree]
    );
  }

  // -- Version resolution -----------------------------------------------------

  protected async getCurrentVersionId(tx: SqlClient): Promise<number> {
    if (this.cachedVersionId !== null) {
      return this.cachedVersionId;
    }
    if (resolvingClients.has(tx)) {
      return VERSION_ID_PLACEHOLDER;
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
    const versionRootId = await this.getVersionRootId(tx);
    const r = await tx.query<{ id: number }>(
      `SELECT id FROM fs_versions
        WHERE workspace_id = $1 AND version_root_id = $2 AND label = $3
          AND deleted_at IS NULL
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
    for (const id of sorted) {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1), $2::int)`, [
        this.workspaceId,
        id,
      ]);
    }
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
      `WITH RECURSIVE up(side, id) AS (
         SELECT side, id FROM (VALUES (1, $2::bigint), (2, $3::bigint)) AS s(side, id)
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
       )
       SELECT id FROM common
       WHERE id NOT IN (SELECT id FROM dominated)
       ORDER BY id DESC
       LIMIT 1`,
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

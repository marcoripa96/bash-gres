import { parentPath, pathToLtree } from "../../path-encoding.js";
import type {
  CpOptions,
  MkdirOptions,
  SqlClient,
  SqlParam,
} from "../../types.js";
import { SqlError } from "../../types.js";
import { VERSION_LOCKED_CTE } from "../internals/bump-version.js";
import { TOMBSTONE } from "../internals/constants.js";
import { readOnlyError } from "./state.js";
import { FsWriteOpsBase } from "./write-ops.js";

/**
 * One-statement forms of the mutations `Bash` commands call all the time
 * (`mkdir [-p]`, `rm [-r] [-f]`, `mv`, `cp`, `>>`).
 *
 * Each `tryFused*` method runs the whole operation as one statement when it
 * succeeds: a validation CTE computes a `status` from the visible rows, the
 * `last_write_at` bump is gated on `status = 'ok'` (so a refused or no-op
 * call never touches the version row, and a frozen version still answers
 * ENOENT/ENOTDIR/... before EPERM, as the transactional path does), and
 * every INSERT reads `version_locked` (VERSION_LOCKED_CTE), so the version
 * row is locked before any entry or blob row.
 *
 * Any other status writes nothing and the method returns `false`: the caller
 * then runs the transactional path, which raises the exact error it always
 * did. Errors cost one extra statement; the common, successful call costs
 * one. Also `false`, without a statement, when the handle cannot take this
 * path (version not resolved yet, read-only, quota or chunking that need the
 * transactional order, a path hidden by excludes or mounts).
 *
 * The statement goes through `lockedWriteClient()`: the shared blob guard
 * (cp and mv copy blob hashes they read) and then the version row lock are
 * taken by statements sent ahead of it in the same round trip, so both are
 * held before its snapshot. Every write to the version bumps that row, so
 * the snapshot already shows every write that committed, and none can
 * commit while the statement runs: it never decides from a stale row, and
 * it stays one statement under concurrent writers. Its bump then always
 * hits the row it locked, unless the row was gone when the lock ran (the
 * version was dropped): a call whose status is 'ok' and whose bump hit no
 * row throws `forgetVersionError()`.
 */
interface FusedRow {
  status: string;
  bumped: number | string;
}

export class FsFusedWritesBase extends FsWriteOpsBase {
  private fusedTarget(): { client: SqlClient; versionId: number } | null {
    if (!this.permissions.write || this.cachedVersionId === null) {
      return null;
    }
    return {
      client: this.lockedWriteClient(this.cachedVersionId),
      versionId: this.cachedVersionId,
    };
  }

  private async runFused<T>(
    client: SqlClient,
    text: string,
    params: SqlParam[]
  ): Promise<T> {
    try {
      const r = await client.query<T>(text, params);
      return r.rows[0]!;
    } catch (error) {
      if (error instanceof SqlError && error.code === "25006") {
        throw readOnlyError(error);
      }
      throw error;
    }
  }

  private anyHidden(paths: string[]): boolean {
    return paths.some((p) => this.isHiddenFromReads(p));
  }

  /**
   * Nearest-ancestor rows for the paths in `pathsSql` (an ltree[] expression),
   * tombstones included: `resolveEntries`' shape (MATERIALIZED path lookup
   * as the build side of the closure join).
   */
  private static lookupCtes(pathsSql: string): string {
    return `e AS MATERIALIZED (
         SELECT path, version_id, node_type, blob_hash, symlink_target,
                mode, size_bytes
         FROM fs_entries
         WHERE workspace_id = $1 AND path = ANY(${pathsSql})
       ),
       lookups AS MATERIALIZED (
         SELECT DISTINCT ON (e.path) e.*
         FROM e
         JOIN version_ancestors a
           ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
         WHERE a.descendant_id = $2
         ORDER BY e.path, a.depth ASC
       ),
       live AS MATERIALIZED (
         SELECT * FROM lookups WHERE node_type <> '${TOMBSTONE}'
       )`;
  }

  /** The visible (non-tombstone) subtree of `rootSql`, shape columns. */
  private visibleSubtreeSql(rootSql: string, params: SqlParam[]): string {
    const exc = this.buildExcludeClause("e.path", params.length + 1);
    params.push(...exc.params);
    const mnt = this.buildMountClause("e.path", params.length + 1);
    params.push(...mnt.params);
    return `SELECT * FROM (
         SELECT DISTINCT ON (e.path)
           e.path, e.node_type, e.blob_hash, e.symlink_target, e.mode,
           e.size_bytes
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
         WHERE e.workspace_id = $1
           AND a.descendant_id = $2
           AND e.path <@ ${rootSql}
           AND ${exc.sql}
           AND ${mnt.sql}
         ORDER BY e.path, a.depth ASC
       ) sub WHERE sub.node_type <> '${TOMBSTONE}'`;
  }

  /** EXISTS over the visible children of `dirSql` (listVisibleChildren). */
  private hasVisibleChildrenSql(dirSql: string, params: SqlParam[]): string {
    const exc = this.buildExcludeClause("e.path", params.length + 1);
    params.push(...exc.params);
    const mnt = this.buildMountClause("e.path", params.length + 1);
    params.push(...mnt.params);
    return `EXISTS (
         SELECT 1 FROM (
           SELECT DISTINCT ON (e.path) e.node_type
           FROM fs_entries e
           JOIN version_ancestors a
             ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
           WHERE e.workspace_id = $1
             AND a.descendant_id = $2
             AND e.path <@ ${dirSql}
             AND e.path != ${dirSql}
             AND nlevel(e.path) = nlevel(${dirSql}) + 1
             AND ${exc.sql}
             AND ${mnt.sql}
           ORDER BY e.path, a.depth ASC
         ) c WHERE c.node_type <> '${TOMBSTONE}'
       )`;
  }

  private static readonly UPSERT_ENTRY = `ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = EXCLUDED.blob_hash,
           node_type = EXCLUDED.node_type,
           symlink_target = EXCLUDED.symlink_target,
           mode = EXCLUDED.mode,
           size_bytes = EXCLUDED.size_bytes,
           mtime = now()`;

  /**
   * The `last_write_at` bump, gated on `gate` (a refused or no-op call does
   * not touch the version row, so a frozen version answers its path errors
   * first). The row is already locked by this transaction.
   */
  private static bump(gate: string): string {
    return `version_bump AS (
         UPDATE fs_versions SET last_write_at = now()
         WHERE workspace_id = $1 AND id = $2 AND ${gate}
         RETURNING 1
       )`;
  }

  /**
   * A fused statement that had something to write: it wrote, unless its
   * bump hit no row because the version row is gone (`forgetVersionError`).
   */
  private wrote(row: { bumped: number | string }): true {
    if (Number(row.bumped) > 0) {
      return true;
    }
    throw this.forgetVersionError();
  }

  private checkOk(row: FusedRow): boolean {
    return row.status === "ok" && this.wrote(row);
  }

  // -- mkdir ------------------------------------------------------------------

  /**
   * `mkdir` (EEXIST/ENOENT/ENOTDIR checks + insert) or `mkdir -p` (every
   * missing component, or nothing when all exist) in one statement.
   */
  protected async tryFusedMkdir(
    path: string,
    options?: MkdirOptions
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (!target || path === "/") {
      return false;
    }
    this.validatePathDepth(path);
    const recursive = options?.recursive ?? false;
    const ws = this.workspaceId;

    if (!recursive) {
      const parent = parentPath(path);
      if (this.anyHidden([path, parent])) {
        return false;
      }
      const row = await this.runFused<FusedRow>(
        target.client,
        `WITH ${FsFusedWritesBase.lookupCtes("ARRAY[$3::ltree, $4::ltree]")},
         validation AS MATERIALIZED (
           SELECT CASE
             WHEN EXISTS (SELECT 1 FROM live WHERE path = $4::ltree) THEN 'eexist'
             WHEN COALESCE((SELECT node_type FROM live WHERE path = $3::ltree), '')
                  <> 'directory' THEN 'refused'
             ELSE 'ok'
           END AS status
         ),
         ${FsFusedWritesBase.bump("EXISTS (SELECT 1 FROM validation WHERE status = 'ok')")},
         ${VERSION_LOCKED_CTE},
         written AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, $2, $4::ltree, NULL, 'directory', NULL, 493, 0, now()
           FROM validation CROSS JOIN version_locked
           WHERE status = 'ok' AND bumped > 0
           ${FsFusedWritesBase.UPSERT_ENTRY}
         )
         SELECT validation.status, version_locked.bumped
         FROM validation CROSS JOIN version_locked`,
        [ws, target.versionId, pathToLtree(parent, ws), pathToLtree(path, ws)]
      );
      return this.checkOk(row);
    }

    const segments = path.split("/").filter(Boolean);
    const paths: string[] = [];
    let current = "";
    for (const segment of segments) {
      current = `${current}/${segment}`;
      paths.push(current);
    }
    if (this.anyHidden(paths)) {
      return false;
    }
    const row = await this.runFused<FusedRow & { needed: number | string }>(
      target.client,
      `WITH ${FsFusedWritesBase.lookupCtes("$3::ltree[]")},
       wanted AS MATERIALIZED (
         SELECT w.path, w.ord
         FROM unnest($3::ltree[]) WITH ORDINALITY AS w(path, ord)
       ),
       validation AS MATERIALIZED (
         SELECT CASE WHEN EXISTS (
           SELECT 1 FROM live WHERE node_type <> 'directory'
         ) THEN 'refused' ELSE 'ok' END AS status
       ),
       missing AS MATERIALIZED (
         SELECT w.path
         FROM wanted w
         CROSS JOIN validation
         WHERE validation.status = 'ok'
           AND NOT EXISTS (SELECT 1 FROM live l WHERE l.path = w.path)
       ),
       ${FsFusedWritesBase.bump("EXISTS (SELECT 1 FROM missing)")},
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, $2, m.path, NULL, 'directory', NULL, 493, 0, now()
         FROM missing m CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ${FsFusedWritesBase.UPSERT_ENTRY}
       )
       SELECT validation.status,
              (SELECT count(*) FROM missing) AS needed,
              version_locked.bumped
       FROM validation CROSS JOIN version_locked`,
      [ws, target.versionId, paths.map((p) => pathToLtree(p, ws))]
    );
    if (row.status !== "ok") {
      return false;
    }
    return Number(row.needed) === 0 || this.wrote(row);
  }

  // -- rm ---------------------------------------------------------------------

  /**
   * `rm` without `deleteVersionRoot`: a missing path with `force` returns
   * without writing; a file, symlink or (non-recursive) empty directory gets
   * a tombstone; `recursive` tombstones the visible subtree.
   */
  protected async tryFusedRm(
    path: string,
    options?: { recursive?: boolean; force?: boolean }
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (!target || path === "/" || this.anyHidden([path])) {
      return false;
    }
    const ws = this.workspaceId;
    const recursive = options?.recursive === true;
    const params: SqlParam[] = [ws, target.versionId, pathToLtree(path, ws)];
    const targets = recursive
      ? `SELECT s.path FROM (${this.visibleSubtreeSql("$3::ltree", params)}) s
         WHERE EXISTS (SELECT 1 FROM validation WHERE status = 'ok')`
      : `SELECT $3::ltree AS path FROM validation WHERE status = 'ok'`;
    const enotempty = recursive
      ? ""
      : `WHEN (SELECT node_type FROM live) = 'directory'
              AND ${this.hasVisibleChildrenSql("$3::ltree", params)}
           THEN 'enotempty'`;
    const row = await this.runFused<FusedRow>(
      target.client,
      `WITH ${FsFusedWritesBase.lookupCtes("ARRAY[$3::ltree]")},
       validation AS MATERIALIZED (
         SELECT CASE
           WHEN NOT EXISTS (SELECT 1 FROM live) THEN 'enoent'
           ${enotempty}
           ELSE 'ok'
         END AS status
       ),
       targets AS MATERIALIZED (${targets}),
       ${FsFusedWritesBase.bump("EXISTS (SELECT 1 FROM validation WHERE status = 'ok')")},
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type, mode,
            size_bytes, mtime)
         SELECT $1, $2, t.path, NULL, '${TOMBSTONE}', 0, 0, now()
         FROM targets t CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ON CONFLICT (workspace_id, version_id, path) DO UPDATE SET
           blob_hash = NULL,
           node_type = '${TOMBSTONE}',
           symlink_target = NULL,
           mode = 0,
           size_bytes = 0,
           mtime = now()
       )
       SELECT validation.status, version_locked.bumped
       FROM validation CROSS JOIN version_locked`,
      params
    );
    if (row.status === "enoent" && options?.force) {
      return true;
    }
    return this.checkOk(row);
  }

  // -- mv ---------------------------------------------------------------------

  /**
   * `mv` in one statement: the destination gets the source's visible subtree
   * (the source itself for a file or symlink), the source subtree gets
   * tombstones, in one INSERT (the two path sets are disjoint once the
   * checks pass, so no row is written twice).
   */
  protected async tryFusedMv(src: string, dest: string): Promise<boolean> {
    const target = this.fusedTarget();
    if (
      !target ||
      dest === src ||
      dest.startsWith(`${src}/`) ||
      src === "/" ||
      dest === "/"
    ) {
      return false;
    }
    const destParent = parentPath(dest);
    if (this.anyHidden([src, destParent, dest])) {
      return false;
    }
    const ws = this.workspaceId;
    const params: SqlParam[] = [
      ws,
      target.versionId,
      pathToLtree(src, ws),
      pathToLtree(destParent, ws),
      pathToLtree(dest, ws),
    ];
    const destHasChildren = this.hasVisibleChildrenSql("$5::ltree", params);
    const moved = this.visibleSubtreeSql("$3::ltree", params);
    const row = await this.runFused<FusedRow>(
      target.client,
      `WITH ${FsFusedWritesBase.lookupCtes(
        "ARRAY[$3::ltree, $4::ltree, $5::ltree]"
      )},
       types AS MATERIALIZED (
         SELECT (SELECT node_type FROM live WHERE path = $3::ltree) AS s,
                (SELECT node_type FROM live WHERE path = $4::ltree) AS p,
                (SELECT node_type FROM live WHERE path = $5::ltree) AS d
       ),
       validation AS MATERIALIZED (
         SELECT CASE
           WHEN s IS NULL OR p IS NULL OR p <> 'directory' THEN 'refused'
           WHEN d IS NOT NULL AND (d = 'directory') <> (s = 'directory')
             THEN 'refused'
           WHEN d = 'directory' AND ${destHasChildren} THEN 'refused'
           ELSE 'ok'
         END AS status
         FROM types
       ),
       moved AS MATERIALIZED (
         SELECT m.* FROM (${moved}) m
         WHERE EXISTS (SELECT 1 FROM validation WHERE status = 'ok')
       ),
       ${FsFusedWritesBase.bump("EXISTS (SELECT 1 FROM validation WHERE status = 'ok')")},
       ${VERSION_LOCKED_CTE},
       written AS (
         INSERT INTO fs_entries
           (workspace_id, version_id, path, blob_hash, node_type,
            symlink_target, mode, size_bytes, mtime)
         SELECT $1, $2, w.path, w.blob_hash, w.node_type, w.symlink_target,
                w.mode, w.size_bytes, now()
         FROM (
           SELECT CASE WHEN m.path = $3::ltree THEN $5::ltree
                       ELSE $5::ltree || subpath(m.path, nlevel($3::ltree))
                  END AS path,
                  m.blob_hash, m.node_type, m.symlink_target, m.mode,
                  m.size_bytes
           FROM moved m
           UNION ALL
           SELECT m.path, NULL, '${TOMBSTONE}', NULL, 0, 0 FROM moved m
         ) w
         CROSS JOIN version_locked
         WHERE version_locked.bumped > 0
         ${FsFusedWritesBase.UPSERT_ENTRY}
       )
       SELECT validation.status, version_locked.bumped
       FROM validation CROSS JOIN version_locked`,
      params
    );
    return this.checkOk(row);
  }

  // -- cp ---------------------------------------------------------------------

  /**
   * `cp` of a file (sharing its blob) or a symlink, in one statement.
   * Directories, empty files without a blob and every refusal take the
   * transactional path. Node count as `internalCp`: a file copied onto a
   * missing destination counts one node; a symlink copy counts none.
   */
  protected async tryFusedCp(
    src: string,
    dest: string,
    _options?: CpOptions
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (
      !target ||
      dest === src ||
      dest.startsWith(`${src}/`) ||
      dest === "/" ||
      this.maxCpNodes < 1 ||
      dest.split("/").filter(Boolean).length > this.maxDepth
    ) {
      return false;
    }
    const destParent = parentPath(dest);
    if (this.anyHidden([src, destParent, dest])) {
      return false;
    }
    if (!this.tryOptimisticNodeCountIncrement()) {
      return false;
    }
    const ws = this.workspaceId;
    let row: FusedRow & { counted: boolean };
    try {
      row = await this.runFused(
        target.client,
        `WITH ${FsFusedWritesBase.lookupCtes(
          "ARRAY[$3::ltree, $4::ltree, $5::ltree]"
        )},
         s AS MATERIALIZED (SELECT * FROM live WHERE path = $3::ltree),
         types AS MATERIALIZED (
           SELECT (SELECT node_type FROM s) AS s,
                  (SELECT blob_hash IS NULL FROM s) AS no_blob,
                  (SELECT node_type FROM live WHERE path = $4::ltree) AS p,
                  (SELECT node_type FROM live WHERE path = $5::ltree) AS d
         ),
         validation AS MATERIALIZED (
           SELECT CASE
             WHEN s = 'symlink' THEN 'ok'
             WHEN s IS DISTINCT FROM 'file' OR no_blob THEN 'refused'
             WHEN p IS DISTINCT FROM 'directory' THEN 'refused'
             WHEN d = 'directory' THEN 'refused'
             ELSE 'ok'
           END AS status,
           s = 'file' AND d IS NULL AS counted
           FROM types
         ),
         ${FsFusedWritesBase.bump("EXISTS (SELECT 1 FROM validation WHERE status = 'ok')")},
         ${VERSION_LOCKED_CTE},
         written AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, $2, $5::ltree,
                  CASE WHEN s.node_type = 'file' THEN s.blob_hash END,
                  s.node_type,
                  CASE WHEN s.node_type = 'symlink' THEN COALESCE(s.symlink_target, '') END,
                  CASE WHEN s.node_type = 'symlink' THEN 511 ELSE s.mode END,
                  CASE WHEN s.node_type = 'symlink'
                       THEN octet_length(COALESCE(s.symlink_target, ''))
                       ELSE s.size_bytes END,
                  now()
           FROM s CROSS JOIN validation CROSS JOIN version_locked
           WHERE validation.status = 'ok' AND version_locked.bumped > 0
           ${FsFusedWritesBase.UPSERT_ENTRY}
         )
         SELECT validation.status, COALESCE(validation.counted, false) AS counted,
                version_locked.bumped
         FROM validation CROSS JOIN version_locked`,
        [
          ws,
          target.versionId,
          pathToLtree(src, ws),
          pathToLtree(destParent, ws),
          pathToLtree(dest, ws),
        ]
      );
    } catch (error) {
      this.decrementCachedNodeCount();
      throw error;
    }
    const done = this.checkOk(row);
    if (!done || !row.counted) {
      this.decrementCachedNodeCount();
    }
    return done;
  }

  // -- appendFile ---------------------------------------------------------------

  /**
   * `appendFile` of text onto a text file (or a new file) in an existing
   * directory, in one statement: the new content is the stored text plus
   * the appended text, hashed in SQL (`sha256(convert_to(.., 'UTF8'))`,
   * which is `prepareBlob`'s hash on a UTF-8 database; any other server
   * encoding takes the transactional path), so the file is never
   * read into the client. Mode becomes 0644, as `internalWriteFile` sets it.
   *
   * Concurrent appends to one file serialize on the version row lock
   * (`lockedWriteClient`), each reading the content the previous one wrote.
   */
  protected async tryFusedAppend(
    path: string,
    content: string | Uint8Array
  ): Promise<boolean> {
    const target = this.fusedTarget();
    if (
      !target ||
      typeof content !== "string" ||
      path === "/" ||
      this.maxWorkspaceBytes !== undefined ||
      this.chunking
    ) {
      return false;
    }
    const parent = parentPath(path);
    if (this.anyHidden([parent, path])) {
      return false;
    }
    this.validatePathDepth(path);
    if (!this.tryOptimisticNodeCountIncrement()) {
      return false;
    }
    const ws = this.workspaceId;
    const appendSize = new TextEncoder().encode(content).byteLength;
    let row: FusedRow & { existed: boolean };
    try {
      row = await this.runFused(
        target.client,
        `WITH ${FsFusedWritesBase.lookupCtes("ARRAY[$3::ltree, $4::ltree]")},
         t AS MATERIALIZED (SELECT * FROM live WHERE path = $4::ltree),
         old AS MATERIALIZED (
           SELECT b.content, b.binary_data
           FROM t JOIN fs_blobs b ON b.workspace_id = $1 AND b.hash = t.blob_hash
         ),
         validation AS MATERIALIZED (
           SELECT CASE
             WHEN current_setting('server_encoding') <> 'UTF8' THEN 'refused'
             WHEN (SELECT node_type FROM live WHERE path = $3::ltree)
                  IS DISTINCT FROM 'directory' THEN 'refused'
             WHEN NOT EXISTS (SELECT 1 FROM t) THEN
               CASE WHEN $6::bigint > $7::bigint THEN 'refused' ELSE 'ok' END
             WHEN (SELECT node_type FROM t) <> 'file' THEN 'refused'
             WHEN (SELECT binary_data IS NOT NULL FROM old) THEN 'refused'
             WHEN COALESCE((SELECT size_bytes FROM t), 0) + $6::bigint > $7::bigint
               THEN 'refused'
             ELSE 'ok'
           END AS status,
           EXISTS (SELECT 1 FROM t) AS existed
         ),
         merged AS MATERIALIZED (
           SELECT x.text, convert_to(x.text, 'UTF8') AS bytes
           FROM (
             SELECT COALESCE((SELECT content FROM old), '') || $5::text AS text
           ) x
           WHERE EXISTS (SELECT 1 FROM validation WHERE status = 'ok')
         ),
         ${FsFusedWritesBase.bump("EXISTS (SELECT 1 FROM validation WHERE status = 'ok')")},
         ${VERSION_LOCKED_CTE},
         blob_upsert AS (
           INSERT INTO fs_blobs (workspace_id, hash, content, binary_data, size_bytes)
           SELECT $1, sha256(m.bytes), m.text, NULL, octet_length(m.bytes)
           FROM merged m CROSS JOIN version_locked
           WHERE version_locked.bumped > 0
           ON CONFLICT (workspace_id, hash) DO NOTHING
           RETURNING 1
         ),
         written AS (
           INSERT INTO fs_entries
             (workspace_id, version_id, path, blob_hash, node_type,
              symlink_target, mode, size_bytes, mtime)
           SELECT $1, $2, $4::ltree, sha256(m.bytes), 'file', NULL, 420,
                  octet_length(m.bytes), now()
           FROM merged m CROSS JOIN version_locked
           WHERE version_locked.bumped > 0
           ${FsFusedWritesBase.UPSERT_ENTRY}
         )
         SELECT validation.status, validation.existed, version_locked.bumped
         FROM validation CROSS JOIN version_locked`,
        [
          ws,
          target.versionId,
          pathToLtree(parent, ws),
          pathToLtree(path, ws),
          content,
          appendSize,
          this.maxFileSize,
        ]
      );
    } catch (error) {
      this.decrementCachedNodeCount();
      throw error;
    }
    const written = row.status === "ok" && Number(row.bumped) > 0;
    if (!written || row.existed) {
      this.decrementCachedNodeCount();
    }
    // Refused: nothing was written; the transactional path decides.
    return row.status === "ok" ? this.wrote(row) : false;
  }
}

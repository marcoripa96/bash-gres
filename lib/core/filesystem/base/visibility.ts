import { isExcluded } from "../../exclude.js";
import { monotonicNow } from "../../monotonic-now.js";
import { mountVisible } from "../../mounts.js";
import {
  fileName,
  ltreeFileName,
  ltreeToPath,
  normalizePath,
  parentPath,
  pathToLtree,
} from "../../path-encoding.js";
import type {
  DirentEntry,
  DirentStatEntry,
  FsStat,
  NodeType,
  SqlClient,
  SqlParam,
  WalkEntry,
} from "../../types.js";
import { FsError } from "../../types.js";
import { Coalescer } from "../internals/coalescer.js";
import { TOMBSTONE } from "../internals/constants.js";
import type { InternalEntryShape } from "../internals/entry-shapes.js";
import { fetchReadRows } from "../internals/read-rows.js";
import type {
  BlobRow,
  DirChildRow,
  EntryRow,
  FileReadRow,
  SubtreeRow,
} from "../internals/rows.js";
import { versionIdSql } from "../internals/version-sql.js";
import {
  STAT_READ_TAG,
  unwrittenSince,
  writeTick,
} from "../internals/write-clock.js";
import { FsVersionBase } from "./version.js";

/** Most rows the stat cache holds, listings' children and lookups together. */
const STAT_CACHE_MAX_ROWS = 4000;

/**
 * Entry rows (all versions the handle reads, tombstones included) a
 * subtree may hold for a walk to fetch it whole (`listDirectory`).
 */
export const WALK_PREFETCH_ROWS = 2000;

/** Most subtrees remembered as too large to prefetch (`bigTrees`). */
const BIG_TREES_MAX = 1000;

/** Paths one `prefetchReads` call fetches at most; the rest are skipped. */
const PREFETCH_MAX_PATHS = 1000;

/**
 * Content one `prefetchReads` statement carries: files ship in path order
 * while the ones before them sum under this, and a file over it never
 * ships, so a batch holds under twice this (1 MiB). It lives only while
 * its command runs: the bound is what many sessions add at once.
 */
const PREFETCH_MAX_BYTES = 512 * 1024;

/** Content bytes the read cache holds; past it, it starts over. */
const READ_CACHE_MAX_BYTES = 2 * 1024 * 1024;

/** When a stat cache entry's statement was sent, and on which version. */
interface CacheStamp {
  /** `writeTick()` before the statement was sent. */
  tick: number;
  /** `monotonicNow()` at the same moment. */
  at: number;
  /** The handle's version when the answer came back. */
  versionId: number | null;
}

/** One directory listing in the stat cache (`FsVisibilityBase.listings`). */
interface CachedListing extends CacheStamp {
  /** Visible children by name. */
  children: Map<string, DirChildRow>;
}

/** One `lookupEntry` answer in the stat cache (`FsVisibilityBase.points`). */
interface CachedLookup extends CacheStamp {
  row: DirChildRow | null;
}

/** One prefetched read in the read cache (`FsVisibilityBase.reads`). */
interface CachedRead extends CacheStamp {
  /** The file with its content, a directory, or null: nothing there. */
  row: FileReadRow | null;
}

/** Content bytes a read cache entry holds. */
function readSize(entry: CachedRead): number {
  return entry.row ? Number(entry.row.size_bytes) : 0;
}

/** Taken before a statement is sent: what its answer is valid from. */
function cacheStamp(): CacheStamp {
  return { tick: writeTick(), at: monotonicNow(), versionId: null };
}

export class FsVisibilityBase extends FsVersionBase {
  /** Coalesces concurrent `lookupEntry` calls; see `Coalescer`. */
  private readonly lookups = new Coalescer<EntryRow>({
    one: (path) =>
      this.withReadOnlyWorkspace((tx) => this.resolveEntry(tx, path)),
    many: async (paths) => {
      const rows = await this.withReadOnlyWorkspace((tx) =>
        this.resolveEntries(tx, paths)
      );
      const found = new Map<string, EntryRow>();
      for (const [path, row] of rows) {
        if (row) {
          found.set(path, row);
        }
      }
      return found;
    },
    // Metadata rows are small; a `du` of a large tree still fits a few.
    maxBatch: 256,
    // A transaction's calls run on its own connection, one at a time.
    unbatched: () => this.txClient !== null,
  });

  /** True when excludes or mounts make `posixPath` invisible to reads. */
  protected isHiddenFromReads(posixPath: string): boolean {
    return (
      (!this.excludes.empty && isExcluded(this.excludes, posixPath)) ||
      (!this.mounts.empty && !mountVisible(this.mounts, posixPath))
    );
  }

  /**
   * `resolveEntry` for a public single-path read, with concurrent calls
   * answered by one `resolveEntries` query (a lone call still runs the
   * single-path query). Callers must reach this before their first `await`.
   * Inside `transaction()` lookups run directly against the open transaction.
   */
  protected lookupEntry(posixPath: string): Promise<DirChildRow | null> {
    if (!this.statCacheActive) {
      return this.lookups.load(posixPath);
    }
    this.expireAll();
    const cached = this.cachedLookup(posixPath);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }
    const stamp = cacheStamp();
    return this.lookups.load(posixPath).then((row) => {
      this.cacheLookup(posixPath, row, stamp);
      return row;
    });
  }

  /**
   * The stat cache (`statCacheMs`). `listings`: each listing's children, by
   * the internal path of the directory listed; a listing holds every
   * visible child, so a name it lacks does not exist. `points`: each
   * `lookupEntry` answer by path, so a path stat'ed twice (`cp`, `mv`,
   * `test` then a write) costs one query. An entry is valid while younger
   * than `statCacheMs`, on the version the handle had when it was read,
   * with no write to the workspace in flight or ended since its statement
   * was sent (`unwrittenSince`).
   */
  private readonly listings = new Map<string, CachedListing>();
  private readonly points = new Map<string, CachedLookup>();
  private cachedRows = 0;
  /**
   * `at` of the newest entry in any of the caches: past it by more than
   * `statCacheMs`, every entry is invalid and `expireAll` drops them all,
   * so an idle handle does not keep expired rows until each is looked at.
   */
  private newestAt = Number.NEGATIVE_INFINITY;

  /** Drop every cache when all of it has expired. */
  private expireAll(): void {
    if (monotonicNow() - this.newestAt <= this.statCacheMs) {
      return;
    }
    if (this.cachedRows > 0 || this.reads.size > 0 || this.bigTrees.size > 0) {
      this.listings.clear();
      this.points.clear();
      this.cachedRows = 0;
      this.reads.clear();
      this.readBytes = 0;
      this.bigTrees.clear();
    }
  }

  /** Record that an entry stamped at `at` was cached (`expireAll`). */
  private noteNewest(at: number): void {
    this.newestAt = Math.max(this.newestAt, at);
  }

  /**
   * `stamp` with the handle's version now, if an answer sent at `stamp` may
   * be kept: null when a write may have changed it since, or the version
   * moved, or it is already past `statCacheMs`.
   */
  private keepable(stamp: CacheStamp): CacheStamp | null {
    const kept = { ...stamp, versionId: this.cachedVersionId };
    return this.stampValid(kept, monotonicNow()) ? kept : null;
  }
  /** Subtrees past `WALK_PREFETCH_ROWS`, by internal path, while valid. */
  private readonly bigTrees = new Map<string, CacheStamp>();
  /**
   * Walk statements in flight, by walk root: settled once their listings
   * are cached, so a sibling listed meanwhile (`find` lists siblings
   * concurrently) waits for them instead of fetching the subtree again.
   */
  private readonly walks = new Map<string, Promise<void>>();
  /**
   * The read cache: rows `prefetchReads` fetched, by internal path, for
   * readFile / readFileBuffer to answer from under the stat cache's rule.
   * Only what a prefetch asked for lands here: reads never fill it, and
   * the prefetch's `release` (the read command calls it when the built-in
   * ends) takes its rows out, so nothing stays after the command.
   */
  private readonly reads = new Map<string, CachedRead>();
  private readBytes = 0;

  /**
   * The prefetched row for `internal` (null: nothing there), undefined
   * when not cached. Never a symlink or a file without its content.
   */
  protected cachedRead(internal: string): FileReadRow | null | undefined {
    if (!this.statCacheActive) {
      return undefined;
    }
    this.expireAll();
    const hit = this.reads.get(internal);
    if (hit && !this.stampValid(hit, monotonicNow())) {
      this.dropRead(internal, hit);
      return undefined;
    }
    return hit?.row;
  }

  /**
   * Fetch the files at `internals` in one statement into the read cache,
   * for reads that follow (a command given many files reads them one at a
   * time). Up to PREFETCH_MAX_PATHS paths and PREFETCH_MAX_BYTES of
   * content in path order (under 1 MiB a batch; a file over 512 KiB never
   * ships); files past that, over `maxReadSize`, symlinks and paths hidden
   * from reads are left to the reads themselves. A no-op without the stat
   * cache. Returns `release`, which drops this batch's rows.
   */
  protected async prefetchReads(internals: string[]): Promise<() => void> {
    const kept = new Map<string, CachedRead>();
    const release = () => {
      for (const [path, entry] of kept) {
        this.dropRead(path, entry);
      }
      kept.clear();
    };
    if (!this.statCacheActive) {
      return release;
    }
    const paths = [
      ...new Set(internals.filter((p) => !this.isHiddenFromReads(p))),
    ].slice(0, PREFETCH_MAX_PATHS);
    if (paths.length === 0) {
      return release;
    }
    const stamp = cacheStamp();
    const rows = await this.withReadOnlyWorkspace(async (tx) =>
      fetchReadRows(
        tx,
        this.workspaceId,
        await this.versionIdParam(tx),
        paths,
        {
          maxShipSize: Math.min(
            this.maxReadSize ?? PREFETCH_MAX_BYTES,
            PREFETCH_MAX_BYTES
          ),
          maxBytes: PREFETCH_MAX_BYTES,
        }
      )
    );
    const at = this.keepable(stamp);
    if (!at) {
      return release;
    }
    for (const path of paths) {
      const found = rows.get(path);
      const row = found ? { ...found } : null;
      if (
        row &&
        (row.node_type === "symlink" ||
          (row.node_type === "file" && !found?.shipped))
      ) {
        continue;
      }
      const old = this.reads.get(path);
      if (old) {
        this.dropRead(path, old);
      }
      const entry: CachedRead = { ...at, row };
      if (
        this.readBytes + readSize(entry) > READ_CACHE_MAX_BYTES ||
        this.reads.size >= STAT_CACHE_MAX_ROWS
      ) {
        this.reads.clear();
        this.readBytes = 0;
      }
      this.reads.set(path, entry);
      this.noteNewest(entry.at);
      this.readBytes += readSize(entry);
      kept.set(path, entry);
    }
    return release;
  }

  /** Forget `entry`, if it is still the one cached for `path`. */
  private dropRead(path: string, entry: CachedRead): void {
    if (this.reads.get(path) === entry) {
      this.reads.delete(path);
      this.readBytes -= readSize(entry);
    }
  }

  /** A valid cached listing of `dirPosix`, else undefined. */
  private validListing(dirPosix: string): CachedListing | undefined {
    const listing = this.listings.get(dirPosix);
    if (listing && !this.stampValid(listing, monotonicNow())) {
      this.listings.delete(dirPosix);
      this.cachedRows -= listing.children.size;
      return undefined;
    }
    return listing;
  }

  /**
   * The children of directory `dirPosix` from the stat cache, in listing
   * order; undefined when not cached. readdir* answer from it.
   */
  protected cachedChildren(dirPosix: string): DirChildRow[] | undefined {
    if (!this.statCacheActive) {
      return undefined;
    }
    this.expireAll();
    const listing = this.validListing(dirPosix);
    return listing ? [...listing.children.values()] : undefined;
  }

  /**
   * The subtree to fetch whole when listing `dirPosix`: its parent, when
   * the parent's listing is cached and shows `dirPosix` as a directory (a
   * walk going down) and the parent's subtree is not known to be large.
   */
  private walkRoot(dirPosix: string): string | null {
    if (!this.statCacheActive || dirPosix === "/") {
      return null;
    }
    const parent = parentPath(dirPosix);
    const listing = this.validListing(parent);
    if (listing?.children.get(fileName(dirPosix))?.node_type !== "directory") {
      return null;
    }
    const big = this.bigTrees.get(parent);
    if (big) {
      if (this.stampValid(big, monotonicNow())) {
        return null;
      }
      this.bigTrees.delete(parent);
    }
    return parent;
  }

  private markBigTree(root: string, stamp: CacheStamp): void {
    const mark = this.keepable(stamp);
    if (!mark) {
      return;
    }
    if (this.bigTrees.size >= BIG_TREES_MAX) {
      this.bigTrees.clear();
    }
    this.bigTrees.set(root, mark);
    this.noteNewest(mark.at);
  }

  /**
   * Cache a listing for `root` and for every directory in `rows`, its
   * subtree without it; returns the children of `dirPosix` in row order.
   * A directory's children are the rows one level under it; a row under
   * something that is not a directory row (a tombstoned directory's older
   * children) goes to no listing.
   */
  private cacheSubtree(
    root: string,
    dirPosix: string,
    rows: DirChildRow[],
    stamp: CacheStamp
  ): DirChildRow[] {
    const rootLt = pathToLtree(root, this.workspaceId);
    const byParent = new Map<string, DirChildRow[]>([[rootLt, []]]);
    for (const r of rows) {
      if (r.node_type === "directory") {
        byParent.set(r.path, []);
      }
    }
    for (const r of rows) {
      byParent.get(r.path.slice(0, r.path.lastIndexOf(".")))?.push(r);
    }
    for (const [lt, children] of byParent) {
      this.cacheListing(
        lt === rootLt ? root : ltreeToPath(lt),
        children,
        stamp
      );
    }
    return byParent.get(pathToLtree(dirPosix, this.workspaceId)) ?? [];
  }

  /** Whether the stat cache serves and keeps answers on this handle. */
  private get statCacheActive(): boolean {
    return this.statCacheMs > 0 && this.txClient === null;
  }

  private stampValid(stamp: CacheStamp, now: number): boolean {
    return (
      stamp.versionId !== null &&
      now - stamp.at <= this.statCacheMs &&
      stamp.versionId === this.cachedVersionId &&
      unwrittenSince(this.workspaceId, stamp.tick)
    );
  }

  /**
   * The cached row for `posixPath` (null: absent), undefined on a miss.
   * When both a lookup and its directory's listing are cached, the later
   * one answers.
   */
  private cachedLookup(posixPath: string): DirChildRow | null | undefined {
    const now = monotonicNow();
    let point = this.points.get(posixPath);
    if (point && !this.stampValid(point, now)) {
      this.points.delete(posixPath);
      this.cachedRows -= 1;
      point = undefined;
    }
    const listing =
      posixPath === "/" ? undefined : this.validListing(parentPath(posixPath));
    if (listing && (!point || listing.tick > point.tick)) {
      return listing.children.get(fileName(posixPath)) ?? null;
    }
    return point?.row;
  }

  /** Room for `rows` more cached rows: clears the cache when full. */
  private makeRoom(rows: number): boolean {
    if (this.cachedRows + rows > STAT_CACHE_MAX_ROWS) {
      this.listings.clear();
      this.points.clear();
      this.cachedRows = 0;
    }
    return rows <= STAT_CACHE_MAX_ROWS;
  }

  /** Keep a `lookupEntry` answer, unless a write may have changed it since. */
  private cacheLookup(
    posixPath: string,
    row: DirChildRow | null,
    stamp: CacheStamp
  ): void {
    const kept = this.keepable(stamp);
    if (!kept) {
      return;
    }
    const point: CachedLookup = { ...kept, row };
    if (this.points.delete(posixPath)) {
      this.cachedRows -= 1;
    }
    if (this.makeRoom(1)) {
      this.points.set(posixPath, point);
      this.noteNewest(point.at);
      this.cachedRows += 1;
    }
  }

  /**
   * Keep `rows`, the children of `dirPosix` from a listing sent at
   * `stamp`, unless a write may have changed them since.
   */
  private cacheListing(
    dirPosix: string,
    rows: DirChildRow[],
    stamp: CacheStamp
  ): void {
    const kept = this.keepable(stamp);
    if (!kept) {
      return;
    }
    const listing: CachedListing = {
      ...kept,
      children: new Map(rows.map((r) => [ltreeFileName(r.path), r])),
    };
    const old = this.listings.get(dirPosix);
    if (old) {
      this.listings.delete(dirPosix);
      this.cachedRows -= old.children.size;
    }
    if (this.makeRoom(rows.length)) {
      this.listings.set(dirPosix, listing);
      this.noteNewest(listing.at);
      this.cachedRows += rows.length;
    }
  }

  protected async resolveEntry(
    tx: SqlClient,
    posixPath: string
  ): Promise<EntryRow | null> {
    if (this.isHiddenFromReads(posixPath)) {
      return null;
    }
    const versionId = await this.versionIdParam(tx);
    const lt = pathToLtree(posixPath, this.workspaceId);
    // Flip: select entries at this exact path first (typically 1 row), then
    // join to the descendant's ancestor closure to pick the nearest ancestor
    // that owns it. The lateral form probes once per ancestor (O(chain_depth)
    // GiST lookups); this form does a single path lookup plus an ordered
    // closure scan with a cheap join filter, regardless of chain depth.
    //
    // The CTE is `MATERIALIZED` deliberately: under prepared-statement plan
    // caching, postgres switches to a generic plan after ~5 executions, and
    // its generic costing for the un-fenced shape inverts the join order
    // (drives from ancestors, probes the path GiST 51× per read at depth 50).
    // Materializing the path lookup keeps it as the build side of the join.
    const r = await tx.query<EntryRow>(
      `${STAT_READ_TAG}
       WITH e AS MATERIALIZED (
         SELECT workspace_id, version_id, path, blob_hash, node_type,
                symlink_target, mode, size_bytes, mtime, created_at
         FROM fs_entries
         WHERE workspace_id = $1 AND path = $2::ltree
       )
       SELECT e.workspace_id, e.version_id, e.path::text AS path, e.blob_hash,
              e.node_type, e.symlink_target, e.mode, e.size_bytes, e.mtime, e.created_at
       FROM e
       JOIN version_ancestors a
         ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
       WHERE a.descendant_id = ${versionIdSql(3)}
       ORDER BY a.depth ASC
       LIMIT 1`,
      [this.workspaceId, lt, versionId]
    );
    const row = r.rows[0];
    if (!row || row.node_type === TOMBSTONE) {
      return null;
    }
    return row;
  }

  /**
   * Visibility lookup for many paths in a single round-trip. Mirrors
   * `resolveEntry` but unrolls over an array of requested paths, evaluates
   * each one's nearest-ancestor row independently, and returns a Map keyed
   * by the original input path. Lets hot write paths fold parent-existence
   * + existing-entry checks into one query.
   *
   * Single-path callers should keep using `resolveEntry`: the planner
   * picks a tighter plan for a literal `path = $n::ltree` predicate than
   * for `path = req.p` over `unnest`, and we don't want to regress reads
   * for the savings on writes.
   */
  protected async resolveEntries(
    tx: SqlClient,
    posixPaths: string[]
  ): Promise<Map<string, EntryRow | null>> {
    const out = new Map<string, EntryRow | null>();
    const lookups: { posix: string; lt: string }[] = [];
    for (const posix of posixPaths) {
      if (out.has(posix)) {
        continue;
      }
      if (this.isHiddenFromReads(posix)) {
        out.set(posix, null);
        continue;
      }
      lookups.push({ posix, lt: pathToLtree(posix, this.workspaceId) });
      out.set(posix, null);
    }
    if (lookups.length === 0) {
      return out;
    }
    if (lookups.length === 1) {
      // Single path: defer to the indexed direct-equality plan.
      const only = lookups[0]!;
      const row = await this.resolveEntry(tx, only.posix);
      if (row) {
        out.set(only.posix, row);
      }
      return out;
    }

    const versionId = await this.versionIdParam(tx);
    const ltArray = lookups.map((l) => l.lt);
    // DISTINCT ON (path) over an ordered scan picks the nearest-ancestor row
    // per requested path. Same flip and same MATERIALIZED fence as
    // resolveEntry — keep the path lookup as the build side of the join even
    // under generic plan caching.
    const r = await tx.query<EntryRow>(
      `${STAT_READ_TAG}
       WITH e AS MATERIALIZED (
         SELECT workspace_id, version_id, path, blob_hash, node_type,
                symlink_target, mode, size_bytes, mtime, created_at
         FROM fs_entries
         WHERE workspace_id = $1 AND path = ANY($2::ltree[])
       )
       SELECT DISTINCT ON (e.path)
              e.workspace_id, e.version_id, e.path::text AS path, e.blob_hash,
              e.node_type, e.symlink_target, e.mode, e.size_bytes, e.mtime, e.created_at
       FROM e
       JOIN version_ancestors a
         ON a.workspace_id = $1 AND a.ancestor_id = e.version_id
       WHERE a.descendant_id = ${versionIdSql(3)}
       ORDER BY e.path, a.depth ASC`,
      [this.workspaceId, ltArray, versionId]
    );
    const ltToPosix = new Map<string, string>();
    for (const l of lookups) {
      ltToPosix.set(l.lt, l.posix);
    }
    for (const row of r.rows) {
      if (row.node_type === TOMBSTONE) {
        continue;
      }
      const posix = ltToPosix.get(row.path);
      if (posix !== undefined) {
        out.set(posix, row);
      }
    }
    return out;
  }

  protected async resolveEntryFollowSymlink(
    tx: SqlClient,
    posixPath: string,
    maxDepth: number = this.maxSymlinkDepth
  ): Promise<EntryRow> {
    const node = await this.resolveEntry(tx, posixPath);
    return this.followSymlinkFrom(posixPath, node, maxDepth, tx);
  }

  /**
   * The rest of `resolveEntryFollowSymlink` for a row already fetched at
   * `posixPath` (e.g. by a coalesced lookup): ENOENT when missing, else follow
   * symlinks up to `maxDepth`, against `tx` when given.
   */
  protected followSymlinkFrom(
    posixPath: string,
    node: EntryRow | null,
    maxDepth: number,
    tx: SqlClient
  ): Promise<EntryRow>;
  protected followSymlinkFrom(
    posixPath: string,
    node: DirChildRow | null,
    maxDepth: number
  ): Promise<DirChildRow>;
  protected async followSymlinkFrom(
    posixPath: string,
    node: DirChildRow | null,
    maxDepth: number,
    tx?: SqlClient
  ): Promise<DirChildRow> {
    if (!node) {
      throw new FsError("ENOENT", "no such file or directory", posixPath);
    }
    if (node.node_type === "symlink" && node.symlink_target) {
      if (maxDepth <= 0) {
        throw new FsError(
          "ELOOP",
          "too many levels of symbolic links",
          posixPath
        );
      }
      const target = this.resolveLinkTargetPath(posixPath, node.symlink_target);
      if (tx) {
        return this.resolveEntryFollowSymlink(tx, target, maxDepth - 1);
      }
      // Outside a transaction each hop is a `lookupEntry`: coalesced with
      // concurrent lookups, and answered by the stat cache when it can.
      const next = await this.lookupEntry(target);
      return this.followSymlinkFrom(target, next, maxDepth - 1);
    }
    return node;
  }

  protected async getBlob(
    tx: SqlClient,
    hash: Uint8Array
  ): Promise<BlobRow | null> {
    const r = await tx.query<BlobRow>(
      `SELECT hash, content, binary_data, size_bytes
       FROM fs_blobs
       WHERE workspace_id = $1 AND hash = $2
       LIMIT 1`,
      [this.workspaceId, hash]
    );
    return r.rows[0] ?? null;
  }

  // -- Visible directory listing ---------------------------------------------

  protected async listVisibleChildren(
    tx: SqlClient,
    parentPosix: string
  ): Promise<DirChildRow[]> {
    const versionId = await this.versionIdParam(tx);
    const lt = pathToLtree(parentPosix, this.workspaceId);
    const baseParams: SqlParam[] = [this.workspaceId, versionId, lt, TOMBSTONE];
    const exc = this.buildExcludeClause("e.path", baseParams.length + 1);
    const mnt = this.buildMountClause(
      "e.path",
      baseParams.length + 1 + exc.params.length
    );
    const r = await tx.query<DirChildRow>(
      `WITH visible AS (
         SELECT DISTINCT ON (e.path)
           e.path::text AS path,
           e.node_type,
           e.blob_hash,
           e.symlink_target,
           e.mode,
           e.size_bytes,
           e.mtime
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
         WHERE e.workspace_id = $1
           AND a.descendant_id = ${versionIdSql(2)}
           AND e.path <@ $3::ltree
           AND e.path != $3::ltree
           AND nlevel(e.path) = nlevel($3::ltree) + 1
           AND ${exc.sql}
           AND ${mnt.sql}
         ORDER BY e.path, a.depth ASC
       )
       SELECT * FROM visible WHERE node_type != $4 ORDER BY path`,
      [...baseParams, ...exc.params, ...mnt.params]
    );
    return r.rows;
  }

  /**
   * `resolveEntryFollowSymlink(dir)` + the ENOTDIR check + the listing in one
   * round-trip: the directory's own nearest-ancestor row comes back first
   * (`self = 0`), the listing after, gated on that row being a directory.
   * `scope` picks the listing: `listVisibleChildren` (default; readdir*, so
   * every `ls`/`find`/`grep -r` level) or `listVisibleSubtree` without the
   * root ("subtree"; walk). A symlinked directory falls back to the
   * two-step path, which follows the link chain.
   */
  protected listDirectory(
    tx: SqlClient,
    dirPosix: string,
    userPath: string
  ): Promise<DirChildRow[]>;
  protected listDirectory(
    tx: SqlClient,
    dirPosix: string,
    userPath: string,
    scope: "subtree"
  ): Promise<SubtreeRow[]>;
  protected async listDirectory(
    tx: SqlClient,
    dirPosix: string,
    userPath: string,
    scope: "children" | "subtree" = "children"
  ): Promise<DirChildRow[] | SubtreeRow[]> {
    if (this.isHiddenFromReads(dirPosix)) {
      throw new FsError("ENOENT", "no such file or directory", dirPosix);
    }
    let walkRoot = scope === "children" ? this.walkRoot(dirPosix) : null;
    const pending = walkRoot === null ? undefined : this.walks.get(walkRoot);
    if (pending) {
      await pending;
      const listed = this.cachedChildren(dirPosix);
      if (listed) {
        return listed;
      }
      walkRoot = null;
    }
    if (walkRoot === null) {
      return this.listDirectoryStatement(tx, dirPosix, userPath, scope, null);
    }
    let settle = (): void => undefined;
    const root = walkRoot;
    this.walks.set(
      root,
      new Promise((resolve) => {
        settle = resolve;
      })
    );
    try {
      return await this.listDirectoryStatement(
        tx,
        dirPosix,
        userPath,
        scope,
        root
      );
    } finally {
      this.walks.delete(root);
      settle();
    }
  }

  private async listDirectoryStatement(
    tx: SqlClient,
    dirPosix: string,
    userPath: string,
    scope: "children" | "subtree",
    walkRoot: string | null
  ): Promise<DirChildRow[] | SubtreeRow[]> {
    // Taken before the statement is sent: a write that ends after this
    // keeps the listing out of the stat cache.
    const stamp = cacheStamp();
    const versionId = await this.versionIdParam(tx);
    const lt = pathToLtree(dirPosix, this.workspaceId);
    const baseParams: SqlParam[] = [this.workspaceId, versionId, lt, TOMBSTONE];
    if (walkRoot !== null) {
      baseParams.push(pathToLtree(walkRoot, this.workspaceId));
    }
    // A walk going down (walkRoot): the statement also counts the walk
    // root's entry rows up to WALK_PREFETCH_ROWS + 1 (an index scan that
    // stops there) and, under the bound, lists its whole subtree instead
    // of this directory's children, for the stat cache to answer the rest
    // of the walk. Past it, the children as usual.
    const walk =
      walkRoot === null
        ? null
        : {
            ctes: `,
       probe AS MATERIALIZED (
         SELECT count(*) <= ${WALK_PREFETCH_ROWS} AS small
         FROM (
           SELECT 1
           FROM fs_entries e
           WHERE e.workspace_id = $1
             AND e.path <@ $5::ltree
             AND (e.version_id IN (
               SELECT a.ancestor_id
               FROM version_ancestors a
               WHERE a.workspace_id = $1
                 AND a.descendant_id = ${versionIdSql(2)}
             )) IS TRUE
           LIMIT ${WALK_PREFETCH_ROWS + 1}
         ) bounded
       ),
       root AS MATERIALIZED (
         SELECT small, CASE WHEN small THEN $5::ltree ELSE $3::ltree END AS lt
         FROM probe
       )`,
            under: "(SELECT lt FROM root)",
            level:
              "((SELECT small FROM root) OR nlevel(e.path) = nlevel($3::ltree) + 1)",
            flag: "(SELECT small FROM root)",
          };
    const exc = this.buildExcludeClause("e.path", baseParams.length + 1);
    const mnt = this.buildMountClause(
      "e.path",
      baseParams.length + 1 + exc.params.length
    );
    // `self_e` keeps resolveEntry's MATERIALIZED path-lookup-first shape so
    // the generic plan can't invert the join (see resolveEntry).
    const r = await tx.query<
      SubtreeRow & { self: number; prefetched?: boolean | null }
    >(
      `${STAT_READ_TAG}
       WITH self_e AS MATERIALIZED (
         SELECT version_id, node_type
         FROM fs_entries
         WHERE workspace_id = $1 AND path = $3::ltree
       ),
       dir AS MATERIALIZED (
         SELECT s.node_type
         FROM self_e s
         JOIN version_ancestors a
           ON a.workspace_id = $1 AND a.ancestor_id = s.version_id
         WHERE a.descendant_id = ${versionIdSql(2)}
         ORDER BY a.depth ASC
         LIMIT 1
       )${walk?.ctes ?? ""},
       visible AS (
         SELECT DISTINCT ON (e.path)
           e.path::text AS path,
           e.node_type,
           e.blob_hash,
           e.symlink_target,
           e.mode,
           e.size_bytes,
           e.mtime,
           nlevel(e.path) - nlevel($3::ltree) AS depth_in_subtree
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
         WHERE EXISTS (SELECT 1 FROM dir WHERE node_type = 'directory')
           AND e.workspace_id = $1
           AND a.descendant_id = ${versionIdSql(2)}
           AND e.path <@ ${walk?.under ?? "$3::ltree"}
           AND e.path != ${walk?.under ?? "$3::ltree"}
           ${scope === "children" ? `AND ${walk?.level ?? "nlevel(e.path) = nlevel($3::ltree) + 1"}` : ""}
           AND ${exc.sql}
           AND ${mnt.sql}
         ORDER BY e.path, a.depth ASC
       )
       SELECT 0 AS self, NULL::text AS path, node_type,
              NULL::bytea AS blob_hash, NULL::text AS symlink_target,
              NULL::int AS mode, NULL::bigint AS size_bytes,
              NULL::timestamptz AS mtime, NULL::int AS depth_in_subtree${
                walk
                  ? `,
              ${walk.flag} AS prefetched`
                  : ""
              }
       FROM dir
       UNION ALL
       SELECT 1, path, node_type, blob_hash, symlink_target, mode,
              size_bytes, mtime, depth_in_subtree${walk ? ", NULL" : ""}
       FROM visible WHERE node_type != $4
       ORDER BY self, path`,
      [...baseParams, ...exc.params, ...mnt.params]
    );
    const self = r.rows[0];
    if (!self || Number(self.self) !== 0 || self.node_type === TOMBSTONE) {
      throw new FsError("ENOENT", "no such file or directory", dirPosix);
    }
    if (self.node_type === "symlink") {
      const node = await this.resolveEntryFollowSymlink(tx, dirPosix);
      if (node.node_type !== "directory") {
        throw new FsError("ENOTDIR", "not a directory, scandir", userPath);
      }
      const real = ltreeToPath(node.path);
      return scope === "subtree"
        ? this.listVisibleSubtree(tx, real, false)
        : this.listVisibleChildren(tx, real);
    }
    if (self.node_type !== "directory") {
      throw new FsError("ENOTDIR", "not a directory, scandir", userPath);
    }
    const rows = r.rows.slice(1);
    if (walkRoot !== null && self.prefetched === true) {
      return this.cacheSubtree(walkRoot, dirPosix, rows, stamp);
    }
    if (walkRoot !== null) {
      this.markBigTree(walkRoot, stamp);
    }
    if (scope === "children" && this.statCacheActive) {
      this.cacheListing(dirPosix, rows, stamp);
    }
    return rows;
  }

  /**
   * Fetch every visible (non-tombstone) entry under `scopeLtree` for
   * `versionId`, keyed by internal POSIX path. Used by batch primitives
   * (merge/cherryPick/revert) to do classification entirely in TypeScript
   * once each side's tree is in memory.
   */
  protected async fetchVisibleEntryMap(
    tx: SqlClient,
    versionId: number,
    scopeLtree: string
  ): Promise<Map<string, InternalEntryShape>> {
    const baseParams: SqlParam[] = [
      this.workspaceId,
      versionId,
      scopeLtree,
      TOMBSTONE,
    ];
    const exc = this.buildExcludeClause("e.path", baseParams.length + 1);
    const mnt = this.buildMountClause(
      "e.path",
      baseParams.length + 1 + exc.params.length
    );
    const r = await tx.query<{
      path: string;
      node_type: string;
      blob_hash: Uint8Array | null;
      symlink_target: string | null;
      mode: number;
      size_bytes: number | string;
      mtime: Date;
    }>(
      `WITH visible AS (
         SELECT DISTINCT ON (e.path)
           e.path::text AS path,
           e.node_type,
           e.blob_hash,
           e.symlink_target,
           e.mode,
           e.size_bytes,
           e.mtime
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
          WHERE e.workspace_id = $1
            AND a.descendant_id = $2
            AND e.path <@ $3::ltree
            AND ${exc.sql}
            AND ${mnt.sql}
          ORDER BY e.path, a.depth ASC
        )
        SELECT path, node_type, blob_hash, symlink_target, mode, size_bytes, mtime
        FROM visible WHERE node_type != $4`,
      [...baseParams, ...exc.params, ...mnt.params]
    );
    const map = new Map<string, InternalEntryShape>();
    for (const row of r.rows) {
      map.set(ltreeToPath(row.path), {
        type: row.node_type as NodeType,
        blobHash: row.blob_hash,
        symlinkTarget: row.symlink_target,
        mode: row.mode,
        sizeBytes: Number(row.size_bytes),
        mtime: new Date(row.mtime),
      });
    }
    return map;
  }

  protected async listVisibleSubtree(
    tx: SqlClient,
    rootPosix: string,
    includeRoot = false
  ): Promise<SubtreeRow[]> {
    const versionId = await this.versionIdParam(tx);
    const lt = pathToLtree(rootPosix, this.workspaceId);
    const filter = includeRoot ? "" : "AND e.path != $3::ltree";
    const baseParams: SqlParam[] = [this.workspaceId, versionId, lt, TOMBSTONE];
    const exc = this.buildExcludeClause("e.path", baseParams.length + 1);
    const mnt = this.buildMountClause(
      "e.path",
      baseParams.length + 1 + exc.params.length
    );
    const r = await tx.query<SubtreeRow>(
      `WITH visible AS (
         SELECT DISTINCT ON (e.path)
           e.path::text AS path,
           e.node_type,
           e.blob_hash,
           e.symlink_target,
           e.mode,
           e.size_bytes,
           e.mtime,
           nlevel(e.path) - nlevel($3::ltree) AS depth_in_subtree
         FROM fs_entries e
         JOIN version_ancestors a
           ON a.workspace_id = e.workspace_id AND a.ancestor_id = e.version_id
         WHERE e.workspace_id = $1
           AND a.descendant_id = ${versionIdSql(2)}
           AND e.path <@ $3::ltree
           ${filter}
           AND ${exc.sql}
           AND ${mnt.sql}
         ORDER BY e.path, a.depth ASC
       )
       SELECT * FROM visible WHERE node_type != $4 ORDER BY path`,
      [...baseParams, ...exc.params, ...mnt.params]
    );
    return r.rows;
  }

  // -- Symlink target resolution ---------------------------------------------

  protected resolveLinkTargetPath(linkPath: string, target: string): string {
    const resolved = target.startsWith("/")
      ? normalizePath(`${this.rootDir}/${target}`)
      : normalizePath(`${parentPath(linkPath)}/${target}`);
    this.guardRootBoundary(resolved);
    return resolved;
  }

  // -- Mappers ---------------------------------------------------------------

  protected mapSubtreeToWalk(row: SubtreeRow): WalkEntry {
    const userPath = ltreeToPath(row.path);
    return {
      path: this.toUserPath(userPath),
      name: fileName(userPath),
      depth: Number(row.depth_in_subtree),
      isFile: row.node_type === "file",
      isDirectory: row.node_type === "directory",
      isSymbolicLink: row.node_type === "symlink",
      mode: row.mode,
      size: Number(row.size_bytes),
      mtime: new Date(row.mtime),
      symlinkTarget: row.symlink_target,
    };
  }
}

export function mapDirChildToDirent(row: DirChildRow): DirentEntry {
  return {
    name: ltreeFileName(row.path),
    isFile: row.node_type === "file",
    isDirectory: row.node_type === "directory",
    isSymbolicLink: row.node_type === "symlink",
  };
}

export function mapDirChildToStatEntry(row: DirChildRow): DirentStatEntry {
  return {
    name: ltreeFileName(row.path),
    isFile: row.node_type === "file",
    isDirectory: row.node_type === "directory",
    isSymbolicLink: row.node_type === "symlink",
    mode: row.mode,
    size: Number(row.size_bytes),
    mtime: new Date(row.mtime),
    symlinkTarget: row.symlink_target,
  };
}

export function statFromEntry(row: DirChildRow): FsStat {
  return {
    isFile: row.node_type === "file",
    isDirectory: row.node_type === "directory",
    isSymbolicLink: row.node_type === "symlink",
    mode: row.mode,
    size: Number(row.size_bytes),
    mtime: new Date(row.mtime),
  };
}

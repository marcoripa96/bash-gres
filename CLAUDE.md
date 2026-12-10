# bash-gres

PostgreSQL-backed virtual filesystem for AI agents. `PgFileSystem` implements the `just-bash` `IFileSystem` interface, so it can be passed directly to `new Bash({ fs })`.

## Architecture

```
bash-gres (core)          PgFileSystem, setup(), search, types
bash-gres/drizzle         Drizzle adapter (createDrizzleClient) + schema
bash-gres/node-postgres   node-postgres (pg) adapter (createNodePgClient)
bash-gres/postgres        postgres.js adapter (createPostgresClient)
```

### Core + Adapter pattern

The core operates on a `SqlClient` interface (`query(text, params)` + `transaction(fn)`). Adapters wrap driver-specific connections into `SqlClient`:

- **postgres.js**: `createPostgresClient(sql)` from `bash-gres/postgres`
- **node-postgres (pg)**: `createNodePgClient(pool)` from `bash-gres/node-postgres`
- **Drizzle**: `createDrizzleClient(db)` from `bash-gres/drizzle`

Then pass the resulting `SqlClient` to `PgFileSystem({ db: client })` and `setup(client)`. Core has zero knowledge of any specific driver.

The Drizzle adapter (`lib/adapters/drizzle/adapter.ts`, drizzle-orm v1) turns the core's `$1, $2` text into one flat `sql.fromList` of `StringChunk`s and `sql.param` values; the split of each distinct text is cached (`parsedTexts`). Arrays go as a pg array literal: Bun SQL (checked on 1.4.5) sends a native array as `a,b` without braces for non-builtin types, so `$n::ltree[]`/`$n::lquery[]` fail with 22P02. Dates go as ISO strings.

### Bash integration

`PgFileSystem` structurally implements the `just-bash` `IFileSystem` interface. Users pass it directly:

```ts
import { Bash } from "just-bash";
const bash = new Bash({ fs: pgFs });
await bash.exec("echo hello > /file.txt");
```

### Key modules

- `lib/core/types.ts`: `SqlClient`, `FsError`, `SqlError`, all option/result interfaces
- `lib/core/filesystem.ts`: `PgFileSystem` class with all fs operations (implements `IFileSystem`)
- `lib/core/filesystem/ops/`: per-op implementations installed onto `PgFileSystem.prototype` (one file per op, e.g. `list-history.ts`, `version-diff.ts`, `merge.ts`); shared SQL helpers live next to them (`fetch-diff.ts`, `fetch-page-changes.ts`, `fetch-version-changes.ts`)
- `lib/core/setup.ts`: idempotent DDL: extensions, table, indexes, RLS, optional pgvector
- `lib/core/drop-workspace.ts`: `dropWorkspace(db, workspaceId)`, beside `setup()` (adapters re-export a native form). Deletes every fs table's rows for one workspace inside the caller's transaction (savepoint). First statement saves and sets `app.workspace_id`/`statement_timeout` (restored at the end); second takes the blob guard exclusive and blocking, before any row is read, so it waits only on guard holders and never closes a cycle with them. Refuses non-READ COMMITTED. Handles cached on a dropped version: every entry-writing statement reads `bumped` from `VERSION_LOCKED_CTE`, gates its inserts on `bumped > 0` and throws `forgetVersionError()` (`base/version.ts`: forgets the cached ids, same error as a never-created workspace) when the bump hit no row; keep that on new write statements
- `lib/core/path-encoding.ts`: path <-> ltree conversion using `_xHEX_` delimited encoding
- `lib/core/search.ts`: BM25 full-text search via pg_textsearch, optional pgvector semantic/hybrid. Every signal ranks only the chunks of blobs the handle can see (`visible` CTE + `IN_SCOPE`), so cost follows the search scope. Keep `IN_SCOPE`'s `IS TRUE` (a hashed SubPlan filter: as a semi-join the ~1-row estimate for `visible` picks nested loops) and the `MATERIALIZED` fence on BM25 scoring (otherwise `score > 0` can run in the chunk scan ahead of the scope test)
- `lib/core/grep.ts` + `grep-pattern.ts`: `grep()` / `grepCount()` / `grepFiles()` (GNU grep semantics, one statement per call). `grep-pattern.ts` compiles BRE/ERE/fixed into a Postgres ARE run newline-sensitive (`(?n)`), `-w`/`-x` as lookaround wrappers, and decides `indexable` (every pattern has a 3+ alnum run). `grepQuery` picks a branch at run time through the `grep_mode` CTE: with the trigram index (`setup({ enableTrigramSearch })`, `GREP_TRGM_INDEX`, valid per `pg_index.indisvalid`), no `-v` and no active RLS (`LIKE`/`~` are not leakproof, so the index cannot serve them under a policy), `probe` takes up to `GREP_PROBE_LIMIT + 1` matching blobs; within the limit the output starts from the entries pointing at them, else it reads the scope in path order. Keep: the pattern as a sub-select in `matching_blobs` (ANALYZE skips values over 1 kB, so a visible constant gets a biased estimate and a seq scan), `matching_blobs` MATERIALIZED apart from `probe`'s LIMIT, `IN (...) IS TRUE` membership filters, the ordered subquery feeding each branch (incremental sort, so a LIMIT ends early), `OFFSET 0` on the per-file blob lookup, `path <@ ANY (ltree[])` (the GiST form; `<@ ltree[]` is not indexable). Parameters only when referenced (an unreferenced one has no type: 42P18). Two more run-time picks, each a MATERIALIZED flag CTE: `inv_scope` (reads the scope's entries up to a quarter of the matching blobs; when they all fit, the index branch tests them against `probe` with a hashed test, else it does one lookup per matching blob, the scope tested outside that lookup's `OFFSET 0` so it stays on `idx_fs_entries_blob_hash`; `inv_paths` stays `ORDER BY path`, so a LIMIT on the output ends early) and `scope_size` (the scan branch reads a scope of up to `GREP_SCOPE_LOOKUP_LIMIT` entries as `b.hash = ANY (ARRAY(...))`, a larger one with `IN (...) IS TRUE`). Keep: `counts` joined by FULL JOIN with `textFile` (an EXISTS) as the only filter, and `textFile` applied over the `files` subquery fenced by `OFFSET 0` (its row estimate is the filtered one; on the unfiltered one the per-file lookup costs past `jit_above_cost`)
- `lib/adapters/just-bash/grep-command.ts`: `createGrepCommand()` replaces just-bash's `grep`; parses GNU options (long-option prefixes, `-NUM`), routes each path to its `PgFileSystem` (also through `MountableFs.getMounts()`), one call per filesystem for all its paths, and formats output, context separators and exit status as GNU grep 3.11 (include/exclude: last matching rule wins, operands matched on any `/`-suffix). Anything unserved goes to `fallback` (`runBuiltinGrep`). `tests/grep-gnu-ported.test.ts` runs GNU grep's own test cases (yesno, foad1, ...) against real GNU grep; `tests/grep-conformance.test.ts` the regex suites (fixtures in `tests/fixtures/gnu-grep/`)
- `lib/core/mounts.ts`: `mount` allow-list (default-deny scoping to subtrees of one workspace). Sibling to `exclude.ts`: `compileMounts` + `mountVisible`/`mountWritable` (JS guards) + `mountWhereSql` (threaded into every listing/walk/glob/search query via `buildMountClause`). Roots are grouped by depth, so cost scales with distinct root depths, not mount count: one `subpath(path, 0, k)::text IN (SELECT unnest($n::text[]))` per depth plus one for the roots' strict ancestors. Keep the `IN (SELECT unnest(...))` form: it plans as a hashed SubPlan even under a generic plan, where `= ANY($n)` scans the array per row
- `lib/adapters/drizzle/adapter.ts`: converts Drizzle `db` into `SqlClient` (`DrizzleDb` interface, `createDrizzleClient`)
- `lib/adapters/drizzle/schema.ts`: `createSchema()` mirrors `setup()`'s DDL exactly (identity ids, CHECKs, FKs, indexes, RLS via `pgTable.withRLS` + `pgPolicy`, constraint names match the names Postgres gives `setup()`'s inline constraints). What Drizzle cannot declare is in `migration.ts`: `preMigrationSQL()` (extensions, before the tables) and `postMigrationSQL()` (freeze trigger, fillfactor, FORCE RLS, after). `tests/drizzle-schema-parity.test.ts` builds both databases and compares catalogs: change `setup()`'s DDL and `createSchema()` together
- `lib/adapters/node-postgres/index.ts`: wraps `pg.Pool` into `SqlClient` (structural `NodePgPool` interface)
- `lib/adapters/postgres/index.ts`: wraps `postgres.Sql` into `SqlClient`

### Git-like history APIs

- `listHistory({ limit?, cursor?, includeChanges?, includeRoot?, path? })`: paginated ancestor walk from current version backwards. `includeChanges`: `false` (default, metadata only), `"paths"` (cheap `{ path, change }` summary), `true` (full `VersionDiffEntry` with before/after shapes). All three modes hit a single batched query (`fetch-page-changes.ts`) — paths and full are nearly the same cost. It and `versionDiff` (`fetch-version-changes.ts`, `parentVisibleCte`) find the parent's entry at each written path set-based: per ancestor of the parent, one primary-key scan over the written paths (`path = ANY (paths)`), then a FULL JOIN with the writes (`PARENT_VISIBLE_JOIN`). Keep its WHERE non-strict on both sides: a strict filter lets Postgres reduce it to a LEFT JOIN, which a one-row estimate runs as a nested loop.
- `versionDiff(versionId, { path? })`: full diff for a single history entry, by numeric `versionId` from `listHistory`. Bypasses the label resolver, so it works for deleted-but-retained entries and for root entries (parent NULL → diff vs empty tree). Uses the COW shortcut (`WHERE version_id = V` for the "after" side, scoped parent-visibility for the "before") so it skips the full-tree FULL OUTER JOIN that label-based `diff(other)` runs.
- `versionDiffStream(versionId, { path?, batchSize? })`: streaming variant with keyset pagination by ltree path.
- `diffVersions(from, to, { path?, includeContent? })`: full diff between any two versions of the root, both addressed by numeric `versionId`. Bypasses the label resolver on both sides, so deleted-but-retained versions (e.g. displaced by `promoteTo(..., { dropPrevious: true })`) compare fine; validates both ids belong to the version root, then runs the same visible-tree FULL OUTER JOIN as label-based `diff(other)`.
- History and merge bases follow `parent_version_id` plus `fs_version_merges` (merge parents), not the ancestor closure: `listHistory` walks the parent chain with a recursive CTE, and `findLCA` (`base/version.ts`) collects both ancestor sets without depth, then picks the common ancestors that are no other common ancestor's parent or merge source (keep it depth-free: per-path depths multiply rows once merges exist). The closure (`version_ancestors`) is the read overlay only; `materialize()` / `compactHistory()` trim it and keep parent links. `ops/inherited-entries.ts` holds the shared steps (lock subtree, copy each version's nearest-ancestor rows, cut the closure) used by `detach`, `materialize`, `sweepHistory` and `compactHistory`. `compactHistory` settles a version only when it and every ancestor it reads through are frozen or deleted: a frozen version under a live, unfrozen parent still shows that parent's writes.
- `freeze()`: sets `fs_versions.frozen_at`. The `fs_versions_frozen_guard` trigger refuses the `last_write_at` bump that every content write makes, with SQLSTATE 25006 and DETAIL `FROZEN_VERSION_DETAIL` (`internals/constants.ts`), which maps to `EPERM` "version is frozen". A new write path must bump `last_write_at` in the same statement or transaction as its `fs_entries` write, and take the version row first: in a single-statement write, put `VERSION_LOCKED_CTE` (`internals/bump-version.ts`) right after `version_bump` and make every INSERT read from it (`FROM version_locked` / `CROSS JOIN version_locked`). An unread data-modifying CTE runs after the main statement, so without it the entry rows are locked before the version row, which deadlocks with ops that lock the version row first (merge, detach, materialize, sweepHistory). `setup()` sends each DDL batch behind a transaction-level advisory lock (`ddl()` in `setup.ts`) so concurrent `setup()` runs don't deadlock; keep new batches on `ddl()`. Content-preserving ops (detach, sweep) skip the bump on frozen rows.
- `merge({ resolve, includeContent })`: the resolver gets base/ours/theirs text for file-only conflicts. A non-dry-run merge locks the destination's `fs_versions` row before reading it (writes bump that row, so they serialize with the merge). A full merge of a frozen source records a merge parent (not for fast-forwards, which would create a cycle). `text-diff.ts` (Myers in linear-space bisection form with a work budget `MATCH_BUDGET`, past which a range counts as wholly replaced; keep memory linear: no per-step snapshots) and `text-merge.ts` (diff3, `textMergeResolver`) are pure, exported from the package root.
- `writeFileWithBase(path, content, { base, resolve? })` (`ops/write-file-with-base.ts`): a write that states its base (`{ hash }`, `{ content }` or `null`) and merges through a `MergeResolver` when the file changed since. Fast path is one statement: it reads the entry and the version row's `xmin` from its snapshot and locks the version row `FOR NO KEY UPDATE ... WHERE xmin = <snapshot xmin>` (a locking SELECT rechecks its WHERE against a row changed after the snapshot), so a write that committed meanwhile leaves nothing locked; only then does it bump `last_write_at`, and the inserts are gated on `version_locked.bumped = 1`, not on the row existing. `"unchanged"` locks but does not bump. Slow path: one statement locks, in id order, the version FOR NO KEY UPDATE and its unfrozen, undeleted ancestors FOR SHARE (per-row LATERAL keeps the order while mixing strengths), then the same one-statement write if only a stale snapshot stopped the first try (it passes now: the row is locked by us, not updated), else a fresh-snapshot read, the resolver, and `overwriteFile` (blob + entry in one statement, mode kept) or `internalWriteFile` for a new file. `checkResolution` (`ops/resolution.ts`) is shared with `merge()`. `contentHash()` (`internals/hashes.ts`) is the exported hash.
- `writeFiles(files)` (`ops/write-files.ts`): bulk write in one transaction, all or nothing. Takes the quota lock (`lockWorkspaceQuota`), then the version row FOR NO KEY UPDATE, resolves every target and ancestor in one `resolveEntries` query, checks `maxFiles` once (`reserveNodes`, which returns the undo for its cache bump), stores blobs with `storeBlobs` (one quota check, multi-row INSERT, one chunk probe plus multi-row chunk inserts; batches split only past `boundedBatches`' row/byte bounds) and writes entries plus missing parent dirs through `writeEntryShapes` in path order. Statement count does not grow with the batch, chunking and quota included (tests assert it). Quota order: an op that locks the version row and then stores blobs takes `lockWorkspaceQuota` first, as `writeFile`'s order is quota lock then version row (merge, writeFileWithBase, appendFile and writeFiles do; a test deadlocks without it).
- `readFiles(paths)` / `readFilesBuffer(paths)` (`ops/read-files.ts`): `readFile` / `readFileBuffer` for many paths, contents in input order; throws the first failing path's error in input order (rounds continue only for the paths ahead of the first known failure). Each round is one `fetchReadRows` statement (`internals/read-rows.ts`) over up to 1000 distinct paths: readFile's DISTINCT ON lookup plus blob content for files in path order while a running `sum(size_bytes)` of the earlier shippable rows is under 16 MiB (the first always ships; files over `maxReadSize` never ship). Unshipped files and symlink targets go to the next round and are looked up again by path, never fetched by blob hash, since a hash read in an earlier statement can be collected meanwhile. `read-rows.ts` is shared with `readFile` (its coalesced batch uses `fetchReadRows` with no byte bound) and `readFileBuffer`: `checkReadRow` holds readFile's per-row checks in order, `rowText`/`rowBytes` the decoding; change them there, not per caller.
- `collectOrphanBlobs({ minAgeMs, batchSize?, lockTimeoutMs? })` (`ops/collect-orphan-blobs.ts`): deletes blobs no entry of any version references, `created_at` older than `minAgeMs`. The blob guard (`internals/blob-guard.ts`): every write transaction takes `pg_advisory_xact_lock_shared(hashtext(workspace), -2)` in the statement that starts it (`runInWorkspace`, writable handles only) and the one-statement fast paths take it in their `_ws` CTE (`blobGuardFrom`). A new write path that runs outside `withWorkspace` must take it the same way, before its first read. The collector finds candidates without a lock, then per batch takes the guard exclusive with `pg_try_advisory_xact_lock` (never queues; back-off 10→250 ms until `lockTimeoutMs`) in a transaction opened by `withWorkspaceUnguarded`, and deletes in a new statement. Cost per batch does not depend on the number of versions. It refuses to run inside a transaction (an fs.transaction() facade, or a caller's transaction detected by a transaction-local setting surviving into a second statement): there the exclusive lock would last until the caller commits. The guarantee assumes write transactions at READ COMMITTED. Every other blob deletion must take the guard exclusive too: `removeVersionRoot`, `deleteVersionById` and `sweepHistory` call `tryExclusiveBlobGuard` (their own shared hold does not conflict) and, when another write transaction in the workspace is open, skip deleting blobs and leave them for the collector.
- `sweepHistory()`: physically flatten retained history. Materializes inherited entries into each active version in one batched `INSERT ... SELECT` over `version_ancestors` (`ROW_NUMBER() PARTITION BY descendant_id, path ORDER BY depth`), nulls active parents, deletes inactive rows + closure rows + orphan blobs. Run on a `historyRetention: "retain"` workspace to compact it.

## Database

- **Tables**: `fs_version_roots`, `fs_versions`, `version_ancestors`, `fs_version_merges`, `fs_entries`, `fs_blobs`
- **Extensions**: `ltree`, `pg_textsearch` (v1.0.0), optionally `pgvector`
- **Indexes**: GiST on ltree paths, version-root label uniqueness, ancestor closure depth/reverse indexes, blob hash, optional BM25/HNSW
- **RLS**: policy on `workspace_id = current_setting('app.workspace_id', true)`, set locally per transaction or per statement (see Code conventions)
- **Workspace ID**: text (UUID by default), scoped per `PgFileSystem` instance
- **Version root**: `/` by default; `mkdir(path, { versioned: true })` creates a non-nested directory-level version root opened via `fs.versioned(path)`
- **Mounts**: `new PgFileSystem({ mount: [{ path: "/users/u1" }, { path: "/general", readonly: true }, ...] })` restricts one instance to an allow-list of subtrees of a single workspace (one version graph), with identity paths — no remapping. Only paths inside a mount, plus the ancestor dirs leading to them, are visible (`ls /` shows just those branches); everything else is `ENOENT`. Writes are allowed only inside a non-readonly mount. This replaces the removed `MountFs` router for the single-workspace, scoped-per-view case; a router is only needed for cross-workspace/cross-DB unions.

## Commands

```sh
bun run build        # tsc -> dist/
bun run test         # bun test over per-worker databases (see below)
bun run typecheck    # bun check
bun run check        # lint + format check (ultracite: oxlint + oxfmt)
```

### Running tests

Bun runs everything (`packageManager: bun`): `bun install`, `bun run <script>`, `bun test`. Tests need the in-memory Postgres (`postgres-fast` in docker-compose.yml: tmpfs, fsync off, `127.0.0.1:5435`):

```sh
bun run test:db      # docker compose up -d --wait postgres-fast
bun run test         # all files, all 5 adapters (incl. drizzle-bun-sql), ~45 s, ~1.4 GB peak
bun run test:quick   # postgres adapter only
bun run test tests/cow.test.ts   # args go to bun test
bun run typecheck    # bun check
bun run check        # ultracite (oxlint + oxfmt); bun run fix applies fixes
```

`scripts/test.ts` builds a template database with `setup()`, copies it once per worker (`bashgres_test_w<N>`), then runs `bun test --parallel=$TEST_WORKERS` (default 4) with a 30 s timeout. `tests/test-db.ts` gives each worker its URL from `BUN_TEST_WORKER_ID` (`TEST_DATABASE_URL` names the base database). Running `bun test` directly skips the database build. `TEST_ADAPTERS=a,b` limits the adapters. Server-wide names a test creates (roles, databases) carry `WORKER_TAG`.

just-bash in tests: under Bun its defense in depth is on (under Node ESM it silently is not), so every `PgFileSystem` used inside a `Bash` needs `runIo: trustedIo`, and `createGrepCommand` needs `{ fs }`: commands see the session fs through a wrapper that hides what it is.

## Code conventions

- ESM-only, TypeScript strict mode
- No `any`; use structural interfaces and type guards at adapter boundaries
- `as` casts only at driver boundaries (e.g., `result as T[]` when bridging between type systems)
- Peer deps: `drizzle-orm`, `postgres`, `pg`, and `just-bash` are all optional
- Path encoding: special chars become `_xHEX_` (delimited to prevent greedy regex issues)
- Every statement runs with `app.workspace_id` and `statement_timeout` set locally. Writes and multi-statement ops get them from an explicit transaction (`withWorkspace`); a statement that runs alone (single-statement reads via `withReadOnlyWorkspace`, the one-statement write fast paths) goes through `statementClient()`: `queryWithSettings` (`tx-settings.ts`, optional on `SqlClient`) sends a `set_config` statement and the statement as one transaction, in one round trip where the adapter pipelines them (postgres.js reserved connection, pg `BEGIN; settings`, Bun SQL reserved connection; anything else, including a client bound to a caller's transaction, falls back to `transaction()`). A read-only instance adds `transaction_read_only`. Never put the settings in a CTE: Postgres skips a CTE the query does not reference, and `statement_timeout` cannot be set for the statement already running (`tests/rls-reads.test.ts` runs as a role under the policy). Wrappers around a `SqlClient` (trace, `runIo`, test counters) must forward `queryWithSettings`, or every read silently takes the slower fallback
- A new handle (no cached version ids) still costs one round trip per call: the version is resolved in the settings pipeline, never by rewriting SQL text. `FsVersionBase.resolvingClient()` (reads) and `resolvingWriteClient()` (one-statement writes) add the version statement (`VERSION_RESOLVE_*` pseudo-settings in `tx-settings.ts`) between the settings statement and the query: it looks the root and label (or requested id) up, locks the version row FOR NO KEY UPDATE for a write, sets `bash_gres.version_id` / `bash_gres.version_root_id` transaction-locally, and its row comes back as `QueryResult.settingsRow`, which the handle caches (adapters must return it; wrappers must pass the result through). A builder gets the id from `versionIdParam(tx)` / `versionRootIdParam(tx)` (`VersionIdParam`: the id, or null on such a client) and names it only through `versionIdSql(n)` / `versionRootIdSql(n)` (`internals/version-sql.ts`: `COALESCE($n::bigint, <setting>)`); a bare `$n` with null matches nothing. Keep the COALESCE: a custom plan folds a non-null `$n`, a generic plan keeps the expression as an index condition estimated like a parameter, so cold and warm handles send the same text and share one plan; a setting-only reference is estimated from the setting's value at plan time, so its generic plan depends on the first version planned. A builder still calling `getCurrentVersionId` on such a client works but costs a lookup statement (`tests/cold-handle.test.ts` counts round trips). Inside a transaction the settings statement looks the version up itself (`settingsVersionLookup`)
- Plans must not depend on the statistics knowing the workspace. A workspace ANALYZE has not seen (a new tenant) is estimated at about one row, and a plain join into `fs_entries`, `fs_blobs` or a CTE then runs as a nested loop whose inner side is scanned on `workspace_id` alone, once per outer row. So a key join is one of: a `LATERAL (... OFFSET 0)` lookup on the full key (`blobLookup()` in `entry-shapes.ts`), an `IN (...) IS TRUE` membership test (a hashed SubPlan), a `= ANY (ARRAY(...))` index condition, or a FULL JOIN (a nested loop cannot run one). When the cheaper form depends on sizes, pick it at run time with a MATERIALIZED flag CTE and one-time filters (`grep_mode`, `inv_scope`, `scope_size`), never through estimates. Watch the estimated cost of per-row lookups: past `jit_above_cost` (100000) JIT adds 25-40 ms to the statement. `tests/new-tenant-plans.test.ts` holds each read to buffers and join-filtered rows linear in the files it reads, on a workspace the statistics do not know; add new reads there
- `runIo` (`run-io.ts`): every driver call and `embed()` go through it; inside just-bash pass `trustedIo` (`bash-gres/just-bash`). postgres.js clients warm up their transaction statements once per process (`warmPostgresJs`): just-bash locks `Error.stackTraceLimit` while a script runs, and postgres.js writes it the first time it builds `commit`/`rollback`/`savepoint`
- `exists`/`stat`/`lstat`/`readFile` reach their `Coalescer` (`filesystem/internals/coalescer.ts`) before their first `await`: that is what lets concurrent calls share one query, so keep new code ahead of it synchronous
- `setup()` is idempotent (safe to call on every startup); uses `IF NOT EXISTS` / `IF NOT EXISTS` everywhere
- Prefer named files over `index.ts` (e.g., `filesystem.ts`, `setup.ts`); avoid barrel/re-export files unless strictly necessary

## Subpath exports

```json
{
  ".":               "dist/core/index.js",
  "./drizzle":       "dist/adapters/drizzle/index.js",
  "./node-postgres": "dist/adapters/node-postgres/index.js",
  "./postgres":      "dist/adapters/postgres/index.js"
}
```

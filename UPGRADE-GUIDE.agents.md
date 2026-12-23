# bash-gres Upgrade Guide (for coding agents)

Sections are newest first. Apply every section between the installed
version and the target, oldest first.

---

# 5.0.1 → 5.0.2

No API or schema change.

- Fix: since 5.0, a handle with `maxFiles: Infinity`, or any value over
  2147483647, failed most writes with "invalid input syntax for type
  integer" or "out of range for type integer". `Infinity` works again for
  every limit: `maxFiles`, `maxFileSize`, `maxWorkspaceBytes`,
  `maxReadSize`, `maxCpNodes`, `maxSymlinkDepth`. Remove a finite stand-in
  added to work around it. `getUsage().limits` reports the values as
  configured.
- With `maxFiles: Infinity`, writes no longer count the workspace's files.
  With a finite `maxFiles`, the first write of each new handle counts them:
  about 7 ms at 10,000 files, 90 ms at 50,000 (1.7 ms without the limit). A
  host that opens a handle per request and needs no node limit should pass
  `Infinity`.
- `maxWorkspaceBytes` costs more with size too: every write adds up the
  workspace's stored bytes, and writes in a workspace wait for each other.
  Set it only where a byte quota is needed.
- The package no longer ships files left from old builds (`core/cache.js`,
  `core/bash/`, `just-bash/`, ...). None was reachable through the
  package's exports.

---

# 5.0.0 → 5.0.1

No API or schema change, nothing to edit.

- Fix: `createReadCommands` (and `createGrepCommand`'s fallback to the
  built-in grep) converted captured output one byte at a time, which blocked
  the process: `cat` of a 32 MB file for about 0.9 s. The read
  commands now run the built-in just-bash hands them, with no nested shell
  and no copy, and cost what the built-in costs. A host that left
  `createReadCommands` out because of this can add it back.
- Fix: both ignored the session's `executionLimits`: a `cat` past
  `maxOutputSize` did all its work before being refused. They now stop where
  the built-in stops. Reading a very large file still takes time in just-bash
  itself; set `maxOutputSize` to bound it.

---

# 4.2 → 5.0

Breaking: a UTF-8 database is required, bytes that are text are now stored
as text, the just-bash adapter needs just-bash 3.6 or later,
`versioned(path)` no longer throws for a path that is not a version root
(the handle's first call does), and `merge` / `writeFileWithBase`
resolvers run unlocked and may be called twice. No schema
migration: `setup()` and the Drizzle schema add only the opt-in trigram
index below, and every existing row keeps working. Most calls now cost one
round trip (writes, version ops, merges, grep, history, diffs), with the
same results; nothing to change for that beyond the `pg` and wrapper notes.

- just-bash 3.6 or later is required (peer dependency `>=3.6.0`; 2.x and
  3.0 to 3.4 fail the adapter's tests). Upgrade it with bash-gres.
- With just-bash 3 under Bun, defense in depth (on by default) blocks the
  database driver while a script runs. Either keep `new Bash({ fs,
  defenseInDepth: false })`, or pass `runIo: trustedIo` (from
  `bash-gres/just-bash`) to every `PgFileSystem` a `Bash` uses. Without
  either, a command fails with "a sandbox blocked the database driver".
  `createGrepCommand` and `createReadCommands` take `{ fs }`, the session's
  filesystem: with defense in depth on, commands see it through a wrapper.
- node-postgres: the `pg` peer dependency is now `>=8.23.0`. Create the pool
  with `new pg.Pool({ ..., pipeline: true })` so a call sends its
  transaction, settings, query and commit in one round trip; without it the
  pool still works, at up to three round trips per call.
- Custom `SqlClient` adapters and wrappers (tracing, metrics) keep working:
  the new `queryWithSettings` method is optional. A wrapper that does not
  forward it makes every read take the slower `transaction()` path, so
  forward it with all four arguments, `plan` included, and return its
  result unchanged (`settingsRow` included). A wrapper that forwards it but
  drops `plan` now fails writes with an error instead of running them
  without their locks.
- Custom `SqlClient` adapters, wrappers and `runIo`: a transaction now
  sends some statements without waiting for the one before (its first
  statements behind its settings statement; `mkdir` with `versioned`,
  `rm` with `deleteVersionRoot`). The server runs them in the order they
  were sent, so the transaction client must accept a `query` while an
  earlier one is pending and send them in call order (postgres.js, `pg`,
  Bun SQL and Drizzle do: `pg` queues them). A custom `runIo` must call
  `io` in the order calls arrive, synchronously, as `trustedIo` does; one
  that queues calls with uneven delays (a semaphore, a rate limiter) can
  reorder them.
- New: `fs.grep(pattern, options)`, `fs.grepCount()` and `fs.grepFiles()`,
  GNU grep semantics (`-G`/`-E`/`-F`, `-i -w -x -v -o -b`, context, `-m`) in
  one statement; a malformed pattern throws `GrepPatternError` (exported).
  `createGrepCommand({ fs })` from `bash-gres/just-bash` replaces the
  session's `grep` with it (README "Grep").
- Optional: `setup(client, { enableTrigramSearch: true })` (Drizzle:
  `createSchema({ enableTrigramSearch: true })` and the same option to
  `preMigrationSQL()`) creates the `pg_trgm` and `btree_gin` extensions and
  a GIN index on `fs_blobs (workspace_id, content)`, which grep starts from
  when a pattern holds three letters or digits in a row. Without it grep
  reads the files in scope.
- bash-gres needs a UTF-8 database: `setup()` and the Drizzle
  `preMigrationSQL()` now refuse any other server encoding, before they
  create anything. Check with `SHOW server_encoding;`; a database in
  another encoding must be recreated with `ENCODING 'UTF8'` and its data
  moved (`pg_dump` / `pg_restore`).
- Text or binary now follows from a file's bytes, not from the type
  written: valid UTF-8 without a NUL byte is stored as text, also when
  written as a `Uint8Array` (before: always binary, so grep, `textSearch`,
  semantic search and the chunk index skipped it). A string holding a NUL
  byte is stored as binary instead of failing the write. `readFileBuffer`
  returns the same bytes as before. One visible change: such bytes that
  start with a UTF-8 byte-order mark now read back with it through
  `readFile` (`"\uFEFF..."`), as `TextDecoder` with `ignoreBOM` gives; strip
  it in the host if needed.
- Optional, once per workspace: `await fs.convertTextBlobs()` stores the
  blobs earlier releases wrote as binary but whose bytes are text as text.
  It needs a handle on the whole workspace (no `mount`, `exclude` or
  `rootDir`). Each transaction reads up to 1000 binary blobs or 16 MiB
  (`{ batchSize }`), so a run reads every binary blob once; it is safe to
  re-run and to run beside writes, and returns `{ blobs, bytes }`. On a
  handle with `chunking` it also chunks them.
- `FsStat` has a new optional `identity` (workspace, handle version, path):
  just-bash 3's `cp` and `mv` need it to overwrite a file. Hosts that wrap
  `stat` must pass it through.
- Optional, for just-bash sessions: two new `PgFileSystem` options, both
  off by default. `commandDirs: false` makes `/bin`, `/usr/bin` and every
  path under them not exist for the handle (reads `ENOENT` without a query,
  writes `ENOENT`), so just-bash skips the 2 to 3 lookups it makes before
  every command; skip it if the host stores files there. `statCacheMs`
  (0 to 1000) lets a directory listing answer `exists` / `stat` / `lstat`
  of its children for that many milliseconds: a write through any
  `PgFileSystem` of the workspace in the process (or `dropWorkspace`)
  drops it at once, a write from another process is seen once it expires.
  It also keeps each `exists` / `stat` / `lstat` answer for that long, so a
  path stat'ed twice (`cp`, `mv`) costs one query. Not used inside
  `transaction()`. A `dropWorkspace` inside your own transaction is seen
  once it returns, before your COMMIT; a listing read in between is served
  until it expires. Recommended for agent sessions: `{ commandDirs: false,
  statCacheMs: 100 }`.
- With `statCacheMs`, `readdir` / `readdirWithFileTypes` / `readdirWithStats`
  answer from a cached listing too, and listing a directory right after its
  parent (a walk: `ls -R`, `find`, `du`) fetches the parent's whole subtree
  in that statement when it holds up to 2000 entry rows, caching a listing
  for every directory in it. Same results.
- New `PgFileSystem.prefetchFiles(paths)`: fetches many files in one
  statement for the reads that follow (with `statCacheMs`; a no-op
  without), up to 1000 paths and 1 MiB (a file over 512 KiB is left to its
  read). Never fails for a path. It returns `release`: call it when the
  reads are done to free the content. `createReadCommands({ fs })` from
  `bash-gres/just-bash` wraps just-bash's `cat head tail wc sort diff cut nl
  md5sum sha256sum` with it, so `cat *.ts` and `xargs cat` cost one read
  query: add `...createReadCommands({ fs })` to `customCommands`.
- Fix: `writeFile` / `appendFile` now honor a byte encoding (`"binary"`,
  `"latin1"`, `"base64"`, `"hex"`) given with a string. just-bash's
  redirects write a command's byte output as a `"binary"` string, which was
  stored re-encoded as UTF-8: `cat x.bin > y` corrupted bytes over 0x7F.
  Files written so are now byte-exact; files written earlier stay as they
  are.
- Fix: `createGrepCommand`'s fallback to the built-in grep kept its output
  bytes only when they were valid UTF-8; binary output now passes through
  unchanged.
- `stat` of a symlink now looks each hop up the way `stat` looks up its
  path, so the hops of concurrent `stat` calls share a query. Same results.
- `writeFileWithBase`: a conflict is decided in one statement, and a
  resolver now runs with nothing locked, its merged content written only if
  the file still holds what it saw (2 statements instead of 7). If another
  write lands meanwhile, the resolver is called again with the newer `ours`
  (under the lock, as before). Make resolvers safe to call twice: one that
  prompts a user may prompt again.
- `merge({ resolve })`: the resolver now runs with nothing locked (2
  statements instead of a 6-round-trip transaction). A write to the
  destination no longer waits for the resolver, and is kept; a conflict it
  changed is asked about again with the newer `ours`. Make resolvers safe to
  call twice. To keep the destination locked through the resolver, run the
  merge inside `fs.transaction()`.
- `versioned(path)` makes no query: the handle looks its root up with its
  first call (one round trip fewer). A path that is not a version root now
  fails `ENOTVERSIONED` on that first call, not on `versioned()` itself.
  Code that probes with `await fs.versioned(p)` in a `try` must probe with
  a call on the handle instead (`(await fs.versioned(p)).readdir("/")`
  rejects with `ENOTVERSIONED`). `versioned("/")` on a workspace that was
  never initialised no longer throws: the handle behaves like a plain
  handle on it (reads fail "does not exist … Call init()", `init()` creates
  it).
- `realpath` looks its path up the way `stat` does: with `statCacheMs` a
  path in a cached listing costs no query, and only a symlink reads
  further. Same results.
- `appendFile` with a `Uint8Array` that is valid UTF-8 (shell redirects:
  `echo x >> f`) appends in one statement, as a string does; a character
  split across two appends still reads back whole. Same results.
- Fix: `diffStream` skipped or repeated rows when paths sort differently
  as text than as ltree (`/a-c` and `/ab`, `/B` and `/a`): batches now page
  in ltree order. `diffStream` and `versionDiffStream` also no longer end
  with an empty batch (one statement fewer when the last batch is full).
  The full diff and the order within a batch are unchanged.
- `backfillChunks()` no longer runs in one transaction: one statement reads
  the blobs to chunk (a re-run with nothing to do is one round trip) and
  one more inserts their rows; rows past one insert (4000 chunks or
  16 MiB) still go in one transaction. A blob deleted between the two is
  skipped, and the returned `blobs` / `chunks` count what the read found.
- Fix: on node-postgres and Bun SQL, `backfillChunks()` and
  `indexChunkEmbeddings()` could resolve before their insert committed,
  so a search right after could miss the rows. They now resolve after
  COMMIT.
- Fewer round trips, same results: `promoteTo` under `"discard"` (1
  statement; with `dropPrevious`, one transaction), `compactHistory` (2
  statements in its transaction), `sweepHistory` (3), `mkdir` with
  `versioned: true`, `rm` with `deleteVersionRoot`, and every
  `transaction()` on a pipelining driver.

---

# 4.1 → 4.2

Additive: no schema change, no migration, no change to any option default.

- New `fs.readFiles(paths)`: `Promise.all(paths.map(readFile))` in a few
  statements instead of one per file. Returns the contents in the order of
  `paths`, each with `readFile`'s semantics (symlinks followed, `ENOENT`,
  `EISDIR`, `ELOOP`, `E2BIG` past `maxReadSize`, binary decoded as UTF-8,
  `/dev/null` empty, mounts and excludes). If any path fails, it throws the
  error of the first failing path in `paths`. One statement covers up to
  1000 paths and 16 MiB of content (the first file always fits), plus one
  per symlink hop. Not one snapshot outside `fs.transaction()`.
- New `fs.readFilesBuffer(paths)`: the same for `readFileBuffer`, returning
  `Uint8Array[]` (bytes as stored, text encoded as UTF-8, no `maxReadSize`
  check).
- Optional adoption: code that loads many files with a sequential
  `readFile` loop, or inside `fs.transaction()` (where concurrent reads are
  not batched), can switch to `readFiles`. A cold load of a tree is
  `walk(dir)` then `readFiles` of its file paths: two statements. Use
  `walk`'s stats rather than a per-file `exists`/`stat`, which still cost a
  query each.
- `readFile` no longer fetches the content of files over `maxReadSize` when
  concurrent calls are batched; they fail with `E2BIG` as before. No caller
  change.

---

# 4.0 → 4.1

Additive: no schema change, no migration, no change to any option default.

- New `fs.writeFiles(files)`: writes many files in one transaction, every
  file or none, with `writeFile`'s semantics per file (missing parents
  created, a file or symlink at the path replaced, mode 0644; size and depth
  limits, `maxFiles`, the byte quota, mounts and excludes checked for the
  whole batch first). Returns `{ created, overwritten, directories }` (user
  paths, sorted). Refuses the batch on a repeated path (`EINVAL`), a
  directory target (`EISDIR`), a non-directory ancestor or a path that is
  the parent of another in the batch (`ENOTDIR`). Its statement count does
  not grow with the batch. New types `WriteFilesEntry`, `WriteFilesResult`
  from the package root.
- Optional adoption: code that writes many files with a `writeFile` loop
  (seeding, imports, agent tool calls that emit several files) can switch to
  `writeFiles`. Split batches past a few thousand files: the batch is held in
  memory and the version row stays locked until it commits.
- Fix, with `maxWorkspaceBytes` set: `merge()`, `appendFile()` and
  `writeFileWithBase()` (its locked path) took the version row before the
  quota lock, the reverse of `writeFile`, and could fail with a deadlock
  error (40P01) when run concurrently with writes. They now take the quota
  lock first. No caller change.

---

# 3.4 → 4.0

Breaking for `bash-gres/drizzle` only. Projects on `bash-gres/postgres` or
`bash-gres/node-postgres` (runtime `setup()`) need no change.

- The peer dependency is now `drizzle-orm >= 1.0.0-rc.6`. Drizzle v1 removed
  `drizzle(client)`; build the db with `drizzle({ client })`.
- `createSchema()` now declares everything `setup()` creates that Drizzle can
  express: identity ids (were `bigserial`), the
  `unique_workspace_version_root_path` UNIQUE constraint (was a unique index),
  every CHECK, the `fs_versions` and `fs_blob_chunks` foreign keys, RLS and
  the `workspace_isolation` policy (new option `enableRLS`, default `true`).
- `generateMigrationSQL()` is removed. What Drizzle cannot declare is split
  in two: `preMigrationSQL()` (extensions, runs before the tables) and
  `postMigrationSQL()` (freeze trigger, `fillfactor`, FORCE ROW LEVEL
  SECURITY, runs after).

## Step 0 — REQUIRED: find how the database was created

Ask the user, or check the migration history:

- **Through drizzle-kit** (`createSchema()` in the drizzle-kit schema plus a
  custom migration pasted from `generateMigrationSQL()`): do Steps 1–4.
- **By `setup()`**, with `createSchema()` used only for query typing: do
  Step 1 only. The database already has the 4.0 shape.

## Step 1 — upgrade drizzle

```sh
npm install drizzle-orm@^1.0.0-rc.6 && npm install -D drizzle-kit@^1.0.0-rc.6
npx drizzle-kit up   # upgrade existing snapshots to the v1 format
```

Replace every `drizzle(client)` / `drizzle(client, config)` with
`drizzle({ client, ...config })`. If the project passed `schema` to
`drizzle()`, follow Drizzle's v1 relational-queries migration.

## Step 2 — generate, then edit, the schema migration

Pass `createSchema()` the options the old `generateMigrationSQL()` used
(add `enableRLS: false` if it was called with `enableRLS: false`), then
`npx drizzle-kit generate`. Before applying it, edit the generated file:

1. **Delete** `ALTER TABLE "fs_blob_chunks" ADD CONSTRAINT
   "fs_blob_chunks_blob_fkey" ...` and every `CREATE POLICY
   "workspace_isolation" ...`: the old custom migration already created
   them, and the statements fail on duplicates.
2. **Change** the last argument of both `SELECT setval(...)` lines (after
   the identity conversion of `fs_version_roots.id` and `fs_versions.id`)
   from `false` to `true`. drizzle-kit emits `setval(seq, MAX(id), false)`,
   which makes the next insert reuse the highest existing id and fail with
   a duplicate key.

Leave the rest: the `ENABLE ROW LEVEL SECURITY` lines are no-ops on tables
that have it, and the new CHECKs and `fs_versions` FKs validate existing rows
(rows written by bash-gres satisfy them).

## Step 3 — add the post migration

```sh
npx drizzle-kit generate --custom --name=bash-gres-post
```

Paste `postMigrationSQL(options)` (same options as `createSchema()`). The
trigger and FORCE RLS already exist from the old custom migration; the SQL
is idempotent, and it adds `fillfactor = 100` on `fs_entries`.

The extensions already exist in an upgraded database, so it needs no pre
migration.

## Step 4 — verify

Apply the migrations to a copy of production, then create a scratch
workspace through the app (`await new PgFileSystem({ db, workspaceId:
"upgrade-check" }).init()`, then `dropWorkspace(db, "upgrade-check")`). It
inserts into both identity tables, so it fails if a sequence restarted
below the existing ids. A database upgraded this way has
the same schema as one created by `setup()`.

---

# 3.3 → 3.4

Additive: no schema change, no migration, no change to any option default.
It adds `dropWorkspace(db, workspaceId, { statementTimeoutMs? })` beside
`setup()` (also exported from `bash-gres/drizzle`, `bash-gres/postgres` and
`bash-gres/node-postgres`), which deletes every row stored for one
workspace inside the caller's transaction.

Two behaviours change, both for handles whose cached version no longer
exists (workspace dropped, or version root removed by another handle):

- Writes, `fork()` and `freeze()` through such a handle used to insert rows
  under the deleted version id (invisible, never collected), fail with a
  foreign-key error (`fork`), or do nothing (`freeze`). They now write
  nothing and throw `Version '<label>' does not exist in workspace '<id>'. Call init() or fork()
  first.`, the error a never-created workspace gives, and the handle forgets
  its cached ids. `init()` re-resolves instead of reusing cached ids, so on a
  dropped workspace it recreates it empty.
- A read through a writable handle on a workspace with no `/` root (never
  initialized, or dropped) used to commit an empty `fs_version_roots` row
  before failing. It now fails the same way without writing.

## Step 1 — nothing required

No code change is needed to upgrade. If code catches errors from writes on a
handle whose workspace may have been removed, expect the "does not exist"
error above where it used to succeed silently.

## Step 2 — optional: remove a tenant with `dropWorkspace`

Ask the user before adopting it. Replace SQL that deletes fs tables by
`workspace_id` (or a loop of `rm(..., { deleteVersionRoot: true })` that
leaves the `/` root behind) with one call in the tenant-delete transaction:

```ts
import { dropWorkspace } from "bash-gres/drizzle"
await db.transaction(async (tx) => {
  const removed = await dropWorkspace(tx, workspaceId)
  await tx.delete(tenants).where(eq(tenants.id, tenantId))
})
```

- Call it before the same transaction writes to that workspace through a
  handle (row locks taken earlier can deadlock with a writer it waits for).
- The transaction must be READ COMMITTED (it throws otherwise).
- Under RLS the role needs SELECT and DELETE on the fs tables, nothing set
  beforehand: it sets `app.workspace_id` itself and restores the caller's
  value afterwards. It refuses a transaction whose `app.workspace_id` is
  already set to a different workspace.
- Every process that writes to the workspace should run this version, so a
  writer that was queued behind the drop fails instead of re-inserting rows
  under the dropped version id.

---

# 3.2 → 3.3

3.3 is additive: no schema change, no migration, no breaking API or default
changes.
It adds two opt-in calls, `writeFileWithBase` and `collectOrphanBlobs`, and
one internal change every write now makes: each write transaction takes a
per-workspace advisory lock in shared mode (in a statement it already sends,
so no extra round trip). Shared holders never wait on each other; a write
waits only while a `collectOrphanBlobs` batch is deleting.

One behaviour changes under concurrency: `rm(path, { deleteVersionRoot: true })`,
`deleteVersion()` and `sweepHistory()` delete the blobs they free only when no
other write transaction in the workspace is open at that moment; otherwise
they leave them (`sweepHistory()` then reports `removedBlobs: 0`) for
`collectOrphanBlobs()`. Before 3.3 they deleted them regardless, which could
delete a blob a concurrent write was about to reference.

## Step 1 — upgrade every process that writes before collecting blobs

`collectOrphanBlobs()` relies on every write transaction holding that lock.
A process still on 3.2 or earlier does not take it, so a collector running
while such a process writes can delete a blob that process is about to
reference. Roll out 3.3 to every process that writes to the database before
the first `collectOrphanBlobs()` call. Nothing else needs ordering:
`writeFileWithBase` works beside 3.2 writers (they lock the version row the
same way).

## Step 2 — optional: adopt the new APIs

Ask the user before changing behaviour. Neither is needed to upgrade.

- **Concurrent writers on one file** (an editor and an agent saving the same
  document): replace read-modify-`writeFile` with
  `writeFileWithBase(path, content, { base, resolve })`. Keep the text or
  `contentHash(text)` of what the writer loaded as `base`; pass
  `textMergeResolver` (or your own `MergeResolver`) to merge, or catch
  `FsWriteConflictError` to surface the conflict. Name the base by text when
  you have it: a base by hash can be collected (`FsBaseUnavailableError`).
  The resolver runs with the version row locked: no slow work, no writes
  through another handle.
- **Storage growth from overwrites and deletions**: schedule
  `collectOrphanBlobs({ minAgeMs })` per workspace (after Step 1), outside
  any transaction (it refuses to run inside one). `minAgeMs` counts from
  `created_at`, when the content was first stored, not from when it stopped
  being referenced: it protects recently created content only. A
  `writeFileWithBase` base named by hash can be collected whatever
  `minAgeMs` is, so name bases by text, or retry with the text on
  `FsBaseUnavailableError`. Re-run when it returns `complete: false` (open
  write transactions kept the lock past `lockTimeoutMs`).
- The collector's guarantee (no committed entry references a deleted blob)
  assumes write transactions run at READ COMMITTED, the PostgreSQL default.
  A caller transaction at REPEATABLE READ or SERIALIZABLE that reads before
  bash-gres's first statement in it, then copies an entry (`cp`, `mv`,
  `merge`) after a collection, can reference a blob the collector removed.
  Keep such transactions at READ COMMITTED, or do not run the collector
  while they are open.

---

# 3.1 → 3.2

3.2 is additive: no API or default changes, no data backfill. It adds a
database migration (one column, one table, one trigger) and new opt-in APIs
(merge resolvers, text merge, unified diffs, freeze, materialize,
`compactHistory`, `versioned(path, { versionId })`).

## Step 1 — database migration (additive, idempotent)

3.2 adds:

- `fs_versions.frozen_at timestamptz` (nullable);
- the `fs_version_merges` table (merge parents) with RLS;
- the `fs_versions_frozen_guard` trigger, which refuses writes to frozen
  versions (it fires only on rows with `frozen_at` set).

Apply it:

- **Native**: re-run `setup(client, { ...the same options })` once.
- **Drizzle**, in this order:
  1. If your schema file destructures specific tables from `createSchema()`,
     add `fsVersionMerges` to the exports, otherwise `drizzle-kit generate`
     misses the table.
  2. Run `drizzle-kit generate`: it adds the `frozen_at` column and the
     `fs_version_merges` table.
  3. Paste the **entire** output of `generateMigrationSQL()` into a new
     custom migration (`drizzle-kit generate --custom`), ordered after the
     one from step 2. It now carries the trigger and the RLS policy for
     `fs_version_merges`; every statement is idempotent, so the statements
     already applied no-op.

bash-gres 3.1 keeps working against a migrated database. It cannot freeze
anything, and it is refused (`EPERM`) when it writes to a version that 3.2
froze.

## Step 2 — upgrade every process before using the new history APIs

`materialize()`, `promoteTo(..., { materialize: true })` and
`compactHistory()` trim the ancestor closure. 3.2 reads history and merge
bases from parent links, so nothing is lost, but 3.1 reads them from the
closure. A 3.1 process still running after a version is materialized sees
`listHistory()` end at that version, and its `merge()` picks an older base.
Roll out 3.2 everywhere first.

## Step 3 — optional: adopt the new APIs

Ask the user before changing behaviour. None of these are needed to upgrade.

- Publishing flows with `historyRetention: "retain"` can pass
  `promoteTo(label, { dropPrevious: true, freeze: true, materialize: true })`.
  This keeps the published version immutable and the closure linear.
- Roots built before 3.2 with long publish chains: run
  `await (await fs.versioned(root)).compactHistory()` once per root (or on
  the `/` handle). It removes nothing and keeps every version id readable.
  Do **not** use `sweepHistory()` for this: it deletes retained versions.
- `merge(source, { resolve: textMergeResolver })` merges non-overlapping
  line edits in the same file instead of reporting a conflict.

## Step 4 — verify

- Typecheck. `MergeResult` gained `resolved: string[]`, and
  `VersionHistoryEntry` gained `frozenAt` and `mergedFrom`. Only code that
  builds these objects by hand (test doubles) needs the new fields.
- Check that `SELECT frozen_at FROM fs_versions LIMIT 1` runs, and that
  `fs_version_merges` exists.

---

# 2.x → 3.0

This guide tells you, the agent, how to upgrade a host project from
**bash-gres 2.x to 3.0**. The release replaces file-level search with
chunk-granular search: two breaking API changes, one additive database
migration, and two one-time indexing passes. Existing filesystem data keeps
working untouched.

Follow the steps in order. Do not guess API shapes from memory — the
authoritative surface is `node_modules/bash-gres/README.md` ("Search"
section) and the shipped `.d.ts` files.

---

## Step 0 — REQUIRED: confirm scope with the user

Before changing code, ask (with your environment's structured question tool
if it has one, e.g. `AskUserQuestion`):

1. **"Does the project use search (`textSearch`/`semanticSearch`/`hybridSearch`)
   or embeddings (`embed` option)?"** If neither, the upgrade is just the
   dependency bump plus Step 3's additive migration — skip Steps 1, 2, 4.
2. **"Native `setup()` or Drizzle migrations?"** Decides how Step 3 is applied.

---

## Step 1 — breaking: searches are chunk-granular

`textSearch()` / `semanticSearch()` / `hybridSearch()` no longer return
file-level `SearchResult { path, name, rank, snippet? }`. They return
section-level:

```ts
interface ChunkSearchResult {
  path: string;
  startLine: number;   // 1-indexed, inclusive
  endLine: number;
  headingPath: string | null;  // "Title > Section"
  content: string;     // breadcrumb prefix + section body
  rank: number;
}
```

`hybridSearch`'s `textWeight`/`vectorWeight` options are gone (rankings are
fused with reciprocal-rank fusion). All three searches now take
`{ path?, limit?, perFileCap? }` (`perFileCap` default 3 hits per file).

Find every call site of the three methods and update the consumers:

- `.name` no longer exists — derive it from `path` if needed.
- `.snippet` no longer exists — the hit IS the snippet: use `.content`, or
  hydrate the exact section:

  ```ts
  const { content } = await fs.readFileLines(hit.path, {
    offset: hit.startLine,
    limit: hit.endLine - hit.startLine + 1,
  });
  ```

- Results may contain several hits per file (up to `perFileCap`) — dedupe by
  `path` only if the old file-level behavior is genuinely required.

## Step 2 — breaking: the embedder is batched

The `PgFileSystem` option changed shape:

```ts
// 2.x — one text per call
embed?: (text: string) => Promise<number[]>;
// 3.0 — a batch per call, one vector per input text, same order
embed?: (texts: string[]) => Promise<number[][]>;
```

Most embedding APIs accept arrays natively; update the wrapper (e.g. OpenAI:
`input: texts`, return `res.data.map((d) => d.embedding)`).
`embeddingDimensions` is unchanged. Embeddings are **no longer computed on
`writeFile`/`appendFile`** — indexing is the explicit pass in Step 4.

## Step 3 — database migration (additive, idempotent)

3.0 adds `fs_blob_chunks` (chunk index) and `fs_chunk_embeddings` (vector
cache). No existing tables change; older bash-gres versions keep working
against a migrated database.

- **Native**: re-run `setup(client, { ...the same options })` once — it is
  idempotent and creates only what is missing.
- **Drizzle**, in this order:
  1. If your schema file destructures specific tables from `createSchema()`,
     add `fsBlobChunks` (and `fsChunkEmbeddings` with vector search) to the
     exports first — otherwise `drizzle-kit generate` sees nothing new and
     emits an empty migration.
  2. Run `drizzle-kit generate` — this creates the table(s).
  3. Paste the **entire** output of `generateMigrationSQL()` into a new
     custom migration (`drizzle-kit generate --custom`), ordered after the
     table-creating one (its FK/RLS statements reference `fs_blob_chunks`).
     Every statement it emits is idempotent (`IF NOT EXISTS` / guarded `DO`
     blocks), so no diffing against your existing custom migrations — the
     already-applied statements no-op.

## Step 4 — enable chunking and index existing content

1. Add `chunking: true` to every `PgFileSystem` that writes or searches
   (`chunking: { volatileFrontmatterKeys: [...] }` if files carry volatile
   front-matter like fetch timestamps — keeps the embedding cache stable
   across re-crawls).
2. Run the passes once per workspace — both idempotent, both scoped to the
   handle's current version:

   ```ts
   await fs.backfillChunks();        // chunk blobs written before 3.0
   await fs.indexChunkEmbeddings();  // fill the vector cache (needs `embed`)
   ```

   Skip `indexChunkEmbeddings` if the project only uses `textSearch`.

Optional: give agent bash sessions search via the new `semgrep` command —
`createSemgrepCommand({ fs })` from `bash-gres/just-bash`, passed to
`new Bash({ fs, customCommands: [...] })`.

## Step 5 — verify

- Typecheck the project; fix every compile error at search call sites.
- Run one real query per search mode the project uses and check hits come
  back with `startLine`/`endLine` populated.
- If a search throws mentioning `fs_blob_chunks`, `fs_chunk_embeddings`, or
  `enableFullTextSearch`, Step 3 was incomplete — the error text names the
  missing setup flag or migration.

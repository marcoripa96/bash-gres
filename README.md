# bash-gres

PostgreSQL-backed virtual filesystem for AI agents. Implements the [just-bash](https://github.com/vercel-labs/just-bash) `IFileSystem` interface, so you can pass it directly to `new Bash({ fs })` and get a complete bash environment backed by PostgreSQL.

## Features

- Full bash environment via [just-bash](https://github.com/vercel-labs/just-bash): 60+ commands, pipes, redirects, variables, loops
- Node.js `fs`-compatible API: readFile, writeFile, mkdir, cp, mv, rm, symlink, stat, walk, glob
- Workspace isolation via PostgreSQL Row-Level Security
- Copy-on-write versions per version root: fork, diff, merge, revert, promote, delete
- Versioned directories via `mkdir(path, { versioned: true })` and scoped facades
- BM25 full-text search via `pg_textsearch`
- Optional pgvector semantic and hybrid search
- Bring your own driver: `postgres.js`, `node-postgres (pg)`, or Drizzle ORM

## Install

```sh
npm install bash-gres
```

Then install your database driver and just-bash:

```sh
# postgres.js
npm install postgres just-bash

# node-postgres (pg)
npm install pg just-bash

# Drizzle ORM
npm install drizzle-orm just-bash
```

## Quick Start

```ts
import postgres from "postgres"
import { Bash } from "just-bash"
import { setup, PgFileSystem } from "bash-gres/postgres"
import { trustedIo } from "bash-gres/just-bash"

const sql = postgres("postgres://localhost:5432/myapp")
await setup(sql)

const fs = new PgFileSystem({ db: sql, workspaceId: "workspace-1", runIo: trustedIo })
const bash = new Bash({ fs })

await bash.exec("mkdir -p /project/src")
await bash.exec('echo "hello world" > /project/src/index.ts')
await bash.exec("cat /project/src/index.ts")
// { exitCode: 0, stdout: "hello world\n", stderr: "" }
```

**`runIo: trustedIo`** is needed whenever the filesystem runs inside a `Bash`.
While a script runs, just-bash's defense in depth (on by default) blocks
timers and `process.env`, and the database drivers use both; `trustedIo`
runs each database call as trusted host code
(`DefenseInDepthBox.runTrustedAsync`). Outside just-bash, leave it out.

Two options cut the round trips a shell session makes:

```ts
const fs = new PgFileSystem({
  db: sql,
  workspaceId: "workspace-1",
  runIo: trustedIo,
  commandDirs: false, // no /bin, /usr/bin: just-bash skips its command lookup
  statCacheMs: 100,   // a listing answers stat/exists of its children for 100 ms
})
```

- **`commandDirs: false`**: just-bash looks every command up in `/usr/bin`
  and `/bin` before running it, 2 to 3 queries per command. With this,
  those paths do not exist for the handle, answered without a query, and
  just-bash runs its built-in commands. Leave it on if you store files
  there.
- **`statCacheMs`**: `du`, `ls *.ts`, `cp -r` and globs list a directory,
  then stat each entry, a query each; `cp` and `mv` stat each path twice.
  With this, the listing answers those stats and a later `readdir` of the
  same directory, and a path stat'ed again reuses its first answer. A walk
  (`ls -R`, `find`, `du`) that lists a directory and then one of its
  subdirectories fetches the first one's whole subtree in that statement
  when it holds up to 2000 entry rows, so the rest of the walk needs no
  query. Any write to the workspace through a `PgFileSystem` in the same
  process drops the cache at once; a write from another process or raw SQL
  is seen after at most `statCacheMs`. Memory is bounded per handle: at
  most 4000 cached entries, dropped as a whole on the handle's next call
  once they have expired (an idle handle keeps them until then), and file
  content from `createReadCommands` only while its command runs.

On a 40-file tree of 6 directories, on a new handle, `du -sh .` went from 70
queries to 3, `ls -R` from 22 to 3, `find . -name '*.ts'` from 14 to 3,
`pwd` from 3 to 0, `cp a b` from 9 to 5.

`createReadCommands({ fs })` (`bash-gres/just-bash`) cuts the reads too:
`cat a b c`, `wc -l *.ts` and `xargs cat` read their files one at a time.
These commands (`cat head tail wc sort diff cut nl md5sum sha256sum`) hand
their arguments to `fs.prefetchFiles(paths)` first, one statement for all
of them (up to 1000 paths and 1 MiB; a file over 512 KiB is read on its own), freed when the command ends, then run just-bash's built-in, whose
reads that answers under the `statCacheMs` rule. Output, options and errors
are the built-in's. `cat src/*.ts` (8 files) went from 15 queries to 2,
`find src -name '*.ts' | xargs cat` (24 files) from 41 to 4.

```ts
import { createGrepCommand, createReadCommands } from "bash-gres/just-bash"

const bash = new Bash({
  fs,
  customCommands: [createGrepCommand({ fs }), ...createReadCommands({ fs })],
})
```

### With node-postgres (pg)

```ts
import pg from "pg"
import { Bash } from "just-bash"
import { setup, PgFileSystem } from "bash-gres/node-postgres"
import { trustedIo } from "bash-gres/just-bash"

const pool = new pg.Pool({
  connectionString: "postgres://localhost:5432/myapp",
  pipeline: true,
})
await setup(pool)

const fs = new PgFileSystem({ db: pool, workspaceId: "workspace-1", runIo: trustedIo })
const bash = new Bash({ fs })
```

Needs `pg` 8.23 or later. With `pipeline: true` a call sends its statements
(transaction, settings, locks, query, commit) in one round trip; without it
the pool still works, at up to three round trips per call.

### With Drizzle ORM

```ts
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"
import { setup, PgFileSystem } from "bash-gres/drizzle"

const sql = postgres("postgres://localhost:5432/myapp")
const db = drizzle({ client: sql })

await setup(db)

const fs = new PgFileSystem({ db, workspaceId: "workspace-1" })
```

On Bun, `drizzle-orm/bun-sql` over Bun's own client works the same way:

```ts
import { SQL } from "bun"
import { drizzle } from "drizzle-orm/bun-sql"

const db = drizzle({ client: new SQL("postgres://localhost:5432/myapp") })
const fs = new PgFileSystem({ db, workspaceId: "workspace-1" })
```

## Filesystem API

```ts
await fs.writeFile("/docs/guide.md", "# Getting Started")
await fs.mkdir("/docs/images", { recursive: true })
const content = await fs.readFile("/docs/guide.md")
const entries = await fs.readdir("/docs")

// Slice large files server-side
const bytes = await fs.readFileRange("/log.txt", { offset: 0, limit: 1024 })
const { content: head, total } = await fs.readFileLines("/log.txt", { offset: 1, limit: 50 })

await fs.cp("/docs", "/backup", { recursive: true })
await fs.mv("/backup/guide.md", "/archive/guide.md")
await fs.rm("/archive", { recursive: true, force: true })

await fs.symlink("/docs/guide.md", "/latest")
const stat = await fs.stat("/docs/guide.md")
const tree = await fs.walk("/docs")
```

### Writing many files

`writeFiles` writes a batch in one transaction: every file or none. The statement count does not grow with the batch (one lookup for all targets and parents, one node-count check, multi-row blob, chunk and entry inserts, split only past a size bound), with chunking and a byte quota on too, so it beats a loop of `writeFile` from a few files up:

```ts
const r = await fs.writeFiles([
  { path: "/src/index.ts", content: "export * from './lib'" },
  { path: "/src/lib/a.ts", content: "export const a = 1" },
  { path: "/assets/logo.png", content: pngBytes },
])
r.created     // ["/assets/logo.png", "/src/lib/a.ts"]
r.overwritten // ["/src/index.ts"]
r.directories // ["/assets", "/src/lib"]: missing parents it created
```

- Each file gets what `writeFile` gives it: missing parents are created (0755), a file or symlink at the path is replaced, mode 0644. Size and depth limits, `maxFiles`, the byte quota (shared content counted once), mounts and excludes apply to the whole batch before anything is written.
- The batch is refused, nothing written, when a path repeats (`EINVAL`), is a directory (`EISDIR`), has a non-directory ancestor, or is the parent of another path in the batch (`ENOTDIR`). A frozen version is `EPERM`.
- Works inside `fs.transaction()` and on `versioned(path)` handles, where paths are reported relative to the handle.

### Reading many files

`readFiles` is the read side: `Promise.all(paths.map(readFile))` without a query per file. A cold load that walks a tree and reads every file takes two statements, not one per file:

```ts
const files = (await fs.walk("/content")).filter((e) => e.isFile)
const texts = await fs.readFiles(files.map((e) => e.path)) // same order as the paths
```

- Each path gets what `readFile` gives it: symlinks are followed, binary content is decoded as UTF-8, `/dev/null` reads empty, mounts and excludes apply. If any path fails (`ENOENT`, `EISDIR`, `ELOOP`, `E2BIG` past `maxReadSize`), the call throws the error of the first failing path in the list, and no content past that path is read.
- `readFilesBuffer` is the same for bytes, as `readFileBuffer`: binary content as stored, text encoded as UTF-8, no `maxReadSize` check.
- One statement looks up every path and carries content up to 16 MiB; the files past that are looked up again, by path, in the next one. Expect one statement per 16 MiB of content and per 1000 paths, plus one round per symlink hop.
- Each file is read whole from one statement, as with `readFile`; the batch is one snapshot only inside `fs.transaction()`. Works on `versioned(path)` handles too.
- It saves queries only where the caller changes: concurrent `readFile` calls already share a statement (32 at a time), but reads one after another, reads inside `fs.transaction()` and a per-file `exists`/`stat` each still cost a query. `walk` returns every entry's stats in one statement, so check it rather than `stat` each path.

### Writing from a base

Two writers on one file (an editor saving every second or two, and an agent) each read it, change it and save; `writeFile` lets the second save overwrite the first. `writeFileWithBase` states what the writer started from and compares it with what is stored, atomically:

```ts
import { contentHash, textMergeResolver, FsWriteConflictError } from "bash-gres"

const r = await fs.writeFileWithBase("/report/document.md", edited, {
  base: { content: original },  // or { hash: contentHash(original) }, or null: "did not exist"
  resolve: textMergeResolver,   // optional; the MergeResolver type merge() takes
})
r.outcome // "written" | "unchanged" | "merged" | "removed"
r.hash    // hex sha256 of what is stored now (null after a removal)
r.content // the stored content when "merged"
```

- Stored == base: written as given. Stored == incoming: `"unchanged"`. Otherwise the resolver gets `base` (what the writer started from), `ours` (stored now) and `theirs` (incoming), `content: null` for non-UTF-8 sides, and returns `{ content }`, `{ remove: true }`, or `undefined`. With no resolver, or one that declines, nothing is written and it throws `FsWriteConflictError` (`code: "ECONFLICT"`, `reason`, `currentHash`, `currentType`).
- A directory or symlink at the path is a conflict (`reason: "not-a-file"`). A frozen version is `EPERM` "version is frozen".
- A base given by hash is read from stored blobs only when the resolver needs its text; if the blob is gone it throws `FsBaseUnavailableError` (`code: "ENOBASE"`): retry with the text.
- The resolver usually runs with nothing locked; its result is written only if the file still holds `ours`. If another write landed meanwhile it is called again with the newer `ours`, then with the version row locked (as it always is with `chunking`, `maxWorkspaceBytes` or a `null` base): keep it quick, safe to call twice, and do not write through another handle from it.
- Parents, size limit, node count and quota behave as `writeFile`'s; an overwrite keeps the file's mode. A matching base on a file the version owns is one statement, like `writeFile`. Works inside `fs.transaction()`, on handles built from a Drizzle transaction, and on `versioned(path)` handles.

## Workspace Usage

```ts
const usage = await fs.getUsage()
const projectUsage = await fs.getUsage({ path: "/project" })

usage.logicalBytes     // visible file + symlink bytes in fs.version
usage.referencedBlobBytes // deduplicated blob bytes referenced by visible files
usage.storedBlobBytes  // deduplicated blob bytes stored for the workspace
usage.blobCount        // stored blob rows
usage.versions         // version labels in the active version root
usage.entryRows        // fs_entries rows in the active version root, including tombstones
usage.visibleNodes     // visible nodes in fs.version, including root
usage.limits           // { maxFiles, maxFileSize, maxWorkspaceBytes? }
```

Set `maxWorkspaceBytes` to enforce a deduplicated blob-storage quota per workspace:

```ts
const fs = new PgFileSystem({
  db: sql,
  workspaceId: "tenant-a",
  maxWorkspaceBytes: 100 * 1024 * 1024,
})

try {
  await fs.writeFile("/large.bin", bytes)
} catch (e) {
  if (e instanceof FsQuotaError) {
    e.code            // "ENOSPC"
    e.limit           // configured maxWorkspaceBytes
    e.current         // current stored blob bytes
    e.attemptedDelta  // bytes for the new unique blob
  }
}
```

Overwrites and deletions leave blobs no entry references. `collectOrphanBlobs()` deletes them (and their chunk rows) within the handle's workspace. Nothing runs it unless you call it:

```ts
const r = await fs.collectOrphanBlobs({ minAgeMs: 60 * 60 * 1000 }) // batchSize?: 1000, lockTimeoutMs?: 5000
// { blobs, bytes, batches, complete, pending }
```

- Age is `fs_blobs.created_at`: when that content was first stored. Writing it again does not refresh it, so a blob first stored long ago can go as soon as nothing references it.
- Safe beside concurrent writes: every write transaction holds a per-workspace advisory lock shared until commit; each batch takes it exclusive with a try-lock (it never queues, so writers never wait on a waiting collector) and deletes in a fresh statement. A writer arriving during a batch's DELETE waits for it.
- `complete: false` means open write transactions kept the lock past `lockTimeoutMs` (back-off 10 ms doubling to 250 ms); `batches` says whether any batch ran first. Writers on 3.2 or earlier do not take the lock: upgrade every writing process before the first call.
- Run it outside any transaction (it refuses inside one). The guarantee assumes write transactions at READ COMMITTED, the PostgreSQL default.
- `rm(path, { deleteVersionRoot: true })`, `deleteVersion()` and `sweepHistory()` free their blobs themselves only when no other write transaction in the workspace is open; otherwise they leave them for `collectOrphanBlobs()`.

### Dropping a workspace

`dropWorkspace(db, workspaceId)` deletes everything stored for one workspace: every version root (`/` included), every version (frozen, materialized and deleted-but-retained ones too), the ancestor closure, merge records, entries, blobs, chunks and cached chunk embeddings. Retention settings keep nothing. It is a function beside `setup()`, not a handle method, and each adapter exports a native form:

```ts
import { dropWorkspace } from "bash-gres/drizzle"

await db.transaction(async (tx) => {
  const removed = await dropWorkspace(tx, tenant.workspaceId) // { statementTimeoutMs?: 60000 }
  // { versionRoots, versions, versionAncestors, versionMerges, entries, blobs, bytes, chunks, chunkEmbeddings }
  await tx.delete(tenants).where(eq(tenants.id, tenant.id))
})
```

- Runs in a transaction on `db`: a savepoint when `db` is already in one, so it commits or rolls back with the caller's work.
- Idempotent: a workspace that does not exist, or was already dropped, returns zero counts.
- Safe beside concurrent writes: it takes the per-workspace lock writers hold shared, exclusive and blocking, before it reads anything, and keeps it until the transaction ends. It waits for open write transactions; later ones wait behind it. Inside a caller's transaction, call it before writing to the workspace there.
- RLS: it sets `app.workspace_id` (and `statement_timeout`) for its own statements and restores the caller's values. A role under the `workspace_isolation` policy needs only SELECT and DELETE on the fs tables. A transaction whose `app.workspace_id` is already set to another workspace is refused, so a connection scoped to one tenant cannot drop another.
- Needs READ COMMITTED (it throws under REPEATABLE READ or SERIALIZABLE).
- Handles open on the workspace afterwards: reads find nothing (`ENOENT`, where a never-created workspace throws); writes, `fork()` and `freeze()` write nothing and fail like a workspace never created (`Version 'main' does not exist in workspace ...`), and the handle forgets its cached version, after which it behaves exactly as on a never-created workspace; `init()` recreates the workspace empty.

## Versioning

Each `PgFileSystem` instance is bound to a `version` (default `"main"`) inside an active **version root**. By default the version root is `/`, preserving workspace-wide versioning. You can also make any non-nested directory versionable and work through a scoped facade rooted at that directory.

Versions are copy-on-write overlays: the same path can hold different contents, and `fork()` is O(1) because it links the new version to its parent through a closure table without copying entry rows. Reads walk that closure to the nearest ancestor with a row at the requested path.

This is a **live ancestor overlay**, not a historical snapshot. A write to a parent version after a child has been forked can still affect the child's visible view at any path the child has not shadowed. Once the child writes (or deletes) a path, that path is shielded from later parent writes. To make a version immutable, `freeze()` it: every later content write to it fails with `EPERM`, from any handle, so its forks and the merges based on it stay stable. To stop a version reading through its ancestors, `materialize()` it (history kept) or `detach()` it (history cut).

```ts
const v1 = new PgFileSystem({ db: sql, workspaceId: "app", version: "v1" })
await v1.writeFile("/config.json", '{"env":"staging"}')

const v2 = await v1.fork("v2")                 // O(1) link, no row copy
await v2.writeFile("/config.json", '{"env":"prod"}')

await v1.readFile("/config.json") // '{"env":"staging"}' (untouched)
await v2.readFile("/config.json") // '{"env":"prod"}'

await v1.listVersions()     // ["v1", "v2"]
await v1.deleteVersion("v2") // drops every row in v2
```

### Versioned Directories

Use `mkdir(path, { versioned: true })` to make a directory an independent version root, similar to running `git init` inside that directory. The directory remains a normal filesystem directory, but version operations on its scoped facade only affect that subtree.

```ts
const fs = new PgFileSystem({ db: sql, workspaceId: "app" })
await fs.init()

await fs.mkdir("/database", { versioned: true })

const dbMain = await fs.versioned("/database")
await dbMain.writeFile("/schema.sql", "main")

const dbDraft = await dbMain.fork("draft")
await dbDraft.writeFile("/schema.sql", "draft")

await dbMain.readFile("/schema.sql")  // "main"
await dbDraft.readFile("/schema.sql") // "draft"
await dbMain.listVersions()           // ["draft", "main"]
```

Version labels are scoped to the versioned directory, so `/database` and `/user` can both have a `draft` version. Nested versioned directories are rejected.

Removing a versioned directory with `rm(path, { recursive: true })` only hides the mount point from the parent filesystem. To permanently delete the version root and all versions/history stored under it, opt in explicitly:

```ts
await fs.rm("/database", { recursive: true, deleteVersionRoot: true })
```

Versioning primitives include:

- `diff(other, { path? })`, `diffCount(other, { path?, nodeType? })`, and `diffStream(other, { path?, batchSize? })` to compare visible trees.
- `merge(source, { strategy?, paths?, pathScope?, dryRun?, resolve?, includeContent? })` for LCA-based three-way merges. `resolve` settles conflicting files from their base/ours/theirs text (`textMergeResolver` is a ready line-based merge with git's rules); see [Merge resolvers](#merge-resolvers-and-text-diffs).
- `cherryPick(source, paths)` to source-win copy selected paths without LCA conflict checks.
- `revert(target, { paths?, pathScope? })` to restore selected paths to another version.
- `detach()` to materialize a version into a standalone snapshot independent of ancestors (cuts its history).
- `freeze()` to make the current version refuse all further content writes; `materialize()` to stop it reading through its ancestors while keeping its history; `compactHistory()` to do that for every frozen or retained version of the root at once.
- `renameVersion(label, { swap? })` and `promoteTo(label, { dropPrevious?, freeze?, materialize? })` for deploy labels.
- `listHistory({ limit?, cursor?, includeChanges?, includeRoot?, path? })` to walk ancestor history with keyset pagination, plus `versionDiff(versionId, { path? })` and `versionDiffStream(versionId, { path?, batchSize? })` to fetch the diff for a single history entry.
- `diffVersions(from, to, { path?, includeContent?, unifiedDiff? })` to compare any two versions of the root by numeric `versionId` — both sides bypass the label resolver, so deleted-but-retained versions compare fine.
- `sweepHistory()` to physically flatten retained history into self-contained snapshots and GC orphan blobs.

The "live" version is caller-side: BashGres exposes versions as data, your app decides which one the runtime reads from. A typical deploy flow is `fork()` a draft, edit it, optionally `merge()` or `revert()` changes, then `promoteTo("live")`. See [bashgres.com/docs/versioning](https://bashgres.com/docs/versioning) for the full versioning guide.

### Opening an exact historical version

Labels such as `main` are movable references. For a stable snapshot, take the
numeric `versionId` returned by `listHistory()` and open it directly. Exact
versions are read-only and remain available after their labels are deleted when
history retention is enabled.

```ts
const [{ versionId }] = (await fs.listHistory({ limit: 1 })).entries

const snapshot = new PgFileSystem({
  db: sql,
  workspaceId: "app",
  versionId,
  permissions: { read: true, write: false },
})

await snapshot.readFile("/config.json")
```

`version` and `versionId` are mutually exclusive. An ID is also checked against
the requested workspace and version root before any content is read.

For a versioned directory, pass the id to `versioned()`; the handle is read-only:

```ts
const pinned = await fs.versioned("/artifacts/a1", { versionId })
```

### Publishing: freeze and materialize

With retained history, a chain of publishes stays cheap and fully browsable
when each publish is frozen and materialized:

```ts
const fs = new PgFileSystem({ db: sql, workspaceId: "app", historyRetention: "retain" })
const chat = await (await fs.versioned("/artifacts/a1")).fork("chat-42")
// ... edits ...
await chat.transaction(async (tx) => {
  const r = await tx.merge("main", { resolve: textMergeResolver }) // main may have moved
  if (r.conflicts.length > 0) throw new Error("conflicts")
  await tx.promoteTo("main", { dropPrevious: true, freeze: true, materialize: true })
})
```

- `freeze` stops every further write to the published version, including
  writes through a handle that cached its id before the label moved.
- `materialize` copies the inherited entries into the version and drops its
  ancestor-closure rows, keeping `parent_version_id`. Each published version
  costs one closure row and one entry row per file, so the chain grows
  linearly, while `listHistory`, `versionDiff`, `diffVersions` and
  `versioned(path, { versionId })` keep working across all of it.
- A full `merge()` of a frozen source records it as a merge parent
  (`mergedFrom` in `listHistory()`); merge bases follow parent links and
  merge parents, so a fork that already merged main is not re-conflicted
  against an older ancestor. As with a git merge commit, conflicts settled
  by `strategy: "ours" | "theirs"` count as merged.
- `compactHistory()` applies the same trimming to roots built before 3.2,
  removing nothing. It materializes a version only when it and every
  ancestor it reads through are frozen or deleted, so a live, unfrozen
  version's writes keep showing through in its forks.

### Merge resolvers and text diffs

`merge()` compares whole files against the common ancestor. A `resolve`
callback gets each conflicting file's text at the base and on both sides
(modify/modify, add/add, modify/delete; directory and symlink conflicts are
not offered) and returns `{ content }`, `{ remove: true }`, or `undefined` to
leave the conflict to `strategy`. It runs in path order, also under
`dryRun`, with nothing locked; settled paths are listed in `resolved`. The
merge's statements lock the destination before reading it, and an answer is
applied only while the conflict's sides are still the ones the resolver saw:
a write that lands while the resolver runs is kept, and the resolver is asked
again about any conflict it changed (so a resolver must be safe to call more
than once). Inside `fs.transaction()` the destination stays locked from the
merge's first statement to commit.

Line diffs are exact for ordinary edits (up to about 2,000 changed lines per
file); past that budget the remaining differing range is treated as wholly
replaced, so time and memory stay bounded on very different large files.

```ts
import { mergeText, textMergeResolver, createUnifiedDiff } from "bash-gres"

await chat.merge("main", {
  resolve: (c) => (c.path.endsWith(".md") ? myDocMerge(c) : textMergeResolver(c)),
})

mergeText(base, ours, theirs)   // { clean: true, content } | { clean: false, content /* <<<<<<< markers */, conflicts }
createUnifiedDiff(before, after, { path: "/q.sql" })  // git-style patch
```

Diff APIs (`diff`, `diffStream`, `diffVersions`, `versionDiff`,
`versionDiffStream`) take `unifiedDiff: true | { context }` and return a
patch per changed text file in `unifiedDiff` (`null` for binary files,
directories, symlinks and mode-only changes).

### Browsing history

`listHistory()` returns ancestor versions (following `parent_version_id`) paginated from the current version backwards; entries carry `frozenAt` and `mergedFrom`. `includeChanges` controls how much per-entry detail comes back: `false` (default, just metadata), `"paths"` (cheap path + change-kind summary), or `true` (full `before`/`after` shapes). All three modes share a single batched query, so paths-mode and full-changes mode are within ~5% of each other on large pages.

```ts
const fs = new PgFileSystem({
  db: sql,
  workspaceId: "app",
  version: "main",
  historyRetention: "retain",   // keep deleted versions in history
})

// 1. List page metadata + per-row "what changed" summary.
const page = await fs.listHistory({ limit: 20, includeChanges: "paths" })
for (const entry of page.entries) {
  console.log(entry.version, entry.createdAt, entry.changes.length, "changes")
  // entry.changes: [{ path, change: "added"|"removed"|"modified"|"type-changed" }]
}
if (page.nextCursor) { /* fetch next page with { cursor: page.nextCursor } */ }

// 2. Click an entry → full diff against its parent (works for root and
//    deleted-but-retained entries too).
const detail = await fs.versionDiff(page.entries[0]!.versionId)
// detail: VersionDiffEntry[] with full before/after shapes

// 3. Or stream large diffs page-by-page.
for await (const change of fs.versionDiffStream(page.entries[0]!.versionId, { batchSize: 100 })) {
  // ...
}

// 4. Compare any two versions directly (not just parent/child).
const between = await fs.diffVersions(
  page.entries[3]!.versionId,
  page.entries[0]!.versionId,
  { includeContent: true },
)
```

`historyRetention: "retain"` keeps deleted version rows visible in history (with `deletedAt !== null`); the default `"discard"` physically removes them. Run `sweepHistory()` to compact a retain-mode workspace back into self-contained snapshots and GC blobs no live entry references.

## Search

All search is **chunk-granular**: text files are indexed as markdown-aware
**section chunks** (table `fs_blob_chunks`) — heading-bounded slices with
1-indexed line ranges, a heading breadcrumb ("Title > Section"), and a token
budget that fits embedding models. Hits are ranked sections, each addressable
as `path:startLine-endLine` and hydratable via `readFileLines()`. Chunks are
keyed by the blob hash, so unchanged content is never re-chunked — across
rewrites, copies, versions, and branches. At most `perFileCap` hits per file
(default 3) keep one long page from monopolizing the top-k.

**Enable** chunking per instance; it is off by default and existing databases
are unaffected until you do:

```ts
const fs = new PgFileSystem({ db, workspaceId, chunking: true })
// or tune: chunking: { maxTokens: 480, estimateTokens: (s) => ... }

await fs.writeFile("/docs/page.md", markdown) // chunks stored with the write
const chunks = await fs.readFileChunks("/docs/page.md")
// [{ chunkIndex, startLine, endLine, headingPath, content }, ...]
```

**Text search** with BM25 (needs the full-text-search setup —
`enableFullTextSearch`, the default):

```ts
const hits = await fs.textSearch("shipping costs", { path: "/docs", limit: 10 })
// [{ path, startLine, endLine, headingPath, content, rank }, ...]
const { content } = await fs.readFileLines(hits[0].path, {
  offset: hits[0].startLine,
  limit: hits[0].endLine - hits[0].startLine + 1,
})
```

**Embed** chunks with the injected batch embedder — the one `embed` option
serves the indexing pass and (as single-item batches) query embedding.
Vectors live in a per-content cache (`fs_chunk_embeddings`, keyed by the
chunk's content hash) that only an explicit pass fills — never the write
path. The pass is **version-scoped** like every other operation on the
handle: it embeds what the instance's current version serves (honoring its
excludes/mounts), so branch → index → promote makes the new main fully
indexed the moment it becomes visible, and stale or abandoned versions
never cost an embedding call:

```ts
const fs = new PgFileSystem({
  db, workspaceId,
  chunking: { volatileFrontmatterKeys: ["fetchedAt"] }, // keep re-crawls cache-stable
  embed: (texts) => myEmbeddingApi.batch(texts),        // one vector per text
  embeddingDimensions: 1024,
})

const branch = await fs.fork("crawl")
// ... writes (chunks ride along) ...
await branch.indexChunkEmbeddings()
// { chunks: 120, cacheHits: 118, embedded: 2 } — only changed sections embed
await branch.promoteTo("main")
```

Requires `setup()` with `enableVectorSearch: true` + `embeddingDimensions`.
The cache is content-addressed and has no FK to the chunk rows on purpose:
identical sections anywhere in the workspace share one vector, and content
that comes back after a sweep or revert still cache-hits. Keys listed in
`volatileFrontmatterKeys` are stripped from the front-matter chunk's
*indexed* content (line ranges and bodies stay exact), so a re-crawl that
only bumps a timestamp re-embeds nothing.

**Semantic search** ranks the embedded chunks by cosine similarity.
Nearest-neighbor: it always ranks something, so irrelevant queries return
low-rank hits, not nothing — and chunks not yet embedded are invisible to it:

```ts
const similar = await fs.semanticSearch("how do refunds work", { limit: 10 })
```

**Hybrid search** fuses both signals (needs the full-text-search *and*
vector setups): the BM25 and embedding rankings are combined with
reciprocal-rank fusion — rank-based, not score-based, because BM25 scores
and cosine similarities aren't on comparable scales — so an exact rare
token and a synonym-only paraphrase each still surface, and chunks without
a cached embedding stay reachable through the lexical side:

```ts
const hits = await fs.hybridSearch("delivery options", { perFileCap: 2 })
// same result shape as textSearch()/semanticSearch()
```

**`semgrep`** puts all of this inside a [just-bash](https://www.npmjs.com/package/just-bash)
session, so an agent's shell searches without leaving bash. The command
dispatches on the handle: with an `embed` option it searches hybrid, without
one it is BM25-only — same usage either way, and the line ranges hydrate
with the session's own tools (`sed -n 12,34p file`):

```ts
import { createSemgrepCommand } from "bash-gres/just-bash"

const bash = new Bash({ fs, customCommands: [createSemgrepCommand({ fs })] })
await bash.exec('semgrep -k 3 "delivery options" /docs')
// /docs/shipping.md:12-34  [0.0323]  Shipping > Costs — Shipping is free over…
// one hit per line; exit 1 when nothing matches, like grep
```

**Migrate** an existing deployment in two idempotent steps:

1. Re-run `setup(client)` — it creates `fs_blob_chunks` (no new extensions).
   Drizzle users: re-run `drizzle-kit generate` (the table, its blob FK and
   its RLS policy are in `createSchema()`).
2. Index pre-existing content: `await fs.backfillChunks()` — chunks the
   blobs visible at the handle's version; content-addressed, safe to re-run.

Enabling `chunking` against a database that skipped step 1 fails fast with an
error explaining exactly this; older bash-gres versions keep working against
a migrated database (they simply never touch the table, and chunk rows are
cleaned up by the FK cascade when blobs are deleted).

## Grep

Search does ranked sections; `grep()` does what grep does: substrings and
regexes, line by line, every match. It runs GNU grep's dialects (`-G` basic,
`-E` extended, `-F` fixed) over the files visible at the handle's version,
in one statement whatever the number of files, and only the output lines
leave the database.

```ts
await fs.grep("getUserBy")                       // substrings, inside words
// [{ path: "/src/auth.ts", line: 4, text: "  const user = getUserById(token);", context: false }]
await fs.grep("^export (function|const)", { path: ["/src", "/lib/util.ts"] })
await fs.grep(["TODO", "FIXME"], { ignoreCase: true, wordMatch: true, maxPerFile: 5 })
await fs.grep("TODO", { before: 2, after: 2 })    // context lines, marked context: true
await fs.grep("v\\d+", { onlyMatching: true, byteOffsets: true }) // .parts, .byteOffset
await fs.grep("debug", { invert: true, path: "/app.log" })        // -v
await fs.grepCount("TODO", { path: "/src" })      // [{ path, count }] for every text file
await fs.grepFiles("TODO")                        // -l; { withMatch: false } for -L
```

Results are in path order. Binary files are skipped. A malformed pattern
throws `GrepPatternError`. `limit` caps the lines returned (default 1000).

**Index.** Without one, grep reads the files in scope. With
`setup(client, { enableTrigramSearch: true })` (extensions `pg_trgm` and
`btree_gin`, a GIN index on `fs_blobs (workspace_id, content)`), a pattern
holding three or more letters or digits in a row starts from the matching
blobs instead: on 20,000 files, a pattern found in a few hundred of them
returns in milliseconds rather than reading all of them. Past 5000 matching
blobs, grep reads the scope in path order, which a common pattern ends
early. The index does not serve a database role subject to row-level
security (`LIKE` and `~` are not leakproof, so Postgres will not use them
in an index scan under a policy): such a role greps by reading the scope.

**In just-bash**, `createGrepCommand({ fs })` replaces the session's `grep` with
one that runs on these calls: `-r`, named files and globs, `-c -l -L -o -v
-n -b -h -H -m -q -s -w -x -i -A -B -C`, `-e`, `-E -F -G`, `--include`,
`--exclude`, `--exclude-dir`. Output matches GNU grep's (the tests run
GNU grep's own test cases against both). It hands anything else (stdin,
`-P`, `-f`, `-z`, `--color=always`, paths on a non-PgFileSystem mount of a
`MountableFs`) to just-bash's built-in grep. Give it the session's
filesystem (the `PgFileSystem`, or the `MountableFs` over them): with
just-bash's defense in depth on, commands see the filesystem through a
wrapper that hides what it is.

```ts
import { createGrepCommand } from "bash-gres/just-bash"

const bash = new Bash({ fs, customCommands: [createGrepCommand({ fs })] })
await bash.exec("grep -rn -C1 'TODO' src docs")
```

## Requirements

- PostgreSQL 15+ with the `ltree` extension, in a UTF-8 database (`setup()` refuses any other encoding)
- Node.js 18+ or Bun
- For bash sessions: `just-bash` 3.6+
- With node-postgres: `pg` 8.23+
- Optional: `pg_textsearch` for BM25 full-text search
- Optional: `pgvector` for semantic/hybrid search
- Optional: `pg_trgm` and `btree_gin` for indexed grep

## Subpath Exports

```
bash-gres                PgFileSystem, setup(), search, types
bash-gres/postgres       postgres.js adapter (setup, PgFileSystem, createPostgresClient)
bash-gres/node-postgres  node-postgres (pg) adapter (setup, PgFileSystem, createNodePgClient)
bash-gres/drizzle        Drizzle adapter (setup, PgFileSystem, createDrizzleClient, createSchema)
bash-gres/just-bash      trustedIo, createGrepCommand, createReadCommands, createSemgrepCommand (just-bash sessions)
```

## Development

```sh
bun install
bun run test:db        # in-memory Postgres for the tests (127.0.0.1:5435)
bun run test           # every adapter, Drizzle over Bun SQL included
bun run typecheck      # bun check
bun run check          # lint + format check (bun run fix applies fixes)
bun run build          # compile to dist/
```

## Docs

Full documentation at [bashgres.com/docs](https://bashgres.com/docs).

Upgrading from 2.x? See the [migration guide](https://bashgres.com/docs/migration) —
or, if a coding agent is doing the upgrade, point it at
[`UPGRADE-GUIDE.agents.md`](./UPGRADE-GUIDE.agents.md) (setting up fresh:
[`SETUP-GUIDE.agents.md`](./SETUP-GUIDE.agents.md)).

## License

[MIT](LICENSE)

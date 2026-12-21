import { CodeBlock } from "@/components/code-block";

export default function VersioningPage() {
  return (
    <div className="space-y-10">
      <header>
        <h1 className="text-3xl font-semibold tracking-tighter md:text-4xl">
          Versioning
        </h1>
        <p className="text-muted-foreground mt-3 leading-relaxed">
          Every{" "}
          <code className="text-foreground/80 font-mono">PgFileSystem</code>{" "}
          instance is bound to a{" "}
          <code className="text-foreground/80 font-mono">version</code> inside
          an active version root. The default version root is{" "}
          <code className="text-foreground/80 font-mono">/</code>, and any
          non-nested directory can become its own version root with{" "}
          <code className="text-foreground/80 font-mono">
            mkdir(path, {"{ versioned: true }"})
          </code>
          . Versions are copy-on-write overlays, so the same path can hold
          different contents across versions without duplicating every row on
          fork.
        </p>
      </header>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Basic Usage</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          The <code className="text-foreground/80 font-mono">version</code>{" "}
          option selects which version an instance reads from and writes to in
          its active version root. If omitted, it defaults to{" "}
          <code className="text-foreground/80 font-mono">&quot;main&quot;</code>
          .
        </p>
        <CodeBlock
          code={`// Scoped to (workspaceId, versionRoot: "/", version: "v2")
const v2 = new PgFileSystem({
  db: sql,
  workspaceId: "workspace-1",
  version: "v2",
})

await v2.writeFile("/config.json", '{"env":"staging"}')
await v2.readFile("/config.json") // '{"env":"staging"}'

// A different version sees nothing written in v2
const v3 = new PgFileSystem({
  db: sql,
  workspaceId: "workspace-1",
  version: "v3",
})
await v3.exists("/config.json") // false`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          Versioned Directories
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          A versioned directory is a normal directory with an independent
          version graph, similar to running{" "}
          <code className="text-foreground/80 font-mono">git init</code> inside
          it. Use{" "}
          <code className="text-foreground/80 font-mono">versioned(path)</code>{" "}
          to open a scoped facade; paths on that facade are relative to the
          versioned directory.
        </p>
        <CodeBlock
          code={`const fs = new PgFileSystem({ db: sql, workspaceId: "workspace-1" })
await fs.init()

await fs.mkdir("/database", { versioned: true })

const dbMain = await fs.versioned("/database")
await dbMain.writeFile("/schema.sql", "main")

const dbDraft = await dbMain.fork("draft")
await dbDraft.writeFile("/schema.sql", "draft")

await dbMain.readFile("/schema.sql")  // "main"
await dbDraft.readFile("/schema.sql") // "draft"
await dbMain.versionRoot               // "/database"`}
        />
        <p className="text-muted-foreground text-sm leading-relaxed">
          Version labels are scoped to the version root, so{" "}
          <code className="text-foreground/80 font-mono">/database</code> and{" "}
          <code className="text-foreground/80 font-mono">/user</code> can both
          have a <code className="text-foreground/80 font-mono">draft</code>{" "}
          version. Nested versioned directories are rejected.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Fork</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          <code className="text-foreground/80 font-mono">fork(name)</code>{" "}
          creates an O(1) child version and returns a{" "}
          <code className="text-foreground/80 font-mono">PgFileSystem</code>{" "}
          bound to it. No entry rows are copied. Reads fall through to the
          nearest ancestor row until the child writes or deletes that path.
        </p>
        <CodeBlock
          code={`const v1 = new PgFileSystem({
  db: sql,
  workspaceId: "workspace-1",
  version: "v1",
})

await v1.writeFile("/src/app.ts", "export default 1;")
await v1.writeFile("/readme.md", "# v1")

// Fork: link v1 -> v2, return an fs bound to v2
const v2 = await v1.fork("v2")

await v2.writeFile("/readme.md", "# v2 modified")

await v1.readFile("/readme.md") // "# v1"        (unchanged)
await v2.readFile("/readme.md") // "# v2 modified"`}
        />
        <p className="text-muted-foreground text-sm leading-relaxed">
          This is a live ancestor overlay, not a historical snapshot. If a
          parent changes after a child is forked, the child can still see that
          change for paths it has not shadowed. Call{" "}
          <code className="text-foreground/80 font-mono">detach()</code> when
          you need a standalone checkpoint.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">List & Delete</h2>
        <CodeBlock
          code={`// All versions present in the active version root
const versions = await v1.listVersions()
// ["v1", "v2", "v3"]

// Remove a version (and all its rows). Throws if it's the current one.
await v1.deleteVersion("v2")`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Diffs</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          <code className="text-foreground/80 font-mono">diff()</code> compares
          the current visible tree to another version and returns changed paths
          with before/after entry metadata. Use{" "}
          <code className="text-foreground/80 font-mono">diffStream()</code> for
          keyset-paginated iteration over large trees.
        </p>
        <CodeBlock
          code={`const changes = await v2.diff("v1", { path: "/src" })
// [{ path: "/src/app.ts", change: "modified", before, after }]

for await (const change of v2.diffStream("v1", { batchSize: 500 })) {
  console.log(change.path, change.change)
}`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          Browsing History
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          <code className="text-foreground/80 font-mono">listHistory()</code>{" "}
          walks ancestors of the current version with keyset pagination, like{" "}
          <code className="text-foreground/80 font-mono">git log</code>. The{" "}
          <code className="text-foreground/80 font-mono">includeChanges</code>{" "}
          option controls how much per-entry detail comes back:{" "}
          <code className="text-foreground/80 font-mono">false</code> (default,
          metadata only),{" "}
          <code className="text-foreground/80 font-mono">
            &quot;paths&quot;
          </code>{" "}
          (cheap{" "}
          <code className="text-foreground/80 font-mono">
            {"{ path, change }"}
          </code>{" "}
          summary), or{" "}
          <code className="text-foreground/80 font-mono">true</code> (full{" "}
          <code className="text-foreground/80 font-mono">VersionDiffEntry</code>{" "}
          with before/after shapes). All three modes share a single batched
          query, so paths-mode and full-changes mode are within ~5% of each
          other on large pages.
        </p>
        <CodeBlock
          code={`// 1. List page metadata + per-row "what changed" summary.
const page = await fs.listHistory({
  limit: 20,
  includeChanges: "paths",
})

for (const entry of page.entries) {
  // entry.versionId, entry.version, entry.parentVersion,
  // entry.createdAt, entry.deletedAt, entry.frozenAt,
  // entry.mergedFrom, entry.changes
  console.log(entry.version, entry.changes.length, "changes")
}

if (page.nextCursor) {
  const next = await fs.listHistory({
    limit: 20,
    cursor: page.nextCursor,
    includeChanges: "paths",
  })
}`}
        />
        <p className="text-muted-foreground text-sm leading-relaxed">
          For the click-to-detail flow, pass the numeric{" "}
          <code className="text-foreground/80 font-mono">versionId</code> from a
          history entry to{" "}
          <code className="text-foreground/80 font-mono">versionDiff()</code>.
          Unlike label-based{" "}
          <code className="text-foreground/80 font-mono">diff(other)</code>, it
          works for the root entry (parent NULL → diff vs empty tree) and for
          deleted-but-retained entries.
        </p>
        <CodeBlock
          code={`// Click an entry → full diff against its parent.
const detail = await fs.versionDiff(page.entries[0]!.versionId)
// detail: VersionDiffEntry[] with full before/after shapes

// Or stream large diffs page-by-page.
for await (const change of fs.versionDiffStream(
  page.entries[0]!.versionId,
  { batchSize: 100 },
)) {
  console.log(change.path, change.change)
}`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          Retention & Sweep
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          By default,{" "}
          <code className="text-foreground/80 font-mono">deleteVersion()</code>{" "}
          physically removes a version&apos;s rows. Pass{" "}
          <code className="text-foreground/80 font-mono">
            historyRetention: &quot;retain&quot;
          </code>{" "}
          to keep deleted versions in history with{" "}
          <code className="text-foreground/80 font-mono">
            deletedAt !== null
          </code>{" "}
          so they still show up in{" "}
          <code className="text-foreground/80 font-mono">listHistory()</code>{" "}
          and can be diffed via{" "}
          <code className="text-foreground/80 font-mono">versionDiff()</code>.
          Run{" "}
          <code className="text-foreground/80 font-mono">sweepHistory()</code>{" "}
          to compact a retain-mode workspace back into self-contained snapshots
          and GC blobs no live entry references.
        </p>
        <CodeBlock
          code={`const fs = new PgFileSystem({
  db: sql,
  workspaceId: "workspace-1",
  version: "main",
  historyRetention: "retain",
})

// ... fork, edit, deleteVersion, promoteTo over time ...

const result = await fs.sweepHistory()
// {
//   keptVersions: 3,         // active labels materialised as snapshots
//   removedVersions: 12,     // deleted/orphaned versions physically removed
//   removedEntries: 487,
//   removedBlobs: 41,
// }`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          Merge, Cherry-Pick & Revert
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          <code className="text-foreground/80 font-mono">merge()</code> applies
          changes from another version into the current one using a three-way
          comparison against the lowest common ancestor. Conflicts fail by
          default, or you can resolve them with{" "}
          <code className="text-foreground/80 font-mono">strategy</code>.
        </p>
        <CodeBlock
          code={`const result = await draft.merge("feature", {
  strategy: "fail",      // "fail" | "ours" | "theirs"
  pathScope: "/src",
  dryRun: true,
})

if (result.conflicts.length === 0) {
  await draft.merge("feature", { pathScope: "/src" })
}

// Source-wins copy for selected paths, without LCA conflict checks.
await draft.cherryPick("feature", ["/src/router.ts", "/docs"])

// Restore selected paths to match another version.
await draft.revert("live", { paths: ["/config.json"] })`}
        />
        <p className="text-muted-foreground text-sm leading-relaxed">
          Conflicts compare whole files. Pass a{" "}
          <code className="text-foreground/80 font-mono">resolve</code> callback
          to settle a conflicting file from its text at the base and on both
          sides before the strategy applies; return{" "}
          <code className="text-foreground/80 font-mono">undefined</code> to
          leave it a conflict. The built-in{" "}
          <code className="text-foreground/80 font-mono">
            textMergeResolver
          </code>{" "}
          is a line-based three-way merge with git&apos;s rules: changes to
          different lines merge, overlapping or adjacent changes stay conflicts.{" "}
          <code className="text-foreground/80 font-mono">mergeText</code> and{" "}
          <code className="text-foreground/80 font-mono">
            createUnifiedDiff
          </code>{" "}
          are the same functions as plain imports, usable without a database.
        </p>
        <CodeBlock
          code={`import { textMergeResolver } from "bash-gres"

const result = await chat.merge("main", {
  // Called per conflicting file, with nothing locked; asked again if a
  // write changes the conflict meanwhile, so it must be safe to call twice.
  resolve: (c) =>
    c.path.endsWith(".md")
      ? { content: myMarkdownMerge(c.base?.content, c.ours?.content, c.theirs?.content) }
      : textMergeResolver(c),
  includeContent: true, // remaining conflicts carry baseContent / oursContent / theirsContent
})
// result.resolved: paths the resolver settled (also in applied or skipped)`}
        />
        <p className="text-muted-foreground text-sm leading-relaxed">
          Every diff API (
          <code className="text-foreground/80 font-mono">diff</code>,{" "}
          <code className="text-foreground/80 font-mono">diffVersions</code>,{" "}
          <code className="text-foreground/80 font-mono">versionDiff</code> and
          their streams) takes{" "}
          <code className="text-foreground/80 font-mono">unifiedDiff</code> to
          return a git-style patch per changed text file.
        </p>
        <CodeBlock
          code={`const changes = await fs.diffVersions(fromId, toId, { unifiedDiff: { context: 3 } })
// changes[0].unifiedDiff:
// --- a/app.jsx
// +++ b/app.jsx
// @@ -1,3 +1,3 @@ ...`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          Publishing: Freeze & Materialize
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          A fork reads through its parent, so an unfrozen parent&apos;s later
          writes show through in its forks and move the base of later merges.{" "}
          <code className="text-foreground/80 font-mono">freeze()</code> makes
          the current version refuse every content write with{" "}
          <code className="text-foreground/80 font-mono">EPERM</code>, from any
          handle. Forks, label moves, soft deletes and removing the version root
          still work.{" "}
          <code className="text-foreground/80 font-mono">materialize()</code>{" "}
          copies inherited entries into the version and cuts its ancestor rows
          but keeps its parent link, so history and merge bases still pass
          through it. A chain of materialized publishes costs one ancestor row
          per version instead of growing with the square of its length.
        </p>
        <CodeBlock
          code={`const fs = new PgFileSystem({ db, workspaceId, historyRetention: "retain" })
const main = await fs.versioned("/artifacts/a1")
const chat = await main.fork("chat-42")
// ... edits ...
await chat.transaction(async (tx) => {
  const r = await tx.merge("main", { resolve: textMergeResolver }) // if main moved
  if (r.conflicts.length > 0) throw new Error("conflicts")
  await tx.promoteTo("main", { dropPrevious: true, freeze: true, materialize: true })
})

// Read a pinned version later, read-only:
const pinned = await fs.versioned("/artifacts/a1", { versionId })

// Roots built before 3.2: trim the closure once, keeping every version.
await main.compactHistory()`}
        />
        <p className="text-muted-foreground text-sm leading-relaxed">
          A full merge of a frozen source records it as a merge parent (
          <code className="text-foreground/80 font-mono">mergedFrom</code> in{" "}
          <code className="text-foreground/80 font-mono">listHistory()</code>),
          so a later merge uses the right common ancestor instead of an older
          one.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          Detach & Rename
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          <code className="text-foreground/80 font-mono">detach()</code>{" "}
          materializes the current visible tree into the current version and
          severs ancestor dependencies. Use{" "}
          <code className="text-foreground/80 font-mono">renameVersion()</code>{" "}
          to move labels, or{" "}
          <code className="text-foreground/80 font-mono">promoteTo()</code> for
          the common detach-and-swap deploy flow.
        </p>
        <CodeBlock
          code={`// Freeze draft as an independent snapshot.
await draft.detach()

// Rename this version. With swap, an existing label is displaced.
const renamed = await draft.renameVersion("release-2026-04-28", {
  swap: true,
})

// Deploy helper: detach -> renameVersion(label, { swap: true })
const promoted = await draft.promoteTo("live", {
  dropPrevious: false,
})
// { label: "live", displacedLabel: "live-prev-..." }`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Deploy Pattern</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          BashGres exposes versions as data. You can keep the live pointer in
          your own config, or reserve a label like{" "}
          <code className="text-foreground/80 font-mono">live</code> and use
          <code className="text-foreground/80 font-mono"> promoteTo()</code> to
          atomically move that label to a detached draft. For a versioned
          directory, do this through its scoped facade.
        </p>
        <CodeBlock
          code={`// 1. Runtime reads use the live label inside /database
const runtime = await fs.versioned("/database", { version: "live" })
await runtime.readFile("/config.json")

// 2. Start editing in a fresh version forked from live
const draft = await runtime.fork("v3")
await draft.writeFile("/config.json", '{"env":"prod-v2"}')

// 3. Promote by detaching the draft and swapping the live label
await draft.promoteTo("live")`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">API Reference</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-border/50 border-b text-left">
                <th className="text-foreground/80 py-2 pr-4 font-mono font-medium">
                  Member
                </th>
                <th className="text-foreground/80 py-2 pr-4 font-mono font-medium">
                  Type
                </th>
                <th className="text-foreground/80 py-2 font-medium">
                  Description
                </th>
              </tr>
            </thead>
            <tbody className="text-muted-foreground">
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">version</td>
                <td className="py-2 pr-4 font-mono">readonly string</td>
                <td className="py-2">The version this instance is bound to</td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">versionRoot</td>
                <td className="py-2 pr-4 font-mono">readonly string</td>
                <td className="py-2">
                  Absolute workspace path that owns this instance&apos;s version
                  graph.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">versioned(path, opts?)</td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;PgFileSystem&gt;
                </td>
                <td className="py-2">
                  Open a scoped facade for a versioned directory, by{" "}
                  <code className="font-mono">version</code> label or,
                  read-only, by exact{" "}
                  <code className="font-mono">versionId</code>. Makes no query:
                  the handle looks its root up with its first call, which throws{" "}
                  <code className="font-mono">ENOTVERSIONED</code> for a normal
                  directory.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">fork(name)</td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;PgFileSystem&gt;
                </td>
                <td className="py-2">
                  Create an O(1) child overlay and return an fs bound to it.
                  Throws if <code className="font-mono">name</code> already
                  exists or equals the current version.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">diff(other, opts?)</td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;VersionDiffEntry[]&gt;
                </td>
                <td className="py-2">
                  Compare this visible tree to another version, optionally
                  scoped to a path.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">
                  diffStream(other, opts?)
                </td>
                <td className="py-2 pr-4 font-mono">
                  AsyncIterable&lt;VersionDiffEntry&gt;
                </td>
                <td className="py-2">
                  Stream the same diff with keyset pagination for large trees.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">merge(source, opts?)</td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;MergeResult&gt;
                </td>
                <td className="py-2">
                  Three-way merge from a source version into the current
                  version. <code className="font-mono">resolve</code> settles
                  conflicting files from their text;{" "}
                  <code className="font-mono">includeContent</code> adds the
                  three texts to conflicts.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">
                  cherryPick(source, paths)
                </td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;MergeResult&gt;
                </td>
                <td className="py-2">
                  Source-wins copy of selected paths without LCA conflict
                  checks.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">revert(target, opts?)</td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;MergeResult&gt;
                </td>
                <td className="py-2">
                  Restore selected paths in the current version to match a
                  target version.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">detach()</td>
                <td className="py-2 pr-4 font-mono">Promise&lt;void&gt;</td>
                <td className="py-2">
                  Materialize visible entries and sever ancestor dependencies.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">freeze()</td>
                <td className="py-2 pr-4 font-mono">Promise&lt;void&gt;</td>
                <td className="py-2">
                  Refuse every further content write to this version (
                  <code className="font-mono">EPERM</code>), from any handle.
                  Idempotent, permanent.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">materialize()</td>
                <td className="py-2 pr-4 font-mono">Promise&lt;void&gt;</td>
                <td className="py-2">
                  Copy inherited entries into this version and cut its ancestor
                  rows, keeping its parent link and history.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">compactHistory()</td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;CompactHistoryResult&gt;
                </td>
                <td className="py-2">
                  Materialize every frozen or deleted-but-retained version of
                  the root and trim the closure. Removes nothing.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">
                  renameVersion(label, opts?)
                </td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;RenameVersionResult&gt;
                </td>
                <td className="py-2">
                  Rename this version label, optionally displacing an existing
                  label with <code className="font-mono">swap</code>.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">promoteTo(label, opts?)</td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;PromoteResult&gt;
                </td>
                <td className="py-2">
                  Detach, swap this version onto a label, and optionally drop
                  the previous holder. <code className="font-mono">freeze</code>{" "}
                  and <code className="font-mono">materialize</code> (retain
                  only, replaces the detach) apply in the same transaction.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">listVersions()</td>
                <td className="py-2 pr-4 font-mono">Promise&lt;string[]&gt;</td>
                <td className="py-2">
                  Distinct versions present in the active version root
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">listHistory(opts?)</td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;VersionHistoryResult&gt;
                </td>
                <td className="py-2">
                  Paginated walk of ancestor history with cursor-based
                  pagination. <code className="font-mono">includeChanges</code>:{" "}
                  <code className="font-mono">false</code> |{" "}
                  <code className="font-mono">&quot;paths&quot;</code> |{" "}
                  <code className="font-mono">true</code>.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">
                  versionDiff(versionId, opts?)
                </td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;VersionDiffEntry[]&gt;
                </td>
                <td className="py-2">
                  Full diff for a single history entry by numeric{" "}
                  <code className="font-mono">versionId</code>. Works for root
                  and deleted-but-retained entries.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">
                  versionDiffStream(versionId, opts?)
                </td>
                <td className="py-2 pr-4 font-mono">
                  AsyncIterable&lt;VersionDiffEntry&gt;
                </td>
                <td className="py-2">
                  Streaming variant of{" "}
                  <code className="font-mono">versionDiff</code> with keyset
                  pagination by ltree path.
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">deleteVersion(name)</td>
                <td className="py-2 pr-4 font-mono">Promise&lt;void&gt;</td>
                <td className="py-2">
                  Drop every row for <code className="font-mono">name</code>.
                  Throws if <code className="font-mono">name</code> equals the
                  current version.
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4 font-mono">sweepHistory()</td>
                <td className="py-2 pr-4 font-mono">
                  Promise&lt;SweepHistoryResult&gt;
                </td>
                <td className="py-2">
                  Compact a retain-mode workspace: materialise active labels
                  into self-contained snapshots, drop inactive history, GC
                  orphan blobs.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

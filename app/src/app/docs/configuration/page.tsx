import { CodeBlock } from "@/components/code-block";

export default function ConfigurationPage() {
  return (
    <div className="space-y-10">
      <header>
        <h1 className="text-3xl font-semibold tracking-tighter md:text-4xl">
          Configuration
        </h1>
        <p className="text-muted-foreground mt-3 leading-relaxed">
          All options for{" "}
          <code className="text-foreground/80 font-mono">PgFileSystem</code>,
          including limits, sandbox controls, and vector search.
        </p>
      </header>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          PgFileSystemOptions
        </h2>
        <CodeBlock
          code={`const fs = new PgFileSystem({
  db: sql,                            // SqlClient (required)
  workspaceId: "workspace-1",         // string (default: random UUID)
  version: "main",                    // active version label (default: "main")

  // Limits
  maxFileSize: 10 * 1024 * 1024,      // max file size in bytes (default: 10 MB)
  maxReadSize: 5 * 1024 * 1024,       // max read size (default: unlimited)
  maxFiles: 10_000,                    // max files per workspace (default: 10,000)
  maxDepth: 50,                        // max path depth (default: 50)
  maxSymlinkDepth: 16,                 // max symlink indirection (default: 16)
  maxCpNodes: 10_000,                  // max nodes per cp -r (default: 10,000)
  statementTimeoutMs: 5000,            // query timeout in ms (default: 5000)

  // just-bash sessions
  commandDirs: false,                  // no /bin, /usr/bin: skip command lookups (default: true)
  statCacheMs: 100,                    // listings answer stat of children, in ms (default: 0, off)

  // Sandbox
  rootDir: "/",                        // root directory (default: "/")
  permissions: {
    read: true,                        // allow read operations (default: true)
    write: true,                       // allow write operations (default: true)
  },

  // Search
  chunking: true,                      // index text files as section chunks (default: off)
  embed: undefined,                    // batch embedding function (default: undefined)
  embeddingDimensions: undefined,      // expected dimensions (default: undefined)
})`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Full Reference</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-border/50 border-b text-left">
                <th className="text-foreground/80 py-2 pr-4 font-mono font-medium">
                  Option
                </th>
                <th className="text-foreground/80 py-2 pr-4 font-mono font-medium">
                  Type
                </th>
                <th className="text-foreground/80 py-2 pr-4 font-mono font-medium">
                  Default
                </th>
                <th className="text-foreground/80 py-2 font-medium">
                  Description
                </th>
              </tr>
            </thead>
            <tbody className="text-muted-foreground">
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">db</td>
                <td className="py-2 pr-4 font-mono">SqlClient</td>
                <td className="py-2 pr-4 font-mono">-</td>
                <td className="py-2">Database client (required)</td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">workspaceId</td>
                <td className="py-2 pr-4 font-mono">string</td>
                <td className="py-2 pr-4 font-mono">UUID</td>
                <td className="py-2">
                  Workspace identifier for multi-tenant isolation
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">version</td>
                <td className="py-2 pr-4 font-mono">string</td>
                <td className="py-2 pr-4 font-mono">&quot;main&quot;</td>
                <td className="py-2">
                  Version label this instance reads from and writes to inside
                  its active version root. See{" "}
                  <a
                    href="/docs/versioning"
                    className="hover:text-foreground underline underline-offset-2 transition-colors"
                  >
                    Versioning
                  </a>
                  .
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">maxFileSize</td>
                <td className="py-2 pr-4 font-mono">number</td>
                <td className="py-2 pr-4 font-mono">10 MB</td>
                <td className="py-2">
                  Maximum file size in bytes for writeFile/appendFile
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">maxReadSize</td>
                <td className="py-2 pr-4 font-mono">number</td>
                <td className="py-2 pr-4 font-mono">-</td>
                <td className="py-2">
                  Maximum bytes returned by readFile (throws E2BIG if exceeded)
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">maxFiles</td>
                <td className="py-2 pr-4 font-mono">number</td>
                <td className="py-2 pr-4 font-mono">10,000</td>
                <td className="py-2">
                  Maximum files per workspace (
                  <code className="font-mono">Infinity</code> for no limit,
                  which also saves counting the files on a new handle&apos;s
                  first write)
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">maxDepth</td>
                <td className="py-2 pr-4 font-mono">number</td>
                <td className="py-2 pr-4 font-mono">50</td>
                <td className="py-2">Maximum directory nesting depth</td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">maxSymlinkDepth</td>
                <td className="py-2 pr-4 font-mono">number</td>
                <td className="py-2 pr-4 font-mono">16</td>
                <td className="py-2">
                  Maximum levels of symlink indirection before{" "}
                  <code className="font-mono">ELOOP</code>
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">maxCpNodes</td>
                <td className="py-2 pr-4 font-mono">number</td>
                <td className="py-2 pr-4 font-mono">10,000</td>
                <td className="py-2">
                  Maximum nodes a single recursive{" "}
                  <code className="font-mono">cp</code> may traverse
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">commandDirs</td>
                <td className="py-2 pr-4 font-mono">boolean</td>
                <td className="py-2 pr-4 font-mono">true</td>
                <td className="py-2">
                  <code className="font-mono">false</code>:{" "}
                  <code className="font-mono">/bin</code>,{" "}
                  <code className="font-mono">/usr/bin</code> and every path
                  under them do not exist, answered without a query. just-bash
                  then skips the 2 to 3 lookups it makes before every command
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">statCacheMs</td>
                <td className="py-2 pr-4 font-mono">number</td>
                <td className="py-2 pr-4 font-mono">0</td>
                <td className="py-2">
                  Milliseconds (at most 1000) that a directory listing answers{" "}
                  <code className="font-mono">exists</code>,{" "}
                  <code className="font-mono">stat</code> and{" "}
                  <code className="font-mono">lstat</code> of its children, and
                  those calls reuse their own answers, without a query; a
                  listing also answers a later readdir, and a walk fetches a
                  subtree of up to 2000 rows whole. At most 4000 entries per
                  handle, dropped on its next call once expired. A write through
                  any handle of the workspace in the process drops them at once;
                  a write from another process is seen once they expire. 0 turns
                  it off
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">statementTimeoutMs</td>
                <td className="py-2 pr-4 font-mono">number</td>
                <td className="py-2 pr-4 font-mono">5000</td>
                <td className="py-2">
                  PostgreSQL query timeout (SET LOCAL statement_timeout)
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">rootDir</td>
                <td className="py-2 pr-4 font-mono">string</td>
                <td className="py-2 pr-4 font-mono">&quot;/&quot;</td>
                <td className="py-2">
                  Root directory - operations are sandboxed within
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">permissions</td>
                <td className="py-2 pr-4 font-mono">FsPermissions</td>
                <td className="py-2 pr-4 font-mono">{`{ read: true, write: true }`}</td>
                <td className="py-2">
                  Enable or disable read/write operations
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">chunking</td>
                <td className="py-2 pr-4 font-mono">
                  boolean | ChunkingOptions
                </td>
                <td className="py-2 pr-4 font-mono">off</td>
                <td className="py-2">
                  Index text files as markdown-aware section chunks on write.
                  See{" "}
                  <a
                    href="/docs/search"
                    className="hover:text-foreground underline underline-offset-2 transition-colors"
                  >
                    Search
                  </a>
                  .
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">embed</td>
                <td className="py-2 pr-4 font-mono">
                  (texts: string[]) =&gt; Promise&lt;number[][]&gt;
                </td>
                <td className="py-2 pr-4 font-mono">-</td>
                <td className="py-2">
                  Batch embedder — serves the{" "}
                  <code className="font-mono">indexChunkEmbeddings()</code> pass
                  and query embedding
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4 font-mono">embeddingDimensions</td>
                <td className="py-2 pr-4 font-mono">number</td>
                <td className="py-2 pr-4 font-mono">-</td>
                <td className="py-2">
                  Expected vector dimensions (validated when embedding)
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Limits</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          Limits protect against runaway usage. When a limit is exceeded, the
          operation throws a descriptive error.
        </p>
        <CodeBlock
          code={`// Restrict to small files and fewer total files
const fs = new PgFileSystem({
  db: sql,
  workspaceId: "sandbox",
  maxFileSize: 1024 * 1024,       // 1 MB max per file
  maxReadSize: 512 * 1024,        // 512 KB max read
  maxFiles: 1000,                 // 1,000 files per workspace
  maxDepth: 20,                   // 20 levels deep
  maxSymlinkDepth: 8,             // 8 levels of symlink indirection
  maxCpNodes: 1000,               // 1,000 nodes per recursive cp
  statementTimeoutMs: 2000,       // 2s query timeout
})`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Sandbox</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          Use <code className="text-foreground/80 font-mono">rootDir</code> and{" "}
          <code className="text-foreground/80 font-mono">permissions</code> to
          sandbox operations. Paths outside{" "}
          <code className="text-foreground/80 font-mono">rootDir</code> throw{" "}
          <code className="text-foreground/80 font-mono">EACCES</code>. Disabled
          permissions throw{" "}
          <code className="text-foreground/80 font-mono">EACCES</code> on any
          matching operation.
        </p>
        <CodeBlock
          code={`// Read-only filesystem scoped to /data
const fs = new PgFileSystem({
  db: sql,
  workspaceId: "reader",
  rootDir: "/data",
  permissions: { read: true, write: false },
})

await fs.readFile("/data/config.json")     // OK
await fs.writeFile("/data/new.txt", "hi")  // throws EACCES
await fs.readFile("/etc/secrets")           // throws EACCES (outside rootDir)`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Vector Search</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          For semantic and hybrid search, provide the batch{" "}
          <code className="text-foreground/80 font-mono">embed</code> function —
          one vector per input text, same order. The write path never embeds;
          vectors are computed by an explicit{" "}
          <code className="text-foreground/80 font-mono">
            indexChunkEmbeddings()
          </code>{" "}
          pass and queries are embedded as single-item batches. See{" "}
          <a
            href="/docs/search"
            className="text-foreground/70 hover:text-foreground underline underline-offset-2 transition-colors"
          >
            Search
          </a>
          .
        </p>
        <CodeBlock
          code={`const fs = new PgFileSystem({
  db: sql,
  workspaceId: "workspace-1",
  chunking: true,
  embed: async (texts) => {
    const res = await openai.embeddings.create({
      model: "text-embedding-3-small",
      input: texts,
    })
    return res.data.map((d) => d.embedding)
  },
  embeddingDimensions: 1536,
})

await fs.indexChunkEmbeddings() // fill the vector cache for the current version`}
        />
      </section>
    </div>
  );
}

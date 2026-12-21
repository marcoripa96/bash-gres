import { CodeBlock } from "@/components/code-block";

export default function ErrorsPage() {
  return (
    <div className="space-y-10">
      <header>
        <h1 className="text-3xl font-semibold tracking-tighter md:text-4xl">
          Errors
        </h1>
        <p className="text-muted-foreground mt-3 leading-relaxed">
          BashGres uses two error classes:{" "}
          <code className="text-foreground/80 font-mono">FsError</code> for
          filesystem operations and{" "}
          <code className="text-foreground/80 font-mono">SqlError</code> for
          database-level errors.
        </p>
      </header>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">FsError</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          Thrown by all filesystem operations. The error message follows the
          format{" "}
          <code className="text-foreground/80 font-mono">
            CODE: operation, &apos;path&apos;
          </code>
          .
        </p>
        <CodeBlock
          code={`import { FsError } from "bash-gres"

try {
  await fs.readFile("/nonexistent")
} catch (e) {
  if (e instanceof FsError) {
    console.log(e.code)    // "ENOENT"
    console.log(e.op)      // "readFile"
    console.log(e.path)    // "/nonexistent"
    console.log(e.message) // "ENOENT: readFile, '/nonexistent'"
  }
}`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Error Codes</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-border/50 border-b text-left">
                <th className="text-foreground/80 py-2 pr-4 font-mono font-medium">
                  Code
                </th>
                <th className="text-foreground/80 py-2 font-medium">
                  Description
                </th>
              </tr>
            </thead>
            <tbody className="text-muted-foreground">
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">ENOENT</td>
                <td className="py-2">File or directory not found</td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">EISDIR</td>
                <td className="py-2">
                  Operation invalid on a directory (e.g. readFile on a dir)
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">ENOTDIR</td>
                <td className="py-2">Expected a directory but found a file</td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">EEXIST</td>
                <td className="py-2">File or directory already exists</td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">ENOTEMPTY</td>
                <td className="py-2">
                  Directory not empty (rm without recursive)
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">EACCES</td>
                <td className="py-2">
                  Access denied: outside rootDir or permissions disabled
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">EPERM</td>
                <td className="py-2">
                  Operation not permitted (e.g. hard link on a directory)
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">ELOOP</td>
                <td className="py-2">Too many symlink levels (max 40)</td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">EINVAL</td>
                <td className="py-2">
                  Invalid argument (e.g. copy into own subdirectory)
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">E2BIG</td>
                <td className="py-2">
                  File too large to read (exceeds maxReadSize)
                </td>
              </tr>
              <tr className="border-border/30 border-b">
                <td className="py-2 pr-4 font-mono">ECONFLICT</td>
                <td className="py-2">
                  writeFileWithBase: the file changed since the base and was not
                  resolved (FsWriteConflictError)
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4 font-mono">ENOBASE</td>
                <td className="py-2">
                  writeFileWithBase: the base named by hash is no longer stored
                  (FsBaseUnavailableError)
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          FsWriteConflictError & FsBaseUnavailableError
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          Thrown by{" "}
          <code className="text-foreground/80 font-mono">
            writeFileWithBase
          </code>
          . Both extend{" "}
          <code className="text-foreground/80 font-mono">FsError</code>, and
          both mean nothing was written.
        </p>
        <CodeBlock
          code={`import { FsWriteConflictError, FsBaseUnavailableError } from "bash-gres"

try {
  await fs.writeFileWithBase(path, edited, { base: { hash: baseHash } })
} catch (e) {
  if (e instanceof FsWriteConflictError) {
    e.code        // "ECONFLICT"
    e.reason      // "no-resolver" | "declined" | "not-a-file"
    e.currentHash // hex sha256 of the stored file (null when absent or not a file)
    e.currentType // "file" | "directory" | "symlink" | null
  }
  if (e instanceof FsBaseUnavailableError) {
    e.code     // "ENOBASE"
    e.baseHash // retry with { base: { content: baseText } }
  }
}`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">SqlError</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          Wraps PostgreSQL errors from the underlying driver. Includes the
          native error code for precise handling.
        </p>
        <CodeBlock
          code={`import { SqlError } from "bash-gres"

try {
  await fs.writeFile("/file.txt", "content")
} catch (e) {
  if (e instanceof SqlError) {
    console.log(e.code)       // PostgreSQL error code (e.g. "23505")
    console.log(e.detail)     // error detail
    console.log(e.constraint) // constraint name if applicable
    console.log(e.cause)      // original driver error
  }
}`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          Common Patterns
        </h2>
        <CodeBlock
          code={`import { FsError } from "bash-gres"

// Check if file exists before reading
try {
  const content = await fs.readFile("/config.json")
} catch (e) {
  if (e instanceof FsError && e.code === "ENOENT") {
    // file doesn't exist, use default config
  }
}

// Force remove (ignore if not found)
await fs.rm("/tmp/cache", { recursive: true, force: true })

// Guard against write in read-only mode
try {
  await fs.writeFile("/protected/data.txt", "new data")
} catch (e) {
  if (e instanceof FsError && e.code === "EACCES") {
    console.error("Write permission denied")
  }
}`}
        />
      </section>
    </div>
  );
}

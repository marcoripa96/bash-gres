import { CodeBlock } from "@/components/code-block";

export default function BashPage() {
  return (
    <div className="space-y-10">
      <header>
        <h1 className="text-3xl font-semibold tracking-tighter md:text-4xl">
          Bash
        </h1>
        <p className="text-muted-foreground mt-3 leading-relaxed">
          <code className="text-foreground/80 font-mono">PgFileSystem</code>{" "}
          implements the{" "}
          <a
            href="https://github.com/nichochar/just-bash"
            className="text-foreground/70 hover:text-foreground underline underline-offset-2 transition-colors"
            target="_blank"
            rel="noopener noreferrer"
          >
            just-bash
          </a>{" "}
          <code className="text-foreground/80 font-mono">IFileSystem</code>{" "}
          interface. Pass it directly to get a complete bash environment: 60+
          commands, pipes, redirects, variables, loops, all persisted in
          PostgreSQL.
        </p>
      </header>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Setup</h2>
        <CodeBlock lang="bash" code={`npm install just-bash`} />
        <CodeBlock
          code={`import { Bash } from "just-bash"
import { PgFileSystem } from "bash-gres/postgres"
import { trustedIo } from "bash-gres/just-bash"

const fs = new PgFileSystem({ db: sql, workspaceId: "workspace-1", runIo: trustedIo })
const bash = new Bash({ fs })`}
        />
        <p className="text-muted-foreground text-sm leading-relaxed">
          <code className="text-foreground/80 font-mono">runIo: trustedIo</code>{" "}
          is needed whenever the filesystem runs inside a{" "}
          <code className="text-foreground/80 font-mono">Bash</code>: while a
          script runs, just-bash&apos;s defense in depth blocks timers and{" "}
          <code className="text-foreground/80 font-mono">process.env</code>,
          which database drivers use.{" "}
          <code className="text-foreground/80 font-mono">trustedIo</code> runs
          each database call as trusted host code. Outside just-bash, leave it
          out.
        </p>
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">Basic Commands</h2>
        <CodeBlock
          code={`await bash.exec("mkdir -p /project/src")
await bash.exec('echo "hello world" > /project/src/index.ts')

const result = await bash.exec("cat /project/src/index.ts")
// { exitCode: 0, stdout: "hello world\\n", stderr: "" }`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">grep</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          <code className="text-foreground/80 font-mono">
            createGrepCommand
          </code>{" "}
          replaces the session&apos;s{" "}
          <code className="text-foreground/80 font-mono">grep</code> with one
          that runs in PostgreSQL, one statement per call, with GNU grep&apos;s
          output and exit status:{" "}
          <code className="text-foreground/80 font-mono">-r</code>, files and
          globs,{" "}
          <code className="text-foreground/80 font-mono">
            -c -l -L -o -v -n -b -h -H -m -q -s -w -x -i -A -B -C -e -E -F -G
          </code>
          , <code className="text-foreground/80 font-mono">--include</code>,{" "}
          <code className="text-foreground/80 font-mono">--exclude</code>,{" "}
          <code className="text-foreground/80 font-mono">--exclude-dir</code>.
          Anything else (stdin,{" "}
          <code className="text-foreground/80 font-mono">-P</code>,{" "}
          <code className="text-foreground/80 font-mono">-f</code>, paths
          outside a PgFileSystem) goes to just-bash&apos;s built-in grep. Pass
          the session&apos;s filesystem: commands see it through a wrapper that
          hides what it is.
        </p>
        <CodeBlock
          code={`import { createGrepCommand } from "bash-gres/just-bash"

const bash = new Bash({ fs, customCommands: [createGrepCommand({ fs })] })

await bash.exec("grep -rn -C1 'TODO' src docs")`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          Reading many files
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          <code className="text-foreground/80 font-mono">cat a b c</code>,{" "}
          <code className="text-foreground/80 font-mono">wc -l *.ts</code> and{" "}
          <code className="text-foreground/80 font-mono">xargs cat</code> read
          their files one at a time, a query each.{" "}
          <code className="text-foreground/80 font-mono">
            createReadCommands
          </code>{" "}
          wraps just-bash&apos;s{" "}
          <code className="text-foreground/80 font-mono">
            cat head tail wc sort diff cut nl md5sum sha256sum
          </code>
          : each first fetches all its files in one statement (
          <code className="text-foreground/80 font-mono">fs.prefetchFiles</code>
          , up to 1000 paths and 1 MiB, freed when the command ends), then runs
          the built-in, whose reads that answers. Output, options and errors are
          the built-in&apos;s. It needs{" "}
          <code className="text-foreground/80 font-mono">statCacheMs</code> on
          the handle.
        </p>
        <CodeBlock
          code={`import { createGrepCommand, createReadCommands } from "bash-gres/just-bash"

const fs = new PgFileSystem({ db, runIo: trustedIo, commandDirs: false, statCacheMs: 100 })
const bash = new Bash({
  fs,
  customCommands: [createGrepCommand({ fs }), ...createReadCommands({ fs })],
})

await bash.exec("find src -name '*.ts' | xargs cat | wc -l")`}
        />
      </section>

      <section className="space-y-4">
        <h2 className="text-xl font-semibold tracking-tight">
          semgrep: Semantic Grep
        </h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          The <code className="text-foreground/80 font-mono">semgrep</code>{" "}
          custom command puts{" "}
          <a
            href="/docs/search"
            className="text-foreground/70 hover:text-foreground underline underline-offset-2 transition-colors"
          >
            chunk search
          </a>{" "}
          inside the session. It dispatches on the handle: hybrid search when
          the filesystem has an{" "}
          <code className="text-foreground/80 font-mono">embed</code> option,
          BM25-only otherwise. Output is grep-style — one hit per line, exit 1
          when nothing matches — and the line ranges hydrate with the
          session&apos;s own tools.
        </p>
        <CodeBlock
          code={`import { createSemgrepCommand } from "bash-gres/just-bash"

const bash = new Bash({ fs, customCommands: [createSemgrepCommand({ fs })] })

await bash.exec('semgrep -k 3 "delivery options" /docs')
// /docs/shipping.md:12-34  [0.0323]  Shipping > Costs — Shipping is free over…

await bash.exec("sed -n 12,34p /docs/shipping.md") // hydrate the hit`}
        />
        <p className="text-muted-foreground text-sm leading-relaxed">
          Usage:{" "}
          <code className="text-foreground/80 font-mono">
            semgrep [-k N] &quot;query&quot; [path]
          </code>{" "}
          — <code className="text-foreground/80 font-mono">-k</code> caps the
          hits (default 5), the optional path scopes the search and resolves
          against the session&apos;s working directory.
        </p>
      </section>

      <p className="text-muted-foreground text-sm leading-relaxed">
        For the full list of commands, pipes, redirects, variables, and more,
        see the{" "}
        <a
          href="https://github.com/vercel-labs/just-bash"
          className="text-foreground/70 hover:text-foreground underline underline-offset-2 transition-colors"
          target="_blank"
          rel="noopener noreferrer"
        >
          just-bash documentation
        </a>
        .
      </p>
    </div>
  );
}

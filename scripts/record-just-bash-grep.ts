/**
 * Records tests/fixtures/just-bash-grep/unit.json: the cases of just-bash's
 * grep unit tests (packages/just-bash/src/commands/grep/*.test.ts at
 * JUST_BASH_SHA), each step run through real GNU grep.
 *
 *     bun scripts/record-just-bash-grep.ts
 *
 * The upstream tests are loaded with `vitest` and `Bash` replaced by
 * recorders: each `new Bash({ files, cwd })` is a session, each `exec` a
 * step. Their own expectations are not used: they hold just-bash's output,
 * and GNU's is the reference. Each session then runs in its own container
 * of GNU_IMAGE (GNU grep 3.11, bash 5.2, no network), its files at their
 * absolute paths, in just-bash's starting state with files given (cwd and
 * HOME `/`). Needs Docker.
 */
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const JUST_BASH_SHA = "90521ae048d957909000eae53d30220b3c876c01";
const GNU_IMAGE =
  "debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0";
const CONCURRENCY = 6;
const OUT = new URL(
  "../tests/fixtures/just-bash-grep/unit.json",
  import.meta.url
);

type FileContent = { text: string } | { base64: string };

interface Step {
  command: string;
  stdin?: string;
  cwd?: string;
  env?: Record<string, string>;
  gnu?: { stdout: string; stderr: string; exitCode: number };
}

interface Session {
  files: Record<string, FileContent>;
  cwd?: string;
  steps: Step[];
}

interface UnitCase {
  source: string;
  name: string;
  /** `it.skip` upstream. */
  upstreamSkip: boolean;
  sessions: Session[];
}

// -- Recorders --------------------------------------------------------------

const registered: {
  source: string;
  name: string;
  skip: boolean;
  fn: () => unknown;
}[] = [];
let source = "";
const names: string[] = [];
let sessions: Session[] = [];

function describe(name: string, fn: () => void): void {
  names.push(name);
  fn();
  names.pop();
}
function register(skip: boolean) {
  return (name: string, fn: () => unknown) => {
    registered.push({ source, name: [...names, name].join(" > "), skip, fn });
  };
}
const it = Object.assign(register(false), { skip: register(true) });

/** Any matcher, any chain: the recording ignores upstream's expectations. */
function expect(): unknown {
  const sink: unknown = new Proxy(() => sink, {
    get: () => sink,
    apply: () => sink,
  });
  return sink;
}

function content(v: unknown): FileContent {
  if (typeof v === "string") {
    return { text: v };
  }
  if (v instanceof Uint8Array) {
    return { base64: Buffer.from(v).toString("base64") };
  }
  throw new Error(`unsupported file content: ${String(v)}`);
}

class Bash {
  private readonly session: Session;
  constructor(opts: { files?: Record<string, unknown>; cwd?: string } = {}) {
    const extra = Object.keys(opts).filter((k) => k !== "files" && k !== "cwd");
    if (extra.length > 0) {
      throw new Error(`unsupported Bash options: ${extra.join(", ")}`);
    }
    const files: Record<string, FileContent> = {};
    for (const [path, v] of Object.entries(opts.files ?? {})) {
      files[path] = content(v);
    }
    this.session = { files, steps: [] };
    if (opts.cwd !== undefined) {
      this.session.cwd = opts.cwd;
    }
    sessions.push(this.session);
  }
  exec(
    command: string,
    opts: { stdin?: string; cwd?: string; env?: Record<string, string> } = {}
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const extra = Object.keys(opts).filter(
      (k) => k !== "stdin" && k !== "cwd" && k !== "env"
    );
    if (extra.length > 0) {
      throw new Error(`unsupported exec options: ${extra.join(", ")}`);
    }
    this.session.steps.push({ command, ...opts });
    return Promise.resolve({ stdout: "", stderr: "", exitCode: 0 });
  }
}

const shim = { describe, it, expect, Bash };
Reflect.set(globalThis, "__jbgrep", shim);

async function extract(dir: string): Promise<UnitCase[]> {
  const shimFile = join(dir, "shim.ts");
  writeFileSync(
    shimFile,
    'const s = Reflect.get(globalThis, "__jbgrep");\n' +
      "export const describe = s.describe, it = s.it, expect = s.expect, Bash = s.Bash;\n"
  );
  const treeResponse = await fetch(
    `https://api.github.com/repos/vercel-labs/just-bash/git/trees/${JUST_BASH_SHA}?recursive=1`
  );
  const body: unknown = await treeResponse.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("tree" in body) ||
    !Array.isArray(body.tree)
  ) {
    throw new Error(`GitHub tree of ${JUST_BASH_SHA}: unexpected response`);
  }
  const tree = {
    tree: body.tree.filter(
      (t: unknown): t is { path: string } =>
        typeof t === "object" &&
        t !== null &&
        "path" in t &&
        typeof t.path === "string"
    ),
  };
  const files = tree.tree
    .map((t) => t.path)
    .filter((p) =>
      /^packages\/just-bash\/src\/commands\/grep\/[^/]+\.test\.ts$/u.test(p)
    )
    .sort();
  for (const path of files) {
    const response = await fetch(
      `https://raw.githubusercontent.com/vercel-labs/just-bash/${JUST_BASH_SHA}/${path}`
    );
    const text = await response.text();
    const rewritten = text
      .replace(
        /import \{[^}]*\} from "vitest";/u,
        'import { describe, it, expect } from "./shim.ts";'
      )
      .replace(
        /import \{ Bash \} from "\.\.\/\.\.\/Bash\.js";/u,
        'import { Bash } from "./shim.ts";'
      );
    if (/from "(?!\.\/shim\.ts")/u.test(rewritten)) {
      throw new Error(`${path}: imports beyond vitest and Bash`);
    }
    const name = path.slice(path.lastIndexOf("/") + 1);
    writeFileSync(join(dir, name), rewritten);
    source = name;
    await import(join(dir, name));
  }
  const cases: UnitCase[] = [];
  for (const r of registered) {
    sessions = [];
    await r.fn();
    cases.push({
      source: r.source,
      name: r.name,
      upstreamSkip: r.skip,
      sessions,
    });
  }
  return cases;
}

// -- GNU runs ---------------------------------------------------------------

const q = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/** The session as one script: files in place, each step's output saved. */
function sessionScript(s: Session): string {
  const lines = ["set -u", "cd /"];
  for (const [path, c] of Object.entries(s.files)) {
    lines.push(`mkdir -p ${q(dirname(path))}`);
    const data =
      "text" in c ? Buffer.from(c.text).toString("base64") : c.base64;
    lines.push(`printf %s ${q(data)} | base64 -d > ${q(path)}`);
  }
  for (const [k, step] of s.steps.entries()) {
    const cwd = step.cwd ?? s.cwd ?? "/";
    const env = Object.entries(step.env ?? {})
      .map(([n, v]) => `${n}=${q(v)}`)
      .join(" ");
    const stdin =
      step.stdin === undefined
        ? "/dev/null"
        : `<(printf %s ${q(Buffer.from(step.stdin).toString("base64"))} | base64 -d)`;
    lines.push(
      `(cd ${q(cwd)} && env -i HOME=/ PATH=/usr/bin:/bin LC_ALL=C.UTF-8 ${env} ` +
        `bash -c ${q(step.command)}) < ${stdin} > /out/${k}.out 2> /out/${k}.err; ` +
        `echo $? > /out/${k}.code`
    );
  }
  lines.push(
    `chown -R ${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0} /out`
  );
  return `${lines.join("\n")}\n`;
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "inherit"] });
    p.on("error", reject);
    p.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))
    );
  });
}

async function recordGnu(dir: string, cases: UnitCase[]): Promise<void> {
  const jobs = cases.flatMap((c) => c.sessions);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const i = next++;
      const s = jobs[i]!;
      const sdir = join(dir, `s${i}`);
      mkdirSync(join(sdir, "out"), { recursive: true });
      writeFileSync(join(sdir, "run.sh"), sessionScript(s));
      await run("docker", [
        "run",
        "--rm",
        "--network",
        "none",
        "--memory",
        "256m",
        "-v",
        `${join(sdir, "run.sh")}:/run.sh:ro`,
        "-v",
        `${join(sdir, "out")}:/out`,
        GNU_IMAGE,
        "bash",
        "/run.sh",
      ]);
      for (const [k, step] of s.steps.entries()) {
        const read = (ext: string) =>
          readFileSync(join(sdir, "out", `${k}.${ext}`), "utf-8");
        step.gnu = {
          stdout: read("out"),
          stderr: read("err"),
          exitCode: Number(read("code").trim()),
        };
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

const dir = mkdtempSync(join(tmpdir(), "just-bash-grep-"));
try {
  const cases = await extract(dir);
  if (process.env["DRY"]) {
    for (const c of cases) {
      for (const s of c.sessions) {
        for (const step of s.steps) {
          console.log(
            JSON.stringify([
              c.source,
              s.cwd ?? null,
              step.command,
              step.cwd,
              step.stdin !== undefined,
            ])
          );
        }
      }
    }
    process.exit(0);
  }
  await recordGnu(dir, cases);
  writeFileSync(
    OUT,
    `${JSON.stringify(
      { justBash: JUST_BASH_SHA, gnuImage: GNU_IMAGE, cases },
      null,
      1
    )}\n`
  );
  console.log(
    `${cases.length} cases, ${cases.reduce((n, c) => n + c.sessions.length, 0)} sessions`
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}

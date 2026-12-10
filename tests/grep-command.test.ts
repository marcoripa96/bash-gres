/**
 * The `grep` command, differentially: every command line runs
 *   - through `createGrepCommand()` on a PgFileSystem (ours),
 *   - through GNU grep on the same tree written to a temp dir (reference),
 *   - through just-bash's built-in grep on the PgFileSystem (reported).
 * Ours must match GNU grep: same exit status, same lines (sorted: GNU
 * lists files in directory order, ours in path order), stderr empty or
 * not alike. Calls the command hands to the built-in (`PASSTHROUGH`)
 * must equal the built-in's output instead. Where the built-in differs
 * from GNU, the run prints it. The GNU comparison is skipped where `grep`
 * is not GNU grep.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { Bash, InMemoryFs, MountableFs } from "just-bash";
import type { CommandContext } from "just-bash";

import {
  createGrepCommand,
  runBuiltinGrep,
} from "../lib/adapters/just-bash/grep-command.js";
import { trustedIo } from "../lib/adapters/just-bash/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";
import type { SqlClient } from "./helpers.js";

const WS = "grep-command";

/** The tree, relative to the session's cwd `/repo`. */
const TREE: Record<string, string> = {
  "README.md": "# Project\n\nSee src/ for the code.\nTODO: write docs\n",
  "notes.txt": "todo list\n- TODO buy milk\n- done: nothing\n",
  "src/auth.ts": [
    "import { getUserById } from './users';",
    "",
    "export function authenticate(token: string) {",
    "  // TODO: check expiry",
    "  const user = getUserById(token);",
    "  return user?.isActive ?? false;",
    "}",
    "",
  ].join("\n"),
  "src/users.ts": [
    "export interface User { id: string; isActive: boolean }",
    "export function getUserById(id: string): User {",
    "  return { id, isActive: true };",
    "}",
  ].join("\n"), // no final newline
  "src/lib/math.ts":
    "export const add = (a: number, b: number) => a + b;\nexport const PI = 3.14159;\n",
  "src/lib/empty.ts": "",
  "docs/guide.md":
    "Use authenticate() first.\nCosts $5 (a.k.a. five) per call.\n\nauthenticate again\n",
  "docs/with space.md": "a file with a space in its name\nTODO rename\n",
  "docs/crlf.txt": "windows line\r\nsecond\r\n",
  "docs/unicode.md": "café olé\nnaïve TODO\n",
  "build/out.js": "function authenticate(){return!0}\n",
};

/**
 * Command lines the command hands to just-bash's built-in grep: stdin, or
 * an option it does not serve. Their output must be the built-in's, byte
 * for byte; every other command line must be served and match GNU grep.
 */
const PASSTHROUGH = new Set([
  "grep -rlZ TODO . | head -c 0; echo ok",
  "echo hello TODO | grep TODO",
  "grep -T TODO notes.txt",
]);

/** Command lines, as an agent types them, run with cwd /repo. */
const COMMANDS = [
  "grep -r TODO",
  "grep -r TODO .",
  "grep -rn TODO .",
  "grep -rn TODO src docs",
  "grep -rn TODO src/",
  "grep -rni todo .",
  "grep -rnw todo .",
  "grep -rnx '}' src",
  "grep -rl authenticate .",
  "grep -rL authenticate .",
  "grep -rc TODO .",
  "grep -rh TODO .",
  "grep -rH TODO src/auth.ts",
  "grep -r TODO src/auth.ts",
  "grep -rn -m1 TODO .",
  "grep -rn --max-count=1 export src",
  "grep -rnE 'get(User|Id)+' src",
  "grep -rnE '^export (function|const) [a-z]+' src",
  "grep -rn 'get\\(User\\)' src",
  "grep -rn 'a\\{2,\\}' .",
  "grep -rnF '$5 (a.k.a.' docs",
  "grep -rnF 'a.k' .",
  "grep -rn -e TODO -e authenticate docs",
  "grep -rn --regexp=PI src",
  "grep -rn 'isActive' --include='*.ts' .",
  "grep -rn TODO --exclude='*.md' .",
  "grep -rn authenticate --exclude-dir=build .",
  "grep -rq authenticate . && echo found",
  "grep -rq nosuchthing .; echo $?",
  "grep -rn nosuchthing .; echo $?",
  "grep -rn TODO missing-dir; echo $?",
  "grep -rns TODO missing-dir; echo $?",
  "grep -rn TODO missing-dir docs; echo $?",
  "grep -rn '^$' docs",
  "grep -rn second docs",
  "grep -rn 'caf' docs",
  "grep -rn 'na.ve' docs",
  "grep -rn '[[:upper:]]\\{4\\}' .",
  "grep -rn '\\<add\\>' src",
  "grep -rn 'a[' .; echo $?",
  "grep -rn TODO src | head -1",
  "grep -rn TODO . | wc -l",
  "grep -rlZ TODO . | head -c 0; echo ok",
  "grep -rv TODO src/lib",
  "grep -ro 'TODO[^ ]*' .",
  "grep -rn -A1 TODO src",
  "echo hello TODO | grep TODO",
  "grep TODO notes.txt",
  "grep -n TODO notes.txt README.md",
  "grep -T TODO notes.txt",
  "grep -c TODO notes.txt README.md missing.txt; echo $?",
  "grep -L TODO notes.txt README.md src/auth.ts; echo $?",
  "grep -rnv '^$' src/lib",
  "grep -rno 'TODO[^ ]*' docs",
  "grep -rn -B1 -A2 TODO src docs",
  "grep -n -C1 return src/auth.ts src/users.ts",
  "grep -rb export src/lib",
  "grep TODO src; echo $?",
  "grep -s TODO src notes.txt; echo $?",
  "grep -n TODO *.md *.txt",
  "grep -n TODO notes.txt notes.txt",
  "grep -rn TODO docs/*.md",
  "grep -rc TODO --include='*.md' .",
];

function hasGnuGrep(): boolean {
  const r = spawnSync("grep", ["--version"], {
    env: { PATH: "/usr/bin:/bin" },
  });
  return r.status === 0 && /GNU grep/u.test(r.stdout.toString());
}

interface Run {
  exitCode: number;
  lines: string[];
  stderr: boolean;
}

function normalize(stdout: string, stderr: string, exitCode: number): Run {
  const lines = stdout.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return { exitCode, lines: lines.sort(), stderr: stderr.length > 0 };
}

function runGnu(dir: string, command: string): Run {
  const r = spawnSync("bash", ["-c", command], {
    cwd: dir,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
  });
  return normalize(r.stdout.toString(), r.stderr.toString(), r.status ?? -1);
}

const [, factory] = TEST_ADAPTERS[0]!;
const gnu = hasGnuGrep();

describe("grep command", () => {
  let client: SqlClient;
  let teardown: () => Promise<void>;
  let fs: PgFileSystem;
  let dir: string;
  let ours: Bash;
  let builtin: Bash;
  const builtinDiffs: string[] = [];
  let fallbacks = 0;

  beforeAll(async () => {
    await ensureSetup();
    const test = factory();
    client = test.client;
    teardown = test.teardown;
    await resetWorkspace(client, WS);
    fs = new PgFileSystem({ runIo: trustedIo, db: client, workspaceId: WS });
    await fs.init();
    await fs.writeFiles(
      Object.entries(TREE).map(([path, content]) => ({
        path: `/repo/${path}`,
        content,
      }))
    );
    dir = mkdtempSync(join(tmpdir(), "bash-gres-grep-"));
    for (const [path, content] of Object.entries(TREE)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    const fallback = (args: string[], ctx: CommandContext) => {
      fallbacks++;
      return runBuiltinGrep(args, ctx);
    };
    ours = new Bash({
      fs,
      cwd: "/repo",
      customCommands: [createGrepCommand({ fs, fallback })],
    });
    builtin = new Bash({ fs, cwd: "/repo" });
  });

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    if (builtinDiffs.length > 0) {
      console.info(
        `just-bash's built-in grep differs from GNU grep on ${builtinDiffs.length} of ${COMMANDS.length} command lines:\n${builtinDiffs.join(
          "\n"
        )}`
      );
    }
    await teardown();
  });

  it.each(COMMANDS.map((c) => [c]))("%s", async (command) => {
    const before = fallbacks;
    const r = await ours.exec(command);
    const served = fallbacks === before;
    const b = await builtin.exec(command);

    if (PASSTHROUGH.has(command)) {
      expect(served).toBe(false);
      expect(r).toEqual(b);
    } else {
      expect(served).toBe(true);
    }
    if (!gnu) {
      return;
    }

    const reference = runGnu(dir, command);
    if (!PASSTHROUGH.has(command)) {
      expect(normalize(r.stdout, r.stderr, r.exitCode)).toEqual(reference);
    }
    {
      const bRun = normalize(b.stdout, b.stderr, b.exitCode);
      if (JSON.stringify(bRun) !== JSON.stringify(reference)) {
        builtinDiffs.push(
          `  ${command}\n    GNU:      ${JSON.stringify(reference)}\n    built-in: ${JSON.stringify(bRun)}`
        );
      }
    }
  });

  it("runs one grep call per command line, whatever the number of paths", async () => {
    const lines = vi.spyOn(fs, "grep");
    const counts = vi.spyOn(fs, "grepCount");
    const files = vi.spyOn(fs, "grepFiles");
    await ours.exec("grep -rn TODO .");
    expect(lines).toHaveBeenCalledTimes(1);
    await ours.exec("grep -rn -C1 TODO src docs notes.txt README.md");
    expect(lines).toHaveBeenCalledTimes(2);
    expect(lines.mock.calls[1]![1]?.path).toEqual([
      "/repo/src",
      "/repo/docs",
      "/repo/notes.txt",
      "/repo/README.md",
    ]);
    await ours.exec("grep -c TODO notes.txt README.md");
    expect(counts).toHaveBeenCalledTimes(1);
    await ours.exec("grep -rl TODO src docs");
    expect(files).toHaveBeenCalledTimes(1);
    lines.mockClear();
    counts.mockClear();
    files.mockClear();
    await ours.exec("echo TODO | grep TODO");
    await ours.exec("grep -Z -l TODO notes.txt");
    expect(lines).not.toHaveBeenCalled();
    expect(files).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  describe("on a MountableFs", () => {
    it("serves paths on a PgFileSystem mount and hands the rest to the built-in", async () => {
      const memory = new InMemoryFs({
        "/notes/todo.txt": "TODO from memory\n",
      });
      const mounted = new MountableFs({
        base: memory,
        mounts: [{ mountPoint: "/pg", filesystem: fs }],
      });
      const session = new Bash({
        fs: mounted,
        cwd: "/",
        customCommands: [createGrepCommand({ fs: mounted })],
      });
      const plain = new Bash({ fs: mounted, cwd: "/" });
      const spy = vi.spyOn(fs, "grep");
      const filesSpy = vi.spyOn(fs, "grepFiles");

      for (const command of [
        "grep -rn TODO /pg/repo/src",
        "grep -rn TODO pg/repo/docs",
        "grep -rl authenticate /pg",
      ]) {
        const before = spy.mock.calls.length + filesSpy.mock.calls.length;
        const r = await session.exec(command);
        expect(
          spy.mock.calls.length + filesSpy.mock.calls.length
        ).toBeGreaterThan(before);
        const p = await plain.exec(command);
        expect(normalize(r.stdout, r.stderr, r.exitCode).lines).toEqual(
          normalize(p.stdout, p.stderr, p.exitCode).lines
        );
        expect(r.stdout).toMatch(/^\/?pg\/repo\//mu);
      }
      expect(spy.mock.calls.map((c) => c[1]?.path)).toEqual([
        ["/repo/src"],
        ["/repo/docs"],
      ]);
      expect(filesSpy.mock.calls.map((c) => c[1]?.path)).toEqual([["/"]]);

      // Another mount, or a subtree that holds the PgFileSystem mount: the built-in.
      spy.mockClear();
      filesSpy.mockClear();
      const notes = await session.exec("grep -rn TODO /notes");
      expect(notes.stdout).toBe("/notes/todo.txt:1:TODO from memory\n");
      const all = await session.exec("grep -rl TODO /");
      expect(all.stdout).toContain("/notes/todo.txt");
      expect(all.stdout).toContain("/pg/repo/notes.txt");
      expect(spy).not.toHaveBeenCalled();
      expect(filesSpy).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    });
  });
});

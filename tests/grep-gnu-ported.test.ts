/**
 * GNU grep 3.11's own shell-script tests for the options the `grep`
 * command serves (`-v -c -l -L -o -b -n -m -A -B -C -NUM -H -h -q -s -w
 * -x`, named files, `-r` with include/exclude), ported as differential
 * cases: each runs through `createGrepCommand()` on a PgFileSystem and
 * through GNU grep on the same files in a temp dir, and must print the
 * same stdout byte for byte (sorted, for recursive greps: GNU lists in
 * directory order) with the same exit status. Every case must be served
 * by the command, not handed to just-bash's built-in grep.
 *
 * GNU's scripts read stdin (`printf ... | grep`), which the command does
 * not serve: the ports write the input to a file `in` and name it. Cases
 * of options the command hands to the built-in (`--color=always`, `-f`,
 * `-T`, `-`) are left out. See tests/fixtures/gnu-grep/NOTICE.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { Bash } from "just-bash";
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

const WS = "grep-gnu-ported";

interface Case {
  /** Test name: the GNU script, then the command. */
  name: string;
  files: Record<string, string>;
  /** Working directory, relative to the case's root. */
  cwd?: string;
  command: string;
  /** Compare sorted lines: a recursive grep's file order differs. */
  sorted?: boolean;
  /** GNU's locale; default C.UTF-8. */
  lc?: string;
}

const cases: Case[] = [];
const add = (
  script: string,
  files: Record<string, string>,
  command: string,
  extra: Partial<Case> = {}
) => cases.push({ name: `${script}: ${command}`, files, command, ...extra });
const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

// -- yesno: every combination of -v -o -m -C -NUM and group separators,
// on lines of 10 bytes each, with -F -n -b.
{
  const yn = [
    "A01 no ",
    "B02 no ",
    "C03 yes",
    "D04 yes",
    "E05 yes",
    "F06 no ",
    "G07 no ",
    "H08 yes",
    "I09 yes",
    "J10 no ",
    "K11 no ",
    "L12 no ",
    "M13 yes",
    "N14 yes",
  ]
    .map((l) => `[${l}]\n`)
    .join("");
  const opts = [
    "",
    "-o",
    "-C,1",
    "-C,1,-o",
    "-C,1,-o,--group=XYZ",
    "-C,1,-o,--no-gr",
    "-C,4,-1",
    "-C,1,--group=XYZ",
    "-C,1,--no-gr",
    "-m,4",
    "-m,4,-o",
    "-m,4,-C,1",
    "-m,4,-C,1,-o",
    "-m,5",
    "-m,5,-o",
    "-m,5,-C,1,-o",
    "-m,6",
    "-m,6,-o",
    "-m,6,-C,1",
    "-m,6,-C,1,-o",
    "-v",
    "-v,-o",
    "-v,-C,1",
    "-v,-C,1,-o",
    "-v,-C,1,--group=XYZ",
    "-v,-C,1,--no-gr",
    "-4,-1",
    "-4,-v,-1",
    "-m,1,-v",
    "-m,1,-v,-o",
    "-m,1,-v,-C,1",
    "-m,1,-v,-C,1,-o",
    "-m,2,-v",
    "-m,2,-v,-o",
    "-m,3,-v",
    "-m,3,-v,-o",
    "-m,3,-v,-C,1",
    "-m,3,-v,-C,1,-o",
    // Commented out in the script as known failures of grep 2.5.4.
    "-m,5,-C,1",
    "-m,2,-v,-C,1",
    "-m,2,-v,-C,1,-o",
  ];
  for (const o of opts) {
    add(
      "yesno",
      { "yesno.txt": yn },
      `grep -F -n -b ${o.replaceAll(",", " ")} yes yesno.txt`.replaceAll(
        /  +/gu,
        " "
      )
    );
  }
  // The same options with -c, -l, -L, -q, which the script's
  // specification sets aside.
  for (const o of [
    "-c",
    "-c -v",
    "-c -m 3",
    "-c -v -m 2",
    "-l",
    "-L",
    "-l -v",
    "-L -v",
    "-q",
    "-q -v",
  ]) {
    add("yesno", { "yesno.txt": yn }, `grep -F ${o} yes yesno.txt; echo "?$?"`);
  }
}

// -- foad1: -o -i -w -H -h -b -n -m -A with -F, -E and -G.
{
  const lines = readFileSync(
    new URL("fixtures/gnu-grep/foad1.jsonl", import.meta.url),
    "utf-8"
  )
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { input: string; args: string[]; lc: string });
  for (const c of lines) {
    if (c.args.some((a) => a.startsWith("--color"))) {
      continue;
    }
    add(
      "foad1",
      { in: c.input.replaceAll("/", "\n") },
      // The script runs its UTF-8 cases under cs_CZ.UTF-8; any UTF-8 locale does.
      `grep ${c.args.map(sq).join(" ")} in`,
      c.lc ? { lc: "en_US.UTF-8" } : {}
    );
  }
}

// -- context-0, max-count-vs-context
{
  const input = `${[
    "needle",
    "1st line of context",
    "2nd line of context",
    "3rd line of context",
    "another needle",
    "5th line of context relative to first match",
    "6th line...",
  ].join("\n")}\n`;
  add("context-0", { in: input }, "grep -C 0 needle in");
  add("max-count-vs-context", { in: input }, "grep -m1 -A5 needle in");
}

// -- two-files: no match in two files without a final newline.
add("two-files", { "1": "a", "2": "ab" }, "grep x 1 2");

// -- empty: the empty pattern matches every line, -w / -x included.
for (const input of ["\n", "abcd\n"]) {
  for (const o of [
    "-E",
    "-F",
    "-E -w",
    "-E -x",
    "-E -w -x",
    "-F -w",
    "-F -x",
    "-F -w -x",
  ]) {
    add("empty", { in: input }, `grep ${o} -e '' in`);
  }
}

// -- empty-line: a pattern holding a newline is several patterns.
{
  const nl = "\n";
  const prefixes: Record<string, string> = {
    "": "\\(\\)\\1",
    "-E": "()\\1",
    "-F": `foo${nl}`,
  };
  for (const opt of ["", "-E", "-F"]) {
    for (const pattern of ["", nl, `---${nl}`, `${nl}foo`]) {
      for (const pat of [pattern, prefixes[opt]! + pattern]) {
        add(
          "empty-line",
          { in: "abc\n" },
          `grep ${opt} -e ${sq(pat)} in`.replaceAll(/  +/gu, " ")
        );
      }
    }
  }
}

// -- status
add("status", { in: "abcd\n" }, "grep -E -e 'abc' in");
add("status", { in: "abcd\n" }, "grep -E -e 'zbc' in");
add("status", {}, "grep -E -e 'abc' MMMMMMMM.MMM");
add("status", {}, "grep -E -s -e 'abc' MMMMMMMM.MMM");
add("status", { in: "abcd\n" }, "grep -E -q -s 'abc' MMMMMMMM.MMM in");
add("status", { in: "abcd\n" }, "grep -E -q 'abc' MMMMMMMM.MMM in");
add("status", { in: "abcd\n" }, "grep -E -s 'abc' in MMMMMMMM.MMM");
// Not in GNU's script: -q stops at the first match, so a missing file
// after it is never opened and reports nothing.
add("status", { in: "abcd\n" }, "grep -E -q 'abc' in MMMMMMMM.MMM");
add("status", { in: "abcd\n" }, "grep -L -q 'abc' in MMMMMMMM.MMM");

// -- options
add("options", { in: "abababccccccd\n" }, "grep -E -e 'c{3}' in");
add("options", { in: "abababccccccd\n" }, "grep -G -e 'c\\{3\\}' in");
add("options", { in: "abababccccccd\n" }, "grep -F -e 'c\\{3\\}' in");
add("options", { in: "abchelloabc\n" }, "grep -e '^hello' -e 'hello$' in");

// -- include-exclude
{
  const x = { "x/a": "aaa\n", "x/b": "bbb\n", "x/dir/d": "ddd\n" };
  for (const command of [
    "grep -r --exclude='a*' . x",
    "grep -r --exclude='Rumpelstiltskin' --include='a*' --exclude='a*' . x",
    "grep -r --exclude='[ab]' . x",
    "grep -r --exclude='*d' . x",
    "grep -r --exclude-dir=dir . x",
    "grep -r --exclude-dir=dir/ . x",
    "grep -r --include=a . x",
    "grep -r --include='a*' . x",
    "grep -rl --exclude-dir=x . x",
    "grep -rl --exclude-dir='x*' . x",
    "grep -rl --exclude-dir=x . ./x",
    "grep -rl --exclude-dir='x*' . ./x",
    "grep -rl --exclude-dir=./x . ./x",
    "grep -rl --exclude-dir='./x*' . ./x",
  ]) {
    add("include-exclude", x, command, { sorted: true });
  }
  add("include-exclude", x, "grep -r --exclude-dir=. '^aaa$'", { cwd: "x" });
}

// -- word-multi-file
{
  const a = {
    "a/1": "aa bb cc\n",
    "a/2": "bb dd ff\n",
    "a/3": "ff gg hh\n",
    "a/4": "bb xx zz\n",
  };
  add("word-multi-file", a, "grep -rw bb a", { sorted: true });
  add("word-multi-file", a, "grep -w bb [1-4]", { cwd: "a" });
}

// -- r-dot
{
  const d = { "dir/a": "aaa\n", "dir/b": "bbb\n" };
  add("r-dot", d, "grep -r aaa", { cwd: "dir" });
  add("r-dot", d, "grep -r aaa < a", { cwd: "dir" });
  add("r-dot", d, "grep -r aaa *", { cwd: "dir" });
  // Not in GNU's script: fts cuts an argument's trailing slashes to one.
  add("r-dot", d, "grep -r aaa dir//");
  add("r-dot", d, "grep -r aaa dir///");
  add("r-dot", d, "grep -r aaa ./dir/");
}

// -- match-lines
for (const lc of ["C", "en_US.UTF-8"]) {
  for (const o of ["-x", "-E -x", "-F -x"]) {
    for (const only of ["", "-o "]) {
      add("match-lines", { in: "a\n" }, `grep ${only}${o} a in`, { lc });
    }
  }
}

// -- backref-word
add("backref-word", { exp1: "foo foo bar\n" }, "grep -w '\\(foo\\) \\1' exp1", {
  lc: "en_US.UTF-8",
});
add(
  "backref-word",
  { exp1: "foo foo bar\n" },
  "grep -wx '\\(foo\\) \\1' exp1",
  { lc: "en_US.UTF-8" }
);

// -- multiple-begin-or-end-line
add("multiple-begin-or-end-line", { in: "aa\n" }, "grep 'a\\(b$\\|c$\\)' in");
add("multiple-begin-or-end-line", { in: "aa\n" }, "grep '\\(^b\\|^c\\)a' in");

// -- max-count-overread: -m1 stops at the first line.
add("max-count-overread", { in: "x\n".repeat(5000) }, "grep -m1 x in");

function hasGnuGrep(): boolean {
  const r = spawnSync("grep", ["--version"], {
    env: { PATH: "/usr/bin:/bin" },
  });
  return r.status === 0 && /GNU grep/u.test(r.stdout.toString());
}

interface Run {
  stdout: string;
  exitCode: number;
  stderr: boolean;
}

function shape(
  stdout: string,
  stderr: string,
  exitCode: number,
  sorted: boolean
): Run {
  let out = stdout;
  if (sorted) {
    const lines = stdout.split("\n");
    if (lines.at(-1) === "") {
      lines.pop();
    }
    out = lines.sort().join("\n");
  }
  return { stdout: out, exitCode, stderr: stderr.length > 0 };
}

const [, factory] = TEST_ADAPTERS[0]!;

describe.skipIf(!hasGnuGrep())("GNU grep's tests, ported", () => {
  let client: SqlClient;
  let teardown: () => Promise<void>;
  let fs: PgFileSystem;
  let dir: string;
  let bash: Bash;
  let fallbacks = 0;

  beforeAll(async () => {
    await ensureSetup();
    const test = factory();
    ({ client, teardown } = test);
    await resetWorkspace(client, WS);
    fs = new PgFileSystem({ runIo: trustedIo, db: client, workspaceId: WS });
    await fs.init();
    dir = mkdtempSync(join(tmpdir(), "bash-gres-grep-gnu-"));
    const writes: { path: string; content: string }[] = [];
    for (const [i, c] of cases.entries()) {
      // An empty dir for the cases with no files.
      writes.push({ path: `/t${i}/.keep`, content: "" });
      mkdirSync(join(dir, `t${i}`), { recursive: true });
      writeFileSync(join(dir, `t${i}`, ".keep"), "");
      for (const [path, content] of Object.entries(c.files)) {
        writes.push({ path: `/t${i}/${path}`, content });
        mkdirSync(dirname(join(dir, `t${i}`, path)), { recursive: true });
        writeFileSync(join(dir, `t${i}`, path), content);
      }
    }
    await fs.writeFiles(writes);
    const fallback = (args: string[], ctx: CommandContext) => {
      fallbacks++;
      return runBuiltinGrep(args, ctx);
    };
    bash = new Bash({
      fs,
      cwd: "/",
      customCommands: [createGrepCommand({ fs, fallback })],
    });
  });

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await teardown();
  });

  it.each(cases.map((c, i) => [c.name, i] as const))("%s", async (_name, i) => {
    const c = cases[i]!;
    const cwd = `t${i}${c.cwd ? `/${c.cwd}` : ""}`;
    const before = fallbacks;
    const r = await bash.exec(c.command, { cwd: `/${cwd}` });
    expect(fallbacks, "handed to the built-in grep").toBe(before);
    if (process.env["GREP_DEBUG"]) {
      console.log(JSON.stringify(r));
    }
    const g = spawnSync("bash", ["-c", c.command], {
      cwd: join(dir, cwd),
      env: { PATH: "/usr/bin:/bin", LC_ALL: c.lc ?? "C.UTF-8" },
    });
    expect(shape(r.stdout, r.stderr, r.exitCode, c.sorted ?? false)).toEqual(
      shape(
        g.stdout.toString(),
        g.stderr.toString(),
        g.status ?? -1,
        c.sorted ?? false
      )
    );
  });
});

/**
 * The cases of just-bash's grep unit tests, run through `createGrepCommand()`
 * on a PgFileSystem and held to real GNU grep 3.11's output, recorded by
 * scripts/record-just-bash-grep.ts in tests/fixtures/just-bash-grep/unit.json
 * (upstream's own expectations hold just-bash's output; GNU's is the
 * reference). Each upstream `new Bash` is a session, each `exec` a step:
 * stdout and exit status must match byte for byte, and stderr be empty
 * exactly when GNU's is. Steps the command hands to the built-in grep are
 * held to the same output: a session prints one grep, whichever runs.
 *
 * A recursive grep's lines are compared sorted (GNU lists files in
 * directory order). `KNOWN` lists the cases that differ from GNU, with the
 * reason; they run as `it.failing`, so a fix shows up as a failure here.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";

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

type FileContent = { text: string } | { base64: string };

interface Step {
  command: string;
  stdin?: string;
  cwd?: string;
  env?: Record<string, string>;
  gnu: { stdout: string; stderr: string; exitCode: number };
}

interface UnitCase {
  source: string;
  name: string;
  upstreamSkip: boolean;
  sessions: {
    files: Record<string, FileContent>;
    cwd?: string;
    steps: Step[];
  }[];
}

const { cases } = JSON.parse(
  readFileSync(
    new URL("fixtures/just-bash-grep/unit.json", import.meta.url),
    "utf-8"
  )
) as { cases: UnitCase[] };

const BUILTIN_P =
  "handed to just-bash's built-in grep, whose -P has no lookaround, possessive quantifiers or \\K with them (upstream skips it too)";
const BINARY =
  "bytes written as a Uint8Array are a binary blob, which grep skips (GNU reads valid UTF-8 without NUL as text, and reports a match in a binary file)";

/** `source > name` of the cases that differ from GNU grep, and why. */
const KNOWN: Record<string, string> = {
  "grep.binary.test.ts > grep with binary files > should find pattern in binary file":
    BINARY,
  "grep.binary.test.ts > grep with binary files > should handle binary content with matches":
    BINARY,
  "grep.perl.test.ts > grep Perl regex (-P) > \\K reset match start > edge cases > should return empty string when \\K is at end of pattern":
    "handed to just-bash's built-in grep, which prints an empty -o match as an empty line (GNU prints none)",
  "grep.perl.test.ts > grep Perl regex (-P) > \\K reset match start > edge cases > should work with \\K and lookahead":
    BUILTIN_P,
  "grep.perl.test.ts > grep Perl regex (-P) > \\K reset match start > edge cases > should work with \\K and lookbehind":
    BUILTIN_P,
  "grep.perl.test.ts > grep Perl regex (-P) > other Perl regex features > should support possessive quantifiers":
    BUILTIN_P,
  "grep.perl.test.ts > grep Perl regex (-P) > other Perl regex features > should support positive lookahead":
    BUILTIN_P,
  "grep.perl.test.ts > grep Perl regex (-P) > other Perl regex features > should support negative lookahead":
    BUILTIN_P,
  "grep.perl.test.ts > grep Perl regex (-P) > other Perl regex features > should support positive lookbehind":
    BUILTIN_P,
  "grep.perl.test.ts > grep Perl regex (-P) > other Perl regex features > should support negative lookbehind":
    BUILTIN_P,
  "grep.perl.test.ts > grep Perl regex (-P) > complex feature combinations > should handle real-world log parsing pattern":
    BUILTIN_P,
};

/** A recursive grep lists files in path order, GNU in directory order. */
const RECURSIVE =
  /\bgrep\b[^|]*\s-(?:-recursive\b|-dereference-recursive\b|[a-zA-Z]*[rR])/u;

function lines(stdout: string, sorted: boolean): string {
  return sorted ? stdout.split("\n").sort().join("\n") : stdout;
}

const [, factory] = TEST_ADAPTERS[0]!;

describe("just-bash's grep unit cases, against GNU grep", () => {
  let client: SqlClient;
  let teardown: () => Promise<void>;
  let fallbacks = 0;
  const fallback = (args: string[], ctx: CommandContext) => {
    fallbacks++;
    return runBuiltinGrep(args, ctx);
  };

  beforeAll(async () => {
    await ensureSetup();
    ({ client, teardown } = factory());
  });

  afterAll(async () => {
    await teardown();
  });

  for (const [i, c] of cases.entries()) {
    const key = `${c.source} > ${c.name}`;
    const run = key in KNOWN ? it.failing : it;
    run(key, async () => {
      const ws = `grep-just-bash-unit-${i}`;
      const got: unknown[] = [];
      const want: unknown[] = [];
      for (const s of c.sessions) {
        await resetWorkspace(client, ws);
        const fs = new PgFileSystem({
          runIo: trustedIo,
          db: client,
          workspaceId: ws,
        });
        await fs.init();
        await fs.writeFiles(
          Object.entries(s.files).map(([path, v]) => ({
            path,
            content:
              "text" in v
                ? v.text
                : new Uint8Array(Buffer.from(v.base64, "base64")),
          }))
        );
        const bash = new Bash({
          fs,
          cwd: s.cwd ?? "/",
          env: { HOME: "/" },
          customCommands: [createGrepCommand({ fs, fallback })],
        });
        for (const step of s.steps) {
          const before = fallbacks;
          const r = await bash.exec(step.command, {
            ...(step.stdin === undefined ? {} : { stdin: step.stdin }),
            ...(step.cwd === undefined ? {} : { cwd: step.cwd }),
            ...(step.env === undefined ? {} : { env: step.env }),
          });
          const served = fallbacks === before ? "served" : "built-in";
          const sorted = RECURSIVE.test(step.command);
          got.push({
            command: step.command,
            stdout: lines(r.stdout, sorted),
            exitCode: r.exitCode,
            stderr: r.stderr.length > 0,
            served,
          });
          want.push({
            command: step.command,
            stdout: lines(step.gnu.stdout, sorted),
            exitCode: step.gnu.exitCode,
            stderr: step.gnu.stderr.length > 0,
            served,
          });
        }
      }
      expect(got).toEqual(want);
    });
  }
});

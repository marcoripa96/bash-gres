/**
 * just-bash's own grep comparison fixtures, replayed through
 * `createGrepCommand()` on a PgFileSystem. Each fixture is a command, its
 * files, and the stdout, stderr and exit status real bash and GNU grep
 * printed (recorded upstream). The command replaces just-bash's built-in
 * grep and hands it what it does not serve, so a session must print what
 * the built-in is held to, whichever of the two runs the call.
 *
 * Compared as upstream does (stdout and exit status byte for byte), plus
 * whether stderr is empty: messages name the recording's temp dir. Each
 * case also pins whether the command served it or handed it to the
 * built-in (`FALLBACK`), so a change in what is served shows up here.
 * Source and license: tests/fixtures/just-bash-grep/NOTICE.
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

const WS = "grep-just-bash-fixtures";

const SUITES = [
  "grep",
  "grep-files-without-match",
  "grep-patterns-from-file",
  "grep-stdin-operand",
] as const;

interface Fixture {
  command: string;
  files: Record<string, string>;
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface Case extends Fixture {
  suite: string;
  id: string;
}

function isFixture(v: unknown): v is Fixture {
  if (typeof v !== "object" || v === null) {
    return false;
  }
  const f = v as Record<string, unknown>;
  return (
    typeof f["command"] === "string" &&
    typeof f["files"] === "object" &&
    typeof f["stdout"] === "string" &&
    typeof f["stderr"] === "string" &&
    typeof f["exitCode"] === "number"
  );
}

function loadSuite(suite: string): Case[] {
  const raw: unknown = JSON.parse(
    readFileSync(
      new URL(`fixtures/just-bash-grep/${suite}.json`, import.meta.url),
      "utf-8"
    )
  );
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`${suite}: not an object`);
  }
  return Object.entries(raw)
    .map(([id, v]) => {
      if (!isFixture(v)) {
        throw new Error(`${suite}/${id}: not a fixture`);
      }
      return { ...v, suite, id };
    })
    .sort((a, b) => a.command.localeCompare(b.command));
}

const cases = SUITES.flatMap(loadSuite);

/**
 * Fixtures the command hands to just-bash's built-in grep: stdin (a pipe
 * with no file, or `-`) and `-f`. Keyed `suite/id`.
 */
const FALLBACK = new Set<string>(
  cases
    .filter(
      (c) =>
        c.suite === "grep-stdin-operand" ||
        c.suite === "grep-patterns-from-file" ||
        /\|\s*grep\b/u.test(c.command)
    )
    .map((c) => `${c.suite}/${c.id}`)
);

const [, factory] = TEST_ADAPTERS[0]!;

describe("just-bash's grep comparison fixtures", () => {
  let client: SqlClient;
  let teardown: () => Promise<void>;
  let bash: Bash;
  let fallbacks = 0;

  beforeAll(async () => {
    await ensureSetup();
    const test = factory();
    ({ client, teardown } = test);
    await resetWorkspace(client, WS);
    const fs = new PgFileSystem({
      runIo: trustedIo,
      db: client,
      workspaceId: WS,
    });
    await fs.init();
    await fs.writeFiles(
      cases.flatMap((c, i) => [
        { path: `/c${i}/.keep`, content: "" },
        ...Object.entries(c.files).map(([path, content]) => ({
          path: `/c${i}/${path}`,
          content,
        })),
      ])
    );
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
    await teardown();
  });

  it.each(cases.map((c, i) => [`${c.suite}: ${c.command}`, i] as const))(
    "%s",
    async (_name, i) => {
      const c = cases[i]!;
      const before = fallbacks;
      const r = await bash.exec(c.command, { cwd: `/c${i}` });
      expect({
        stdout: r.stdout,
        exitCode: r.exitCode,
        stderr: r.stderr.length > 0,
        served: fallbacks === before,
      }).toEqual({
        stdout: c.stdout,
        exitCode: c.exitCode,
        stderr: c.stderr.length > 0,
        served: !FALLBACK.has(`${c.suite}/${c.id}`),
      });
    }
  );
});

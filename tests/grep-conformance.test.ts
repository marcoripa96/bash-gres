/**
 * GNU grep's regex conformance cases (Spencer's tests, BRE and ERE),
 * run through `fs.grep()`: each case's input is one file, and the grep
 * exit status is derived from the result (0 = a line matched, 1 = none,
 * 2 = the pattern was refused). See tests/fixtures/gnu-grep/NOTICE.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { GrepPatternError } from "../lib/core/grep-pattern.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";
import type { SqlClient } from "./helpers.js";

const WS = "grep-conformance";

interface Case {
  suite: string;
  index: number;
  status: 0 | 1 | 2;
  pattern: string;
  input: string;
}

const SUITES: { name: string; syntax: "basic" | "extended" }[] = [
  { name: "spencer1", syntax: "extended" },
  { name: "bre", syntax: "basic" },
  { name: "ere", syntax: "extended" },
];

function loadCases(name: string): Case[] {
  const text = readFileSync(
    new URL(`./fixtures/gnu-grep/${name}.tests`, import.meta.url),
    "utf-8"
  );
  const cases: Case[] = [];
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const fields = line.split("@");
    // A fourth field marks a case GNU grep itself does not conform to.
    if (fields.length !== 3) {
      continue;
    }
    const [status, pattern, input] = fields as [string, string, string];
    cases.push({
      suite: name,
      index: cases.length,
      status: Number(status) as 0 | 1 | 2,
      pattern,
      input,
    });
  }
  return cases;
}

const [, factory] = TEST_ADAPTERS[0]!;

describe("grep conformance (GNU grep's Spencer, BRE and ERE cases)", () => {
  let client: SqlClient;
  let teardown: () => Promise<void>;
  let fs: PgFileSystem;

  beforeAll(async () => {
    await ensureSetup();
    const test = factory();
    client = test.client;
    teardown = test.teardown;
    await resetWorkspace(client, WS);
    fs = new PgFileSystem({ db: client, workspaceId: WS });
    await fs.init();
    await fs.writeFiles(
      SUITES.flatMap((s) =>
        loadCases(s.name).map((c) => ({
          path: `/${c.suite}/${c.index}.txt`,
          content: `${c.input}\n`,
        }))
      )
    );
  });

  afterAll(async () => {
    await teardown();
  });

  for (const suite of SUITES) {
    describe(suite.name, () => {
      it.each(
        loadCases(suite.name).map(
          (c) => [c.index, c.pattern, c.input, c] as const
        )
      )("#%i %s on %s", async (_i, _p, _in, c) => {
        let status: 0 | 1 | 2;
        try {
          const hits = await fs.grep(c.pattern, {
            path: `/${c.suite}/${c.index}.txt`,
            syntax: suite.syntax,
          });
          status = hits.length > 0 ? 0 : 1;
        } catch (error) {
          if (!(error instanceof GrepPatternError)) {
            throw error;
          }
          status = 2;
        }
        expect(status).toBe(c.status);
      });
    });
  }
});

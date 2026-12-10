import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { GrepPatternError } from "../lib/core/grep-pattern.js";
import { GREP_PROBE_LIMIT, GREP_TRGM_INDEX } from "../lib/core/grep.js";
import { setup } from "../lib/core/setup.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";
import type { SqlClient } from "./helpers.js";

const WS = "grep-workspace";

const AUTH = [
  "import { getUserById } from './users';",
  "",
  "export function authenticate(token: string) {",
  "  const user = getUserById(token);",
  "  return user?.isActive ?? false;",
  "}",
  "",
].join("\n");

const README = [
  "# Auth service",
  "",
  "Call authenticate() with a token.",
  "Costs $5 (a.k.a. five dollars) per 1000 calls.",
  "AUTH is case-insensitive here.",
].join("\n");

/**
 * Each case runs twice: with no trigram index (grep reads the files in
 * scope) and with it (grep starts from the matching blobs, unless more
 * than GREP_PROBE_LIMIT match). Results must not depend on the branch.
 */
const MODES = ["scan", "index"] as const;

describe.each(TEST_ADAPTERS)("grep [%s]", (_name, factory) => {
  describe.each(MODES)("%s", (mode) => {
    let client: SqlClient;
    let teardown: () => Promise<void>;
    let fs: PgFileSystem;

    beforeAll(async () => {
      await ensureSetup();
      const test = factory();
      client = test.client;
      teardown = test.teardown;
      if (mode === "index") {
        await setup(client, {
          enableRLS: false,
          enableFullTextSearch: false,
          enableTrigramSearch: true,
        });
      } else {
        await client.query(`DROP INDEX IF EXISTS ${GREP_TRGM_INDEX}`);
      }
    });

    afterAll(async () => {
      await client.query(`DROP INDEX IF EXISTS ${GREP_TRGM_INDEX}`);
      await teardown();
    });

    beforeEach(async () => {
      await resetWorkspace(client, WS);
      fs = new PgFileSystem({ db: client, workspaceId: WS });
      await fs.init();
      await fs.writeFile("/src/auth.ts", AUTH);
      await fs.writeFile("/docs/README.md", README);
      if (mode === "index") {
        await fs.writeFiles(
          Array.from({ length: 50 }, (_, i) => ({
            path: `/filler/f${i}.txt`,
            content: `filler line ${i}\nnothing to see\n`,
          }))
        );
      }
    });

    it("finds substrings inside words, with line numbers, in path order", async () => {
      const hits = await fs.grep("UserBy");
      expect(hits).toEqual([
        {
          path: "/src/auth.ts",
          line: 1,
          text: "import { getUserById } from './users';",
          context: false,
        },
        {
          path: "/src/auth.ts",
          line: 4,
          text: "  const user = getUserById(token);",
          context: false,
        },
      ]);
      expect((await fs.grep("authent")).map((h) => [h.path, h.line])).toEqual([
        ["/docs/README.md", 3],
        ["/src/auth.ts", 3],
      ]);
    });

    it("returns nothing when no line matches", async () => {
      expect(await fs.grep("no-such-text-anywhere")).toEqual([]);
    });

    it("reads extended regexes by default", async () => {
      const hits = await fs.grep("^export (function|const) [a-z]+");
      expect(hits.map((h) => h.line)).toEqual([3]);
      expect((await fs.grep("getUser[A-Z]\\w+\\(")).map((h) => h.line)).toEqual(
        [4]
      );
      expect((await fs.grep("\\d{4}")).map((h) => h.path)).toEqual([
        "/docs/README.md",
      ]);
    });

    it("reads basic regexes with syntax: basic", async () => {
      // In a BRE, ( and | are literal; \( \| are the operators.
      expect(await fs.grep("authenticate()", { syntax: "basic" })).toEqual([
        {
          path: "/docs/README.md",
          line: 3,
          text: "Call authenticate() with a token.",
          context: false,
        },
      ]);
      const alt = await fs.grep("\\(Costs\\|Call\\)", { syntax: "basic" });
      expect(alt.map((h) => h.line)).toEqual([3, 4]);
    });

    it("treats every character literally with syntax: fixed", async () => {
      const hits = await fs.grep("$5 (a.k.a.", { syntax: "fixed" });
      expect(hits.map((h) => h.line)).toEqual([4]);
      expect(await fs.grep("a.k.a", { syntax: "fixed", path: "/src" })).toEqual(
        []
      );
      // `_` and `%` are not LIKE wildcards here.
      expect(await fs.grep("a_k", { syntax: "fixed" })).toEqual([]);
      expect(await fs.grep("%", { syntax: "fixed" })).toEqual([]);
    });

    it("ignores case on request", async () => {
      expect((await fs.grep("auth service")).length).toBe(0);
      const hits = await fs.grep("auth service", { ignoreCase: true });
      expect(hits.map((h) => h.line)).toEqual([1]);
      const regex = await fs.grep("^auth", { ignoreCase: true });
      expect(regex.map((h) => [h.path, h.line])).toEqual([
        ["/docs/README.md", 5],
      ]);
    });

    it("matches whole words and whole lines", async () => {
      const words = await fs.grep("user", { wordMatch: true });
      expect(words.map((h) => h.line)).toEqual([4, 5]);
      const lines = await fs.grep("}", { lineMatch: true });
      expect(lines.map((h) => [h.path, h.line])).toEqual([["/src/auth.ts", 6]]);
    });

    it("selects a line when any of several patterns matches", async () => {
      const hits = await fs.grep(["isActive", "^# "]);
      expect(hits.map((h) => [h.path, h.line])).toEqual([
        ["/docs/README.md", 1],
        ["/src/auth.ts", 5],
      ]);
    });

    it("caps lines per file and in total", async () => {
      const perFile = await fs.grep("a", { maxPerFile: 1 });
      expect(perFile.map((h) => h.path)).toEqual([
        "/docs/README.md",
        "/src/auth.ts",
      ]);
      const total = await fs.grep("a", { limit: 3 });
      expect(total).toHaveLength(3);
      expect(total.every((h) => h.path === "/docs/README.md")).toBe(true);
    });

    it("scopes to a directory or a single file", async () => {
      expect(
        (await fs.grep("auth", { path: "/src" })).map((h) => h.path)
      ).toEqual(["/src/auth.ts"]);
      expect(
        (await fs.grep("token", { path: "/docs/README.md" })).map((h) => h.line)
      ).toEqual([3]);
      expect(await fs.grep("token", { path: "/missing" })).toEqual([]);
    });

    it("counts lines as grep does: no phantom line after a final newline", async () => {
      await fs.writeFile("/lines.txt", "a\n\nb\n");
      expect(
        (await fs.grep("^$", { path: "/lines.txt" })).map((h) => h.line)
      ).toEqual([2]);
      await fs.writeFile("/empty.txt", "");
      expect(await fs.grep("", { path: "/empty.txt" })).toEqual([]);
      await fs.writeFile("/crlf.txt", "one\r\ntwo\r\n");
      expect(await fs.grep("two", { path: "/crlf.txt" })).toEqual([
        { path: "/crlf.txt", line: 2, text: "two\r", context: false },
      ]);
    });

    it("skips binary files", async () => {
      await fs.writeFile(
        "/bin.dat",
        new Uint8Array([0x00, 0x61, 0x75, 0x74, 0x68, 0xff])
      );
      expect(
        (await fs.grep("auth", { ignoreCase: true })).some(
          (h) => h.path === "/bin.dat"
        )
      ).toBe(false);
    });

    it("reports every path a shared blob is visible at", async () => {
      await fs.writeFile("/copy/auth.ts", AUTH);
      const hits = await fs.grep("isActive");
      expect(hits.map((h) => h.path)).toEqual([
        "/copy/auth.ts",
        "/src/auth.ts",
      ]);
    });

    it("sees the handle's version only", async () => {
      const forked = await fs.fork("feature");
      await forked.writeFile(
        "/src/auth.ts",
        AUTH.replace("isActive", "isEnabled")
      );
      await forked.rm("/docs/README.md");

      expect((await fs.grep("isActive")).map((h) => h.path)).toEqual([
        "/src/auth.ts",
      ]);
      expect(await fs.grep("isEnabled")).toEqual([]);
      expect(await forked.grep("isActive")).toEqual([]);
      expect((await forked.grep("isEnabled")).map((h) => h.line)).toEqual([5]);
      expect(await forked.grep("Auth service")).toEqual([]);
    });

    it("honors excludes and mounts", async () => {
      const excluded = new PgFileSystem({
        db: client,
        workspaceId: WS,
        exclude: ["docs"],
      });
      expect((await excluded.grep("authenticate")).map((h) => h.path)).toEqual([
        "/src/auth.ts",
      ]);
      const mounted = new PgFileSystem({
        db: client,
        workspaceId: WS,
        mount: [{ path: "/docs", readonly: true }],
      });
      expect((await mounted.grep("authenticate")).map((h) => h.path)).toEqual([
        "/docs/README.md",
      ]);
    });

    it("never reads another workspace's files", async () => {
      const other = new PgFileSystem({
        db: client,
        workspaceId: `${WS}-other`,
      });
      await resetWorkspace(client, `${WS}-other`);
      await other.init();
      await other.writeFile("/secret.txt", "authenticate elsewhere");
      expect(await fs.grep("elsewhere")).toEqual([]);
      expect((await other.grep("elsewhere")).map((h) => h.path)).toEqual([
        "/secret.txt",
      ]);
    });

    it("searches several paths in one call, each file once", async () => {
      await fs.writeFile("/notes.txt", "authenticate here too\n");
      const hits = await fs.grep("authenticate", {
        path: ["/src", "/notes.txt", "/src/auth.ts"],
      });
      expect(hits.map((h) => [h.path, h.line])).toEqual([
        ["/notes.txt", 1],
        ["/src/auth.ts", 3],
      ]);
      expect(await fs.grep("authenticate", { path: [] })).toEqual([]);
    });

    it("selects the lines that do not match with invert", async () => {
      await fs.writeFile("/v.txt", "keep\ndrop me\nkeep too\n");
      const hits = await fs.grep("drop", { path: "/v.txt", invert: true });
      expect(hits.map((h) => h.text)).toEqual(["keep", "keep too"]);
      expect(
        (
          await fs.grep("drop", { path: "/v.txt", invert: true, maxPerFile: 1 })
        ).map((h) => h.line)
      ).toEqual([1]);
    });

    it("counts selected lines per file, files with none included", async () => {
      expect(
        await fs.grepCount("user", {
          path: ["/src", "/docs"],
          ignoreCase: true,
        })
      ).toEqual([
        { path: "/docs/README.md", count: 0 },
        { path: "/src/auth.ts", count: 3 },
      ]);
      expect(
        await fs.grepCount("user", { path: "/src", maxPerFile: 2 })
      ).toEqual([{ path: "/src/auth.ts", count: 2 }]);
      expect(
        await fs.grepCount("user", { path: "/src", invert: true })
      ).toEqual([{ path: "/src/auth.ts", count: 3 }]);
    });

    it("lists the files with and without a selected line", async () => {
      const scope = { path: ["/src", "/docs"] };
      expect(await fs.grepFiles("token", scope)).toEqual([
        "/docs/README.md",
        "/src/auth.ts",
      ]);
      expect(await fs.grepFiles("getUser", scope)).toEqual(["/src/auth.ts"]);
      expect(
        await fs.grepFiles("getUser", { ...scope, withMatch: false })
      ).toEqual(["/docs/README.md"]);
      expect(await fs.grepFiles("", { ...scope, invert: true })).toEqual([]);
    });

    it("returns context lines, marked, with before and after", async () => {
      await fs.writeFile(
        "/c.txt",
        ["a", "hit 1", "b", "c", "d", "hit 2", "e"].join("\n")
      );
      const hits = await fs.grep("hit", {
        path: "/c.txt",
        before: 1,
        after: 1,
      });
      expect(hits.map((h) => [h.line, h.context])).toEqual([
        [1, true],
        [2, false],
        [3, true],
        [5, true],
        [6, false],
        [7, true],
      ]);
      // maxPerFile: the trailing context of the last selected line stays.
      const capped = await fs.grep("hit", {
        path: "/c.txt",
        after: 4,
        maxPerFile: 1,
      });
      expect(capped.map((h) => [h.line, h.context])).toEqual([
        [2, false],
        [3, true],
        [4, true],
        [5, true],
        [6, true],
      ]);
    });

    it("returns matching parts and byte offsets on request", async () => {
      await fs.writeFile("/o.txt", "é ab ab\nnone\nab\n");
      const hits = await fs.grep("ab", {
        path: "/o.txt",
        onlyMatching: true,
        byteOffsets: true,
      });
      expect(hits).toEqual([
        {
          path: "/o.txt",
          line: 1,
          text: "é ab ab",
          context: false,
          byteOffset: 0,
          parts: [
            { text: "ab", byteOffset: 3 },
            { text: "ab", byteOffset: 6 },
          ],
        },
        {
          path: "/o.txt",
          line: 3,
          text: "ab",
          context: false,
          byteOffset: 14,
          parts: [{ text: "ab", byteOffset: 14 }],
        },
      ]);
      // -w with -o: the match holds no boundary character.
      const word = await fs.grep("ab", {
        path: "/o.txt",
        onlyMatching: true,
        wordMatch: true,
      });
      expect(word[0]!.parts).toEqual([{ text: "ab" }, { text: "ab" }]);
    });

    it("finds every match when more blobs match than the index probe takes", async () => {
      const n = GREP_PROBE_LIMIT + 5;
      await fs.writeFiles(
        Array.from({ length: n }, (_, i) => ({
          path: `/many/f${String(i).padStart(5, "0")}.txt`,
          content: `common needle ${i}\n`,
        }))
      );
      expect(
        (await fs.grepFiles("common needle", { path: "/many" })).length
      ).toBe(n);
      const hits = await fs.grep("common needle", { limit: 3 });
      expect(hits.map((h) => h.path)).toEqual([
        "/many/f00000.txt",
        "/many/f00001.txt",
        "/many/f00002.txt",
      ]);
      expect((await fs.grep("needle 1004")).map((h) => h.path)).toEqual([
        "/many/f01004.txt",
      ]);
    });

    it("finds the matches of a small scope among many more matching blobs", async () => {
      // More than four matching blobs per entry in /narrow: the index
      // branch reads /narrow's entries instead of a lookup per blob.
      await fs.writeFiles([
        ...Array.from({ length: 40 }, (_, i) => ({
          path: `/wide/w${i}.txt`,
          content: `shared needle ${i}\n`,
        })),
        { path: "/narrow/a.txt", content: "shared needle a\n" },
        { path: "/narrow/b.txt", content: "no match here\n" },
        { path: "/narrow/skip/c.txt", content: "shared needle c\n" },
      ]);
      // A newer version moves one match out: only the handle's version counts.
      await fs.writeFile("/narrow/a.txt", "changed\n");
      await fs.writeFile("/narrow/d.txt", "shared needle d\n");
      const scope = { path: "/narrow" };
      expect(await fs.grepFiles("shared needle", scope)).toEqual([
        "/narrow/d.txt",
        "/narrow/skip/c.txt",
      ]);
      const hits = await fs.grep("shared needle", scope);
      expect(hits.map((h) => h.path)).toEqual([
        "/narrow/d.txt",
        "/narrow/skip/c.txt",
      ]);
      const excluded = new PgFileSystem({
        db: client,
        workspaceId: WS,
        exclude: ["skip"],
      });
      expect(await excluded.grepFiles("shared needle", scope)).toEqual([
        "/narrow/d.txt",
      ]);
    });

    it("does not take the end of a final newline for an empty line, in whole-file tests", async () => {
      await fs.writeFile("/e/no-empty.txt", "a\n");
      await fs.writeFile("/e/empty.txt", "a\n\nb\n");
      const scope = { path: "/e" };
      for (const pattern of ["^$", "^", "x*"]) {
        const empty = pattern === "^$";
        expect(await fs.grepFiles(pattern, scope), pattern).toEqual(
          empty ? ["/e/empty.txt"] : ["/e/empty.txt", "/e/no-empty.txt"]
        );
        expect(
          await fs.grepFiles(pattern, { ...scope, withMatch: false }),
          pattern
        ).toEqual(empty ? ["/e/no-empty.txt"] : []);
        expect(
          await fs.grepCount(pattern, { ...scope, maxPerFile: 1 }),
          pattern
        ).toEqual([
          { path: "/e/empty.txt", count: 1 },
          { path: "/e/no-empty.txt", count: empty ? 0 : 1 },
        ]);
        expect(await fs.grepCount(pattern, scope), pattern).toEqual([
          { path: "/e/empty.txt", count: empty ? 1 : 3 },
          { path: "/e/no-empty.txt", count: empty ? 0 : 1 },
        ]);
      }
    });

    it("never matches across a newline, in whole-file tests too", async () => {
      await fs.writeFile("/nl.txt", "a\nb\n");
      for (const pattern of [
        "a\\sb",
        "a\\Wb",
        "a[^[:digit:]]b",
        "a\\Db",
        "a[[:space:]]b",
        "a[[:cntrl:]x]b",
      ]) {
        expect(
          await fs.grepFiles(pattern, { path: "/nl.txt" }),
          pattern
        ).toEqual([]);
        expect(
          await fs.grepCount(pattern, { path: "/nl.txt", maxPerFile: 1 }),
          pattern
        ).toEqual([{ path: "/nl.txt", count: 0 }]);
      }
      await fs.writeFile("/sp.txt", "a b\n");
      for (const pattern of ["a\\sb", "a\\Wb", "a[[:space:]]b", "a\\Db"]) {
        expect(
          await fs.grepFiles(pattern, { path: "/sp.txt" }),
          pattern
        ).toEqual(["/sp.txt"]);
      }
    });

    it("rejects malformed patterns", async () => {
      await expect(fs.grep("a[b")).rejects.toBeInstanceOf(GrepPatternError);
      await expect(fs.grep("(ab")).rejects.toBeInstanceOf(GrepPatternError);
      await expect(fs.grep("a\nb")).rejects.toBeInstanceOf(GrepPatternError);
      // Postgres' own regex check: a backreference to a missing group.
      await expect(fs.grep("(a)\\2")).rejects.toBeInstanceOf(GrepPatternError);
    });
  });
});

/**
 * Round trips of the reads that used to take two or more: grep (trigram
 * index check, row-level security, probe function), listHistory with
 * changes, diff, diffVersions, versionDiff (one each), and reads through
 * symlinks (two for any number of links: the first lookup alone, then the
 * rest of the chain in one statement). Counted on a new handle and on one
 * that has resolved its version, through a wrapper that forwards
 * `queryWithSettings`. Results and errors are checked along: a hop the
 * chain statement does not resolve falls back to a lookup of its own, so
 * a target it gets wrong could only cost round trips, never change what a
 * read returns.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";

import postgres from "postgres";

import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { GREP_TRGM_INDEX } from "../lib/core/grep.js";
import { RLS_TABLES, setup } from "../lib/core/setup.js";
import { queryWithSettings } from "../lib/core/tx-settings.js";
import type {
  PgFileSystemOptions,
  SqlClient,
  SqlParam,
} from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import {
  TEST_ADAPTERS,
  TEST_DB_URL,
  WORKER_TAG,
  createTestSql,
  resetWorkspace,
} from "./helpers.js";

const WS = "read-round-trips";

/** A statement 1, one sent with its settings 1, a transaction 2 (BEGIN, COMMIT). */
function counting(inner: SqlClient, counter: { n: number }): SqlClient {
  return {
    query: (text: string, params?: SqlParam[]) => {
      counter.n++;
      return inner.query(text, params);
    },
    transaction: (fn) => {
      counter.n += 2;
      return inner.transaction((tx) => fn(counting(tx, counter)));
    },
    queryWithSettings: (settings, text, params, plan) => {
      counter.n++;
      return queryWithSettings(inner, settings, text, params, plan);
    },
  };
}

/** Round trips of `op` on a new handle and on a warm one, and both results. */
async function roundTrips<T>(
  client: SqlClient,
  op: (fs: PgFileSystem) => Promise<T>,
  options: Partial<PgFileSystemOptions> = {}
): Promise<{ cold: number; warm: number; result: T }> {
  const make = () => {
    const counter = { n: 0 };
    const fs = new PgFileSystem({
      db: counting(client, counter),
      workspaceId: WS,
      ...options,
    });
    return { fs, counter };
  };
  const a = make();
  const result = await op(a.fs);
  const b = make();
  await b.fs.exists("/");
  b.counter.n = 0;
  const again = await op(b.fs);
  expect(again).toEqual(result);
  return { cold: a.counter.n, warm: b.counter.n, result };
}

/** The error `op` throws, as code and message. */
async function failure(op: () => Promise<unknown>): Promise<string> {
  try {
    await op();
  } catch (error) {
    const e = error as { code?: string; message: string };
    return `${e.code ?? "Error"}: ${e.message}`;
  }
  return "no error";
}

/** Link targets: what the statement resolves itself, and what it leaves to a lookup. */
const TARGETS: [string, string, string][] = [
  // [link, target, the file it reaches]
  ["/l/abs", "/d/a.txt", "/d/a.txt"],
  ["/l/rel", "../d/a.txt", "/d/a.txt"],
  ["/l/sub/up2", "../../d/sub/c_d.txt", "/d/sub/c_d.txt"],
  ["/l/dots", "./../d//sub/./c_d.txt", "/d/sub/c_d.txt"],
  ["/l/many-up", "../../../../d/a.txt", "/d/a.txt"],
  ["/l/space", "../d/with space & (x).txt", "/d/with space & (x).txt"],
  ["/l/mid-up", "../d/sub/../a.txt", "/d/a.txt"],
  ["/l/unicode", "../d/ünï.txt", "/d/ünï.txt"],
  ["/l/trailing", "/d/a.txt/", "/d/a.txt"],
];

describe.each(TEST_ADAPTERS)("read round trips [%s]", (_name, factory) => {
  let client: SqlClient;
  let teardown: () => Promise<void>;
  let fromId = 0;
  let toId = 0;

  beforeAll(async () => {
    await ensureSetup();
    const test = factory();
    ({ client, teardown } = test);
  });

  afterAll(async () => {
    await setup(client, { enableTrigramSearch: true });
    await teardown();
  });

  beforeEach(async () => {
    await resetWorkspace(client, WS);
    const prep = new PgFileSystem({ db: client, workspaceId: WS });
    await prep.init();
    await prep.writeFiles([
      { path: "/d/a.txt", content: "hello\nTODO one\n" },
      { path: "/d/b.txt", content: "b\nTODO two\n" },
      { path: "/d/sub/c_d.txt", content: "c\n" },
      { path: "/d/with space & (x).txt", content: "spaced\n" },
      { path: "/d/ünï.txt", content: "unicode\n" },
      { path: "/hidden/h.txt", content: "TODO hidden\n" },
    ]);
    await prep.mkdir("/l/sub", { recursive: true });
    await prep.mkdir("/c");
    for (const [link, target] of TARGETS) {
      await prep.symlink(target, link);
    }
    // A chain of three, a loop, a dangling link.
    await prep.symlink("/d/a.txt", "/c/l0");
    await prep.symlink("l0", "/c/l1");
    await prep.symlink("../c/l1", "/c/l2");
    await prep.symlink("loop-b", "/c/loop-a");
    await prep.symlink("loop-a", "/c/loop-b");
    await prep.symlink("/d/missing.txt", "/c/dangling");
    await prep.symlink("/hidden/h.txt", "/c/to-hidden");
    const first = (await prep.listHistory({ limit: 1 })).entries[0]!;
    fromId = first.versionId;
    await prep.fork("other");
    const other = new PgFileSystem({
      db: client,
      workspaceId: WS,
      version: "other",
    });
    await other.writeFile("/d/a.txt", "changed\n");
    await other.rm("/d/b.txt");
    toId = (await other.listHistory({ limit: 1 })).entries[0]!.versionId;
  });

  describe("symlinks", () => {
    for (const [link, , file] of TARGETS) {
      it(`readFile, readFileBuffer and realpath through ${link}`, async () => {
        const plain = new PgFileSystem({ db: client, workspaceId: WS });
        const content = await plain.readFile(file);
        const read = await roundTrips(client, (fs) => fs.readFile(link));
        expect(read.result).toBe(content);
        const buffer = await roundTrips(client, (fs) =>
          fs.readFileBuffer(link)
        );
        expect(new TextDecoder().decode(buffer.result)).toBe(content);
        const real = await roundTrips(client, (fs) => fs.realpath(link));
        expect(real.result).toBe(file);
        // The first link's target is resolved in JS: two, whatever its shape.
        for (const r of [read, buffer, real]) {
          expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: 2, warm: 2 });
        }
      });

      it(`a link to ${link}: its target resolved in the chain statement`, async () => {
        // /c/to<link> -> <link> -> file: the second hop's target is
        // resolved in SQL. Unicode names and a `..` after a name are left
        // to a lookup of their own, one round trip more.
        const via = `/c/to${link.replaceAll("/", "-")}`;
        await new PgFileSystem({ db: client, workspaceId: WS }).symlink(
          link,
          via
        );
        const plain = new PgFileSystem({ db: client, workspaceId: WS });
        const read = await roundTrips(client, (fs) => fs.readFile(via));
        expect(read.result).toBe(await plain.readFile(file));
        const real = await roundTrips(client, (fs) => fs.realpath(via));
        expect(real.result).toBe(file);
        const n = link === "/l/unicode" || link === "/l/mid-up" ? 3 : 2;
        for (const r of [read, real]) {
          expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: n, warm: n });
        }
      });
    }

    it("a chain of three links: two round trips", async () => {
      for (const op of [
        (fs: PgFileSystem) => fs.readFile("/c/l2"),
        (fs: PgFileSystem) => fs.realpath("/c/l2"),
      ]) {
        const r = await roundTrips(client, op);
        expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: 2, warm: 2 });
      }
      expect(
        (await roundTrips(client, (fs) => fs.readFile("/c/l2"))).result
      ).toBe("hello\nTODO one\n");
    });

    it("plain reads stay one round trip", async () => {
      const ops: ((fs: PgFileSystem) => Promise<unknown>)[] = [
        (fs) => fs.readFile("/d/a.txt"),
        (fs) => fs.readFileBuffer("/d/a.txt"),
        (fs) => fs.realpath("/d/a.txt"),
      ];
      for (const op of ops) {
        const r = await roundTrips(client, op);
        expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: 1, warm: 1 });
      }
    });

    it("loops, dangling links and depth limits fail as before", async () => {
      const fs = new PgFileSystem({ db: client, workspaceId: WS });
      expect(await failure(() => fs.readFile("/c/loop-a"))).toBe(
        "ELOOP: ELOOP: too many levels of symbolic links, '/c/loop-a'"
      );
      expect(await failure(() => fs.readFileBuffer("/c/loop-a"))).toBe(
        "ELOOP: ELOOP: too many levels of symbolic links, '/c/loop-a'"
      );
      expect(await failure(() => fs.realpath("/c/loop-a"))).toMatch(
        /^ELOOP: .*too many levels of symbolic links, realpath/u
      );
      expect(await failure(() => fs.readFile("/c/dangling"))).toBe(
        "ENOENT: ENOENT: no such file or directory, '/c/dangling'"
      );
      expect(await failure(() => fs.realpath("/c/dangling"))).toMatch(
        /^ENOENT: .*no such file or directory, realpath.*\/d\/missing\.txt/u
      );
      // Two links allowed: l2 -> l1 -> l0 -> file needs three.
      const shallow = new PgFileSystem({
        db: client,
        workspaceId: WS,
        maxSymlinkDepth: 2,
      });
      expect(await failure(() => shallow.readFile("/c/l2"))).toMatch(/^ELOOP/u);
      expect(await failure(() => shallow.realpath("/c/l2"))).toMatch(/^ELOOP/u);
      const exact = new PgFileSystem({
        db: client,
        workspaceId: WS,
        maxSymlinkDepth: 3,
      });
      expect(await exact.readFile("/c/l2")).toBe("hello\nTODO one\n");
      expect(await exact.realpath("/c/l2")).toBe("/d/a.txt");
      const loop = await roundTrips(client, (h) =>
        h.readFile("/c/loop-a").catch((error: { code: string }) => error.code)
      );
      expect(loop).toEqual({ cold: 2, warm: 2, result: "ELOOP" });
    });

    it("excludes and mounts: a hidden target fails as before, without a lookup", async () => {
      const opts: Partial<PgFileSystemOptions> = { exclude: ["/hidden"] };
      const r = await roundTrips(
        client,
        (fs) =>
          fs
            .readFile("/c/to-hidden")
            .catch((error: { code: string }) => error.code),
        opts
      );
      expect(r).toEqual({ cold: 1, warm: 1, result: "ENOENT" });
      const mounted: Partial<PgFileSystemOptions> = {
        mount: [{ path: "/c" }, { path: "/d" }],
      };
      const m = await roundTrips(
        client,
        (fs) =>
          fs
            .readFile("/c/to-hidden")
            .catch((error: { code: string }) => error.code),
        mounted
      );
      expect(m).toEqual({ cold: 1, warm: 1, result: "EACCES" });
      const ok = await roundTrips(
        client,
        (fs) => fs.readFile("/c/l2"),
        mounted
      );
      expect(ok).toEqual({ cold: 2, warm: 2, result: "hello\nTODO one\n" });
    });
  });

  describe("grep", () => {
    const ops: [string, (fs: PgFileSystem) => Promise<unknown>][] = [
      ["grep", (fs) => fs.grep("TODO", { path: "/" })],
      ["grepFiles", (fs) => fs.grepFiles("TODO", { path: "/" })],
      ["grepCount", (fs) => fs.grepCount("TODO", { path: "/" })],
    ];
    for (const index of [true, false]) {
      for (const [name, op] of ops) {
        it(`${name} ${index ? "with" : "without"} the trigram index: one round trip`, async () => {
          await (index
            ? setup(client, { enableTrigramSearch: true })
            : client.query(`DROP INDEX IF EXISTS ${GREP_TRGM_INDEX}`));
          const r = await roundTrips(client, op);
          expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: 1, warm: 1 });
          const files = await roundTrips(client, (fs) =>
            fs.grepFiles("TODO", { path: "/" })
          );
          expect(files.result).toEqual([
            "/d/a.txt",
            "/d/b.txt",
            "/hidden/h.txt",
          ]);
        });
      }
    }

    it("excludes and mounts: one round trip, hidden files left out", async () => {
      for (const options of [
        { exclude: ["/hidden"] },
        { mount: [{ path: "/d" }] },
      ] as Partial<PgFileSystemOptions>[]) {
        const r = await roundTrips(
          client,
          (fs) => fs.grepFiles("TODO", { path: "/" }),
          options
        );
        expect(r).toEqual({
          cold: 1,
          warm: 1,
          result: ["/d/a.txt", "/d/b.txt"],
        });
      }
    });
  });

  describe("other reads", () => {
    it("partial reads, usage, last write, scoped listings: one round trip", async () => {
      const ops: [string, (fs: PgFileSystem) => Promise<unknown>][] = [
        ["readFileRange", (fs) => fs.readFileRange("/d/a.txt", { offset: 1 })],
        [
          "readFileLines",
          (fs) => fs.readFileLines("/d/a.txt", { offset: 2, limit: 1 }),
        ],
        ["readFileChunks", (fs) => fs.readFileChunks("/d/a.txt")],
        ["getLastModified", (fs) => fs.getLastModified()],
        ["getUsage", (fs) => fs.getUsage()],
        [
          "getUsage acrossVersions",
          (fs) => fs.getUsage({ includeAcrossVersions: true }),
        ],
      ];
      for (const [name, op] of ops) {
        const r = await roundTrips(client, op);
        expect({ name, cold: r.cold, warm: r.warm }).toEqual({
          name,
          cold: 1,
          warm: 1,
        });
      }
      for (const options of [
        { exclude: ["/d/sub"] },
        { mount: [{ path: "/d" }, { path: "/c", readonly: true }] },
      ] as Partial<PgFileSystemOptions>[]) {
        const r = await roundTrips(client, (fs) => fs.readdir("/d"), options);
        expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: 1, warm: 1 });
      }
    });

    it("versioned(): no read; the handle's first call resolves the root", async () => {
      const prep = new PgFileSystem({ db: client, workspaceId: WS });
      await prep.mkdir("/proj", { versioned: true });
      await (await prep.versioned("/proj")).writeFile("/f.txt", "p");
      const r = await roundTrips(
        client,
        async (fs) => (await fs.versioned("/proj")).version
      );
      expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: 0, warm: 0 });
      const first = await roundTrips(client, async (fs) =>
        (await fs.versioned("/proj")).readFile("/f.txt")
      );
      expect(first).toEqual({ cold: 1, warm: 1, result: "p" });
      const missing = await prep.versioned("/d");
      expect(await failure(() => missing.readFile("/f.txt"))).toBe(
        "ENOTVERSIONED: ENOTVERSIONED: not a versioned directory, '/d'"
      );
    });

    it("collectOrphanBlobs with nothing to collect: two round trips", async () => {
      const r = await roundTrips(client, (fs) =>
        fs.collectOrphanBlobs({ minAgeMs: 60_000 })
      );
      expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: 2, warm: 2 });
    });
  });

  describe("history and diffs", () => {
    it("listHistory with changes: one round trip", async () => {
      for (const includeChanges of ["paths", true] as const) {
        const r = await roundTrips(client, (fs) =>
          fs.listHistory({ limit: 10, includeChanges })
        );
        expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: 1, warm: 1 });
        const [head] = r.result.entries;
        expect(head!.changes.length).toBeGreaterThan(0);
      }
    });

    it("diff, diffVersions and versionDiff: one round trip", async () => {
      const ops: ((fs: PgFileSystem) => Promise<unknown>)[] = [
        (fs) => fs.diff("other"),
        (fs) => fs.diffVersions(fromId, toId),
        (fs) => fs.versionDiff(toId),
        (fs) => fs.versionDiff(fromId),
      ];
      for (const op of ops) {
        const r = await roundTrips(client, op);
        expect({ cold: r.cold, warm: r.warm }).toEqual({ cold: 1, warm: 1 });
      }
      const d = await roundTrips(client, (fs) => fs.diff("other"));
      expect(
        (d.result as { path: string; change: string }[]).map(
          (e) => `${e.change} ${e.path}`
        )
      ).toEqual(["modified /d/a.txt", "removed /d/b.txt"]);
    });

    it("diffCount and each stream batch: one round trip", async () => {
      const count = await roundTrips(client, (fs) => fs.diffCount("other"));
      expect(count).toEqual({ cold: 1, warm: 1, result: 2 });
      const files = await roundTrips(client, (fs) =>
        fs.diffCount("other", { nodeType: "file" })
      );
      expect(files).toEqual({ cold: 1, warm: 1, result: 2 });
      const drain = async (items: AsyncIterable<{ path: string }>) => {
        const paths: string[] = [];
        for await (const e of items) {
          paths.push(e.path);
        }
        return paths;
      };
      // Two changes, batches of one: each batch fetches one row past it,
      // so the second ends the stream (no empty batch).
      const stream = await roundTrips(client, (fs) =>
        drain(fs.diffStream("other", { batchSize: 1 }))
      );
      expect(stream).toEqual({
        cold: 2,
        warm: 2,
        result: ["/d/a.txt", "/d/b.txt"],
      });
      // Batches of two: the one batch holds both, the stream ends there.
      const exact = await roundTrips(client, (fs) =>
        drain(fs.diffStream("other", { batchSize: 2 }))
      );
      expect(exact).toEqual({
        cold: 1,
        warm: 1,
        result: ["/d/a.txt", "/d/b.txt"],
      });
      const versionBatches = await roundTrips(client, (fs) =>
        drain(fs.versionDiffStream(toId, { batchSize: 1 }))
      );
      expect(versionBatches).toEqual({
        cold: 2,
        warm: 2,
        result: ["/d/a.txt", "/d/b.txt"],
      });
      const one = await roundTrips(client, (fs) =>
        drain(fs.diffStream("other"))
      );
      expect({ cold: one.cold, warm: one.warm }).toEqual({ cold: 1, warm: 1 });
      const versionStream = await roundTrips(client, (fs) =>
        drain(fs.versionDiffStream(toId))
      );
      expect(versionStream).toEqual({
        cold: 1,
        warm: 1,
        result: ["/d/a.txt", "/d/b.txt"],
      });
      const fs = new PgFileSystem({ db: client, workspaceId: WS });
      expect(await failure(() => fs.diffCount("nope"))).toBe(
        `Error: Version 'nope' does not exist in workspace '${WS}'.`
      );
      expect(await failure(() => drain(fs.diffStream("nope")))).toBe(
        `Error: Version 'nope' does not exist in workspace '${WS}'.`
      );
      expect(await failure(() => drain(fs.versionDiffStream(999_999)))).toBe(
        "Error: versionDiff: version id 999999 not found in this version root"
      );
      const gone = new PgFileSystem({
        db: client,
        workspaceId: WS,
        version: "never-made",
      });
      expect(await failure(() => gone.diffCount("nope"))).toBe(
        `Error: Version 'nope' does not exist in workspace '${WS}'.`
      );
      expect(await failure(() => gone.diffCount("other"))).toMatch(
        /Version 'never-made' does not exist/u
      );
    });

    it("missing versions fail as before", async () => {
      const fs = new PgFileSystem({ db: client, workspaceId: WS });
      expect(await failure(() => fs.diff("nope"))).toBe(
        `Error: Version 'nope' does not exist in workspace '${WS}'.`
      );
      expect(await failure(() => fs.diffVersions(fromId, 999_999))).toBe(
        "Error: diffVersions: version id 999999 not found in this version root"
      );
      expect(await failure(() => fs.diffVersions(999_998, 999_999))).toBe(
        "Error: diffVersions: version id 999998 not found in this version root"
      );
      expect(await failure(() => fs.versionDiff(999_999))).toBe(
        "Error: versionDiff: version id 999999 not found in this version root"
      );
      // The handle's own version missing too: `other`'s error, looked up first.
      const gone = new PgFileSystem({
        db: client,
        workspaceId: WS,
        version: "never-made",
      });
      expect(await failure(() => gone.diff("nope"))).toBe(
        `Error: Version 'nope' does not exist in workspace '${WS}'.`
      );
      expect(await failure(() => gone.diff("other"))).toMatch(
        /Version 'never-made' does not exist/u
      );
      const fresh = new PgFileSystem({
        db: client,
        workspaceId: `${WS}-never-initialized`,
      });
      expect(await failure(() => fresh.diff("nope"))).toBe(
        `Error: Version 'nope' does not exist in workspace '${WS}-never-initialized'.`
      );
    });
  });
});

/** grep as a role under row-level security, with and without the probe function. */
describe("grep under row-level security", () => {
  const ROLE = `bashgres_rrt_${WORKER_TAG}`;
  const PASSWORD = "bashgres_rrt";
  let admin: postgres.Sql;
  let roleSql: postgres.Sql;
  let client: SqlClient;

  beforeAll(async () => {
    await ensureSetup();
    admin = createTestSql();
    const adminClient = createPostgresClient(admin);
    await setup(adminClient, {
      enableRLS: true,
      enableFullTextSearch: false,
      enableTrigramSearch: true,
    });
    await admin.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN
          CREATE ROLE ${ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${PASSWORD}';
        END IF;
      END $$;
    `);
    for (const table of RLS_TABLES) {
      await admin.unsafe(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${ROLE}`
      );
    }
    await admin.unsafe(
      `GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`
    );
    await resetWorkspace(adminClient, WS);
    await resetWorkspace(adminClient, `${WS}-other`);
    for (const ws of [WS, `${WS}-other`]) {
      const fs = new PgFileSystem({ db: adminClient, workspaceId: ws });
      await fs.init();
      await fs.writeFiles([
        { path: "/a.txt", content: `TODO ${ws}\n` },
        { path: "/b.txt", content: "nothing\n" },
      ]);
    }
    const url = new URL(TEST_DB_URL);
    url.username = ROLE;
    url.password = PASSWORD;
    roleSql = postgres(url.toString(), { onnotice: () => {} });
    client = createPostgresClient(roleSql);
  });

  afterAll(async () => {
    await admin.unsafe(
      `DROP FUNCTION IF EXISTS fs_grep_probe(text, text, integer)`
    );
    await roleSql.end();
    const adminClient = createPostgresClient(admin);
    await resetWorkspace(adminClient, WS);
    await resetWorkspace(adminClient, `${WS}-other`);
    await admin.unsafe(`DROP OWNED BY ${ROLE}`);
    await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`);
    await admin.end();
  });

  const ops: [string, (fs: PgFileSystem) => Promise<unknown>, unknown][] = [
    [
      "grep",
      (fs) => fs.grep("TODO", { path: "/" }).then((m) => m.map((x) => x.path)),
      ["/a.txt"],
    ],
    ["grepFiles", (fs) => fs.grepFiles("TODO", { path: "/" }), ["/a.txt"]],
    [
      "grepCount",
      (fs) => fs.grepCount("TODO", { path: "/" }),
      [
        { path: "/a.txt", count: 1 },
        { path: "/b.txt", count: 0 },
      ],
    ],
  ];

  it("without the probe function: one round trip, the workspace's rows only", async () => {
    await admin.unsafe(
      `DROP FUNCTION IF EXISTS fs_grep_probe(text, text, integer)`
    );
    for (const [, op, expected] of ops) {
      expect(await roundTrips(client, op)).toEqual({
        cold: 1,
        warm: 1,
        result: expected,
      });
    }
  });

  it("with the probe function: found and used, one round trip", async () => {
    // SECURITY DEFINER, owned by a role that bypasses row-level security;
    // it applies the workspace filter the policy would.
    await admin.unsafe(`
      CREATE OR REPLACE FUNCTION fs_grep_probe(kind text, pattern text, lim integer)
      RETURNS SETOF bytea LANGUAGE sql STABLE SECURITY DEFINER AS $$
        SELECT hash FROM fs_blobs
        WHERE workspace_id = current_setting('app.workspace_id', true)
          AND CASE kind WHEN 'like' THEN content LIKE pattern
                        WHEN 'iregex' THEN content ~* pattern
                        ELSE content ~ pattern END
        LIMIT lim
      $$`);
    await admin.unsafe(
      `GRANT EXECUTE ON FUNCTION fs_grep_probe(text, text, integer) TO ${ROLE}`
    );
    // A new database client: the cache is per client.
    const url = new URL(TEST_DB_URL);
    url.username = ROLE;
    url.password = PASSWORD;
    const sql = postgres(url.toString(), { onnotice: () => {} });
    const fresh = createPostgresClient(sql);
    const texts: string[] = [];
    const logging: SqlClient = {
      query: (t, p) => {
        texts.push(t);
        return fresh.query(t, p);
      },
      transaction: (fn) => fresh.transaction(fn),
      queryWithSettings: (s, t, p, plan) => {
        texts.push(t);
        return fresh.queryWithSettings!(s, t, p, plan);
      },
    };
    // One client for every handle: the cache is per client.
    const counter = { n: 0 };
    const db = counting(logging, counter);
    const handle = () => new PgFileSystem({ db, workspaceId: WS });
    try {
      for (const [, op, expected] of ops) {
        for (const warm of [false, true]) {
          const fs = handle();
          if (warm) {
            await fs.exists("/");
          }
          counter.n = 0;
          texts.length = 0;
          expect(await op(fs)).toEqual(expected);
          expect(counter.n).toBe(1);
        }
        // Learned from the first statement's settings: the rest call it.
        expect(texts.every((t) => t.includes("fs_grep_probe("))).toBe(true);
      }

      // Dropped after it was found: the next grep fails on it (42883) and
      // runs again inline, in a new statement; later ones run inline.
      await admin.unsafe(`DROP FUNCTION fs_grep_probe(text, text, integer)`);
      counter.n = 0;
      expect(await handle().grepFiles("TODO", { path: "/" })).toEqual([
        "/a.txt",
      ]);
      expect(counter.n).toBe(2);
      counter.n = 0;
      texts.length = 0;
      expect(await handle().grepFiles("TODO", { path: "/" })).toEqual([
        "/a.txt",
      ]);
      expect(counter.n).toBe(1);
      expect(texts.some((t) => t.includes("fs_grep_probe("))).toBe(false);

      // In a transaction a statement naming a missing function would abort
      // it: grep looks the function up there when it does not know.
      const other = createPostgresClient(sql);
      const tfs = new PgFileSystem({ db: other, workspaceId: WS });
      const inTx = await tfs.transaction(async (t) => {
        const files = await t.grepFiles("TODO", { path: "/" });
        await t.writeFile("/c.txt", "after grep\n");
        return files;
      });
      expect(inTx).toEqual(["/a.txt"]);
      expect(await tfs.readFile("/c.txt")).toBe("after grep\n");
    } finally {
      await sql.end();
    }
  });
});

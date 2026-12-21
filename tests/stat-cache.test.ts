/**
 * Two options that save just-bash round trips. `commandDirs: false`:
 * `/bin` and `/usr/bin` do not exist, answered without a query (just-bash
 * looks every command up there first). `statCacheMs`: a directory listing
 * answers `exists` / `stat` / `lstat` of its children for that long, and
 * any write to the workspace through a handle in this process drops it.
 * Counted through a wrapper that forwards `queryWithSettings`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";

import { Bash } from "just-bash";

import {
  createGrepCommand,
  createReadCommands,
  trustedIo,
} from "../lib/adapters/just-bash/index.js";
import { dropWorkspace } from "../lib/core/drop-workspace.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { WALK_PREFETCH_ROWS } from "../lib/core/filesystem/base/visibility.js";
import { STAT_READ_TAG } from "../lib/core/filesystem/internals/write-clock.js";
import { awaitsCommit, queryWithSettings } from "../lib/core/tx-settings.js";
import type {
  PgFileSystemOptions,
  SqlClient,
  SqlParam,
} from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";

const WS = "stat-cache";

/** A statement 1, one sent with its settings 1, a transaction 2. */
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

describe.each(TEST_ADAPTERS)("stat cache [%s]", (_name, factory) => {
  let client: SqlClient;
  let teardown: () => Promise<void>;

  beforeAll(async () => {
    await ensureSetup();
    ({ client, teardown } = factory());
  });

  afterAll(async () => {
    await teardown();
  });

  beforeEach(async () => {
    await resetWorkspace(client, WS);
    const fs = new PgFileSystem({ db: client, workspaceId: WS });
    await fs.init();
    await fs.mkdir("/d", { recursive: true });
    await fs.writeFile("/d/a.txt", "aaa");
    await fs.writeFile("/d/b.txt", "bb");
    await fs.symlink("/d/a.txt", "/d/link");
    await fs.mkdir("/d/sub");
  });

  /** A warm handle with `options`, and its statement counter. */
  async function handle(
    options: Partial<PgFileSystemOptions> = {}
  ): Promise<{ fs: PgFileSystem; counter: { n: number } }> {
    const counter = { n: 0 };
    const fs = new PgFileSystem({
      db: counting(client, counter),
      workspaceId: WS,
      ...options,
    });
    await fs.exists("/");
    counter.n = 0;
    return { fs, counter };
  }

  /** What `fs` answers about `path`, as data. */
  async function probe(fs: PgFileSystem, path: string) {
    const exists = await fs.exists(path);
    if (!exists) {
      return { exists };
    }
    const s = await fs.stat(path);
    const l = await fs.lstat(path);
    return {
      exists,
      stat: { file: s.isFile, dir: s.isDirectory, size: s.size, mode: s.mode },
      lstat: { link: l.isSymbolicLink, size: l.size },
      identity: s.identity,
    };
  }

  describe("commandDirs: false", () => {
    it("answers /bin and /usr/bin as missing without a query", async () => {
      const { fs, counter } = await handle({ commandDirs: false });
      for (const p of [
        "/bin",
        "/usr/bin",
        "/usr/bin/ls",
        "/bin/cat",
        "/usr//bin/",
      ]) {
        expect(await fs.exists(p)).toBe(false);
        await expect(fs.stat(p)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.lstat(p)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.readdir(p)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.readFile(p)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.realpath(p)).rejects.toMatchObject({ code: "ENOENT" });
      }
      await expect(fs.writeFile("/usr/bin/x", "x")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.mkdir("/bin", { recursive: true })).rejects.toMatchObject(
        { code: "ENOENT" }
      );
      expect(counter.n).toBe(0);
    });

    it("leaves every other path alone, and files there stay by default", async () => {
      const plain = new PgFileSystem({ db: client, workspaceId: WS });
      await plain.writeFile("/usr/bin/tool", "t");
      await plain.writeFile("/binary", "b");
      expect(await plain.exists("/usr/bin/tool")).toBe(true);
      const { fs } = await handle({ commandDirs: false });
      expect(await fs.exists("/usr/bin/tool")).toBe(false);
      expect(await fs.exists("/binary")).toBe(true);
      expect(await fs.readdir("/usr")).toEqual(["bin"]);
    });

    it("lets just-bash run its own commands with no lookup", async () => {
      const { fs, counter } = await handle({
        commandDirs: false,
        runIo: trustedIo,
      });
      const bash = new Bash({ fs, cwd: "/" });
      const r = await bash.exec("echo hi; pwd; true && echo ok");
      expect(r.stdout).toBe("hi\n/\nok\n");
      expect(counter.n).toBe(0);
    });
  });

  describe("statCacheMs", () => {
    it("answers children of a listing with no query, the same as without", async () => {
      const plain = await handle();
      const cached = await handle({ statCacheMs: 1000 });
      await cached.fs.readdir("/d");
      cached.counter.n = 0;
      for (const p of [
        "/d/a.txt",
        "/d/b.txt",
        "/d/link",
        "/d/sub",
        "/d/none",
      ]) {
        expect(await probe(cached.fs, p)).toEqual(await probe(plain.fs, p));
      }
      // stat of /d/link follows it to /d/a.txt, also from the listing.
      expect(cached.counter.n).toBe(0);
      // A read between the listing and the stats keeps it.
      expect(await cached.fs.readFile("/d/a.txt")).toBe("aaa");
      expect(await cached.fs.exists("/d/b.txt")).toBe(true);
      expect(cached.counter.n).toBe(1);
    });

    it("is off by default and inside transaction()", async () => {
      const off = await handle();
      await off.fs.readdir("/d");
      off.counter.n = 0;
      await off.fs.stat("/d/a.txt");
      expect(off.counter.n).toBe(1);

      const { fs } = await handle({ statCacheMs: 1000 });
      await fs.transaction(async (tx) => {
        await tx.readdir("/d");
        await tx.writeFile("/d/c.txt", "c");
        expect(await tx.exists("/d/c.txt")).toBe(true);
      });
      expect(await fs.exists("/d/c.txt")).toBe(true);
    });

    it("sees every write the handle makes", async () => {
      const { fs } = await handle({ statCacheMs: 1000 });
      const size = async (p: string) => (await fs.stat(p)).size;
      const steps: [
        string,
        () => Promise<unknown>,
        () => Promise<unknown>,
        unknown,
      ][] = [
        [
          "writeFile new",
          () => fs.writeFile("/d/c.txt", "c"),
          () => fs.exists("/d/c.txt"),
          true,
        ],
        [
          "appendFile",
          () => fs.appendFile("/d/a.txt", "a"),
          () => size("/d/a.txt"),
          4,
        ],
        [
          "writeFile over",
          () => fs.writeFile("/d/b.txt", "bbbbb"),
          () => size("/d/b.txt"),
          5,
        ],
        ["rm", () => fs.rm("/d/c.txt"), () => fs.exists("/d/c.txt"), false],
        [
          "mv",
          () => fs.mv("/d/b.txt", "/d/m.txt"),
          () => fs.exists("/d/b.txt"),
          false,
        ],
        [
          "cp",
          () => fs.cp("/d/a.txt", "/d/c2.txt"),
          () => fs.exists("/d/c2.txt"),
          true,
        ],
        [
          "chmod",
          () => fs.chmod("/d/a.txt", 0o600),
          async () => (await fs.stat("/d/a.txt")).mode & 0o777,
          0o600,
        ],
        ["mkdir", () => fs.mkdir("/d/n"), () => fs.exists("/d/n"), true],
        [
          "rm -r",
          () => fs.rm("/d/sub", { recursive: true }),
          () => fs.exists("/d/sub"),
          false,
        ],
        [
          "symlink",
          () => fs.symlink("/d/m.txt", "/d/l2"),
          () => fs.exists("/d/l2"),
          true,
        ],
        [
          "writeFiles",
          () => fs.writeFiles([{ path: "/d/w.txt", content: "w" }]),
          () => fs.exists("/d/w.txt"),
          true,
        ],
        [
          "transaction",
          () => fs.transaction((tx) => tx.rm("/d/w.txt")),
          () => fs.exists("/d/w.txt"),
          false,
        ],
      ];
      for (const [name, write, check, want] of steps) {
        // Both kinds of cached answer: the listing and the lookup itself.
        await fs.readdir("/d");
        await check();
        await write();
        expect({ name, got: await check() }).toEqual({ name, got: want });
      }
    });

    it("sees writeFileWithBase, merge, revert, versioned children and dropWorkspace", async () => {
      const { fs } = await handle({ statCacheMs: 1000 });
      const child = await fs.fork("child");
      await child.writeFile("/d/m.txt", "m");
      await child.rm("/d/b.txt");
      await fs.mkdir("/v", { versioned: true });
      const v = await fs.versioned("/v");
      const steps: [
        string,
        () => Promise<unknown>,
        () => Promise<unknown>,
        unknown,
      ][] = [
        [
          "writeFileWithBase",
          () =>
            fs.writeFileWithBase("/d/a.txt", "abcdef", {
              base: { content: "aaa" },
            }),
          async () => (await fs.stat("/d/a.txt")).size,
          6,
        ],
        ["merge", () => fs.merge("child"), () => fs.exists("/d/m.txt"), true],
        [
          "revert",
          () => fs.revert("child", { paths: ["/d/b.txt"] }),
          () => fs.exists("/d/b.txt"),
          false,
        ],
        [
          "versioned child",
          () => v.writeFile("/x.txt", "x"),
          () => v.exists("/x.txt"),
          true,
        ],
        [
          "dropWorkspace",
          () => dropWorkspace(client, WS),
          () => fs.exists("/d/a.txt"),
          false,
        ],
      ];
      for (const [name, write, check, want] of steps) {
        await fs.readdir("/d");
        await v.readdir("/");
        await check();
        await write();
        expect({ name, got: await check() }).toEqual({ name, got: want });
      }
    });

    it("sends every one-statement write with a plan settled after COMMIT", async () => {
      // The write clock counts a write as ended when its statement settles;
      // an adapter settles one sent without a write plan before COMMIT.
      const unsettled: string[] = [];
      const fs = new PgFileSystem({
        db: {
          query: (text, params) => client.query(text, params),
          transaction: (fn) => client.transaction(fn),
          queryWithSettings: (settings, text, params, plan) => {
            if (!text.startsWith(STAT_READ_TAG) && !awaitsCommit(plan)) {
              unsettled.push(text.trim().slice(0, 60));
            }
            return queryWithSettings(client, settings, text, params, plan);
          },
        },
        workspaceId: WS,
      });
      await fs.exists("/");
      await fs.writeFile("/d/c.txt", "c");
      await fs.appendFile("/d/c.txt", "c");
      await fs.writeFileWithBase("/d/c.txt", "ccc", {
        base: { content: "cc" },
      });
      await fs.writeFileWithBase("/d/new.txt", "n", { base: null });
      await fs.mkdir("/d/n");
      await fs.cp("/d/c.txt", "/d/c2.txt");
      await fs.mv("/d/c2.txt", "/d/c3.txt");
      await fs.chmod("/d/c3.txt", 0o600);
      await fs.utimes("/d/c3.txt", new Date(0), new Date(0));
      await fs.symlink("/d/c3.txt", "/d/l3");
      await fs.rm("/d/l3");
      await fs.rm("/d/n", { recursive: true });
      expect(unsettled).toEqual([]);
    });

    it("sees writes through other handles of the workspace", async () => {
      const { fs } = await handle({ statCacheMs: 1000 });
      const other = new PgFileSystem({ db: client, workspaceId: WS });
      await fs.readdir("/d");
      await other.writeFile("/d/a.txt", "changed!");
      expect((await fs.stat("/d/a.txt")).size).toBe(8);
      await fs.readdir("/d");
      await other.rm("/d/b.txt");
      expect(await fs.exists("/d/b.txt")).toBe(false);
    });

    it("keeps no listing that a concurrent write may have changed", async () => {
      const { fs } = await handle({ statCacheMs: 1000 });
      const other = new PgFileSystem({ db: client, workspaceId: WS });
      for (let i = 0; i < 10; i++) {
        await Promise.all([
          fs.readdir("/d"),
          other.writeFile("/d/a.txt", "x".repeat(i + 10)),
        ]);
        expect((await fs.stat("/d/a.txt")).size).toBe(i + 10);
      }
    });

    it("expires, and a write from outside is seen then", async () => {
      const { fs, counter } = await handle({ statCacheMs: 20 });
      await fs.readdir("/d");
      await client.query(
        `UPDATE fs_entries SET size_bytes = 99
         WHERE workspace_id = $1 AND path = (SELECT path FROM fs_entries
           WHERE workspace_id = $1 AND path::text LIKE '%.d.a_x2E_txt' LIMIT 1)`,
        [WS]
      );
      await Bun.sleep(30);
      counter.n = 0;
      expect((await fs.stat("/d/a.txt")).size).toBe(99);
      expect(counter.n).toBe(1);
    });

    it("refuses a bad statCacheMs", () => {
      for (const statCacheMs of [-1, 1001, Number.NaN, Infinity]) {
        expect(
          () => new PgFileSystem({ db: client, workspaceId: WS, statCacheMs })
        ).toThrow(RangeError);
      }
    });

    it("cuts just-bash's per-entry round trips", async () => {
      for (let i = 0; i < 10; i++) {
        await (await handle()).fs.writeFile(`/d/sub/f${i}.ts`, "x\n");
      }
      const counts = async (options: Partial<PgFileSystemOptions>) => {
        const { fs, counter } = await handle({ runIo: trustedIo, ...options });
        const bash = new Bash({
          fs,
          cwd: "/",
          customCommands: [createGrepCommand({ fs })],
        });
        const out: Record<string, { n: number; stdout: string }> = {};
        for (const cmd of [
          "du -s /d",
          "ls /d/sub/*.ts",
          "find /d -type f | wc -l",
          "cp /d/a.txt /d/c.txt",
          "mv /d/c.txt /d/e.txt",
          "echo y >> /d/e.txt; cat /d/e.txt",
          "cp -r /d/sub /e",
          "cat /d/e.txt; ls /e | wc -l",
        ]) {
          counter.n = 0;
          const r = await bash.exec(cmd);
          out[cmd] = { n: counter.n, stdout: r.stdout };
        }
        await bash.exec("rm -r /e /d/e.txt");
        return out;
      };
      const before = await counts({});
      const after = await counts({ commandDirs: false, statCacheMs: 1000 });
      for (const cmd of Object.keys(before)) {
        expect(after[cmd]!.stdout).toBe(before[cmd]!.stdout);
      }
      expect(before["du -s /d"]!.n).toBeGreaterThan(15);
      expect(after["du -s /d"]!.n).toBeLessThanOrEqual(4);
      expect(before["ls /d/sub/*.ts"]!.n).toBeGreaterThan(15);
      expect(after["ls /d/sub/*.ts"]!.n).toBeLessThanOrEqual(1);
      // cp and mv stat each path twice: the second answer comes from the
      // first. cp -r lists, then stats each entry.
      expect(before["cp /d/a.txt /d/c.txt"]!.n).toBeGreaterThan(6);
      expect(after["cp /d/a.txt /d/c.txt"]!.n).toBeLessThanOrEqual(3);
      expect(before["mv /d/c.txt /d/e.txt"]!.n).toBeGreaterThan(6);
      expect(after["mv /d/c.txt /d/e.txt"]!.n).toBeLessThanOrEqual(4);
      // The redirect's bytes append in one statement each (empty, then y).
      expect(after["echo y >> /d/e.txt; cat /d/e.txt"]!.stdout).toBe("aaay\n");
      expect(after["echo y >> /d/e.txt; cat /d/e.txt"]!.n).toBeLessThanOrEqual(
        4
      );
      expect(before["cp -r /d/sub /e"]!.n).toBeGreaterThan(15);
      expect(after["cp -r /d/sub /e"]!.n).toBeLessThanOrEqual(8);
    });
  });

  describe("realpath", () => {
    it("answers from the cache as an uncached handle does", async () => {
      await (await handle()).fs.symlink("/d/link", "/d/link2");
      const paths = [
        "/",
        "/d",
        "/d/a.txt",
        "/d/link",
        "/d/link2",
        "/d/sub",
        "/d/none",
      ];
      const answer = (fs: PgFileSystem) =>
        Promise.all(paths.map((p) => fs.realpath(p).then((r) => r, String)));
      const plain = await answer((await handle()).fs);
      const { fs, counter } = await handle({ statCacheMs: 1000 });
      await fs.readdir("/d");
      await fs.readdir("/");
      counter.n = 0;
      expect(await answer(fs)).toEqual(plain);
      expect(plain[2]).toBe("/d/a.txt");
      expect(plain[4]).toBe("/d/a.txt");
      expect(plain[6]).toContain("ENOENT");
      // Only the two symlinks need a statement each.
      expect(counter.n).toBe(2);
    });
  });

  describe("listings", () => {
    /** A tree with depth, a symlinked directory and an empty directory. */
    async function tree(fs: PgFileSystem): Promise<void> {
      await fs.writeFiles(
        [
          "/t/a.txt",
          "/t/b/c.txt",
          "/t/b/d/e.txt",
          "/t/b/d/f/g.txt",
          "/t/h/i.txt",
        ].map((path) => ({ path, content: path }))
      );
      await fs.mkdir("/t/empty");
      await fs.symlink("/t/b", "/t/to-b");
    }

    /** What `bash` prints for each command. */
    async function outputs(fs: PgFileSystem, commands: string[]) {
      const bash = new Bash({ fs, cwd: "/" });
      const out: Record<string, string> = {};
      for (const cmd of commands) {
        const r = await bash.exec(cmd);
        out[cmd] = `${r.exitCode}|${r.stdout}|${r.stderr}`;
      }
      return out;
    }

    const WALKS = [
      "ls -R /t",
      "find /t | sort",
      "find /t -type f | sort",
      "du -a /t | sort -k2",
      "ls /t/to-b /t/to-b/d",
      "find /t/to-b/ | sort",
      "ls /t/empty /t/b/d/f",
    ];

    it("answers readdir from a cached listing, and sees writes", async () => {
      const plain = await handle();
      const cached = await handle({ statCacheMs: 1000 });
      await cached.fs.readdir("/d");
      cached.counter.n = 0;
      expect(await cached.fs.readdir("/d")).toEqual(
        await plain.fs.readdir("/d")
      );
      expect(await cached.fs.readdirWithFileTypes("/d")).toEqual(
        await plain.fs.readdirWithFileTypes("/d")
      );
      expect(await cached.fs.readdirWithStats("/d")).toEqual(
        await plain.fs.readdirWithStats("/d")
      );
      expect(cached.counter.n).toBe(0);
      await cached.fs.writeFile("/d/c.txt", "c");
      expect(await cached.fs.readdir("/d")).toContain("c.txt");
    });

    it("lists a walked subtree in one statement, the same as without", async () => {
      await tree((await handle()).fs);
      const plain = await handle({ runIo: trustedIo });
      const cached = await handle({ runIo: trustedIo, statCacheMs: 1000 });
      const want = await outputs(plain.fs, WALKS);
      const got = await outputs(cached.fs, WALKS);
      expect(got).toEqual(want);

      const walk = await handle({
        runIo: trustedIo,
        statCacheMs: 1000,
        commandDirs: false,
      });
      const bash = new Bash({ fs: walk.fs, cwd: "/" });
      await bash.exec("ls -R /t");
      // stat /t, its listing, then the whole subtree with /t/b's listing.
      expect(walk.counter.n).toBeLessThanOrEqual(3);
      walk.counter.n = 0;
      await bash.exec("find /t -type f");
      expect(walk.counter.n).toBe(0);
    });

    it("walks the same on a fork with deletions, under a rootDir and mounts", async () => {
      const base = (await handle()).fs;
      await tree(base);
      await base.fork("walk-fork");
      const fork = new PgFileSystem({
        db: client,
        workspaceId: WS,
        version: "walk-fork",
      });
      await fork.rm("/t/b/d", { recursive: true });
      await fork.writeFile("/t/b/d2/x.txt", "x");
      for (const options of [
        { version: "walk-fork" },
        { rootDir: "/t/b" },
        { mount: [{ path: "/t/b" }, { path: "/t/h", readonly: true }] },
        { exclude: ["**/f"] },
      ] as Partial<PgFileSystemOptions>[]) {
        const walks =
          options.rootDir === undefined
            ? WALKS
            : ["ls -R /", "find / | sort", "du -a / | sort -k2"];
        const plain = await handle({ runIo: trustedIo, ...options });
        const cached = await handle({
          runIo: trustedIo,
          statCacheMs: 1000,
          ...options,
        });
        expect(await outputs(cached.fs, walks)).toEqual(
          await outputs(plain.fs, walks)
        );
      }
    });

    it("lists children alone under a subtree past WALK_PREFETCH_ROWS", async () => {
      const seed = (await handle()).fs;
      await seed.writeFiles(
        Array.from({ length: WALK_PREFETCH_ROWS + 1 }, (_, i) => ({
          path: `/big/many/f${i}`,
          content: "",
        }))
      );
      await seed.writeFile("/big/small/x", "x");
      const { fs, counter } = await handle({ statCacheMs: 1000 });
      expect(await fs.readdir("/big")).toEqual(["many", "small"]);
      expect(await fs.readdir("/big/many")).toHaveLength(
        WALK_PREFETCH_ROWS + 1
      );
      expect(await fs.readdir("/big/small")).toEqual(["x"]);
      // Each listing its own statement; /big's size was counted once.
      expect(counter.n).toBe(3);
      counter.n = 0;
      expect(await fs.exists("/big/many/f7")).toBe(true);
      expect(counter.n).toBe(0);
    });
  });

  describe("prefetchFiles", () => {
    it("fetches many files in one statement for the reads that follow", async () => {
      const plain = await handle();
      const { fs, counter } = await handle({ statCacheMs: 1000 });
      await fs.prefetchFiles([
        "/d/a.txt",
        "/d/b.txt",
        "/d/sub",
        "/d/none",
        "/d/link",
      ]);
      expect(counter.n).toBe(1);
      counter.n = 0;
      expect(await fs.readFile("/d/a.txt")).toBe("aaa");
      expect(await fs.readFileBuffer("/d/b.txt")).toEqual(
        await plain.fs.readFileBuffer("/d/b.txt")
      );
      await expect(fs.readFile("/d/sub")).rejects.toMatchObject({
        code: "EISDIR",
      });
      await expect(fs.readFileBuffer("/d/none")).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(counter.n).toBe(0);
      // A symlink is left to its read.
      expect(await fs.readFile("/d/link")).toBe("aaa");
      await fs.writeFile("/d/a.txt", "new");
      expect(await fs.readFile("/d/a.txt")).toBe("new");
    });

    it("frees a batch on release, and every cache once it has expired", async () => {
      const { fs, counter } = await handle({ statCacheMs: 50 });
      const release = await fs.prefetchFiles(["/d/a.txt", "/d/b.txt"]);
      release();
      counter.n = 0;
      expect(await fs.readFile("/d/a.txt")).toBe("aaa");
      expect(counter.n).toBe(1);

      await fs.readdir("/d");
      await fs.prefetchFiles(["/d/a.txt", "/d/b.txt"]);
      await new Promise((resolve) => {
        setTimeout(resolve, 80);
      });
      counter.n = 0;
      expect(await fs.exists("/d/b.txt")).toBe(true);
      expect(await fs.readFile("/d/b.txt")).toBe("bb");
      expect(counter.n).toBe(2);
    });

    it("leaves files over maxReadSize, and handles without the cache, to their reads", async () => {
      const small = await handle({ statCacheMs: 1000, maxReadSize: 2 });
      await small.fs.prefetchFiles(["/d/a.txt", "/d/b.txt"]);
      await expect(small.fs.readFile("/d/a.txt")).rejects.toMatchObject({
        code: "E2BIG",
      });
      expect(await small.fs.readFile("/d/b.txt")).toBe("bb");
      expect(
        new TextDecoder().decode(await small.fs.readFileBuffer("/d/a.txt"))
      ).toBe("aaa");

      const off = await handle();
      await off.fs.prefetchFiles([
        "/d/a.txt",
        "/d/b.txt",
        "/bin/x",
        "",
        "/dev/null",
      ]);
      expect(off.counter.n).toBe(0);
    });

    it("createReadCommands prints what the built-ins print, in fewer round trips", async () => {
      const commands = [
        "cat /d/a.txt /d/b.txt",
        "cat -n /d/a.txt /d/link",
        "wc -l /d/a.txt /d/b.txt",
        "head -n 1 /d/a.txt /d/b.txt",
        "tail -c 2 /d/a.txt /d/b.txt",
        "cat /d/a.txt /d/none /d/sub; echo $?",
        "diff /d/a.txt /d/b.txt; echo $?",
        "echo in | cat - /d/b.txt",
        "cd /d && cat a.txt b.txt -- link",
        "ls /d | xargs -I{} echo {}",
        "find /d -type f | xargs cat",
        "md5sum /d/a.txt /d/b.txt",
        // Binary output stays bytes through the nested shell.
        "cat /d/bin /d/a.txt | od -c",
        "head -c 3 /d/bin /d/bin | od -An -tx1",
        "cat /d/bin > /d/copy; od -c /d/copy; cat /d/bin >> /d/copy; od -c /d/copy",
      ];
      const run = async (wrap: boolean) => {
        const { fs, counter } = await handle({
          runIo: trustedIo,
          statCacheMs: 1000,
          commandDirs: false,
        });
        const bash = new Bash({
          fs,
          cwd: "/",
          customCommands: wrap ? createReadCommands({ fs }) : [],
        });
        const out: Record<string, { text: string; n: number }> = {};
        for (const cmd of commands) {
          counter.n = 0;
          const r = await bash.exec(cmd);
          out[cmd] = {
            text: `${r.exitCode}|${r.stdout}|${r.stderr}`,
            n: counter.n,
          };
        }
        await bash.exec("rm -f /d/copy");
        return out;
      };
      await (
        await handle()
      ).fs.writeFile("/d/bin", new Uint8Array([0, 1, 255, 254, 195, 10]));
      const before = await run(false);
      const after = await run(true);
      for (const cmd of commands) {
        expect(after[cmd]!.text).toBe(before[cmd]!.text);
        expect(after[cmd]!.n).toBeLessThanOrEqual(before[cmd]!.n);
      }
      expect(after["cat /d/a.txt /d/b.txt"]!.n).toBe(1);
      expect(after["find /d -type f | xargs cat"]!.n).toBeLessThan(
        before["find /d -type f | xargs cat"]!.n
      );
    });
  });
});

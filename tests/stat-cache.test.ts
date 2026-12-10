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
  trustedIo,
} from "../lib/adapters/just-bash/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { queryWithSettings } from "../lib/core/tx-settings.js";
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
        await fs.readdir("/d");
        await write();
        expect({ name, got: await check() }).toEqual({ name, got: want });
      }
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
        ]) {
          counter.n = 0;
          const r = await bash.exec(cmd);
          out[cmd] = { n: counter.n, stdout: r.stdout };
        }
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
    });
  });
});

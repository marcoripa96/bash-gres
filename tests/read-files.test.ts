import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { FsError } from "../lib/core/index.js";
import type {
  PgFileSystemOptions,
  SqlClient,
  SqlParam,
} from "../lib/core/index.js";
import { queryWithSettings } from "../lib/core/tx-settings.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";

const WS = "read-files-test";

/**
 * Counts statements; a transaction counts as BEGIN + COMMIT, a read sent
 * with its settings (`queryWithSettings`) as one.
 */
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
    queryWithSettings: (settings, text, params) => {
      counter.n++;
      return queryWithSettings(inner, settings, text, params);
    },
  };
}

async function expectFsError(p: Promise<unknown>, code: string, path?: string) {
  await expect(p).rejects.toBeInstanceOf(FsError);
  await expect(p).rejects.toMatchObject(
    path === undefined ? { code } : { code, path }
  );
}

describe.each(TEST_ADAPTERS)("readFiles [%s]", (_name, factory) => {
  let client: SqlClient;
  let teardown: () => Promise<void>;

  beforeAll(async () => {
    await ensureSetup();
    const test = factory();
    client = test.client;
    teardown = test.teardown;
  });

  afterAll(async () => {
    await teardown();
  });

  beforeEach(async () => {
    await resetWorkspace(client, WS);
  });

  async function open(
    opts: Partial<PgFileSystemOptions> = {},
    db: SqlClient = client
  ) {
    const fs = new PgFileSystem({ db, workspaceId: WS, ...opts });
    await fs.init();
    return fs;
  }

  /** A handle on `WS` whose statements are counted, version id cached. */
  async function counted(opts: Partial<PgFileSystemOptions> = {}) {
    const counter = { n: 0 };
    const fs = new PgFileSystem({
      db: counting(client, counter),
      workspaceId: WS,
      ...opts,
    });
    await fs.exists("/");
    counter.n = 0;
    return { fs, counter };
  }

  it("returns what readFile returns, in input order", async () => {
    const fs = await open();
    const bin = new Uint8Array([104, 105, 0, 255]);
    await fs.writeFiles([
      { path: "/a.txt", content: "alpha" },
      { path: "/src/b.ts", content: "export {}" },
      { path: "/src/empty", content: "" },
      { path: "/bin", content: bin },
    ]);
    await fs.symlink("b.ts", "/src/rel-link");
    await fs.symlink("/a.txt", "/abs-link");
    await fs.symlink("/src/rel-link", "/chain");

    const paths = [
      "/src/b.ts",
      "/a.txt",
      "/dev/null",
      "/src/empty",
      "/bin",
      "/src/rel-link",
      "/abs-link",
      "/chain",
      "/a.txt",
      "src/../a.txt",
    ];
    const expected = await Promise.all(paths.map((p) => fs.readFile(p)));
    expect(await fs.readFiles(paths)).toEqual(expected);
    expect(expected.slice(0, 2)).toEqual(["export {}", "alpha"]);
    expect(await fs.readFiles([])).toEqual([]);
  });

  it("reads overwrites and deletions as the current version sees them", async () => {
    const fs = await open();
    await fs.writeFiles([
      { path: "/keep", content: "v1" },
      { path: "/gone", content: "x" },
    ]);
    const child = await fs.fork("child");
    await child.writeFile("/keep", "v2");
    await child.rm("/gone");

    expect(await child.readFiles(["/keep"])).toEqual(["v2"]);
    expect(await fs.readFiles(["/keep", "/gone"])).toEqual(["v1", "x"]);
    await expectFsError(child.readFiles(["/keep", "/gone"]), "ENOENT", "/gone");
  });

  it("fails like readFile: the earliest failing path's error", async () => {
    await (await open()).writeFile("/secret", "s");
    const fs = await open({ maxReadSize: 4, exclude: ["/secret"] });
    await fs.writeFiles([
      { path: "/ok", content: "ok" },
      { path: "/big", content: "too big" },
      { path: "/dir/f", content: "f" },
    ]);
    await fs.symlink("/loop-b", "/loop-a");
    await fs.symlink("/loop-a", "/loop-b");
    await fs.symlink("/missing", "/dangling");

    await expectFsError(fs.readFiles(["/ok", "/nope"]), "ENOENT", "/nope");
    await expectFsError(fs.readFiles(["/ok", "/dir"]), "EISDIR", "/dir");
    await expectFsError(fs.readFiles(["/ok", "/big"]), "E2BIG", "/big");
    await expectFsError(fs.readFiles(["/loop-a"]), "ELOOP", "/loop-a");
    await expectFsError(fs.readFiles(["/dangling"]), "ENOENT", "/dangling");
    await expectFsError(fs.readFiles(["/ok", "/secret"]), "ENOENT", "/secret");
    await expectFsError(
      fs.readFiles(["/ok", "/dir", "/nope"]),
      "EISDIR",
      "/dir"
    );
  });

  it("throws the first failing path's error, however it was found", async () => {
    const fs = await open();
    await fs.writeFiles([{ path: "/dir/f", content: "f" }]);
    await fs.symlink("/dir", "/to-dir");

    // /to-dir fails a round after /nope does: it still wins, being first.
    await expectFsError(
      fs.readFiles(["/to-dir", "/nope"]),
      "EISDIR",
      "/to-dir"
    );
    // A path refused before any query does not jump the queue.
    await expectFsError(
      fs.readFiles(["/nope", "/bad\0path"]),
      "ENOENT",
      "/nope"
    );
    await expect(fs.readFiles(["/bad\0path", "/nope"])).rejects.toThrow(
      /null bytes/u
    );
  });

  it("reads bytes like readFileBuffer", async () => {
    const fs = await open({ maxReadSize: 2 });
    const bin = new Uint8Array([0xff, 0xfe, 0, 0x80]);
    await fs.writeFiles([
      { path: "/bin", content: bin },
      { path: "/text", content: "héllo" },
      { path: "/empty", content: "" },
    ]);
    await fs.symlink("/bin", "/bin-link");

    const paths = ["/bin", "/text", "/dev/null", "/empty", "/bin-link"];
    const expected = await Promise.all(paths.map((p) => fs.readFileBuffer(p)));
    const out = await fs.readFilesBuffer(paths);
    expect(out.map((b) => [...b])).toEqual(expected.map((b) => [...b]));
    expect([...out[0]!]).toEqual([...bin]);
    // readFileBuffer ignores maxReadSize, and so does its batch.
    await expectFsError(fs.readFiles(["/bin"]), "E2BIG", "/bin");
    await expectFsError(fs.readFilesBuffer(["/nope"]), "ENOENT", "/nope");
  });

  it("sees only mounted paths", async () => {
    const fs = await open();
    await fs.writeFiles([
      { path: "/users/u1/a", content: "mine" },
      { path: "/users/u2/a", content: "theirs" },
    ]);
    const scoped = await open({ mount: [{ path: "/users/u1" }] });
    expect(await scoped.readFiles(["/users/u1/a"])).toEqual(["mine"]);
    await expectFsError(scoped.readFiles(["/users/u2/a"]), "ENOENT");
  });

  it("reads relative to a versioned root and inside transaction()", async () => {
    const fs = await open();
    await fs.mkdir("/proj", { versioned: true });
    const proj = await fs.versioned("/proj");
    await proj.writeFiles([
      { path: "/a", content: "A" },
      { path: "/b", content: "B" },
    ]);
    expect(await proj.readFiles(["/b", "/a"])).toEqual(["B", "A"]);

    await fs.writeFile("/x", "old");
    const seen = await fs.transaction(async (tx) => {
      await tx.writeFile("/x", "new");
      return tx.readFiles(["/x"]);
    });
    expect(seen).toEqual(["new"]);
  });

  it("reads a large batch in one statement", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({
      path: `/d${i % 7}/f${i}.md`,
      content: `# file ${i}\n`.repeat(20),
    }));
    await (await open()).writeFiles(files);

    const { fs, counter } = await counted();
    const out = await fs.readFiles(files.map((f) => f.path));
    expect(out).toEqual(files.map((f) => f.content));
    expect(counter.n).toBe(1);
  });

  it("costs one statement, on a read-only handle and when cold", async () => {
    const files = Array.from({ length: 50 }, (_, i) => ({
      path: `/f${i}`,
      content: String(i),
    }));
    await (await open()).writeFiles(files);
    const paths = files.map((f) => f.path);

    const ro = await counted({ permissions: { read: true, write: false } });
    expect(await ro.fs.readFiles(paths)).toEqual(files.map((f) => f.content));
    expect(ro.counter.n).toBe(1);

    const counter = { n: 0 };
    const cold = new PgFileSystem({
      db: counting(client, counter),
      workspaceId: WS,
    });
    expect(await cold.readFiles(paths)).toEqual(files.map((f) => f.content));
    expect(counter.n).toBe(1); // the read resolves the version itself
  });

  it("loads a tree cold in two statements: walk, then readFiles", async () => {
    const files = Array.from({ length: 120 }, (_, i) => ({
      path: `/site/p${i % 12}/${i % 2 ? "index.md" : "page.json"}${i}`,
      content: `page ${i}`,
    }));
    await (await open()).writeFiles(files);

    const { fs, counter } = await counted();
    const entries = (await fs.walk("/site")).filter((e) => e.isFile);
    const texts = await fs.readFiles(entries.map((e) => e.path));
    expect(texts.sort()).toEqual(files.map((f) => f.content).sort());
    expect(counter.n).toBe(2);
  });

  it("splits past 1000 paths and follows symlinks in another round", async () => {
    const files = Array.from({ length: 1001 }, (_, i) => ({
      path: `/f${i}`,
      content: String(i),
    }));
    const w = await open();
    await w.writeFiles(files);
    await w.symlink("/f1", "/link");

    const { fs, counter } = await counted();
    expect(await fs.readFiles(files.map((f) => f.path))).toEqual(
      files.map((f) => f.content)
    );
    expect(counter.n).toBe(2);

    counter.n = 0;
    expect(await fs.readFiles(["/f0", "/link"])).toEqual(["0", "1"]);
    expect(counter.n).toBe(2);
  });

  it("splits content past the byte budget, always shipping one file", async () => {
    const MiB = 1024 * 1024;
    const files = ["a", "b", "c"].map((n) => ({
      path: `/${n}`,
      content: n.repeat(9 * MiB),
    }));
    await (await open({ maxFileSize: 10 * MiB })).writeFiles(files);

    const { fs, counter } = await counted();
    const out = await fs.readFiles(files.map((f) => f.path));
    expect(out.map((c) => c.length)).toEqual([9 * MiB, 9 * MiB, 9 * MiB]);
    expect(out.map((c) => c[0])).toEqual(["a", "b", "c"]);
    // 16 MiB budget: a and b ship (b starts at 9 MiB), c needs a second one.
    expect(counter.n).toBe(2);
  });
});

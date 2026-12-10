import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { FsError, FsQuotaError } from "../lib/core/index.js";
import type {
  PgFileSystemOptions,
  SqlClient,
  SqlParam,
} from "../lib/core/index.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";

const WS = "write-files-test";

/** Counts statements; a transaction counts as BEGIN + COMMIT. */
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
  };
}

async function expectFsError(p: Promise<unknown>, code: string, path?: string) {
  await expect(p).rejects.toBeInstanceOf(FsError);
  await expect(p).rejects.toMatchObject(
    path === undefined ? { code } : { code, path }
  );
}

describe.each(TEST_ADAPTERS)("writeFiles [%s]", (_name, factory) => {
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

  it("writes new files, creating parents, and reports what it did", async () => {
    const fs = await open();
    await fs.writeFile("/a.txt", "old");
    const bin = new Uint8Array([0, 1, 2, 255]);

    const r = await fs.writeFiles([
      { path: "/a.txt", content: "new" },
      { path: "/src/lib/x.ts", content: "export {}" },
      { path: "/src/y.bin", content: bin },
      { path: "/src/lib/empty", content: "" },
    ]);

    expect(r).toEqual({
      created: ["/src/lib/empty", "/src/lib/x.ts", "/src/y.bin"],
      overwritten: ["/a.txt"],
      directories: ["/src", "/src/lib"],
    });
    expect(await fs.readFile("/a.txt")).toBe("new");
    expect(await fs.readFile("/src/lib/x.ts")).toBe("export {}");
    expect([...(await fs.readFileBuffer("/src/y.bin"))]).toEqual([...bin]);
    expect(await fs.readFile("/src/lib/empty")).toBe("");
    expect((await fs.stat("/src/lib")).isDirectory).toBe(true);
    expect((await fs.stat("/src/lib")).mode & 0o777).toBe(0o755);
    expect((await fs.stat("/src/y.bin")).mode & 0o777).toBe(0o644);
    expect((await fs.readdir("/src")).sort()).toEqual(["lib", "y.bin"]);
  });

  it("stores shared content once", async () => {
    const fs = await open();
    await fs.writeFiles([
      { path: "/a", content: "same" },
      { path: "/b", content: "same" },
    ]);
    const r = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM fs_blobs WHERE workspace_id = $1`,
      [WS]
    );
    expect(r.rows[0]!.n).toBe(1);
  });

  it("costs a fixed number of statements, whatever the batch size", async () => {
    const fs = await open();
    await fs.writeFile("/warm", "x");
    const statementsFor = async (n: number, dir: string) => {
      const counter = { n: 0 };
      const counted = await open({}, counting(client, counter));
      // A new file: the write caches the node count.
      await counted.writeFile(`${dir}-warm`, "x");
      counter.n = 0;
      await counted.writeFiles(
        Array.from({ length: n }, (_, i) => ({
          path: `${dir}/d${i % 3}/f${i}.txt`,
          content: `file ${i}`,
        }))
      );
      return counter.n;
    };
    expect(await statementsFor(200, "/big")).toBe(
      await statementsFor(3, "/small")
    );
  });

  it("writes nothing when one path is refused", async () => {
    const fs = await open();
    await fs.mkdir("/dir");
    await fs.writeFile("/file", "f");

    await expectFsError(
      fs.writeFiles([
        { path: "/ok.txt", content: "x" },
        { path: "/dir", content: "x" },
      ]),
      "EISDIR",
      "/dir"
    );
    await expectFsError(
      fs.writeFiles([
        { path: "/ok.txt", content: "x" },
        { path: "/file/child", content: "x" },
      ]),
      "ENOTDIR",
      "/file/child"
    );
    expect(await fs.exists("/ok.txt")).toBe(false);
  });

  it("refuses duplicate paths and a path that is another's parent", async () => {
    const fs = await open();
    await expectFsError(
      fs.writeFiles([
        { path: "/a", content: "1" },
        { path: "/b/../a", content: "2" },
      ]),
      "EINVAL"
    );
    await expectFsError(
      fs.writeFiles([
        { path: "/p", content: "1" },
        { path: "/p/q", content: "2" },
      ]),
      "ENOTDIR",
      "/p/q"
    );
    expect(await fs.exists("/a")).toBe(false);
    expect(await fs.exists("/p")).toBe(false);
  });

  it("replaces a symlink and recreates a removed parent", async () => {
    const fs = await open();
    await fs.writeFile("/target", "t");
    await fs.symlink("/target", "/link");
    await fs.mkdir("/gone");
    await fs.rm("/gone", { recursive: true });

    const r = await fs.writeFiles([
      { path: "/link", content: "plain" },
      { path: "/gone/again.txt", content: "back" },
    ]);
    expect(r.overwritten).toEqual(["/link"]);
    expect(r.directories).toEqual(["/gone"]);
    expect((await fs.lstat("/link")).isSymbolicLink).toBe(false);
    expect(await fs.readFile("/link")).toBe("plain");
    expect(await fs.readFile("/target")).toBe("t");
    expect(await fs.readFile("/gone/again.txt")).toBe("back");
  });

  it("returns an empty result for an empty batch and drops /dev/null", async () => {
    const fs = await open();
    expect(await fs.writeFiles([])).toEqual({
      created: [],
      overwritten: [],
      directories: [],
    });
    expect(
      await fs.writeFiles([
        { path: "/dev/null", content: "x" },
        { path: "/kept", content: "y" },
      ])
    ).toEqual({ created: ["/kept"], overwritten: [], directories: [] });
  });

  it("enforces maxFiles over the whole batch", async () => {
    const fs = await open({ maxFiles: 5 });
    await fs.writeFile("/one", "1");
    await expect(
      fs.writeFiles([
        { path: "/d/a", content: "a" },
        { path: "/d/b", content: "b" },
        { path: "/d/c", content: "c" },
        { path: "/d/e", content: "e" },
      ])
    ).rejects.toThrow(/Node limit reached/u);
    expect(await fs.exists("/d")).toBe(false);
    // Root + /one + /d + 2 files = 5.
    await fs.writeFiles([
      { path: "/d/a", content: "a" },
      { path: "/d/b", content: "b" },
    ]);
    await expect(fs.writeFile("/more", "m")).rejects.toThrow(/Node limit/u);
  });

  it("enforces the workspace byte quota, counting shared content once", async () => {
    const fs = await open({ maxWorkspaceBytes: 10 });
    await fs.writeFiles([
      { path: "/a", content: "12345" },
      { path: "/b", content: "12345" },
    ]);
    const refused = fs.writeFiles([
      { path: "/c", content: "123" },
      { path: "/d", content: "abcd" },
    ]);
    await expect(refused).rejects.toBeInstanceOf(FsQuotaError);
    await expect(refused).rejects.toMatchObject({ path: "/d" });
    expect(await fs.exists("/c")).toBe(false);
  });

  it("refuses a frozen version", async () => {
    const fs = await open();
    await fs.writeFile("/a", "1");
    await fs.freeze();
    await expectFsError(fs.writeFiles([{ path: "/b", content: "2" }]), "EPERM");
  });

  it("respects mounts and excludes", async () => {
    const root = await open();
    await root.mkdir("/users/u1", { recursive: true });
    await root.mkdir("/general");
    const scoped = await open({
      mount: [{ path: "/users/u1" }, { path: "/general", readonly: true }],
    });
    await scoped.writeFiles([{ path: "/users/u1/x/y.txt", content: "ok" }]);
    expect(await root.readFile("/users/u1/x/y.txt")).toBe("ok");
    await expectFsError(
      scoped.writeFiles([
        { path: "/users/u1/z", content: "ok" },
        { path: "/general/no", content: "x" },
      ]),
      "EACCES"
    );
    expect(await root.exists("/users/u1/z")).toBe(false);

    const excluded = await open({ exclude: ["**/secret"] });
    await expect(
      excluded.writeFiles([{ path: "/a/secret", content: "x" }])
    ).rejects.toBeInstanceOf(FsError);
  });

  it("is part of an fs.transaction()", async () => {
    const fs = await open();
    await expect(
      fs.transaction(async (tx) => {
        await tx.writeFiles([{ path: "/t1", content: "1" }]);
        expect(await tx.readFile("/t1")).toBe("1");
        throw new Error("rollback");
      })
    ).rejects.toThrow("rollback");
    expect(await fs.exists("/t1")).toBe(false);
  });

  it("keeps a fixed statement count with chunking on", async () => {
    const statementsFor = async (n: number, dir: string) => {
      const counter = { n: 0 };
      const fs = await open(
        { chunking: { maxTokens: 16 } },
        counting(client, counter)
      );
      await fs.writeFile("/warm", "x");
      counter.n = 0;
      await fs.writeFiles(
        Array.from({ length: n }, (_, i) => ({
          path: `${dir}/f${i}.md`,
          content: `# ${dir} file ${i}\n\n${"body ".repeat(10)}\n\n## Part\n\nmore ${i}\n`,
        }))
      );
      return counter.n;
    };
    expect(await statementsFor(100, "/big")).toBe(
      await statementsFor(2, "/small")
    );
    const chunks = await client.query<{ n: number }>(
      `SELECT count(DISTINCT blob_hash)::int AS n FROM fs_blob_chunks WHERE workspace_id = $1`,
      [WS]
    );
    // 100 + 2 batch files, plus "/warm".
    expect(chunks.rows[0]!.n).toBe(103);
    const fs = await open({ chunking: { maxTokens: 16 } });
    expect((await fs.readFileChunks("/big/f7.md")).length).toBeGreaterThan(1);
  });

  it("keeps a fixed statement count with a byte quota", async () => {
    const statementsFor = async (n: number, dir: string) => {
      const counter = { n: 0 };
      const fs = await open(
        { maxWorkspaceBytes: 1_000_000 },
        counting(client, counter)
      );
      await fs.writeFile("/warm", "x");
      counter.n = 0;
      await fs.writeFiles(
        Array.from({ length: n }, (_, i) => ({
          path: `${dir}/f${i}`,
          content: `${dir} ${i}`,
        }))
      );
      return counter.n;
    };
    expect(await statementsFor(100, "/big")).toBe(
      await statementsFor(2, "/small")
    );
  });

  it("does not deadlock with writeFile under a byte quota", async () => {
    const fs = await open({ maxWorkspaceBytes: 10_000_000 });
    await fs.mkdir("/d");
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        i % 2 === 0
          ? fs.writeFiles([
              { path: `/d/batch${i}/a`, content: `a${i}` },
              { path: `/d/batch${i}/b`, content: `b${i}` },
            ])
          : fs.writeFile(`/d/single${i}/x`, `x${i}`)
      )
    );
    expect((await fs.readdir("/d")).length).toBe(8);
  });

  it("applies writeFile's size and depth limits", async () => {
    const fs = await open({ maxFileSize: 4, maxDepth: 3 });
    await expect(
      fs.writeFiles([
        { path: "/a", content: "ok" },
        { path: "/b", content: "too big" },
      ])
    ).rejects.toThrow(/File too large/u);
    await expect(
      fs.writeFiles([{ path: "/a/b/c/d", content: "x" }])
    ).rejects.toThrow(/Path too deep/u);
    expect(await fs.exists("/a")).toBe(false);
  });

  it("is refused on a read-only handle", async () => {
    await open();
    const ro = new PgFileSystem({
      db: client,
      workspaceId: WS,
      permissions: { read: true, write: false },
    });
    await expectFsError(ro.writeFiles([{ path: "/x", content: "1" }]), "EPERM");
  });

  it("refuses to write over the root", async () => {
    const fs = await open();
    await expectFsError(
      fs.writeFiles([{ path: "/", content: "x" }]),
      "EISDIR",
      "/"
    );
  });

  it("reports paths relative to a versioned() handle", async () => {
    const root = await open();
    await root.mkdir("/a/proj", { recursive: true, versioned: true });
    const proj = await root.versioned("/a/proj");
    const r = await proj.writeFiles([
      { path: "/x/one.txt", content: "1" },
      { path: "/two.txt", content: "2" },
    ]);
    expect(r).toEqual({
      created: ["/two.txt", "/x/one.txt"],
      overwritten: [],
      directories: ["/x"],
    });
    expect(await proj.readFile("/x/one.txt")).toBe("1");
    expect(await proj.readdir("/")).toEqual(
      expect.arrayContaining(["x", "two.txt"])
    );
  });

  it("writes into a forked version only", async () => {
    const main = await open();
    await main.writeFile("/shared", "base");
    const feature = await main.fork("feature");
    await feature.writeFiles([
      { path: "/shared", content: "changed" },
      { path: "/new/file", content: "n" },
    ]);
    expect(await main.readFile("/shared")).toBe("base");
    expect(await main.exists("/new")).toBe(false);
    expect(await feature.readFile("/shared")).toBe("changed");
  });
});

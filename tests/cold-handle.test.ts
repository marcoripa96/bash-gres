import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import {
  VERSION_ID_PLACEHOLDER,
  splitWith,
  withVersionResolution,
} from "../lib/core/filesystem/internals/version-resolve.js";
import { dropWorkspace } from "../lib/core/index.js";
import { queryWithSettings } from "../lib/core/tx-settings.js";
import type {
  PgFileSystemOptions,
  SqlClient,
  SqlParam,
} from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";

const WS = "cold-handle";
const FRESH_WS = "cold-handle-never-initialized";
const GONE = /does not exist in workspace/u;

/**
 * Round trips as the driver sees them: a statement, a statement sent with
 * its settings (`queryWithSettings`, pipelined: one), and a transaction's
 * BEGIN and COMMIT (two).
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

describe.each(TEST_ADAPTERS)("cold handle [%s]", (_name, factory) => {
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
    await resetWorkspace(client, FRESH_WS);
    const prep = new PgFileSystem({ db: client, workspaceId: WS });
    await prep.init();
    await prep.writeFiles([
      { path: "/d/a.txt", content: "hello\n" },
      { path: "/d/b.txt", content: "b\n" },
      { path: "/d/sub/c.txt", content: "c\n" },
      { path: "/e/x.txt", content: "x\n" },
    ]);
    await prep.symlink("/d/a.txt", "/d/link");
  });

  /** A new handle, and the round trips its calls cost. */
  function cold(options: Partial<PgFileSystemOptions> = {}): {
    fs: PgFileSystem;
    counter: { n: number };
  } {
    const counter = { n: 0 };
    const fs = new PgFileSystem({
      db: counting(client, counter),
      workspaceId: WS,
      ...options,
    });
    return { fs, counter };
  }

  async function roundTrips(
    op: (fs: PgFileSystem) => Promise<unknown>,
    options: Partial<PgFileSystemOptions> = {}
  ): Promise<{ cold: number; warm: number }> {
    const a = cold(options);
    await op(a.fs);
    const b = cold(options);
    await b.fs.stat("/d");
    b.counter.n = 0;
    await op(b.fs);
    return { cold: a.counter.n, warm: b.counter.n };
  }

  const reads: [string, (fs: PgFileSystem) => Promise<unknown>][] = [
    ["exists", (fs) => fs.exists("/d/a.txt")],
    ["stat", (fs) => fs.stat("/d/a.txt")],
    ["lstat", (fs) => fs.lstat("/d/link")],
    ["readFile", (fs) => fs.readFile("/d/a.txt")],
    ["readFiles", (fs) => fs.readFiles(["/d/a.txt", "/e/x.txt"])],
    ["readFileBuffer", (fs) => fs.readFileBuffer("/d/a.txt")],
    ["readlink", (fs) => fs.readlink("/d/link")],
    ["readdir", (fs) => fs.readdir("/d")],
    ["readdirWithStats", (fs) => fs.readdirWithStats("/d")],
    ["walk", (fs) => fs.walk("/d")],
    ["glob", (fs) => fs.glob("/d/**/*.txt")],
    ["getUsage", (fs) => fs.getUsage()],
    ["listVersions", (fs) => fs.listVersions()],
    ["listHistory", (fs) => fs.listHistory({ limit: 10 })],
  ];

  for (const [name, op] of reads) {
    it(`${name}: one round trip on a new handle`, async () => {
      expect(await roundTrips(op)).toEqual({ cold: 1, warm: 1 });
    });
  }

  it("a read-only handle and a versionId handle read in one round trip", async () => {
    expect(
      await roundTrips((fs) => fs.readFile("/d/a.txt"), {
        permissions: { read: true, write: false },
      })
    ).toEqual({ cold: 1, warm: 1 });

    const ids = await new PgFileSystem({ db: client, workspaceId: WS })
      .listHistory({ limit: 1 })
      .then((h) => h.entries[0]!.versionId);
    const { fs, counter } = cold({
      versionId: ids,
      permissions: { read: true, write: false },
    });
    expect(await fs.readFile("/d/a.txt")).toBe("hello\n");
    expect(counter.n).toBe(1);
    expect(fs.version).toBe("main");
  });

  const writes: [string, (fs: PgFileSystem) => Promise<unknown>][] = [
    ["writeFile new", (fs) => fs.writeFile(`/d/n${Math.random()}`, "n")],
    ["writeFile overwrite", (fs) => fs.writeFile("/d/a.txt", "o")],
    ["appendFile existing", (fs) => fs.appendFile("/d/b.txt", "more\n")],
    ["appendFile new", (fs) => fs.appendFile(`/d/ap${Math.random()}`, "x")],
    ["mkdir", (fs) => fs.mkdir(`/d/m${Math.random()}`)],
    ["mkdir -p", (fs) => fs.mkdir(`/p${Math.random()}/a`, { recursive: true })],
    ["rm -f missing", (fs) => fs.rm("/nope", { force: true })],
    ["cp file", (fs) => fs.cp("/d/a.txt", `/e/c${Math.random()}`)],
    ["cp -r", (fs) => fs.cp("/d", `/cp${Math.random()}`, { recursive: true })],
    [
      "writeFile missing parent",
      (fs) => fs.writeFile(`/new${Math.random()}/f.txt`, "n"),
    ],
    [
      "writeFiles",
      (fs) =>
        fs.writeFiles([
          { path: `/w${Math.random()}/1.txt`, content: "1" },
          { path: `/w${Math.random()}/2.txt`, content: "2" },
        ]),
    ],
    ["symlink", (fs) => fs.symlink("/d/a.txt", `/d/l${Math.random()}`)],
    ["link", (fs) => fs.link("/d/a.txt", `/d/h${Math.random()}`)],
    ["chmod", (fs) => fs.chmod("/d/a.txt", 0o600)],
  ];

  for (const [name, op] of writes) {
    it(`${name}: one round trip on a new handle`, async () => {
      expect(await roundTrips(op)).toEqual({ cold: 1, warm: 1 });
    });
  }

  it("rm and mv: one round trip on a new handle", async () => {
    const rm = cold();
    await rm.fs.rm("/d/sub", { recursive: true });
    expect(rm.counter.n).toBe(1);
    const mv = cold();
    await mv.fs.mv("/d/b.txt", "/e/b.txt");
    expect(mv.counter.n).toBe(1);
    const reader = new PgFileSystem({ db: client, workspaceId: WS });
    expect(await reader.exists("/d/sub")).toBe(false);
    expect(await reader.readFile("/e/b.txt")).toBe("b\n");
  });

  it("a handle that has only read copies and appends in one round trip", async () => {
    const { fs, counter } = cold();
    await fs.readFile("/d/a.txt");
    counter.n = 0;
    await fs.cp("/d/a.txt", "/e/copy.txt");
    expect(counter.n).toBe(1);
    counter.n = 0;
    await fs.appendFile("/e/new.txt", "x\n");
    expect(counter.n).toBe(1);
    expect(await fs.readFile("/e/copy.txt")).toBe("hello\n");
    expect(await fs.readFile("/e/new.txt")).toBe("x\n");
  });

  it("writeFile into a missing parent resolves the version once", async () => {
    const result = await roundTrips((fs) =>
      fs.writeFile(`/new${Math.random()}/f.txt`, "n")
    );
    expect(result.cold).toBe(result.warm);
  });

  it("a transaction resolves the version in its settings statement", async () => {
    const result = await roundTrips((fs) =>
      fs.transaction((tx) => tx.readFile("/d/a.txt"))
    );
    expect(result).toEqual({ cold: 4, warm: 4 });
  });

  it("a versioned root's handle reads and writes in one round trip", async () => {
    const parent = new PgFileSystem({ db: client, workspaceId: WS });
    await parent.mkdir("/proj", { versioned: true });
    const setupHandle = await parent.versioned("/proj");
    await setupHandle.writeFile("/f.txt", "p");

    const counter = { n: 0 };
    const scoped = await new PgFileSystem({
      db: counting(client, counter),
      workspaceId: WS,
    }).versioned("/proj");
    counter.n = 0;
    expect(await scoped.readFile("/f.txt")).toBe("p");
    expect(counter.n).toBe(1);

    const writer = await new PgFileSystem({
      db: counting(client, counter),
      workspaceId: WS,
    }).versioned("/proj");
    counter.n = 0;
    await writer.writeFile("/g.txt", "g");
    expect(counter.n).toBe(1);
    expect(await setupHandle.readFile("/g.txt")).toBe("g");
    // The parent's tree does not see the versioned root's write.
    expect(await parent.exists("/g.txt")).toBe(false);
  });

  it("keeps the missing-version error, for reads and writes", async () => {
    const message = `Version 'nope' does not exist in workspace '${WS}'. Call init() or fork() first.`;
    await expect(
      cold({ version: "nope" }).fs.readFile("/d/a.txt")
    ).rejects.toThrow(message);
    await expect(cold({ version: "nope" }).fs.readdir("/d")).rejects.toThrow(
      message
    );
    await expect(
      cold({ version: "nope" }).fs.writeFile("/d/z", "z")
    ).rejects.toThrow(message);
    await expect(cold({ version: "nope" }).fs.mkdir("/z")).rejects.toThrow(
      message
    );
    await expect(
      cold({ version: "nope" }).fs.rm("/nope", { force: true })
    ).rejects.toThrow(message);
    await expect(
      cold({ version: "nope" }).fs.cp("/d/a.txt", "/z")
    ).rejects.toThrow(message);
    await expect(
      cold({ version: "nope" }).fs.appendFile("/d/a.txt", "z")
    ).rejects.toThrow(message);

    const fresh = new PgFileSystem({ db: client, workspaceId: FRESH_WS });
    await expect(fresh.exists("/x")).rejects.toThrow(GONE);
    await expect(fresh.writeFile("/x", "x")).rejects.toThrow(GONE);
    await fresh.init();
    await fresh.writeFile("/x", "x");
    expect(await fresh.readFile("/x")).toBe("x");
  });

  it("keeps ENOTVERSIONED for a version root that does not exist", async () => {
    const { fs } = cold({ versionRoot: "/nowhere", rootDir: "/nowhere" });
    await expect(fs.readFile("/a")).rejects.toMatchObject({
      code: "ENOTVERSIONED",
    });
  });

  it("a write after the workspace was dropped fails and writes nothing", async () => {
    const { fs } = cold();
    await dropWorkspace(client, WS);
    await expect(fs.writeFile("/d/z", "z")).rejects.toThrow(GONE);
    await expect(fs.mkdir("/z")).rejects.toThrow(GONE);
    const rows = await client.query<{ n: number | string }>(
      "SELECT count(*) AS n FROM fs_entries WHERE workspace_id = $1",
      [WS]
    );
    expect(Number(rows.rows[0]!.n)).toBe(0);
  });

  it("enforces maxFiles on a new handle's one-statement writes", async () => {
    // Root, /d, /d/a.txt, /d/b.txt, /d/sub, /d/sub/c.txt, /e, /e/x.txt, /d/link
    const MAX = 9;
    const limit = /Node limit reached/u;
    await expect(
      cold({ maxFiles: MAX }).fs.writeFile("/d/n", "n")
    ).rejects.toThrow(limit);
    await expect(
      cold({ maxFiles: MAX }).fs.cp("/d/a.txt", "/d/n")
    ).rejects.toThrow(limit);
    await expect(
      cold({ maxFiles: MAX }).fs.appendFile("/d/n", "n")
    ).rejects.toThrow(limit);
    await expect(
      cold({ maxFiles: MAX }).fs.link("/d/a.txt", "/d/n")
    ).rejects.toThrow(limit);
    await expect(
      cold({ maxFiles: MAX }).fs.writeFiles([{ path: "/d/n", content: "n" }])
    ).rejects.toThrow(limit);
    await expect(
      cold({ maxFiles: MAX + 1 }).fs.cp("/d/sub", "/n", { recursive: true })
    ).rejects.toThrow(limit);
    const reader = new PgFileSystem({ db: client, workspaceId: WS });
    expect(await reader.exists("/d/n")).toBe(false);
    expect(await reader.exists("/n")).toBe(false);

    // An overwrite adds no node: it needs no count and goes through.
    const { fs, counter } = cold({ maxFiles: MAX });
    await fs.writeFile("/d/a.txt", "o");
    expect(counter.n).toBe(1);

    // One slot left: the first new file fits, the next is refused.
    const roomy = cold({ maxFiles: MAX + 1 });
    await roomy.fs.writeFile("/d/n", "n");
    expect(roomy.counter.n).toBe(1);
    await expect(roomy.fs.writeFile("/d/m", "m")).rejects.toThrow(limit);
  });

  it("counts nodes under mounts and excludes on a new handle", async () => {
    // Visible: root, /d, /d/a.txt, /d/b.txt, /d/link (sub excluded).
    const opts = {
      mount: [{ path: "/d" }],
      exclude: ["/d/sub"],
      maxFiles: 6,
    };
    const { fs, counter } = cold(opts);
    await fs.writeFile("/d/n", "n");
    expect(counter.n).toBe(1);
    await expect(cold(opts).fs.writeFile("/d/m", "m")).rejects.toThrow(
      /Node limit reached/u
    );
    expect(await cold(opts).fs.readdir("/d")).toEqual([
      "a.txt",
      "b.txt",
      "link",
      "n",
    ]);
  });
});

describe("withVersionResolution", () => {
  it("splits a WITH list from its main statement", () => {
    expect(
      splitWith(
        "WITH RECURSIVE a(x, y) AS (SELECT ')' AS p), b AS MATERIALIZED (SELECT 1) -- c\nSELECT * FROM a"
      )
    ).toEqual({
      recursive: true,
      ctes: "a(x, y) AS (SELECT ')' AS p), b AS MATERIALIZED (SELECT 1)",
      main: "SELECT * FROM a",
    });
    expect(splitWith("SELECT 1")).toBeNull();
  });

  it("replaces placeholder parameters and renumbers the rest", () => {
    const r = withVersionResolution(
      "SELECT $1, $2, $3, $12",
      [
        "ws",
        VERSION_ID_PLACEHOLDER,
        "x",
        ...Array.from({ length: 8 }, () => 0),
        "y",
      ],
      { kind: "label", workspaceId: "ws", rootLtree: "w_ws", label: "main" }
    );
    expect(r.text).toContain(
      "__bg_main AS (SELECT $1, (SELECT id FROM __bg_v), $2, $11)"
    );
    expect(r.params).toHaveLength(14);
    expect(r.params.slice(-3)).toEqual(["ws", "w_ws", "main"]);
  });
});

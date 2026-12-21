import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { setup } from "../lib/core/setup.js";
import type { TraceEvent } from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";
import type { SqlClient } from "./helpers.js";

const WS = "lock-order-test";

describe.each(TEST_ADAPTERS)("lock order [%s]", (_name, factory) => {
  let client: SqlClient;
  let teardown: () => Promise<void>;

  beforeAll(async () => {
    await ensureSetup();
    const test = factory();
    ({ client, teardown } = test);
  });

  afterAll(async () => {
    await teardown();
  });

  beforeEach(async () => {
    await resetWorkspace(client, WS);
  });

  /** A chat fork with two files that conflict with the published main. */
  async function diverged(): Promise<PgFileSystem> {
    const main = new PgFileSystem({
      db: client,
      workspaceId: WS,
      version: "main",
      historyRetention: "retain",
    });
    await main.init();
    await main.mkdir("/dir");
    await main.writeFile("/dir/doc.md", "# Title\n\nbody\n");
    await main.writeFile("/dir/q.sql", "select 1\n");
    const chat = await main.fork("chat");
    const other = await main.fork("other");
    await chat.writeFile("/dir/doc.md", "# Chat title\n\nbody\n");
    await chat.writeFile("/dir/q.sql", "select 2\n");
    await other.writeFile("/dir/doc.md", "# Main title\n\nbody\n");
    await other.writeFile("/dir/q.sql", "select 3\n");
    await other.promoteTo("main", { dropPrevious: true });
    return chat;
  }

  /**
   * Runs `write` on the merge's destination while the merge holds it (its
   * resolver is waiting), then lets the merge finish. Both must succeed, the
   * merge first. `prepare` runs on the writer before the merge starts. The
   * merge runs in a transaction: outside one its resolver runs with nothing
   * locked, inside one the destination row stays locked from the merge's
   * first statement to commit.
   */
  async function writeDuringMerge(
    write: (writer: PgFileSystem) => Promise<unknown>,
    prepare?: (writer: PgFileSystem) => Promise<unknown>,
    trace?: (e: TraceEvent) => void
  ): Promise<PgFileSystem> {
    const chat = await diverged();
    const writer = new PgFileSystem({
      db: client,
      workspaceId: WS,
      version: "chat",
      trace,
    });
    await prepare?.(writer);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resolverCalled!: () => void;
    const called = new Promise<void>((resolve) => {
      resolverCalled = resolve;
    });
    const order: string[] = [];
    const merging = chat
      .transaction((tx) =>
        tx.merge("main", {
          resolve: async () => {
            resolverCalled();
            await gate;
            return { content: "merged\n" };
          },
        })
      )
      .then(() => order.push("merge"));
    await called;
    const writing = write(writer).then(() => order.push("write"));
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });
    expect(order).toEqual([]);
    release();
    await Promise.all([merging, writing]);
    // Replies on two connections reach the client in either order once the
    // merge commits; each caller checks the content the order left.
    expect(order.sort()).toEqual(["merge", "write"]);
    return chat;
  }

  it("writeFile to a path the merge writes waits for the merge", async () => {
    const chat = await writeDuringMerge((w) =>
      w.writeFile("/dir/doc.md", "from writer\n")
    );
    expect(await chat.readFile("/dir/doc.md")).toBe("from writer\n");
    expect(await chat.readFile("/dir/q.sql")).toBe("merged\n");
  });

  it("a transaction writing a path the merge writes waits for the merge", async () => {
    const chat = await writeDuringMerge((w) =>
      w.transaction(async (tx) => {
        await tx.writeFile("/dir/doc.md", "from tx\n");
        await tx.writeFile("/dir/q.sql", "select tx\n");
      })
    );
    expect(await chat.readFile("/dir/doc.md")).toBe("from tx\n");
    expect(await chat.readFile("/dir/q.sql")).toBe("select tx\n");
  });

  it("rm of a path the merge writes waits for the merge", async () => {
    const chat = await writeDuringMerge((w) => w.rm("/dir/doc.md"));
    expect(await chat.exists("/dir/doc.md")).toBe(false);
  });

  it("rm -r of a directory the merge writes into waits for the merge", async () => {
    const chat = await writeDuringMerge((w) =>
      w.rm("/dir", { recursive: true })
    );
    expect(await chat.exists("/dir")).toBe(false);
  });

  it("cp onto a path the merge writes waits for the merge", async () => {
    const chat = await writeDuringMerge((w) =>
      w.cp("/dir/q.sql", "/dir/doc.md")
    );
    expect(await chat.exists("/dir/doc.md")).toBe(true);
  });

  it("mv onto a path the merge writes waits for the merge", async () => {
    const chat = await writeDuringMerge((w) =>
      w.mv("/dir/q.sql", "/dir/doc.md")
    );
    expect(await chat.exists("/dir/q.sql")).toBe(false);
  });

  it("chmod and utimes of a path the merge writes wait for the merge", async () => {
    const chat = await writeDuringMerge(async (w) => {
      await w.chmod("/dir/doc.md", 0o600);
      await w.utimes("/dir/doc.md", new Date(0), new Date(0));
    });
    expect((await chat.stat("/dir/doc.md")).mode & 0o777).toBe(0o600);
  });

  it("a write of the content the merge stores waits for the merge", async () => {
    const chat = await writeDuringMerge((w) =>
      w.writeFile("/same.txt", "merged\n")
    );
    expect(await chat.readFile("/same.txt")).toBe("merged\n");
  });

  it("writeFileWithBase of a path the merge writes waits, then sees the merge", async () => {
    let ours = null as string | null;
    const chat = await writeDuringMerge(async (w) => {
      // the writer's version id is cached: fast path first
      await w.readFile("/dir/doc.md");
      return w.writeFileWithBase("/dir/doc.md", "from writer\n", {
        base: { content: "# Chat title\n\nbody\n" },
        resolve: (c) => {
          ours = c.ours!.content;
          return { content: `${c.ours!.content}${c.theirs!.content}` };
        },
      });
    });
    expect(ours).toBe("merged\n");
    expect(await chat.readFile("/dir/doc.md")).toBe("merged\nfrom writer\n");
  });

  it("one-statement mutations wait for the merge, then read what it wrote", async () => {
    let statements = 0;
    const chat = await writeDuringMerge(
      async (w) => {
        statements = 0;
        await w.mkdir("/dir/sub/deep", { recursive: true });
        await w.cp("/dir/q.sql", "/dir/sub/q.sql");
        await w.mv("/dir/doc.md", "/dir/sub/doc.md");
        await w.appendFile("/dir/sub/doc.md", "appended\n");
        await w.rm("/dir/q.sql");
      },
      // A write caches the version id and node count: fused paths first.
      (w) => w.writeFile("/warm", ""),
      (e) => {
        if (e.type === "query") {
          statements++;
        }
      }
    );
    // One statement each: none fell back after reading a stale row.
    expect(statements).toBe(5);
    expect(await chat.readFile("/dir/sub/q.sql")).toBe("merged\n");
    expect(await chat.readFile("/dir/sub/doc.md")).toBe("merged\nappended\n");
    expect(await chat.exists("/dir/q.sql")).toBe(false);
    expect(await chat.exists("/dir/doc.md")).toBe(false);
  });

  it("a one-statement mutation waits for a transaction holding the version row, then sees its write", async () => {
    const fs = new PgFileSystem({ db: client, workspaceId: WS });
    await fs.init();
    await fs.writeFile("/log", "a\n");
    let statements = 0;
    const other = new PgFileSystem({
      db: client,
      workspaceId: WS,
      trace: (e) => {
        if (e.type === "query") {
          statements++;
        }
      },
    });
    // A write caches the version id and node count: fused paths open.
    await other.writeFile("/warm", "");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let wrote!: () => void;
    const written = new Promise<void>((resolve) => {
      wrote = resolve;
    });
    const order: string[] = [];
    const holder = fs
      .transaction(async (tx) => {
        await tx.appendFile("/log", "tx\n");
        wrote();
        await gate;
      })
      .then(() => order.push("tx"));
    await written;
    statements = 0;
    const appending = other
      .appendFile("/log", "other\n")
      .then(() => order.push("append"));
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });
    expect(order).toEqual([]);
    release();
    await Promise.all([holder, appending]);
    // Replies on two connections reach the client in either order once the
    // lock is released; the content shows the append ran after the commit.
    expect(order.sort()).toEqual(["append", "tx"]);
    expect(statements).toBe(1);
    expect(await fs.readFile("/log")).toBe("a\ntx\nother\n");
  });

  it("setup() run from several connections at once does not deadlock", async () => {
    for (let round = 0; round < 3; round++) {
      await Promise.all(Array.from({ length: 6 }, () => setup(client)));
    }
  });
});

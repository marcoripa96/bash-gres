import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { dropWorkspace, FsError } from "../lib/core/index.js";
import { queryWithSettings } from "../lib/core/tx-settings.js";
import type { SqlClient, SqlParam, TraceEvent } from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";

const WS = "fused-writes";
const GONE = /does not exist in workspace/u;

/**
 * Counts what reaches the driver: plain statements, statements sent with
 * their settings (`queryWithSettings`, one each) and transactions (a fused
 * call that fell back to the transactional path opens one).
 */
function counting(
  inner: SqlClient,
  counter: { statements: number; transactions: number }
): SqlClient {
  return {
    query: (text: string, params?: SqlParam[]) => {
      counter.statements++;
      return inner.query(text, params);
    },
    transaction: (fn) => {
      counter.transactions++;
      return inner.transaction((tx) => fn(counting(tx, counter)));
    },
    queryWithSettings: (settings, text, params, plan) => {
      counter.statements++;
      return queryWithSettings(inner, settings, text, params, plan);
    },
  };
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function settle(
  p: Promise<unknown>
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  return p.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

/** Wait until `n` sessions of this database wait on a heavyweight lock. */
async function waitForLockWaiters(client: SqlClient, n: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const r = await client.query<{ n: number | string }>(
      `SELECT count(*) AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`
    );
    if (Number(r.rows[0]?.n ?? 0) >= n) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${n} lock waiters`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

async function entryCount(client: SqlClient): Promise<number> {
  const r = await client.query<{ n: number | string }>(
    "SELECT count(*) AS n FROM fs_entries WHERE workspace_id = $1",
    [WS]
  );
  return Number(r.rows[0]!.n);
}

describe.each(TEST_ADAPTERS)(
  "one-statement mutations [%s]",
  (_name, factory) => {
    let client: SqlClient;
    let teardown: () => Promise<void>;
    let events: TraceEvent[];
    let fs: PgFileSystem;
    const statements = () => events.filter((e) => e.type === "query").length;
    const count = async (f: () => Promise<unknown>): Promise<number> => {
      events.length = 0;
      await f();
      return statements();
    };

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
      events = [];
      fs = new PgFileSystem({
        db: client,
        workspaceId: WS,
        trace: (e) => events.push(e),
      });
      await fs.init();
      await fs.writeFile("/f.txt", "a\n");
      await fs.mkdir("/d/e", { recursive: true });
      await fs.writeFile("/d/e/x", "x");
    });

    it("runs each successful call as one statement", async () => {
      expect(await count(() => fs.mkdir("/m/n/o/p", { recursive: true }))).toBe(
        1
      );
      expect(await count(() => fs.mkdir("/m/n/o/p", { recursive: true }))).toBe(
        1
      );
      expect(await count(() => fs.mkdir("/m/q"))).toBe(1);
      expect(await count(() => fs.appendFile("/f.txt", "b\n"))).toBe(1);
      expect(await count(() => fs.appendFile("/d/new.txt", "n\n"))).toBe(1);
      expect(await count(() => fs.cp("/f.txt", "/d/g.txt"))).toBe(1);
      expect(await count(() => fs.mv("/d/g.txt", "/d/h.txt"))).toBe(1);
      expect(await count(() => fs.mv("/d", "/d2"))).toBe(1);
      expect(await count(() => fs.rm("/d2/h.txt"))).toBe(1);
      expect(await count(() => fs.rm("/missing", { force: true }))).toBe(1);
      expect(await count(() => fs.rm("/d2", { recursive: true }))).toBe(1);

      expect(await fs.readFile("/f.txt")).toBe("a\nb\n");
      expect(await fs.exists("/m/n/o/p")).toBe(true);
      expect(await fs.exists("/d")).toBe(false);
      expect(await fs.exists("/d2")).toBe(false);
    });

    it("a read on another connection right after a write sees it", async () => {
      // The write resolves after its COMMIT (the pooled reads below run on
      // whichever connection is free).
      for (let i = 0; i < 40; i++) {
        await fs.symlink("/f.txt", `/rl${i}`);
        await fs.mkdir(`/rd${i}`);
        const [link, dir] = await Promise.all([
          fs.lstat(`/rl${i}`),
          fs.exists(`/rd${i}`),
        ]);
        expect(link.isSymbolicLink).toBe(true);
        expect(dir).toBe(true);
      }
    });

    it("writeFile recreates a parent another handle removed", async () => {
      const counter = { statements: 0, transactions: 0 };
      const h = new PgFileSystem({
        db: counting(client, counter),
        workspaceId: WS,
      });
      await h.writeFile("/k/a/one", "1");
      await h.writeFile("/k/a/two", "2");
      await fs.rm("/k", { recursive: true });
      counter.statements = 0;
      counter.transactions = 0;
      // The parent it wrote into is gone: the short form finds it missing,
      // the full form creates it.
      await h.writeFile("/k/a/three", "3");
      expect(counter).toEqual({ statements: 2, transactions: 0 });
      expect(await fs.readdir("/k/a")).toEqual(["three"]);
      counter.statements = 0;
      await h.writeFile("/k/a/four", "4");
      expect(counter).toEqual({ statements: 1, transactions: 0 });
      await fs.rm("/k", { recursive: true });
      await fs.writeFile("/k", "now a file");
      await expect(h.writeFile("/k/a/five", "5")).rejects.toMatchObject({
        code: "ENOTDIR",
        message: expect.stringContaining("mkdir"),
      });
    });

    it("moves a directory subtree and tombstones the source", async () => {
      await fs.mv("/d", "/moved");
      expect((await fs.walk("/moved")).map((w) => w.path)).toEqual([
        "/moved/e",
        "/moved/e/x",
      ]);
      expect(await fs.readFile("/moved/e/x")).toBe("x");
      expect(await fs.exists("/d/e/x")).toBe(false);
    });

    it("keeps every concurrent append", async () => {
      await fs.writeFile("/log", "");
      const handles = await Promise.all(
        Array.from({ length: 8 }, async () => {
          const h = new PgFileSystem({ db: client, workspaceId: WS });
          await h.exists("/log");
          return h;
        })
      );
      await Promise.all(handles.map((h, i) => h.appendFile("/log", `${i}\n`)));
      const lines = (await fs.readFile("/log")).split("\n").filter(Boolean);
      expect(lines.toSorted()).toEqual([
        "0",
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
      ]);
    });

    it("leaves a frozen version alone on no-op calls and refuses writes", async () => {
      await fs.freeze();
      await fs.mkdir("/d", { recursive: true });
      await fs.rm("/missing", { force: true });
      await expect(fs.rm("/f.txt")).rejects.toMatchObject({ code: "EPERM" });
      await expect(fs.appendFile("/f.txt", "x")).rejects.toMatchObject({
        code: "EPERM",
      });
      await expect(fs.mv("/f.txt", "/g.txt")).rejects.toMatchObject({
        code: "EPERM",
      });
      await expect(fs.cp("/f.txt", "/g.txt")).rejects.toMatchObject({
        code: "EPERM",
      });
      await expect(fs.mkdir("/new")).rejects.toMatchObject({ code: "EPERM" });
      await expect(fs.rm("/missing")).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("stays one statement per call under concurrent writers", async () => {
      const counter = { statements: 0, transactions: 0 };
      const db = counting(client, counter);
      await fs.writeFile("/log", "");
      const n = 12;
      const handles = await Promise.all(
        Array.from({ length: n }, async () => {
          const h = new PgFileSystem({ db, workspaceId: WS });
          // A write caches the version id and node count: fused paths open.
          await h.writeFile("/warm", "");
          return h;
        })
      );
      const each = async (
        op: (h: PgFileSystem, i: number) => Promise<unknown>
      ): Promise<void> => {
        counter.statements = 0;
        counter.transactions = 0;
        await Promise.all(handles.map((h, i) => op(h, i)));
        expect(counter).toEqual({ statements: n, transactions: 0 });
      };

      await each((h, i) => h.appendFile("/log", `${i}\n`));
      await each((h, i) => h.appendFile(`/own-${i}.txt`, `${i}\n`));
      await each((h, i) => h.mkdir(`/p/${i}/a/b`, { recursive: true }));
      await each((h, i) => h.cp("/f.txt", `/p/${i}/c.txt`));
      await each((h, i) => h.mv(`/p/${i}/c.txt`, `/p/${i}/a/m.txt`));
      await each((h, i) => h.rm(`/p/${i}/a/m.txt`));
      await each((h, i) => h.rm(`/p/${i}`, { recursive: true }));
      // Every handle creates /q (missing) under the same lock: one does.
      await each((h, i) => h.writeFile(`/q/${i}/a/b.txt`, `${i}`));
      await each((h, i) =>
        h.writeFiles([
          { path: `/wf/${i}/a`, content: "a" },
          { path: `/wf/${i}/b`, content: `${i}` },
        ])
      );
      await each((h, i) => h.symlink("/f.txt", `/q/${i}/l`));
      await each((h, i) => h.link("/f.txt", `/q/${i}/h`));
      await each((h, i) => h.chmod(`/q/${i}/a/b.txt`, 0o600));
      await each((h, i) =>
        h.utimes(`/q/${i}/a/b.txt`, new Date(0), new Date(0))
      );
      await each((h, i) => h.cp(`/q/${i}`, `/cp/${i}`, { recursive: true }));
      await each(async (h, i) => {
        await expect(h.rm(`/missing-${i}`)).rejects.toMatchObject({
          code: "ENOENT",
        });
      });
      await each(async (h) => {
        await expect(h.mkdir("/q")).rejects.toMatchObject({ code: "EEXIST" });
      });
      await each(async (h, i) => {
        await expect(h.writeFile(`/f.txt/${i}`, "x")).rejects.toMatchObject({
          code: "ENOTDIR",
        });
      });

      const lines = (await fs.readFile("/log")).split("\n").filter(Boolean);
      expect(lines.toSorted((a, b) => Number(a) - Number(b))).toEqual(
        Array.from({ length: n }, (_, i) => String(i))
      );
      for (let i = 0; i < n; i++) {
        expect(await fs.readFile(`/own-${i}.txt`)).toBe(`${i}\n`);
      }
      expect(await fs.readdir("/p")).toEqual([]);
      for (let i = 0; i < n; i++) {
        expect(await fs.readFile(`/cp/${i}/a/b.txt`)).toBe(`${i}`);
        expect((await fs.stat(`/cp/${i}/a/b.txt`)).mode).toBe(0o600);
        expect(await fs.readlink(`/cp/${i}/l`)).toBe("/f.txt");
        expect(await fs.readFile(`/cp/${i}/h`)).toBe("a\n");
        expect(await fs.readFile(`/wf/${i}/b`)).toBe(`${i}`);
      }
      expect(await fs.readdir("/q")).toHaveLength(n);
    });

    it("stays one statement per call with a byte quota and chunking", async () => {
      const counter = { statements: 0, transactions: 0 };
      const db = counting(client, counter);
      const n = 8;
      const handles = await Promise.all(
        Array.from({ length: n }, async () => {
          const h = new PgFileSystem({
            db,
            workspaceId: WS,
            maxWorkspaceBytes: 1_000_000,
            chunking: { maxTokens: 16 },
          });
          await h.writeFile("/warm", "");
          return h;
        })
      );
      const each = async (
        op: (h: PgFileSystem, i: number) => Promise<unknown>
      ): Promise<void> => {
        counter.statements = 0;
        counter.transactions = 0;
        await Promise.all(handles.map((h, i) => op(h, i)));
        expect(counter).toEqual({ statements: n, transactions: 0 });
      };
      const doc = (i: number) =>
        `# Doc ${i}\n\n${"body ".repeat(20)}\n\n## Part\n\nmore ${i}\n`;
      await each((h, i) => h.writeFile(`/qc/${i}/doc.md`, doc(i)));
      await each((h, i) =>
        h.writeFiles([
          { path: `/qc/${i}/x.md`, content: doc(i + 100) },
          { path: `/qc/${i}/y.md`, content: doc(i + 200) },
        ])
      );
      // A transaction writing meanwhile takes the quota lock, then the
      // version row, like the one-statement writes: no deadlock.
      await Promise.all([
        each((h, i) => h.writeFile(`/qc/${i}/doc.md`, doc(i + 300))),
        new PgFileSystem({
          db: client,
          workspaceId: WS,
          maxWorkspaceBytes: 1_000_000,
        }).transaction(async (tx) => {
          await tx.writeFile("/qc/tx.md", doc(9));
          await tx.writeFile("/qc/tx2.md", doc(10));
        }),
      ]);
      const chunked = await client.query<{ n: number | string }>(
        `SELECT count(DISTINCT blob_hash) AS n FROM fs_blob_chunks
         WHERE workspace_id = $1`,
        [WS]
      );
      // n docs x 4 writes (the transaction's handle does not chunk).
      expect(Number(chunked.rows[0]!.n)).toBe(n * 4);
      expect(await handles[0]!.readFileChunks("/qc/0/doc.md")).not.toHaveLength(
        0
      );

      const tight = new PgFileSystem({
        db,
        workspaceId: WS,
        maxWorkspaceBytes: 1,
      });
      await expect(tight.writeFile("/warm", "")).resolves.toBeUndefined();
      counter.statements = 0;
      counter.transactions = 0;
      await expect(tight.writeFile("/over", "too much")).rejects.toMatchObject({
        code: "ENOSPC",
      });
      expect(counter).toEqual({ statements: 1, transactions: 0 });
    });

    it("in a transaction, locks the version row in a statement ahead of each call", async () => {
      events.length = 0;
      await fs.transaction(async (tx) => {
        await tx.mkdir("/t/u", { recursive: true });
        await tx.appendFile("/f.txt", "t\n");
      });
      const sent = events.flatMap((e) => (e.type === "query" ? [e.sql] : []));
      const locks = sent.filter((sql) => /FOR NO KEY UPDATE/u.test(sql));
      expect(locks.length).toBe(2);
      expect(await fs.readFile("/f.txt")).toBe("a\nt\n");
      expect(await fs.exists("/t/u")).toBe(true);
    });

    it("throws the missing-version error when the version was dropped", async () => {
      await dropWorkspace(client, WS);
      // Nothing refused (every component missing): the statement's bump finds
      // no version row, which the fused path reports itself.
      await expect(fs.mkdir("/a/b", { recursive: true })).rejects.toThrow(GONE);
      for (const write of [
        () => fs.mkdir("/a"),
        () => fs.appendFile("/f.txt", "x"),
        () => fs.cp("/f.txt", "/g.txt"),
        () => fs.mv("/f.txt", "/g.txt"),
        () => fs.rm("/f.txt"),
      ]) {
        await expect(write()).rejects.toThrow();
      }
      expect(await entryCount(client)).toBe(0);
    });

    it("throws the missing-version error when the version row goes while it waits for the lock", async () => {
      const holding = gate();
      const g = gate();
      const deleter = client.transaction(async (tx) => {
        await tx.query(
          "SELECT 1 FROM fs_versions WHERE workspace_id = $1 FOR UPDATE",
          [WS]
        );
        holding.open();
        await g.wait;
        for (const t of [
          "fs_entries",
          "version_ancestors",
          "fs_version_merges",
          "fs_versions",
          "fs_version_roots",
        ]) {
          await tx.query(`DELETE FROM ${t} WHERE workspace_id = $1`, [WS]);
        }
      });
      await holding.wait;
      const writes = [
        fs.mkdir("/a/b", { recursive: true }),
        fs.mkdir("/q/r", { recursive: true }),
      ].map(settle);
      await waitForLockWaiters(client, writes.length);
      g.open();
      await deleter;
      for (const out of await Promise.all(writes)) {
        expect(out.ok).toBe(false);
        if (!out.ok) {
          expect(String(out.error)).toMatch(GONE);
        }
      }
      expect(await entryCount(client)).toBe(0);
    });

    it("a freeze queued among concurrent writers: each write lands before it or fails EPERM", async () => {
      await fs.writeFile("/log", "");
      const handles = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const h = new PgFileSystem({ db: client, workspaceId: WS });
          await h.writeFile("/warm", "");
          return h;
        })
      );
      const write = (h: PgFileSystem, i: number) =>
        settle(
          i % 2 === 0
            ? h.appendFile("/log", `${i}\n`)
            : h.mkdir(`/p/${i}/a`, { recursive: true })
        );
      // A transaction holds the version row: three writes, the freeze and
      // three more writes queue behind it (test pools hold 10 connections).
      // Not strictly in that order: once a waiter updates the row, the others
      // follow the update chain to the new row version, so a later write can
      // still commit ahead of the freeze.
      const g = gate();
      const holding = gate();
      const holder = fs.transaction(async (tx) => {
        await tx.writeFile("/held.txt", "held");
        holding.open();
        await g.wait;
      });
      await holding.wait;
      const before = handles.slice(0, 3).map((h, i) => write(h, i));
      await waitForLockWaiters(client, 3);
      const freezing = fs.freeze();
      await waitForLockWaiters(client, 4);
      const after = handles.slice(3).map((h, i) => write(h, i + 3));
      await waitForLockWaiters(client, 7);
      g.open();
      await holder;
      await freezing;
      const outcomes = await Promise.all([...before, ...after]);

      const logged = new Set(
        (await fs.readFile("/log")).split("\n").filter(Boolean).map(Number)
      );
      for (const [i, out] of outcomes.entries()) {
        const landed =
          i % 2 === 0 ? logged.has(i) : await fs.exists(`/p/${i}/a`);
        expect(landed).toBe(out.ok);
        if (!out.ok) {
          expect(out.error).toBeInstanceOf(FsError);
          expect(out.error).toMatchObject({
            code: "EPERM",
            message: expect.stringContaining("version is frozen"),
          });
        }
      }
      // Once frozen, nothing lands: every handle's next write fails, the
      // version row keeps its last_write_at and the entries stay as they are.
      const state = async () =>
        (
          await client.query<{ w: string; n: number | string }>(
            `SELECT v.last_write_at::text AS w,
                    (SELECT count(*) FROM fs_entries e
                     WHERE e.workspace_id = $1) AS n
             FROM fs_versions v WHERE v.workspace_id = $1`,
            [WS]
          )
        ).rows;
      const frozen = await state();
      const late = await Promise.all(handles.map((h, i) => write(h, i + 100)));
      for (const out of late) {
        expect(out.ok).toBe(false);
        if (!out.ok) {
          expect(out.error).toMatchObject({ code: "EPERM" });
        }
      }
      expect(await state()).toEqual(frozen);
      // No-ops still succeed on the frozen version.
      await handles[1]!.mkdir("/d/e", { recursive: true });
      await handles[2]!.rm("/missing", { force: true });
    });
  }
);

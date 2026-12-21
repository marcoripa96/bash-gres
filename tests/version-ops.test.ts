import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { queryWithSettings } from "../lib/core/tx-settings.js";
import type {
  SqlClient,
  SqlParam,
  TxPlan,
  TxSettings,
} from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";

const WS = "version-ops-test";

interface Counter {
  statements: number;
  transactions: number;
}

/**
 * Counts what reaches the driver: plain statements, statements sent with
 * settings (one round trip each), and transactions opened.
 */
function counting(inner: SqlClient, counter: Counter): SqlClient {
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
      throw new Error(`no ${n} lock waiters after 10 s`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

describe.each(TEST_ADAPTERS)("version ops [%s]", (_name, factory) => {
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

  async function main(
    retention: "retain" | "discard" = "discard"
  ): Promise<PgFileSystem> {
    const fs = new PgFileSystem({
      db: client,
      workspaceId: WS,
      version: "main",
      historyRetention: retention,
    });
    await fs.init();
    await fs.writeFile("/dir/a.md", "a\n");
    await fs.writeFile("/dir/b.md", "b\n");
    return fs;
  }

  /** A handle on `label` through a counting client; warm unless `cold`. */
  async function counted(
    label: string,
    counter: Counter,
    opts: { cold?: boolean; retention?: "retain" | "discard" } = {}
  ): Promise<PgFileSystem> {
    const fs = new PgFileSystem({
      db: counting(client, counter),
      workspaceId: WS,
      version: label,
      historyRetention: opts.retention ?? "discard",
    });
    if (!opts.cold) {
      await fs.exists("/");
    }
    counter.statements = 0;
    counter.transactions = 0;
    return fs;
  }

  describe("round trips", () => {
    for (const cold of [false, true]) {
      const kind = cold ? "cold" : "warm";

      it(`fork, freeze, renameVersion, deleteVersion: one statement each (${kind})`, async () => {
        const m = await main();
        await m.fork("gone");
        await m.fork("other");
        const counter = { statements: 0, transactions: 0 };
        const ops: [string, (fs: PgFileSystem) => Promise<unknown>][] = [
          ["fork", (fs) => fs.fork("f1")],
          ["deleteVersion", (fs) => fs.deleteVersion("gone")],
          ["renameVersion", (fs) => fs.renameVersion("f2")],
          [
            "renameVersion swap",
            (fs) => fs.renameVersion("other", { swap: true }),
          ],
          ["freeze", (fs) => fs.freeze()],
        ];
        let label = "main";
        for (const [name, op] of ops) {
          const fs = await counted(label, counter, { cold });
          await op(fs);
          label = fs.version;
          expect({ name, ...counter }).toEqual({
            name,
            statements: 1,
            transactions: 0,
          });
        }
      });

      it(`retained deleteVersion and promoteTo: one statement each (${kind})`, async () => {
        const m = await main("retain");
        await m.fork("gone");
        const a = await m.fork("a");
        await a.writeFile("/a.md", "x\n");
        const b = await m.fork("b");
        await b.writeFile("/b.md", "x\n");
        const counter = { statements: 0, transactions: 0 };
        const ops: [string, string, (fs: PgFileSystem) => Promise<unknown>][] =
          [
            ["deleteVersion", "main", (fs) => fs.deleteVersion("gone")],
            [
              "promoteTo dropPrevious",
              "a",
              (fs) => fs.promoteTo("main", { dropPrevious: true }),
            ],
            [
              "promoteTo freeze",
              "b",
              (fs) =>
                fs.promoteTo("main", { dropPrevious: true, freeze: true }),
            ],
          ];
        for (const [name, label, op] of ops) {
          const fs = await counted(label, counter, {
            cold,
            retention: "retain",
          });
          await op(fs);
          expect({ name, ...counter }).toEqual({
            name,
            statements: 1,
            transactions: 0,
          });
        }
        const now = new PgFileSystem({
          db: client,
          workspaceId: WS,
          version: "main",
        });
        expect(await now.readFile("/b.md")).toBe("x\n");
      });

      it(`promoteTo that detaches: a fixed count (${kind})`, async () => {
        const m = await main();
        const counts: Counter[] = [];
        const forks = [await m.fork("p1"), await m.fork("p30")];
        for (const files of [1, 30]) {
          const f = forks[files === 1 ? 0 : 1]!;
          await f.writeFiles(
            Array.from({ length: files }, (_, i) => ({
              path: `/p/${i}.md`,
              content: `${i}\n`,
            }))
          );
          const counter = { statements: 0, transactions: 0 };
          const fs = await counted(`p${files}`, counter, { cold });
          await fs.promoteTo("main", { freeze: true });
          counts.push({ ...counter });
        }
        // detach, label swap and freeze: one statement.
        expect(counts[0]).toEqual({ statements: 1, transactions: 0 });
        expect(counts[1]).toEqual(counts[0]!);
      });

      it(`merge, revert, cherryPick, materialize, detach: one statement each (${kind})`, async () => {
        const m = await main();
        const src = await m.fork("src");
        await src.writeFile("/dir/a.md", "theirs\n");
        await src.writeFile("/new/c.md", "c\n");
        const dst = await m.fork("dst");
        await dst.writeFile("/dir/b.md", "ours\n");
        const pick = await m.fork("pick");
        const rev = await m.fork("rev");
        await rev.writeFile("/dir/a.md", "changed\n");
        await m.fork("mat");
        const det = await m.fork("det");
        const counter = { statements: 0, transactions: 0 };
        const ops: [string, string, (fs: PgFileSystem) => Promise<unknown>][] =
          [
            ["merge dryRun", "dst", (fs) => fs.merge("src", { dryRun: true })],
            ["merge", "dst", (fs) => fs.merge("src")],
            ["merge up to date", "dst", (fs) => fs.merge("src")],
            ["cherryPick", "pick", (fs) => fs.cherryPick("src", ["/new"])],
            ["revert", "rev", (fs) => fs.revert("main")],
            ["materialize", "mat", (fs) => fs.materialize()],
            ["detach", "det", (fs) => fs.detach()],
          ];
        for (const [name, label, op] of ops) {
          const fs = await counted(label, counter, { cold });
          await op(fs);
          expect({ name, ...counter }).toEqual({
            name,
            statements: 1,
            transactions: 0,
          });
        }
        expect(await dst.readFile("/dir/a.md")).toBe("theirs\n");
        expect(await dst.readFile("/dir/b.md")).toBe("ours\n");
        expect(await pick.readFile("/new/c.md")).toBe("c\n");
        expect(await pick.readFile("/dir/a.md")).toBe("a\n");
        expect(await rev.readFile("/dir/a.md")).toBe("a\n");
        expect(await det.readFile("/dir/a.md")).toBe("a\n");
      });

      it(`writeFileWithBase: one statement, a fixed count to merge (${kind})`, async () => {
        const m = await main();
        const counter = { statements: 0, transactions: 0 };
        const ops: [
          string,
          (fs: PgFileSystem) => Promise<unknown>,
          string,
          Counter,
        ][] = [
          [
            "written",
            (fs) =>
              fs.writeFileWithBase("/dir/a.md", "a2\n", {
                base: { content: "a\n" },
              }),
            "written",
            { statements: 1, transactions: 0 },
          ],
          [
            "unchanged",
            (fs) =>
              fs.writeFileWithBase("/dir/a.md", "a2\n", {
                base: { content: "old\n" },
              }),
            "unchanged",
            { statements: 1, transactions: 0 },
          ],
          [
            "new file, null base",
            (fs) =>
              fs.writeFileWithBase(`/new/${kind}.md`, "n\n", { base: null }),
            "written",
            { statements: 1, transactions: 0 },
          ],
          [
            // The first statement finds the conflict and its texts; the
            // resolver runs with nothing locked; the guarded write.
            "merge",
            (fs) =>
              fs.writeFileWithBase("/dir/b.md", "b\nmore\n", {
                base: { content: "b\n" },
                resolve: () => ({ content: "merged\n" }),
              }),
            "merged",
            { statements: 2, transactions: 0 },
          ],
        ];
        await m.writeFile("/dir/b.md", "theirs\n");
        for (const [name, op, outcome, count] of ops) {
          const fs = await counted("main", counter, { cold });
          const r = (await op(fs)) as { outcome: string };
          expect({ name, outcome: r.outcome, ...counter }).toEqual({
            name,
            outcome,
            ...count,
          });
        }
        expect(await m.readFile("/dir/b.md")).toBe("merged\n");
        // A null base on a fork reads through a live parent: the
        // transactional path, which locks the parent first.
        await m.fork("child");
        const fs = await counted("child", counter, { cold });
        const r = await fs.writeFileWithBase("/dir/c.md", "c\n", {
          base: null,
        });
        expect(r.outcome).toBe("written");
        expect(counter.transactions).toBe(1);
        // A null base where a file exists: no write, a conflict.
        const again = await counted("main", counter, { cold });
        await expect(
          again.writeFileWithBase(`/new/${kind}.md`, "x\n", { base: null })
        ).rejects.toThrow();
        expect(await m.readFile(`/new/${kind}.md`)).toBe("n\n");
      });

      it(`dispose, init, version roots: one statement or a fixed count (${kind})`, async () => {
        const m = await main();
        const counter = { statements: 0, transactions: 0 };
        await m.fork("gone");
        const gone = await counted("gone", counter, { cold });
        await gone.dispose();
        expect(counter).toEqual({ statements: 1, transactions: 0 });
        expect(await m.listVersions()).toEqual(["main"]);

        const fresh = await counted(`label-${kind}`, counter, { cold: true });
        await fresh.init();
        expect(counter).toEqual({ statements: 1, transactions: 0 });
        expect(await fresh.readdir("/")).toEqual([]);
        counter.statements = 0;
        await fresh.init();
        expect(counter).toEqual({ statements: 1, transactions: 0 });

        const root = await counted("main", counter, { cold });
        await root.mkdir("/vr", { versioned: true });
        // settings, resolve, mkdir, the root statement
        expect(counter.transactions).toBe(1);
        expect(counter.statements).toBeLessThanOrEqual(6);
        const v = await m.versioned("/vr");
        await v.writeFile("/f.md", "f\n");
        const rm = await counted("main", counter, { cold });
        await rm.rm("/vr", { recursive: true, deleteVersionRoot: true });
        expect(counter).toEqual({ statements: 5, transactions: 1 });
        await expect((await m.versioned("/vr")).readdir("/")).rejects.toThrow(
          /not a versioned/u
        );
      });

      it(`sweepHistory and compactHistory: a count that does not grow with the versions (${kind})`, async () => {
        const counts: Counter[] = [];
        const compacts: Counter[] = [];
        for (const forks of [2, 6]) {
          await resetWorkspace(client, WS);
          const m = await main("retain");
          for (let i = 0; i < forks; i++) {
            const f = await m.fork(`f${i}`);
            await f.writeFile(`/f${i}.md`, "x\n");
            await f.freeze();
            if (i % 2 === 1) {
              await m.deleteVersion(`f${i}`);
            }
          }
          const counter = { statements: 0, transactions: 0 };
          const c = await counted("main", counter, {
            cold,
            retention: "retain",
          });
          await c.compactHistory();
          compacts.push({ ...counter });
          const s = await counted("main", counter, {
            cold,
            retention: "retain",
          });
          await s.sweepHistory();
          counts.push({ ...counter });
        }
        expect(counts[1]).toEqual(counts[0]!);
        // Nothing settled (live main): the lock, which says so.
        expect(compacts[0]).toEqual({ statements: 2, transactions: 1 });
        // sweepHistory: settings, the lock, the sweep, the blob delete.
        // (`counted` resets the counter.)
        expect(counts[0]).toEqual({ statements: 4, transactions: 1 });
      });

      it(`compactHistory with settled versions: the lock, then one statement (${kind})`, async () => {
        const counts: Counter[] = [];
        for (const chain of [2, 6]) {
          await resetWorkspace(client, WS);
          const m = await main("retain");
          // A frozen chain: each fork frozen, off a frozen parent.
          let tip = m;
          const labels: string[] = [];
          for (let i = 0; i < chain; i++) {
            const next = await tip.fork(`c${i}`);
            await next.writeFile(`/c${i}.md`, `${i}\n`);
            await tip.freeze();
            labels.push(`c${i}`);
            tip = next;
          }
          await tip.freeze();
          const counter = { statements: 0, transactions: 0 };
          const c = await counted("main", counter, {
            cold,
            retention: "retain",
          });
          const r = await c.compactHistory();
          expect(r.materializedVersions).toBe(chain + 1);
          counts.push({ ...counter });
          const last = await counted(labels.at(-1)!, counter, {
            retention: "retain",
          });
          for (let i = 0; i < chain; i++) {
            expect(await last.readFile(`/c${i}.md`)).toBe(`${i}\n`);
          }
        }
        expect(counts[0]).toEqual({ statements: 3, transactions: 1 });
        expect(counts[1]).toEqual(counts[0]!);
      });

      it(`merge with conflicts: one statement without a resolver, a fixed count with one (${kind})`, async () => {
        const m = await main();
        const counts: Counter[] = [];
        for (const files of [1, 20]) {
          const src = await m.fork(`src${files}`);
          const dst = await m.fork(`dst${files}`);
          for (let i = 0; i < files; i++) {
            await src.writeFile(`/c/${i}.md`, `theirs ${i}\n`);
            await dst.writeFile(`/c/${i}.md`, `ours ${i}\n`);
          }
          const counter = { statements: 0, transactions: 0 };
          const fs = await counted(`dst${files}`, counter, { cold });
          const failed = await fs.merge(`src${files}`);
          expect(failed.conflicts).toHaveLength(files);
          expect(counter).toEqual({ statements: 1, transactions: 0 });
          counter.statements = 0;
          const res = await fs.merge(`src${files}`, {
            resolve: () => ({ content: "resolved\n" }),
          });
          expect(res.resolved).toHaveLength(files);
          expect(await dst.readFile("/c/0.md")).toBe("resolved\n");
          counts.push({ ...counter });
        }
        // The statement, the resolver with nothing locked, then the same
        // statement with its answers.
        expect(counts[0]).toEqual({ statements: 2, transactions: 0 });
        expect(counts[1]).toEqual(counts[0]!);
      });
    }
  });

  describe("lock order", () => {
    /**
     * Holds `label`'s version row in an open transaction that wrote
     * /held.md, runs `op`, and checks it waits for the transaction
     * (`waits`) or finishes while it is open. Returns the op's result.
     */
    async function duringWrite<T>(
      label: string,
      op: () => Promise<T>,
      opts: { waits?: boolean; content?: string } = {}
    ): Promise<T> {
      const writer = new PgFileSystem({
        db: client,
        workspaceId: WS,
        version: label,
      });
      const release = gate();
      const wrote = gate();
      const holding = writer.transaction(async (tx) => {
        await tx.writeFile("/held.md", opts.content ?? "held\n");
        wrote.open();
        await release.wait;
      });
      await wrote.wait;
      let done = false;
      const running = op().finally(() => (done = true));
      if (opts.waits ?? true) {
        await waitForLockWaiters(client, 1);
        expect(done).toBe(false);
      } else {
        const result = await running;
        release.open();
        await holding;
        return result;
      }
      release.open();
      await holding;
      return running;
    }

    it("compactHistory locks every version of the root, not only up to the first settled one", async () => {
      const m = await main("retain");
      // main (lowest id) settled: frozen, no live ancestor; a later live
      // fork holds its row in an open write transaction.
      await m.fork("live");
      await m.freeze();
      const r = await duringWrite("live", () => m.compactHistory());
      expect(r.materializedVersions).toBe(1);
    });

    it("merge waits for a transaction writing the destination, then reads its write", async () => {
      const m = await main();
      const src = await m.fork("src");
      await src.writeFile("/held.md", "theirs\n");
      const dst = await m.fork("dst");
      const res = await duringWrite("dst", () => dst.merge("src"));
      // The held write and the source's add/add on /held.md conflict: the
      // merge read the destination after the writer committed.
      expect(res.conflicts.map((c) => c.path)).toEqual(["/held.md"]);
      expect(await dst.readFile("/held.md")).toBe("held\n");
    });

    it("merge with a resolver waits, then resolves against the write", async () => {
      const m = await main();
      const src = await m.fork("src");
      await src.writeFile("/held.md", "theirs\n");
      const dst = await m.fork("dst");
      const seen: (string | null | undefined)[] = [];
      await duringWrite("dst", () =>
        dst.merge("src", {
          includeContent: true,
          resolve: (c) => {
            seen.push(c.ours?.content);
            return { content: "both\n" };
          },
        })
      );
      expect(seen).toEqual(["held\n"]);
      expect(await dst.readFile("/held.md")).toBe("both\n");
    });

    it("revert waits, then reverts the write", async () => {
      const m = await main();
      const rev = await m.fork("rev");
      await duringWrite("rev", () => rev.revert("main"));
      expect(await rev.exists("/held.md")).toBe(false);
    });

    it("cherryPick waits, then sees the write", async () => {
      const m = await main();
      const src = await m.fork("src");
      await src.writeFile("/held.md", "same\n");
      const pick = await m.fork("pick");
      const res = await duringWrite(
        "pick",
        () => pick.cherryPick("src", ["/"]),
        {
          content: "same\n",
        }
      );
      expect(res.skipped).toContain("/held.md");
      expect(res.applied).not.toContain("/held.md");
    });

    it("materialize and detach wait, then keep the write", async () => {
      const m = await main();
      const mat = await m.fork("mat");
      const det = await m.fork("det");
      await duringWrite("mat", () => mat.materialize());
      await duringWrite("det", () => det.detach());
      for (const fs of [mat, det]) {
        expect(await fs.readFile("/held.md")).toBe("held\n");
        expect(await fs.readFile("/dir/a.md")).toBe("a\n");
      }
    });

    it("freeze waits, then refuses later writes", async () => {
      const m = await main();
      const f = await m.fork("f");
      await duringWrite("f", () => f.freeze());
      expect(await f.readFile("/held.md")).toBe("held\n");
      await expect(f.writeFile("/x.md", "x")).rejects.toMatchObject({
        code: "EPERM",
      });
    });

    it("renameVersion, promoteTo and deleteVersion wait for the version they change", async () => {
      const m = await main("retain");
      const r = await m.fork("r");
      await duringWrite("r", () => r.renameVersion("r2"));
      const renamed = new PgFileSystem({
        db: client,
        workspaceId: WS,
        version: "r2",
      });
      expect(await renamed.readFile("/held.md")).toBe("held\n");

      const p = await m.fork("p");
      await p.writeFile("/p.md", "p\n");
      await duringWrite("main", () =>
        p.promoteTo("main", { dropPrevious: true })
      );
      const promoted = new PgFileSystem({
        db: client,
        workspaceId: WS,
        version: "main",
      });
      expect(await promoted.readFile("/p.md")).toBe("p\n");

      await m.fork("d");
      await duringWrite("d", () => m.deleteVersion("d"));
      expect(await m.listVersions()).not.toContain("d");
    });

    it("fork does not wait for a transaction writing its parent", async () => {
      const m = await main();
      const child = await duringWrite("main", () => m.fork("child"), {
        waits: false,
      });
      expect(await child.readFile("/held.md")).toBe("held\n");
    });
  });

  describe("concurrent writers", () => {
    it("forks while the parent is written", async () => {
      const m = await main();
      const writer = new PgFileSystem({
        db: client,
        workspaceId: WS,
        version: "main",
      });
      const forks = await Promise.all([
        ...Array.from({ length: 8 }, (_, i) =>
          writer.writeFile(`/w/${i}.md`, `${i}\n`)
        ),
        ...Array.from({ length: 8 }, (_, i) =>
          new PgFileSystem({
            db: client,
            workspaceId: WS,
            version: "main",
          }).fork(`f${i}`)
        ),
      ]);
      for (const f of forks.slice(8) as PgFileSystem[]) {
        expect(await f.readFile("/dir/a.md")).toBe("a\n");
        await f.writeFile("/own.md", f.version);
        expect(await f.readFile("/own.md")).toBe(f.version);
      }
      expect((await m.readdir("/w")).length).toBe(8);
    });

    it("merges while the destination and the source are written", async () => {
      const m = await main();
      const src = await m.fork("src");
      for (let i = 0; i < 20; i++) {
        await src.writeFile(`/s/${i}.md`, `s${i}\n`);
      }
      const dst = await m.fork("dst");
      const writers = Array.from(
        { length: 4 },
        () => new PgFileSystem({ db: client, workspaceId: WS, version: "dst" })
      );
      const srcWriter = new PgFileSystem({
        db: client,
        workspaceId: WS,
        version: "src",
      });
      const [res] = await Promise.all([
        dst.merge("src"),
        ...writers.map((w, k) =>
          Promise.all(
            Array.from({ length: 5 }, (_, i) =>
              w.writeFile(`/d/${k}-${i}.md`, "d\n")
            )
          )
        ),
        srcWriter.writeFile("/s/late.md", "late\n"),
        writers[0]!.writeFiles([{ path: "/d/bulk.md", content: "b\n" }]),
      ]);
      expect(res.conflicts).toEqual([]);
      for (let i = 0; i < 20; i++) {
        expect(await dst.readFile(`/s/${i}.md`)).toBe(`s${i}\n`);
      }
      expect((await dst.readdir("/d")).length).toBe(21);
    });
  });

  describe("merge cases", () => {
    it("merges a frozen source and records it as a merge parent", async () => {
      const m = await main("retain");
      const src = await m.fork("src");
      await src.writeFile("/s.md", "s\n");
      await src.freeze();
      const dst = await m.fork("dst");
      await dst.writeFile("/d.md", "d\n");
      const res = await dst.merge("src");
      expect(res.applied).toEqual(["/s.md"]);
      const r = await client.query<{ n: number | string }>(
        `SELECT count(*) AS n FROM fs_version_merges WHERE workspace_id = $1`,
        [WS]
      );
      expect(Number(r.rows[0]!.n)).toBe(1);
      // The recorded parent is the merge base next time: nothing to apply.
      expect((await dst.merge("src")).applied).toEqual([]);
    });

    it("asks again about a conflict whose sides changed before the lock", async () => {
      const m = await main();
      const src = await m.fork("src");
      await src.writeFile("/x.md", "theirs\n");
      const other = await m.fork("dst");
      await other.writeFile("/x.md", "ours 1\n");
      let changed = false;
      // After the statement that held the conflict, before the transaction
      // that settles it: another writer changes the destination's side.
      const hooking: SqlClient = {
        query: (text, params) => client.query(text, params),
        transaction: (fn) => client.transaction(fn),
        queryWithSettings: async <T>(
          settings: TxSettings,
          text: string,
          params?: SqlParam[],
          plan?: TxPlan
        ) => {
          const r = await queryWithSettings<T>(
            client,
            settings,
            text,
            params,
            plan
          );
          if (!changed && text.includes("ours_v")) {
            changed = true;
            await other.writeFile("/x.md", "ours 2\n");
          }
          return r;
        },
      };
      const dst = new PgFileSystem({
        db: hooking,
        workspaceId: WS,
        version: "dst",
      });
      const seen: (string | null | undefined)[] = [];
      const res = await dst.merge("src", {
        resolve: (c) => {
          seen.push(c.ours?.content);
          return { content: `merged ${c.ours?.content}` };
        },
      });
      expect(seen).toEqual(["ours 1\n", "ours 2\n"]);
      expect(res.resolved).toEqual(["/x.md"]);
      expect(await other.readFile("/x.md")).toBe("merged ours 2\n");
    });

    it("refuses a merge into a dropped version and forgets its ids", async () => {
      const m = await main();
      await m.fork("src");
      const dst = await m.fork("dst");
      await dst.exists("/");
      await m.deleteVersion("dst");
      await expect(dst.merge("src")).rejects.toThrow(/'dst' does not exist/u);
      await expect(dst.merge("src", { dryRun: true })).rejects.toThrow(
        /'dst' does not exist/u
      );
    });

    it("refuses a merge from a dropped source", async () => {
      const m = await main("retain");
      const src = await m.fork("src");
      await src.writeFile("/s.md", "s\n");
      const dst = await m.fork("dst");
      await m.deleteVersion("src");
      await expect(dst.merge("src")).rejects.toThrow(/'src' does not exist/u);
      await expect(dst.revert("src")).rejects.toThrow(/'src' does not exist/u);
      await expect(dst.cherryPick("src", ["/"])).rejects.toThrow(
        /'src' does not exist/u
      );
      expect(await dst.exists("/s.md")).toBe(false);
    });

    it("refuses a merge into a frozen destination, answers its dry run", async () => {
      const m = await main();
      const src = await m.fork("src");
      await src.writeFile("/s.md", "s\n");
      const dst = await m.fork("dst");
      await dst.freeze();
      expect((await dst.merge("src", { dryRun: true })).applied).toEqual([
        "/s.md",
      ]);
      await expect(dst.merge("src")).rejects.toMatchObject({ code: "EPERM" });
    });

    it("dropped versions fail fork, freeze, rename, materialize and detach the same way", async () => {
      const m = await main();
      for (const label of ["a", "b", "c", "d", "e"]) {
        await m.fork(label);
      }
      const handles = ["a", "b", "c", "d", "e"].map(
        (version) => new PgFileSystem({ db: client, workspaceId: WS, version })
      );
      for (const h of handles) {
        await h.exists("/");
      }
      for (const h of handles) {
        await m.deleteVersion(h.version);
      }
      const [a, b, c, d, e] = handles as [
        PgFileSystem,
        PgFileSystem,
        PgFileSystem,
        PgFileSystem,
        PgFileSystem,
      ];
      const gone = /does not exist/u;
      await expect(a.fork("a2")).rejects.toThrow(gone);
      await expect(b.freeze()).rejects.toThrow(gone);
      await expect(c.renameVersion("c2")).rejects.toThrow(gone);
      await expect(d.materialize()).rejects.toThrow(gone);
      await expect(e.detach()).rejects.toThrow(gone);
    });
  });
});

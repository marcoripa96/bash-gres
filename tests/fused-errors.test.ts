import { describe, it, expect, beforeAll, afterAll } from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { queryWithSettings } from "../lib/core/tx-settings.js";
import type {
  PgFileSystemOptions,
  SqlClient,
  SqlParam,
} from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";

const WS = "fused-errors";

/**
 * The reference: a handle whose calls take the transactional path. A new
 * handle resolves its version inside its first statement and writes in one
 * statement too, so the reference runs each call in a `transaction()`
 * whose settings statement does not resolve the version: the one-statement
 * paths need a resolved version inside a transaction, and stay closed.
 */
class TransactionalFs extends PgFileSystem {
  protected override settingsVersionLookup(): null {
    return null;
  }
}

function viaTransaction(
  fs: TransactionalFs,
  op: (fs: PgFileSystem) => Promise<unknown>
): Promise<unknown> {
  return fs.transaction((tx) => op(tx));
}

interface Counter {
  statements: number;
  transactions: number;
}

/** Statements (settings-carrying ones count one) and transactions sent. */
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
    queryWithSettings: (settings, text, params) => {
      counter.statements++;
      return queryWithSettings(inner, settings, text, params);
    },
  };
}

/** What a caller can see of an error. */
function shape(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { thrown: error };
  }
  const e = error as Error & Record<string, unknown>;
  return {
    type: e.constructor.name,
    message: e.message,
    code: e["code"],
    path: e["path"],
    limit: e["limit"],
    current: e["current"],
    attemptedDelta: e["attemptedDelta"],
  };
}

interface Case {
  name: string;
  op: (fs: PgFileSystem) => Promise<unknown>;
  options?: Partial<PgFileSystemOptions>;
  frozen?: boolean;
  /** Statements the one-statement path sends (0: refused before any). */
  statements?: number;
}

const big = (n: number) => "x".repeat(n);

/**
 * Error cases of the one-statement writes. Fixture (below the handle's
 * root): /f.txt, /d/e/x, /empty (directory), /link -> /f.txt.
 */
const CASES: Case[] = [
  // writeFile
  {
    name: "writeFile, parent is a file",
    op: (fs) => fs.writeFile("/f.txt/x", "1"),
  },
  { name: "writeFile onto a directory", op: (fs) => fs.writeFile("/d", "1") },
  {
    name: "writeFile, ancestor is a file",
    op: (fs) => fs.writeFile("/f.txt/a/b", "1"),
  },
  {
    name: "writeFile, missing parent, onto nothing",
    op: (fs) => fs.writeFile("/link/a/b", "1"),
  },
  {
    name: "writeFile past the byte quota",
    op: (fs) => fs.writeFile("/big", big(40)),
    options: { maxWorkspaceBytes: 30 },
  },
  {
    name: "writeFile past the byte quota, missing parent",
    op: (fs) => fs.writeFile("/nope/big", big(40)),
    options: { maxWorkspaceBytes: 30 },
  },
  {
    name: "writeFile past the byte quota onto a directory",
    op: (fs) => fs.writeFile("/d", big(40)),
    options: { maxWorkspaceBytes: 30 },
  },
  {
    name: "writeFile, frozen",
    op: (fs) => fs.writeFile("/new.txt", "1"),
    frozen: true,
  },
  {
    name: "writeFile, frozen, missing parent",
    op: (fs) => fs.writeFile("/new/a/b.txt", "1"),
    frozen: true,
  },
  {
    name: "writeFile, frozen, parent is a file",
    op: (fs) => fs.writeFile("/f.txt/x", "1"),
    frozen: true,
  },
  {
    name: "writeFile, frozen, ancestor is a file",
    op: (fs) => fs.writeFile("/f.txt/a/b", "1"),
    frozen: true,
  },
  {
    name: "writeFile, frozen, onto a directory",
    op: (fs) => fs.writeFile("/d", "1"),
    frozen: true,
  },
  // writeFiles
  {
    name: "writeFiles, a directory and a file parent",
    op: (fs) =>
      fs.writeFiles([
        { path: "/f.txt/x", content: "1" },
        { path: "/d", content: "2" },
      ]),
  },
  {
    name: "writeFiles, a file ancestor",
    op: (fs) =>
      fs.writeFiles([
        { path: "/ok", content: "1" },
        { path: "/f.txt/a/b", content: "2" },
      ]),
  },
  {
    name: "writeFiles past the byte quota",
    op: (fs) =>
      fs.writeFiles([
        { path: "/q1", content: big(15) },
        { path: "/q2", content: big(16) },
        { path: "/q3", content: big(15) },
      ]),
    options: { maxWorkspaceBytes: 30 },
  },
  {
    name: "writeFiles, frozen",
    op: (fs) => fs.writeFiles([{ path: "/n/a", content: "1" }]),
    frozen: true,
  },
  {
    name: "writeFiles, frozen, onto a directory",
    op: (fs) => fs.writeFiles([{ path: "/d", content: "1" }]),
    frozen: true,
  },
  // mkdir
  { name: "mkdir, exists", op: (fs) => fs.mkdir("/f.txt") },
  { name: "mkdir, missing parent", op: (fs) => fs.mkdir("/nope/x") },
  { name: "mkdir, parent is a file", op: (fs) => fs.mkdir("/f.txt/x") },
  {
    name: "mkdir -p, a component is a file",
    op: (fs) => fs.mkdir("/f.txt/x/y", { recursive: true }),
  },
  { name: "mkdir, frozen", op: (fs) => fs.mkdir("/new"), frozen: true },
  { name: "mkdir, frozen, exists", op: (fs) => fs.mkdir("/d"), frozen: true },
  {
    name: "mkdir -p, frozen",
    op: (fs) => fs.mkdir("/new/a", { recursive: true }),
    frozen: true,
  },
  {
    name: "mkdir -p, frozen, a component is a file",
    op: (fs) => fs.mkdir("/f.txt/x", { recursive: true }),
    frozen: true,
  },
  // rm
  { name: "rm, missing", op: (fs) => fs.rm("/nope") },
  { name: "rm, non-empty directory", op: (fs) => fs.rm("/d") },
  { name: "rm, frozen, missing", op: (fs) => fs.rm("/nope"), frozen: true },
  { name: "rm, frozen", op: (fs) => fs.rm("/f.txt"), frozen: true },
  {
    name: "rm, frozen, non-empty directory",
    op: (fs) => fs.rm("/d"),
    frozen: true,
  },
  // mv
  { name: "mv, missing source", op: (fs) => fs.mv("/nope", "/x") },
  {
    name: "mv, missing destination parent",
    op: (fs) => fs.mv("/f.txt", "/nope/x"),
  },
  {
    name: "mv, destination parent is a file",
    op: (fs) => fs.mv("/d/e/x", "/f.txt/x"),
  },
  { name: "mv, file onto a directory", op: (fs) => fs.mv("/f.txt", "/d") },
  { name: "mv, directory onto a file", op: (fs) => fs.mv("/d", "/f.txt") },
  {
    name: "mv, directory onto a non-empty directory",
    op: (fs) => fs.mv("/empty", "/d"),
  },
  { name: "mv into itself", op: (fs) => fs.mv("/d", "/d/e/z"), statements: 0 },
  { name: "mv, frozen", op: (fs) => fs.mv("/f.txt", "/g.txt"), frozen: true },
  {
    name: "mv, frozen, missing source",
    op: (fs) => fs.mv("/nope", "/x"),
    frozen: true,
  },
  // cp
  {
    name: "cp into itself",
    op: (fs) => fs.cp("/d", "/d/z", { recursive: true }),
    statements: 0,
  },
  { name: "cp, missing source", op: (fs) => fs.cp("/nope", "/x") },
  { name: "cp, directory without -r", op: (fs) => fs.cp("/d", "/x") },
  {
    name: "cp, missing destination parent",
    op: (fs) => fs.cp("/f.txt", "/nope/x"),
  },
  {
    name: "cp, destination parent is a file",
    op: (fs) => fs.cp("/d/e/x", "/f.txt/x"),
  },
  { name: "cp, file onto a directory", op: (fs) => fs.cp("/f.txt", "/d") },
  {
    name: "cp -r onto a file",
    op: (fs) => fs.cp("/d", "/f.txt", { recursive: true }),
  },
  {
    name: "cp -r, destination ancestor is a file",
    op: (fs) => fs.cp("/d", "/f.txt/a/b", { recursive: true }),
  },
  {
    name: "cp -r past maxCpNodes",
    op: (fs) => fs.cp("/d", "/new", { recursive: true }),
    options: { maxCpNodes: 2 },
  },
  {
    name: "cp -r past maxCpNodes into an empty directory",
    op: (fs) => fs.cp("/d", "/empty", { recursive: true }),
    options: { maxCpNodes: 2 },
  },
  { name: "cp, frozen", op: (fs) => fs.cp("/f.txt", "/g.txt"), frozen: true },
  {
    name: "cp -r, frozen",
    op: (fs) => fs.cp("/d", "/new", { recursive: true }),
    frozen: true,
  },
  {
    name: "cp -r, frozen, past maxCpNodes",
    op: (fs) => fs.cp("/d", "/new", { recursive: true }),
    options: { maxCpNodes: 2 },
    frozen: true,
  },
  {
    name: "cp -r, frozen, past maxCpNodes into an empty directory",
    op: (fs) => fs.cp("/d", "/empty", { recursive: true }),
    options: { maxCpNodes: 2 },
    frozen: true,
  },
  {
    name: "cp, frozen, missing source",
    op: (fs) => fs.cp("/nope", "/x"),
    frozen: true,
  },
  // symlink
  {
    name: "symlink, missing parent",
    op: (fs) => fs.symlink("/f.txt", "/nope/l"),
  },
  {
    name: "symlink, parent is a file",
    op: (fs) => fs.symlink("/f.txt", "/f.txt/l"),
  },
  {
    name: "symlink, frozen",
    op: (fs) => fs.symlink("/f.txt", "/l2"),
    frozen: true,
  },
  {
    name: "symlink, frozen, missing parent",
    op: (fs) => fs.symlink("/f.txt", "/nope/l"),
    frozen: true,
  },
  // link
  { name: "link, missing source", op: (fs) => fs.link("/nope", "/h") },
  { name: "link of a directory", op: (fs) => fs.link("/d", "/h") },
  {
    name: "link, missing destination parent",
    op: (fs) => fs.link("/f.txt", "/nope/h"),
  },
  {
    name: "link, destination parent is a file",
    op: (fs) => fs.link("/d/e/x", "/f.txt/h"),
  },
  { name: "link onto a directory", op: (fs) => fs.link("/f.txt", "/d") },
  { name: "link, frozen", op: (fs) => fs.link("/f.txt", "/h"), frozen: true },
  // chmod, utimes
  { name: "chmod, missing", op: (fs) => fs.chmod("/nope", 0o600) },
  {
    name: "utimes, missing",
    op: (fs) => fs.utimes("/nope", new Date(0), new Date(0)),
  },
  {
    name: "chmod, frozen",
    op: (fs) => fs.chmod("/f.txt", 0o600),
    frozen: true,
  },
  {
    name: "utimes, frozen, missing",
    op: (fs) => fs.utimes("/nope", new Date(0), new Date(0)),
    frozen: true,
  },
];

describe.each(TEST_ADAPTERS)(
  "one-statement errors match the transactional path [%s]",
  (_name, factory) => {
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

    /** Entry rows and the version rows' bookkeeping: what a write changes. */
    const state = async () =>
      (
        await client.query<{ n: number | string; w: string }>(
          `SELECT (SELECT count(*) FROM fs_entries WHERE workspace_id = $1) AS n,
                  (SELECT string_agg(last_write_at::text, ',' ORDER BY id)
                   FROM fs_versions WHERE workspace_id = $1) AS w`,
          [WS]
        )
      ).rows[0];

    for (const rootDir of ["/", "/r"]) {
      for (const c of CASES) {
        it(`${c.name} (rootDir ${rootDir})`, async () => {
          await resetWorkspace(client, WS);
          const root = new PgFileSystem({ db: client, workspaceId: WS });
          await root.init();
          if (rootDir !== "/") {
            await root.mkdir(rootDir);
          }
          const seed = new PgFileSystem({
            db: client,
            workspaceId: WS,
            rootDir,
          });
          await seed.writeFile("/f.txt", "a\n");
          await seed.mkdir("/d/e", { recursive: true });
          await seed.writeFile("/d/e/x", "x");
          await seed.mkdir("/empty");
          await seed.symlink("/f.txt", "/link");

          const open = (counter: Counter) =>
            new PgFileSystem({
              db: counting(client, counter),
              workspaceId: WS,
              rootDir,
              ...c.options,
            });
          // Warm: version id and node count cached, one-statement paths open.
          const warmCounter = { statements: 0, transactions: 0 };
          const warm = open(warmCounter);
          await warm.writeFile("/warm", "w");
          if (c.frozen) {
            await root.freeze();
          }

          const before = await state();
          // The reference: the transactional path all the way.
          const coldCounter = { statements: 0, transactions: 0 };
          const cold = new TransactionalFs({
            db: counting(client, coldCounter),
            workspaceId: WS,
            rootDir,
            ...c.options,
          });
          const expected = await viaTransaction(cold, c.op).then(
            () => ({ resolved: true }),
            (error: unknown) => shape(error)
          );
          expect(coldCounter.transactions).toBeGreaterThan(0);
          expect(expected).toHaveProperty("type");
          expect(await state()).toEqual(before);

          warmCounter.statements = 0;
          warmCounter.transactions = 0;
          const actual = await c.op(warm).then(
            () => ({ resolved: true }),
            (error: unknown) => shape(error)
          );
          expect(actual).toEqual(expected);
          expect(warmCounter).toEqual({
            statements: c.statements ?? 1,
            transactions: 0,
          });
          expect(await state()).toEqual(before);
        });
      }
    }

    /** Every entry row of `ws`, without ids, times or the workspace label. */
    const rows = async (ws: string) =>
      (
        await client.query(
          `SELECT subpath(path, 1)::text AS path, node_type,
                  encode(blob_hash, 'hex') AS blob, symlink_target, mode,
                  size_bytes::text AS size
           FROM fs_entries WHERE workspace_id = $1 AND nlevel(path) > 1
           ORDER BY path`,
          [ws]
        )
      ).rows;

    it("writes what the transactional path writes", async () => {
      const ops: ((fs: PgFileSystem) => Promise<unknown>)[] = [
        (fs) => fs.writeFile("/n1/n2/f.txt", "deep"),
        (fs) =>
          fs.writeFiles([
            { path: "/w/a/one", content: "1" },
            { path: "/w/b", content: new Uint8Array([0, 1]) },
            { path: "/f.txt", content: "over" },
          ]),
        (fs) => fs.symlink("/f.txt", "/d/l"),
        (fs) => fs.link("/f.txt", "/d/h"),
        (fs) => fs.link("/d/l", "/d/l2"),
        (fs) => fs.chmod("/f.txt", 0o600),
        (fs) => fs.chmod("/d", 0o700),
        (fs) => fs.rm("/d/e/x"),
        (fs) => fs.cp("/d", "/c1/c2", { recursive: true }),
        (fs) => fs.cp("/d", "/empty", { recursive: true }),
        (fs) => fs.cp("/link", "/l3"),
        (fs) => fs.cp("/f.txt", "/n1/f2.txt", { recursive: true }),
        (fs) => fs.mkdir("/p/q/r", { recursive: true }),
        (fs) => fs.mv("/c1", "/p/q/c1"),
        (fs) => fs.rm("/n1", { recursive: true }),
        (fs) => fs.writeFile("/n1/again", "back"),
      ];
      const seeded = async (ws: string) => {
        await resetWorkspace(client, ws);
        const fs = new PgFileSystem({ db: client, workspaceId: ws });
        await fs.init();
        await fs.writeFile("/f.txt", "a\n");
        await fs.mkdir("/d/e", { recursive: true });
        await fs.writeFile("/d/e/x", "x");
        await fs.mkdir("/empty");
        await fs.symlink("/f.txt", "/link");
      };
      const cold = `${WS}-cold`;
      const warm = `${WS}-warm`;
      await seeded(cold);
      await seeded(warm);
      const counter = { statements: 0, transactions: 0 };
      const handle = new PgFileSystem({
        db: counting(client, counter),
        workspaceId: warm,
      });
      await handle.writeFile("/warm", "w");
      await new PgFileSystem({ db: client, workspaceId: cold }).writeFile(
        "/warm",
        "w"
      );
      for (const op of ops) {
        await viaTransaction(
          new TransactionalFs({ db: client, workspaceId: cold }),
          op
        );
        counter.statements = 0;
        counter.transactions = 0;
        await op(handle);
        expect(counter).toEqual({ statements: 1, transactions: 0 });
      }
      expect(await rows(warm)).toEqual(await rows(cold));
      await resetWorkspace(client, cold);
      await resetWorkspace(client, warm);
    });
  }
);

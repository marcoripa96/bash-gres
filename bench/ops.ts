/**
 * Every public operation, on every adapter: median latency and statements
 * per call (counted through the `trace` hook).
 *
 *   bun run test:db
 *   bun bench/ops.ts                       # loopback
 *   BENCH_RTT_MS=1 bun bench/ops.ts        # through a proxy adding ~1 ms per round trip
 *
 * Env: BENCH_ADAPTERS (comma list), BENCH_FILES (seed size, default 2000),
 * BENCH_RUNS (timed runs per op, default 15), TEST_DATABASE_URL (base URL;
 * the bench uses its own database, `<base>_bench`).
 */
import { SQL } from "bun";
import { drizzle as drizzleBun } from "drizzle-orm/bun-sql";
import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import pg from "pg";
import postgres from "postgres";

import { createDrizzleClient } from "../lib/adapters/drizzle/adapter.js";
import { createNodePgClient } from "../lib/adapters/node-postgres/index.js";
import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { setup } from "../lib/core/setup.js";
import type { SqlClient, TraceEvent } from "../lib/core/types.js";
import {
  BASE_TEST_DB_URL,
  databaseName,
  withDatabase,
} from "../tests/test-db.js";

const FILES = Number(process.env["BENCH_FILES"] ?? 2000);
const RUNS = Number(process.env["BENCH_RUNS"] ?? 15);
const RTT_MS = Number(process.env["BENCH_RTT_MS"] ?? 0);
const DB = `${databaseName(BASE_TEST_DB_URL)}_bench`;
/**
 * analyzed (default): ANALYZE after seeding. stale: never analyzed (bulk
 * load on a new database). new-tenant: another workspace is seeded and
 * analyzed first, then the measured one is seeded without ANALYZE (a new
 * tenant the statistics do not know yet).
 */
const STATS = process.env["BENCH_STATS"] ?? "analyzed";
const STALE = STATS !== "analyzed";
/** BENCH_COLD=1: every timed call on a new handle (as an app that builds one per request). */
const COLD = process.env["BENCH_COLD"] === "1";

// -- Database and optional latency proxy -------------------------------------

async function prepareDatabase(): Promise<string> {
  const admin = postgres(withDatabase(BASE_TEST_DB_URL, "postgres"), {
    onnotice: () => {},
    max: 1,
  });
  await admin.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE "${DB}"`);
  await admin.end();
  const url = withDatabase(BASE_TEST_DB_URL, DB);
  const sql = postgres(url, { onnotice: () => {}, max: 1 });
  await setup(createPostgresClient(sql), {
    enableRLS: false,
    enableFullTextSearch: false,
    enableVectorSearch: false,
    enableTrigramSearch: true,
  });
  if (STALE) {
    for (const t of [
      "fs_entries",
      "fs_blobs",
      "fs_versions",
      "version_ancestors",
      "fs_version_roots",
      "fs_version_merges",
    ]) {
      await sql.unsafe(`ALTER TABLE ${t} SET (autovacuum_enabled = off)`);
    }
  }
  await sql.end();
  return url;
}

/** A TCP proxy (own process) delaying each direction by RTT/2. */
function startProxy(url: string): { url: string; stop: () => void } {
  if (RTT_MS <= 0) return { url, stop: () => {} };
  const u = new URL(url);
  const port = 15400 + Math.floor(Math.random() * 500);
  const proc = Bun.spawn(
    [
      "bun",
      "bench/latency-proxy.ts",
      String(port),
      u.hostname,
      u.port || "5432",
      String(RTT_MS / 2),
    ],
    { stdio: ["ignore", "ignore", "inherit"] }
  );
  u.hostname = "127.0.0.1";
  u.port = String(port);
  return { url: u.toString(), stop: () => proc.kill() };
}

// -- Adapters -----------------------------------------------------------------

interface Adapter {
  name: string;
  client: SqlClient;
  close: () => Promise<void>;
}

const ADAPTERS: Record<string, (url: string) => Adapter> = {
  postgres: (url) => {
    const sql = postgres(url, { onnotice: () => {} });
    return {
      name: "postgres",
      client: createPostgresClient(sql),
      close: () => sql.end(),
    };
  },
  "postgres-prepared": (url) => {
    const sql = postgres(url, { onnotice: () => {} });
    return {
      name: "postgres-prepared",
      client: createPostgresClient(sql, { prepare: true }),
      close: () => sql.end(),
    };
  },
  drizzle: (url) => {
    const sql = postgres(url, { onnotice: () => {} });
    return {
      name: "drizzle",
      client: createDrizzleClient(drizzlePg({ client: sql })),
      close: () => sql.end(),
    };
  },
  "node-postgres": (url) => {
    const pool = new pg.Pool({ connectionString: url, pipeline: true });
    return {
      name: "node-postgres",
      client: createNodePgClient(pool),
      close: () => pool.end(),
    };
  },
  "drizzle-bun-sql": (url) => {
    const sql = new SQL({ url, max: 10 });
    return {
      name: "drizzle-bun-sql",
      client: createDrizzleClient(drizzleBun({ client: sql })),
      close: () => sql.close(),
    };
  },
};

// -- Workload -------------------------------------------------------------------

const DIRS = ["docs", "src/app", "src/lib", "notes/2026", "data"];

function body(i: number): string {
  const lines = [`# File ${i}`, ""];
  for (let l = 0; l < 40; l++) {
    lines.push(
      `Line ${l} of file ${i}: ${l % 7 === 0 ? "TODO revisit" : "plain text"} ${"x".repeat(20)}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function pathOf(i: number): string {
  return `/${DIRS[i % DIRS.length]}/f${String(i).padStart(5, "0")}.md`;
}

interface Op {
  name: string;
  /** Run once; `i` varies the target so caches do not answer everything. */
  run: (fs: PgFileSystem, i: number) => Promise<unknown>;
}

const OPS: Op[] = [
  { name: "exists (hit)", run: (fs, i) => fs.exists(pathOf(i)) },
  { name: "exists (miss)", run: (fs, i) => fs.exists(`/docs/missing-${i}.md`) },
  { name: "stat", run: (fs, i) => fs.stat(pathOf(i)) },
  { name: "readFile", run: (fs, i) => fs.readFile(pathOf(i)) },
  {
    name: "readFiles x50",
    run: (fs, i) =>
      fs.readFiles(
        Array.from({ length: 50 }, (_, k) => pathOf((i * 50 + k) % FILES))
      ),
  },
  { name: "readdir (400)", run: (fs) => fs.readdir("/docs") },
  { name: "readdirWithStats (400)", run: (fs) => fs.readdirWithStats("/docs") },
  { name: "walk /src (800)", run: (fs) => fs.walk("/src") },
  { name: "glob **/*.md", run: (fs) => fs.glob("/notes/**/*.md") },
  {
    name: "writeFile (new)",
    run: (fs, i) => fs.writeFile(`/scratch/w${i}-${Math.random()}.md`, body(i)),
  },
  {
    name: "writeFile (overwrite)",
    run: (fs, i) => fs.writeFile(pathOf(i), body(i + 1)),
  },
  { name: "appendFile", run: (fs, i) => fs.appendFile(pathOf(i), "more\n") },
  {
    name: "writeFiles x50",
    run: (fs, i) =>
      fs.writeFiles(
        Array.from({ length: 50 }, (_, k) => ({
          path: `/bulk/${i}-${Math.random()}/${k}.md`,
          content: body(k),
        }))
      ),
  },
  {
    name: "mkdir -p",
    run: (fs, i) =>
      fs.mkdir(`/deep/${i}/${Math.random()}/a/b`, { recursive: true }),
  },
  {
    name: "cp file",
    run: (fs, i) => fs.cp(pathOf(i), `/copies/${i}-${Math.random()}.md`),
  },
  {
    name: "mv file",
    run: async (fs, i) => {
      const p = `/mv/${i}-${Math.random()}`;
      await fs.writeFile(`${p}.md`, "x");
      return fs.mv(`${p}.md`, `${p}-moved.md`);
    },
  },
  {
    name: "rm file",
    run: async (fs, i) => {
      const p = `/rm/${i}-${Math.random()}.md`;
      await fs.writeFile(p, "x");
      return fs.rm(p);
    },
  },
  {
    name: "writeFile (missing parent)",
    run: (fs, i) => fs.writeFile(`/np/${i}-${Math.random()}/f.md`, body(i)),
  },
  {
    name: "symlink",
    run: (fs, i) => fs.symlink(pathOf(i), `/copies/l${i}-${Math.random()}`),
  },
  {
    name: "link",
    run: (fs, i) => fs.link(pathOf(i), `/copies/h${i}-${Math.random()}.md`),
  },
  { name: "chmod", run: (fs, i) => fs.chmod(pathOf(i), 0o600 + (i % 2)) },
  {
    name: "utimes",
    run: (fs, i) => fs.utimes(pathOf(i), new Date(), new Date()),
  },
  {
    name: "cp -r (6 nodes)",
    run: (fs, i) =>
      fs.cp("/tree", `/copies/t${i}-${Math.random()}`, { recursive: true }),
  },
  {
    name: "rm ENOENT (error)",
    run: (fs, i) =>
      fs.rm(`/docs/missing-${i}.md`).then(
        () => {
          throw new Error("no error");
        },
        (e: { code?: string }) => {
          if (e.code !== "ENOENT") throw e;
        }
      ),
  },
  {
    name: "mkdir EEXIST (error)",
    run: (fs) =>
      fs.mkdir("/docs").then(
        () => {
          throw new Error("no error");
        },
        (e: { code?: string }) => {
          if (e.code !== "EEXIST") throw e;
        }
      ),
  },
  {
    name: "grep rare (-n)",
    run: (fs, i) => fs.grep(`file ${i % FILES}:`, { path: "/" }),
  },
  {
    name: "grep common -l",
    run: (fs) => fs.grepFiles("TODO revisit", { path: "/" }),
  },
  {
    name: "grep common -c",
    run: (fs) => fs.grepCount("TODO revisit", { path: "/" }),
  },
  {
    name: "grep regex -n limit 100",
    run: (fs) =>
      fs.grep("Line [0-9]+ of file 1[0-9]{3}", { path: "/", limit: 100 }),
  },
  { name: "getUsage", run: (fs) => fs.getUsage() },
  { name: "listHistory (20)", run: (fs) => fs.listHistory({ limit: 20 }) },
  {
    name: "listHistory paths",
    run: (fs) => fs.listHistory({ limit: 20, includeChanges: "paths" }),
  },
  { name: "diff vs fork", run: (fs) => fs.diff("bench-fork") },
];

function median(xs: number[]): number {
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

async function seed(client: SqlClient, ws: string): Promise<void> {
  const fs = new PgFileSystem({ db: client, workspaceId: ws });
  await fs.init();
  for (let start = 0; start < FILES; start += 500) {
    await fs.writeFiles(
      Array.from({ length: Math.min(500, FILES - start) }, (_, k) => ({
        path: pathOf(start + k),
        content: body(start + k),
      }))
    );
  }
  await fs.mkdir("/copies", { recursive: true });
  await fs.writeFiles(
    ["a", "b", "sub/c", "sub/d"].map((n) => ({
      path: `/tree/${n}.md`,
      content: `${n}\n`,
    }))
  );
  // A short history, and a fork that differs on 50 files.
  for (let v = 0; v < 20; v++) await fs.writeFile("/history.md", `v${v}\n`);
  await fs.fork("bench-fork");
  const fork = new PgFileSystem({
    db: client,
    workspaceId: ws,
    version: "bench-fork",
  });
  await fork.writeFiles(
    Array.from({ length: 50 }, (_, k) => ({
      path: pathOf(k * 7),
      content: "changed\n",
    }))
  );
}

async function main(): Promise<void> {
  const url = await prepareDatabase();
  const proxy = startProxy(url);
  await Bun.sleep(RTT_MS > 0 ? 300 : 0);
  const names =
    process.env["BENCH_ADAPTERS"]?.split(",") ?? Object.keys(ADAPTERS);
  const table = new Map<string, Map<string, string>>();
  try {
    for (const name of names) {
      const factory = ADAPTERS[name];
      if (!factory) throw new Error(`unknown adapter ${name}`);
      const adapter = factory(proxy.url);
      const ws = `bench-${name}`;
      if (STATS === "new-tenant") {
        await seed(adapter.client, `other-${name}`);
        await adapter.client.query("ANALYZE");
      }
      await seed(adapter.client, ws);
      // Steady state: statistics as autovacuum would have them. With
      // BENCH_STATS=stale, none: the tables as right after a bulk load.
      if (!STALE) await adapter.client.query("ANALYZE");
      let statements = 0;
      const trace = (e: TraceEvent) => {
        if (e.type === "query") statements++;
      };
      for (const op of OPS) {
        // A fresh handle per op: no warm cache carried from another op,
        // but the first call (version lookup) is not timed.
        const fs = new PgFileSystem({
          db: adapter.client,
          workspaceId: ws,
          trace,
        });
        const row = table.get(op.name) ?? new Map<string, string>();
        table.set(op.name, row);
        const times: number[] = [];
        try {
          await op.run(fs, 0);
          statements = 0;
          for (let r = 1; r <= RUNS; r++) {
            const t0 = performance.now();
            await op.run(
              COLD
                ? new PgFileSystem({
                    db: adapter.client,
                    workspaceId: ws,
                    trace,
                  })
                : fs,
              r
            );
            times.push(performance.now() - t0);
          }
        } catch (e) {
          row.set(
            name,
            `ERR ${(e as { code?: string }).code ?? (e as Error).message.slice(0, 30)}`
          );
          process.stderr.write(
            `${name} / ${op.name}: ${(e as Error).message}\n`
          );
          continue;
        }
        const perCall = statements / RUNS;
        row.set(
          name,
          `${median(times).toFixed(2)} ms · ${Number.isInteger(perCall) ? perCall : perCall.toFixed(1)}q`
        );
      }
      await adapter.close();
      process.stderr.write(`done: ${name}\n`);
    }
  } finally {
    proxy.stop();
  }
  console.log(
    `\nFILES=${FILES} RUNS=${RUNS} RTT=${RTT_MS} ms stats=${STATS}${COLD ? " cold" : ""} (median latency · statements per call)\n`
  );
  console.log(`| op | ${names.join(" | ")} |`);
  console.log(`|---|${names.map(() => "---").join("|")}|`);
  for (const [op, row] of table) {
    console.log(
      `| ${op} | ${names.map((n) => row.get(n) ?? "").join(" | ")} |`
    );
  }
}

await main();

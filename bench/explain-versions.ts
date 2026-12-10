/**
 * Generic plans of the version ops' statements (fork, freeze, renameVersion,
 * deleteVersion, promoteTo, merge, revert, cherryPick, detach, materialize),
 * under bench/ops.ts's statistics states, on a version with history (a
 * chain of forks, each with writes of its own).
 *
 *   BENCH_STATS=analyzed|stale|new-tenant bun bench/explain-versions.ts
 *
 * Each op runs once on a warm handle; its last statement sent with
 * settings (text and parameters, caught at the driver) is then PREPAREd and
 * EXPLAIN ANALYZEd with `plan_cache_mode = force_generic_plan` in a
 * transaction that rolls back, after the version row lock the real call
 * takes. Prints execution time, the plan's estimated total cost (JIT
 * starts at 100000), its fs_entries scans and its largest nested-loop
 * inner loop count. Env: BENCH_FILES (seed size, default 2000),
 * BENCH_PLANS=1 prints the whole plans, TEST_DATABASE_URL (base URL; uses
 * `<base>_explain_versions`).
 */
import postgres from "postgres";

import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { setup } from "../lib/core/setup.js";
import type { SqlClient, SqlParam } from "../lib/core/types.js";
import {
  BASE_TEST_DB_URL,
  databaseName,
  withDatabase,
} from "../tests/test-db.js";

const FILES = Number(process.env["BENCH_FILES"] ?? 2000);
const STATS = process.env["BENCH_STATS"] ?? "analyzed";
const DB = `${databaseName(BASE_TEST_DB_URL)}_explain_versions`;
const DEPTH = 5;

const DIRS = ["docs", "src/app", "src/lib", "notes/2026", "data"];
const body = (i: number) =>
  `# File ${i}\n\n${`Line of file ${i}: plain text\n`.repeat(40)}`;
const pathOf = (i: number) =>
  `/${DIRS[i % DIRS.length]}/f${String(i).padStart(5, "0")}.md`;

/** main with FILES files, then a chain of DEPTH forks with 20 writes each. */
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
  let tip = fs;
  for (let d = 1; d <= DEPTH; d++) {
    tip = await tip.fork(`h${d}`);
    await tip.writeFiles(
      Array.from({ length: 20 }, (_, k) => ({
        path: pathOf((d * 31 + k * 17) % FILES),
        content: `h${d} ${k}\n`,
      }))
    );
  }
}

function literal(p: SqlParam): string {
  if (p === null || p === undefined) {
    return "NULL";
  }
  if (typeof p === "number" || typeof p === "bigint") {
    return String(p);
  }
  if (typeof p === "boolean") {
    return p ? "true" : "false";
  }
  if (p instanceof Uint8Array) {
    return `'\\x${Buffer.from(p).toString("hex")}'`;
  }
  if (p instanceof Date) {
    return `'${p.toISOString()}'`;
  }
  if (Array.isArray(p)) {
    return `'{${p.map((x) => `"${String(x).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("'", "''")}"`).join(",")}}'`;
  }
  return `'${String(p).replaceAll("'", "''")}'`;
}

let seq = 0;
const label = (p: string) => `${p}${seq++}`;

/** A fork of `fs` changing `n` files. */
async function changed(fs: PgFileSystem, n: number): Promise<PgFileSystem> {
  const f = await fs.fork(label("c"));
  if (n > 0) {
    await f.writeFiles(
      Array.from({ length: n }, (_, k) => ({
        path: pathOf((seq * 7 + k * 13) % FILES),
        content: `changed ${seq} ${k}\n`,
      }))
    );
  }
  return f;
}

type Op = [string, (tip: PgFileSystem) => Promise<() => Promise<unknown>>];

const ONLY = process.env["BENCH_OPS"]
  ? new RegExp(process.env["BENCH_OPS"], "u")
  : null;
const OPS: Op[] = [
  ["fork", async (tip) => () => tip.fork(label("f"))],
  [
    "freeze",
    async (tip) => {
      const f = await changed(tip, 1);
      return () => f.freeze();
    },
  ],
  [
    "renameVersion swap",
    async (tip) => {
      const f = await changed(tip, 1);
      const g = await changed(tip, 1);
      return () => f.renameVersion(g.version, { swap: true });
    },
  ],
  [
    "deleteVersion (hard)",
    async (tip) => {
      const f = await changed(tip, 50);
      return () => tip.deleteVersion(f.version);
    },
  ],
  [
    "merge 50 files",
    async (tip) => {
      const f = await changed(tip, 50);
      return () => tip.merge(f.version);
    },
  ],
  [
    "merge 3-way 50 + conflict",
    async (tip) => {
      const src = await changed(tip, 50);
      const dst = await changed(tip, 50);
      await src.writeFile("/x.md", "theirs\n");
      await dst.writeFile("/x.md", "ours\n");
      return () =>
        dst.merge(src.version, { strategy: "theirs", includeContent: true });
    },
  ],
  [
    "merge dryRun 50",
    async (tip) => {
      const f = await changed(tip, 50);
      return () => tip.merge(f.version, { dryRun: true });
    },
  ],
  [
    "cherryPick 50",
    async (tip) => {
      const f = await changed(tip, 50);
      return () => tip.cherryPick(f.version, ["/docs", "/src"]);
    },
  ],
  [
    "revert 50",
    async (tip) => {
      const f = await changed(tip, 50);
      return () => f.revert(tip.version);
    },
  ],
  [
    "materialize",
    async (tip) => {
      const f = await changed(tip, 5);
      return () => f.materialize();
    },
  ],
  [
    "detach",
    async (tip) => {
      const f = await changed(tip, 5);
      return () => f.detach();
    },
  ],
];

async function main(): Promise<void> {
  const admin = postgres(withDatabase(BASE_TEST_DB_URL, "postgres"), {
    onnotice: () => {},
    max: 1,
  });
  await admin.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE "${DB}"`);
  await admin.end();
  const sql = postgres(withDatabase(BASE_TEST_DB_URL, DB), {
    onnotice: () => {},
  });
  const raw = createPostgresClient(sql);
  await setup(raw, {
    enableRLS: false,
    enableFullTextSearch: false,
    enableVectorSearch: false,
    enableTrigramSearch: true,
  });
  if (STATS !== "analyzed") {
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
  const ws = "explain";
  if (STATS === "new-tenant") {
    await seed(raw, "other");
    await sql.unsafe("ANALYZE");
  }
  await seed(raw, ws);
  if (STATS === "analyzed") {
    await sql.unsafe("ANALYZE");
  }

  let caught: { text: string; params: SqlParam[]; lock: string | null } | null =
    null;
  // Armed, the first statement sent with settings is caught, not run: the
  // op fails and leaves the data as it was, for EXPLAIN ANALYZE.
  let armed = false;
  const CAUGHT = new Error("caught");
  const catching: SqlClient = {
    query: (t, p) => raw.query(t, p),
    transaction: (fn) => raw.transaction(fn),
    queryWithSettings: (settings, text, params, plan) => {
      if (armed) {
        armed = false;
        const v = plan?.version;
        caught = {
          text,
          params: params ?? [],
          lock: v?.kind === "lock" ? String(v.versionId) : null,
        };
        return Promise.reject(CAUGHT);
      }
      return raw.queryWithSettings!(settings, text, params, plan);
    },
  };
  console.log(
    `\nstats=${STATS} FILES=${FILES} depth=${DEPTH} (generic plan: execution ms, estimated cost, fs_entries scans, max nested-loop inner loops)\n`
  );
  console.log(
    "| op | exec ms | est. cost | fs_entries scans | max loops |\n|---|---|---|---|---|"
  );
  let n = 0;
  for (const [name, prepare] of OPS.filter(
    ([opName]) => !ONLY || ONLY.test(opName)
  )) {
    const tip = new PgFileSystem({
      db: catching,
      workspaceId: ws,
      version: `h${DEPTH}`,
    });
    await tip.writeFile("/warm", "w");
    const op = await prepare(tip);
    caught = null;
    armed = true;
    await op().catch((error: unknown) => {
      if (error !== CAUGHT) {
        throw error;
      }
    });
    armed = false;
    const c = caught as {
      text: string;
      params: SqlParam[];
      lock: string | null;
    } | null;
    if (!c) {
      console.log(`| ${name} | (no statement with settings) | | | |`);
      continue;
    }
    const plan: string[] = [];
    const id = ++n;
    await sql
      .begin(async (tx) => {
        await tx.unsafe("SELECT set_config('app.workspace_id', $1, true)", [
          ws,
        ]);
        await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
        if (c.lock) {
          await tx.unsafe(
            `SELECT 1 FROM fs_versions WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE`,
            [ws, c.lock]
          );
        }
        await tx.unsafe(`PREPARE vx${id} AS ${c.text}`);
        const r = await tx.unsafe(
          `EXPLAIN (ANALYZE, BUFFERS, SUMMARY ON) EXECUTE vx${id}(${c.params.map(literal).join(", ")})`
        );
        for (const row of r) {
          plan.push(String(Object.values(row)[0]));
        }
        throw new Error("rollback");
      })
      .catch((error: Error) => {
        if (error.message !== "rollback") {
          throw error;
        }
      });
    const exec =
      plan
        .find((l) => l.includes("Execution Time"))
        ?.replace(/.*Execution Time: /u, "") ?? "?";
    const cost =
      /cost=[\d.]+\.\.(?<total>[\d.]+)/u.exec(plan[0] ?? "")?.[1] ?? "?";
    const scans = plan
      .filter((l) => /Scan.* on fs_entries/u.test(l))
      .map((l) =>
        l
          .trim()
          .replace(/^->\s*/u, "")
          .replace(/ \(cost.*/u, "")
          .replace(/ on fs_entries.*/u, "")
      );
    const counts = new Map<string, number>();
    for (const s of scans) {
      counts.set(s, (counts.get(s) ?? 0) + 1);
    }
    const loops = Math.max(
      0,
      ...plan.map((l) => Number(/loops=(?<loops>\d+)/u.exec(l)?.[1] ?? 0))
    );
    console.log(
      `| ${name} | ${exec} | ${cost} | ${[...counts].map(([s, k]) => `${s}${k > 1 ? ` x${k}` : ""}`).join(", ")} | ${loops} |`
    );
    if (process.env["BENCH_PLANS"]) {
      console.log(plan.join("\n"));
    }
  }
  await sql.end();
  const drop = postgres(withDatabase(BASE_TEST_DB_URL, "postgres"), {
    onnotice: () => {},
    max: 1,
  });
  await drop.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
  await drop.end();
}

await main();

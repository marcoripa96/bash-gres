/**
 * Generic plans of the one-statement writes (`FsFusedWritesBase`), under
 * bench/ops.ts's statistics states.
 *
 *   BENCH_STATS=analyzed|stale|new-tenant bun bench/explain-writes.ts
 *
 * Each op runs once on a warm handle; its statement (text and parameters,
 * caught at the driver) is then PREPAREd and EXPLAIN ANALYZEd with
 * `plan_cache_mode = force_generic_plan` in a transaction that rolls back,
 * after the version row lock the real call takes. Prints each op's
 * execution time and its plan's scans of fs_entries. Env: BENCH_FILES
 * (seed size, default 2000), BENCH_PLANS=1 prints the whole plans,
 * TEST_DATABASE_URL (base URL; uses `<base>_explain`).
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
const DB = `${databaseName(BASE_TEST_DB_URL)}_explain`;

const DIRS = ["docs", "src/app", "src/lib", "notes/2026", "data"];
const body = (i: number) =>
  `# File ${i}\n\n${`Line of file ${i}: plain text\n`.repeat(40)}`;
const pathOf = (i: number) =>
  `/${DIRS[i % DIRS.length]}/f${String(i).padStart(5, "0")}.md`;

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
  for (let v = 0; v < 20; v++) {
    await fs.writeFile("/history.md", `v${v}\n`);
  }
  await fs.fork("bench-fork");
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

  let caught: { text: string; params: SqlParam[]; versionId: string } | null =
    null;
  const catching: SqlClient = {
    query: (t, p) => raw.query(t, p),
    transaction: (fn) => raw.transaction(fn),
    queryWithSettings: (settings, text, params, plan) => {
      const v = plan?.version;
      if (v?.kind === "lock") {
        caught = { text, params: params ?? [], versionId: String(v.versionId) };
      }
      return raw.queryWithSettings!(settings, text, params, plan);
    },
  };
  const OPS: [
    string,
    (fs: PgFileSystem, i: number) => Promise<unknown>,
    object?,
  ][] = [
    ["writeFile (new)", (fs, i) => fs.writeFile(`/scratch/w${i}.md`, body(i))],
    ["writeFile (overwrite)", (fs, i) => fs.writeFile(pathOf(i), body(i + 1))],
    [
      "writeFile (missing parent)",
      (fs, i) => fs.writeFile(`/np/${i}/a/f.md`, body(i)),
    ],
    [
      "writeFile (quota)",
      (fs, i) => fs.writeFile(`/q/w${i}.md`, body(i)),
      { maxWorkspaceBytes: 1e12 },
    ],
    [
      "writeFiles x50",
      (fs, i) =>
        fs.writeFiles(
          Array.from({ length: 50 }, (_, k) => ({
            path: `/bulk/${i}/${k}.md`,
            content: body(k + i),
          }))
        ),
    ],
    [
      "writeFiles x50 (quota)",
      (fs, i) =>
        fs.writeFiles(
          Array.from({ length: 50 }, (_, k) => ({
            path: `/bulkq/${i}/${k}.md`,
            content: body(k + i + 9),
          }))
        ),
      { maxWorkspaceBytes: 1e12 },
    ],
    ["appendFile", (fs, i) => fs.appendFile(pathOf(i), "more\n")],
    ["mkdir -p", (fs, i) => fs.mkdir(`/deep/${i}/a/b`, { recursive: true })],
    ["mkdir EEXIST", (fs) => fs.mkdir("/docs").catch(() => {})],
    ["rm ENOENT", (fs, i) => fs.rm(`/docs/missing-${i}.md`).catch(() => {})],
    ["rm file", (fs, i) => fs.rm(pathOf(i + 10))],
    ["mv file", (fs, i) => fs.mv(pathOf(i + 20), `/copies/m${i}.md`)],
    ["cp file", (fs, i) => fs.cp(pathOf(i), `/copies/c${i}.md`)],
    [
      "cp -r (6 nodes)",
      (fs, i) => fs.cp("/tree", `/copies/t${i}`, { recursive: true }),
    ],
    [
      "cp -r /docs (400)",
      (fs, i) => fs.cp("/docs", `/copies/docs${i}`, { recursive: true }),
    ],
    ["symlink", (fs, i) => fs.symlink(pathOf(i), `/copies/l${i}`)],
    ["link", (fs, i) => fs.link(pathOf(i), `/copies/h${i}.md`)],
    ["chmod", (fs, i) => fs.chmod(pathOf(i), 0o600)],
    ["utimes", (fs, i) => fs.utimes(pathOf(i), new Date(), new Date())],
  ];
  let prepared = 0;
  console.log(
    `\nstats=${STATS} FILES=${FILES} (generic plan: execution ms, fs_entries scans)\n`
  );
  console.log("| op | exec ms | fs_entries scans |\n|---|---|---|");
  for (const [name, op, opts] of OPS) {
    const fs = new PgFileSystem({
      db: catching,
      workspaceId: ws,
      ...opts,
    });
    await fs.writeFile("/warm", "w");
    caught = null;
    await op(fs, 1);
    const c = caught as {
      text: string;
      params: SqlParam[];
      versionId: string;
    } | null;
    if (!c) {
      console.log(`| ${name} | (no one-statement call) | |`);
      continue;
    }
    const plan: string[] = [];
    const n = ++prepared;
    await sql
      .begin(async (tx) => {
        await tx.unsafe("SELECT set_config('app.workspace_id', $1, true)", [
          ws,
        ]);
        await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan");
        await tx.unsafe(
          `SELECT 1 FROM fs_versions WHERE workspace_id = $1 AND id = $2 FOR NO KEY UPDATE`,
          [ws, c.versionId]
        );
        await tx.unsafe(`PREPARE fx${n} AS ${c.text}`);
        const r = await tx.unsafe(
          `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY ON) EXECUTE fx${n}(${c.params.map(literal).join(", ")})`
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
    const scans = plan
      .filter((l) => /Scan.* on fs_entries/u.test(l))
      .map((l) =>
        l
          .trim()
          .replace(/^->\s*/u, "")
          .replace(/ \(actual.*/u, "")
          .replace(/ on fs_entries.*/u, "")
      );
    const counts = new Map<string, number>();
    for (const s of scans) {
      counts.set(s, (counts.get(s) ?? 0) + 1);
    }
    console.log(
      `| ${name} | ${exec} | ${[...counts].map(([s, count]) => `${s}${count > 1 ? ` x${count}` : ""}`).join(", ")} |`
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

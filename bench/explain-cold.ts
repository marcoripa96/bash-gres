// bun bench/explain-cold.ts  (EXPLAIN_DB names its database; dropped and recreated)
// Generic plans of the statements a new ("cold") handle sends, next to the
// warm handle's, on bench/ops.ts-style data. BENCH_STATS=analyzed|stale|
// new-tenant as in bench/ops.ts. Each statement runs under EXPLAIN ANALYZE
// with plan_cache_mode = force_generic_plan, in a transaction rolled back.
import postgres from "postgres";

import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { setup } from "../lib/core/setup.js";
import { settingsStatements } from "../lib/core/tx-settings.js";
import type {
  SqlClient,
  SqlParam,
  TxPlan,
  TxSettings,
} from "../lib/core/types.js";

const DB = process.env["EXPLAIN_DB"] ?? "bashgres_explain_cold";
const FILES = Number(process.env["BENCH_FILES"] ?? 2000);
const STATS = process.env["BENCH_STATS"] ?? "analyzed";
const SHOW = process.env["EXPLAIN_SHOW"] === "1";
const base = "postgres://postgres:postgres@127.0.0.1:5435";

const admin = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
await admin.unsafe(`CREATE DATABASE ${DB}`);
await admin.end();
const sql = postgres(`${base}/${DB}`, { onnotice: () => {} });
const raw = createPostgresClient(sql);
await setup(raw, {
  enableRLS: false,
  enableFullTextSearch: false,
  enableVectorSearch: true,
  embeddingDimensions: 3,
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

const DIRS = ["docs", "src/app", "src/lib", "notes/2026", "data"];
const pathOf = (i: number) =>
  `/${DIRS[i % DIRS.length]}/f${String(i).padStart(5, "0")}.md`;
const body = (i: number) => `# File ${i}\n${"Line TODO revisit\n".repeat(40)}`;

async function seed(ws: string): Promise<void> {
  const fs = new PgFileSystem({ db: raw, workspaceId: ws });
  await fs.init();
  for (let start = 0; start < FILES; start += 500) {
    await fs.writeFiles(
      Array.from({ length: Math.min(500, FILES - start) }, (_, k) => ({
        path: pathOf(start + k),
        content: body(start + k),
      }))
    );
  }
  for (let v = 0; v < 20; v++) {
    await fs.writeFile("/history.md", `v${v}\n`);
  }
  await fs.mkdir("/copies", { recursive: true });
  await fs.mkdir("/links", { recursive: true });
  await fs.symlink(pathOf(9), "/links/l0");
  await fs.symlink("l0", "/links/l1");
  await fs.symlink("../links/l1", "/links/l2");
  await fs.fork("bench-fork");
  const fork = new PgFileSystem({
    db: raw,
    workspaceId: ws,
    version: "bench-fork",
  });
  await fork.writeFiles(
    Array.from({ length: 30 }, (_, k) => ({
      path: pathOf(k * 7),
      content: "changed\n",
    }))
  );
  // Chunk rows and their embeddings, for indexChunkEmbeddings' read.
  const indexer = new PgFileSystem({
    db: raw,
    workspaceId: ws,
    chunking: true,
    embed: async (texts) => texts.map((t) => [t.length % 5, 0.5, 0.2]),
    embeddingDimensions: 3,
  });
  await indexer.backfillChunks();
  await indexer.indexChunkEmbeddings();
}

if (STATS === "new-tenant") {
  await seed("other");
  await sql.unsafe("ANALYZE");
}
await seed("ws");
if (STATS === "analyzed") {
  await sql.unsafe("ANALYZE");
}

interface Captured {
  settings: TxSettings | null;
  plan?: TxPlan;
  text: string;
  params: SqlParam[];
}
let captured: Captured[] = [];
const capturing: SqlClient = {
  query: (text, params = []) => {
    captured.push({ settings: null, text, params });
    return raw.query(text, params);
  },
  transaction: (fn) => raw.transaction(fn),
  queryWithSettings: (settings, text, params, plan) => {
    captured.push({ settings, text, params: params ?? [], plan });
    return raw.queryWithSettings!(settings, text, params, plan);
  },
};

const OPS: [string, (fs: PgFileSystem, k: number) => Promise<unknown>][] = [
  ["exists", (fs) => fs.exists(pathOf(7))],
  ["stat", (fs) => fs.stat(pathOf(8))],
  ["readFile", (fs) => fs.readFile(pathOf(9))],
  ["readFile via 3 links", (fs) => fs.readFile("/links/l2")],
  ["realpath via 3 links", (fs) => fs.realpath("/links/l2")],
  ["grep -n", (fs) => fs.grep("Line [0-9]+ of", { path: "/docs", limit: 100 })],
  ["grepFiles", (fs) => fs.grepFiles("TODO revisit", { path: "/" })],
  ["grepCount", (fs) => fs.grepCount("TODO revisit", { path: "/" })],
  [
    "listHistory paths",
    (fs) => fs.listHistory({ limit: 20, includeChanges: "paths" }),
  ],
  [
    "listHistory full",
    (fs) => fs.listHistory({ limit: 20, includeChanges: true }),
  ],
  ["diff", (fs) => fs.diff("bench-fork")],
  [
    "readFiles x50",
    (fs) => fs.readFiles(Array.from({ length: 50 }, (_, k) => pathOf(k))),
  ],
  ["readdir", (fs) => fs.readdir("/docs")],
  ["walk", (fs) => fs.walk("/src")],
  ["glob", (fs) => fs.glob("/notes/**/*.md")],
  ["getUsage", (fs) => fs.getUsage()],
  ["listHistory", (fs) => fs.listHistory({ limit: 20 })],
  ["writeFile new", (fs) => fs.writeFile(`/copies/n${Math.random()}.md`, "n")],
  ["writeFile overwrite", (fs) => fs.writeFile(pathOf(10), "o")],
  ["appendFile", (fs) => fs.appendFile(pathOf(11), "more\n")],
  [
    "mkdir -p",
    (fs) => fs.mkdir(`/deep/${Math.random()}/a/b`, { recursive: true }),
  ],
  ["cp file", (fs) => fs.cp(pathOf(12), `/copies/c${Math.random()}.md`)],
  [
    "mv file",
    (fs, k) => fs.mv(pathOf(13 + 5 * k), `/copies/m${Math.random()}.md`),
  ],
  ["rm file", (fs, k) => fs.rm(pathOf(14 + 5 * k))],
  ["diffCount", (fs) => fs.diffCount("bench-fork")],
  [
    "diffStream (one batch of 10)",
    async (fs) => {
      const it = fs.diffStream("bench-fork", { batchSize: 10 });
      await it[Symbol.asyncIterator]().next();
    },
  ],
  [
    "versionDiffStream",
    async (fs) => {
      const history = await fs.listHistory({ limit: 1 });
      const [head] = history.entries;
      for await (const _ of fs.versionDiffStream(head!.versionId)) {
        // drain
      }
    },
  ],
  ["getLastModified", (fs) => fs.getLastModified()],
  [
    "writeFileWithBase written",
    async (fs, k) => {
      const path = `/copies/wb${k}.md`;
      await fs.writeFile(path, "base\n");
      return fs.writeFileWithBase(path, `next ${Math.random()}\n`, {
        base: { content: "base\n" },
      });
    },
  ],
  [
    "writeFileWithBase null base",
    (fs) =>
      fs.writeFileWithBase(`/copies/nb${Math.random()}.md`, "n\n", {
        base: null,
      }),
  ],
  ["init (initialized)", (fs) => fs.init()],
  [
    "collectOrphanBlobs (candidates)",
    (fs) => fs.collectOrphanBlobs({ minAgeMs: 3_600_000 }),
  ],
  [
    "indexChunkEmbeddings (all cached)",
    () =>
      new PgFileSystem({
        db: capturing,
        workspaceId: "ws",
        embed: async (texts) => texts.map(() => [1, 0.5, 0.2]),
        embeddingDimensions: 3,
      }).indexChunkEmbeddings(),
  ],
];

function literal(p: SqlParam): string {
  if (p === null) {
    return "NULL";
  }
  if (typeof p === "number" || typeof p === "boolean") {
    return String(p);
  }
  if (p instanceof Uint8Array) {
    return `'\\x${Buffer.from(p).toString("hex")}'`;
  }
  if (p instanceof Date) {
    return `'${p.toISOString()}'`;
  }
  if (Array.isArray(p)) {
    return `'{${p.map((x) => `"${String(x).replaceAll('"', '\\"')}"`).join(",")}}'`;
  }
  return `'${p.replaceAll("'", "''")}'`;
}

/**
 * PREPARE (types inferred from the text), then EXPLAIN ANALYZE EXECUTE under
 * force_generic_plan: the plan a prepared statement settles on.
 */
async function explain(c: Captured): Promise<{ ms: number; plan: string }> {
  let out = { ms: 0, plan: "" };
  await sql
    .begin(async (tx) => {
      // The statements sent ahead of it (settings, and the version statement
      // that sets a new handle's version id), so it plans as it runs.
      await tx.unsafe(`SELECT set_config('app.workspace_id', 'ws', true)`);
      for (const s of c.settings
        ? settingsStatements(c.settings, c.plan)
        : []) {
        await tx.unsafe(s.text, s.params);
      }
      await tx.unsafe(`SET LOCAL plan_cache_mode = force_generic_plan`);
      await tx.unsafe(`PREPARE explain_me AS ${c.text}`);
      const rows = await tx.unsafe(
        `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY ON) EXECUTE explain_me(${c.params.map(literal).join(", ")})`
      );
      await tx.unsafe("DEALLOCATE explain_me");
      const lines = rows.map((r) => String(Object.values(r)[0]));
      const exec = lines.find((l) => l.startsWith("Execution Time"));
      out = {
        ms: Number(exec?.match(/[\d.]+/u)?.[0] ?? 0),
        plan: lines.join("\n"),
      };
      throw new Error("rollback");
    })
    .catch((error: Error) => {
      if (error.message !== "rollback") {
        throw error;
      }
    });
  return out;
}

// Scans of the data tables (the version lookup's own scans left out).
const scanKinds = (plan: string) =>
  [
    ...new Set(
      [
        ...plan.matchAll(
          /(?<scan>Seq Scan|Index Only Scan|Index Scan|Bitmap Heap Scan|CTE Scan) on (?<table>\w+)/gu
        ),
      ].map((m) => `${m[1]} ${m[2]}`)
    ),
  ]
    .filter((s) => !/fs_version_roots|fs_versions|^CTE Scan/u.test(s))
    .sort()
    .join("; ");

// The plan's nodes and conditions, without what one execution measured.
const shape = (plan: string) =>
  plan
    .split("\n")
    .filter(
      (l) =>
        !/^(?:Planning|Execution)|^\s*(?:Rows Removed|Heap Fetches|Heap Blocks|Buffers|Batches|Memory|Sort Method|Worker)/u.test(
          l
        )
    )
    .map((l) =>
      l
        .replaceAll(/\s*\(actual[^)]*\)/gu, "")
        .replaceAll(/\s*\(never executed\)/gu, "")
    )
    .join("\n");

console.log(`stats=${STATS} files=${FILES}\n`);
console.log(
  "| op | cold ms | warm ms | same text | same plan | same scans | cold-only scans |\n|---|---|---|---|---|---|---|"
);
for (const [name, op] of OPS) {
  const results: { ms: number; plan: string }[] = [];
  const texts: string[] = [];
  for (const warm of [false, true]) {
    const fs = new PgFileSystem({ db: capturing, workspaceId: "ws" });
    if (warm) {
      await fs.stat("/docs");
    }
    captured = [];
    await op(fs, warm ? 1 : 0);
    // The statement that does the work: the last one sent.
    const main = captured.findLast(
      (c) => !/^\s*SELECT\s+set_config/iu.test(c.text)
    )!;
    texts.push(main.text);
    // Run each twice; keep the second (warm buffers).
    await explain(main);
    results.push(await explain(main));
  }
  const [cold, warm] = results as [
    { ms: number; plan: string },
    { ms: number; plan: string },
  ];
  const cs = scanKinds(cold.plan);
  const ws = scanKinds(warm.plan);
  const coldOnly = cs
    .split("; ")
    .filter((s) => s && !ws.split("; ").includes(s));
  console.log(
    `| ${name} | ${cold.ms.toFixed(2)} | ${warm.ms.toFixed(2)} | ${texts[0] === texts[1] ? "yes" : "no"} | ${shape(cold.plan) === shape(warm.plan) ? "yes" : "no"} | ${cs === ws ? "yes" : "no"} | ${coldOnly.join("; ")} |`
  );
  if (SHOW) {
    console.log(`--- cold\n${cold.plan}\n--- warm\n${warm.plan}\n`);
  }
}
await sql.end();
const drop = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
await drop.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
await drop.end();

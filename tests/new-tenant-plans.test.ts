/**
 * Plans for a workspace the statistics do not know yet. ANALYZE ran after
 * another workspace was loaded, not after this one: the planner estimates
 * `workspace_id = <this one>` at about one row, the state of every new
 * tenant until autovacuum analyzes the tables. A join whose inner side is
 * not a lookup on its full key then becomes a nested loop that rescans the
 * workspace per row.
 *
 * Each read is run under EXPLAIN (ANALYZE, BUFFERS) and must stay linear
 * in what it reads: buffers (an index rescanned per row) and rows removed by
 * join filters (a CTE rescanned per row, which touches no buffer). A
 * collapsed plan exceeds both by orders of magnitude. Neither count depends
 * on the machine's speed, so the bounds hold on CI.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { GREP_TRGM_INDEX } from "../lib/core/grep.js";
import { setup } from "../lib/core/setup.js";
import { locksVersionRow } from "../lib/core/tx-settings.js";
import type {
  QueryResult,
  SqlParam,
  TxPlan,
  TxSettings,
} from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { createTestClient, resetWorkspace } from "./helpers.js";
import type { SqlClient } from "./helpers.js";

const FILES = 1500;
/** Files the "big" version rewrites. */
const BIG = 1000;
const KNOWN = "plans-known";
const NEW = "plans-new";
const TABLES = [
  "fs_entries",
  "fs_blobs",
  "fs_versions",
  "version_ancestors",
  "fs_version_roots",
  "fs_version_merges",
];
/** Buffers per file a read may touch (good plans: about 10). */
// Buffers per file read: about 40, up to 47 depending on the plan the
// worker's other test files left the statistics in; a collapse reads
// thousands per file.
const PER_FILE = 60;
/**
 * Join-filtered rows per file: a visible-tree scan filters each entry
 * against the version's ancestors, so a few per file and version are
 * normal. A collapsed plan removes about as many per file as there are
 * files.
 */
const FILTERED_PER_FILE = 8;

const DIRS = ["docs", "src/app", "src/lib", "notes", "data"];
const pathOf = (i: number) =>
  `/${DIRS[i % DIRS.length]}/f${String(i).padStart(5, "0")}.md`;
function body(i: number): string {
  const lines = [`# File ${i}`];
  for (let l = 0; l < 20; l++) {
    lines.push(
      `Line ${l} of file ${i}: ${l % 7 === 0 ? "TODO revisit" : "plain"}`
    );
  }
  return `${lines.join("\n")}\n`;
}

async function seed(client: SqlClient, ws: string): Promise<void> {
  await resetWorkspace(client, ws);
  const fs = new PgFileSystem({ db: client, workspaceId: ws });
  await fs.init();
  await fs.writeFiles(
    Array.from({ length: FILES }, (_, i) => ({
      path: pathOf(i),
      content: body(i),
    }))
  );
  // A small directory: grep reads its entries, not a lookup per matching blob.
  await fs.writeFiles(
    Array.from({ length: 10 }, (_, k) => ({
      path: `/tiny/t${k}.md`,
      content: body(k),
    }))
  );
  await fs.mkdir("/links");
  // A chain of links: absolute, relative, through `..`.
  await fs.symlink(pathOf(0), "/links/l0");
  await fs.symlink("l0", "/links/l1");
  await fs.symlink("../links/l1", "/links/l2");
  await fs.fork("fork");
  const fork = new PgFileSystem({
    db: client,
    workspaceId: ws,
    version: "fork",
  });
  await fork.writeFiles(
    Array.from({ length: 30 }, (_, k) => ({
      path: pathOf(k * 7),
      content: "changed\n",
    }))
  );
  // A version that rewrote most files: many parent lookups.
  await fs.fork("big");
  const big = new PgFileSystem({ db: client, workspaceId: ws, version: "big" });
  await big.writeFiles(
    Array.from({ length: BIG }, (_, k) => ({
      path: pathOf(k),
      content: `big ${k}\n`,
    }))
  );
}

interface Explained {
  buffers: number;
  /** Rows removed by join filters, over all loops of all nodes. */
  joinFiltered: number;
  sql: string;
}

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };

function joinFiltered(node: PlanNode): number {
  const removed = Number(node["Rows Removed by Join Filter"] ?? 0);
  const loops = Number(node["Actual Loops"] ?? 1);
  return (
    removed * loops +
    (node.Plans ?? []).reduce((sum, child) => sum + joinFiltered(child), 0)
  );
}

/**
 * A client that runs each statement under EXPLAIN (ANALYZE, BUFFERS) first
 * and records its buffers, then runs it for its rows. A statement sent with
 * its settings (`queryWithSettings`: a read that runs alone, as a new
 * handle's, which also resolves the version) is explained the same way
 * unless it writes (its settings lock the version row).
 */
function explaining(inner: SqlClient, log: Explained[]): SqlClient {
  const explained = (text: string) =>
    /^\s*(?:WITH|SELECT)\b/iu.test(text) &&
    !/^\s*SELECT set_config/iu.test(text);
  const record = (
    r: QueryResult<{ "QUERY PLAN": [{ Plan: PlanNode }] }>,
    text: string
  ) => {
    const plan = r.rows[0]!["QUERY PLAN"][0].Plan;
    log.push({
      buffers:
        Number(plan["Shared Hit Blocks"] ?? 0) +
        Number(plan["Shared Read Blocks"] ?? 0),
      joinFiltered: joinFiltered(plan),
      sql: text,
    });
  };
  const wrap = (c: SqlClient): SqlClient => ({
    async query<T>(text: string, params?: SqlParam[]): Promise<QueryResult<T>> {
      if (explained(text)) {
        record(
          await c.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
            params
          ),
          text
        );
      }
      return c.query<T>(text, params);
    },
    transaction: (fn) => c.transaction((tx) => fn(wrap(tx))),
    ...(c.queryWithSettings
      ? {
          async queryWithSettings<T>(
            settings: TxSettings,
            text: string,
            params?: SqlParam[],
            plan?: TxPlan
          ): Promise<QueryResult<T>> {
            if (explained(text) && !locksVersionRow(plan)) {
              record(
                await c.queryWithSettings!(
                  settings,
                  `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
                  params,
                  plan
                ),
                text
              );
            }
            return c.queryWithSettings!<T>(settings, text, params, plan);
          },
        }
      : {}),
  });
  return wrap(inner);
}

describe("plans for a workspace the statistics do not know", () => {
  const { client, sql } = createTestClient();
  const log: Explained[] = [];
  let fs: PgFileSystem;

  beforeAll(async () => {
    await ensureSetup();
    await setup(client, {
      enableRLS: false,
      enableFullTextSearch: false,
      enableTrigramSearch: true,
    });
    // No autovacuum while the test runs: it would analyze the new tenant.
    for (const t of TABLES) {
      await client.query(`ALTER TABLE ${t} SET (autovacuum_enabled = off)`);
    }
    await seed(client, KNOWN);
    await client.query(`ANALYZE ${TABLES.join(", ")}`);
    await seed(client, NEW);
    // Chunk rows for indexChunkEmbeddings' read, on the new tenant only.
    await setup(client, {
      enableRLS: false,
      enableFullTextSearch: false,
      enableVectorSearch: true,
      embeddingDimensions: 3,
    });
    await new PgFileSystem({
      db: client,
      workspaceId: NEW,
      chunking: true,
    }).backfillChunks();
    fs = new PgFileSystem({ db: explaining(client, log), workspaceId: NEW });
  });

  afterAll(async () => {
    for (const t of TABLES) {
      await client.query(`ALTER TABLE ${t} RESET (autovacuum_enabled)`);
    }
    await client.query(`DROP INDEX IF EXISTS ${GREP_TRGM_INDEX}`);
    await resetWorkspace(client, KNOWN);
    await resetWorkspace(client, NEW);
    await client.query(
      "DELETE FROM fs_chunk_embeddings WHERE workspace_id = $1",
      [NEW]
    );
    await sql.end();
  });

  const fork = (version = "fork") =>
    new PgFileSystem({
      db: explaining(client, log),
      workspaceId: NEW,
      version,
    });

  /** A handle with the stat cache, whose walks fetch subtrees whole. */
  const cached = (version?: string) =>
    new PgFileSystem({
      db: explaining(client, log),
      workspaceId: NEW,
      statCacheMs: 1000,
      ...(version === undefined ? {} : { version }),
    });

  /** Each read, with the number of files it has to look at. */
  const cases: [string, number, (fs: PgFileSystem) => Promise<unknown>][] = [
    [
      "readFiles",
      50,
      (h) => h.readFiles(Array.from({ length: 50 }, (_, k) => pathOf(k * 3))),
    ],
    ["getUsage", FILES, (h) => h.getUsage({ includeAcrossVersions: true })],
    [
      "prefetchFiles",
      50,
      async () => {
        const h = cached();
        await h.exists("/");
        return h.prefetchFiles(
          Array.from({ length: 50 }, (_, k) => pathOf(k * 3))
        );
      },
    ],
    // Listing /src after / fetches the subtree of / (about 1500 rows).
    [
      "walk prefetch",
      FILES,
      async () => {
        const h = cached();
        await h.readdir("/");
        return h.readdir("/src");
      },
    ],
    // On "big" / holds past WALK_PREFETCH_ROWS rows: the probe stops
    // there and /src's children are listed alone.
    [
      "walk prefetch past the bound",
      FILES,
      async () => {
        const h = cached("big");
        await h.readdir("/");
        return h.readdir("/src");
      },
    ],
    // Each link of the chain is one lookup in the same statement.
    ["readFile", 1, (h) => h.readFile(pathOf(3))],
    [
      "readFileLines",
      1,
      (h) => h.readFileLines(pathOf(5), { offset: 2, limit: 3 }),
    ],
    [
      "readFileRange",
      1,
      (h) => h.readFileRange(pathOf(7), { offset: 10, limit: 20 }),
    ],
    ["readFile through 3 links", 4, (h) => h.readFile("/links/l2")],
    ["realpath through 3 links", 4, (h) => h.realpath("/links/l2")],
    ["diff", FILES, (h) => h.diff("fork")],
    ["diffCount", FILES, (h) => h.diffCount("fork")],
    [
      "diffStream (batches of 10)",
      FILES,
      async (h) => {
        let n = 0;
        for await (const _ of h.diffStream("fork", { batchSize: 10 })) {
          n++;
        }
        return n;
      },
    ],
    [
      "versionDiffStream (big version, batches of 100)",
      BIG,
      async () => {
        const f = fork("big");
        const [head] = (await f.listHistory({ limit: 1 })).entries;
        let n = 0;
        for await (const _ of f.versionDiffStream(head!.versionId, {
          batchSize: 100,
        })) {
          n++;
        }
        return n;
      },
    ],
    ["readFileChunks", 1, (h) => h.readFileChunks(pathOf(9))],
    ["getLastModified", 1, (h) => h.getLastModified()],
    [
      "collectOrphanBlobs (candidates)",
      FILES,
      (h) => h.collectOrphanBlobs({ minAgeMs: 3_600_000 }),
    ],
    [
      "convertTextBlobs (200 blobs stored as binary)",
      200,
      async (h) => {
        await client.query(
          `UPDATE fs_blobs SET binary_data = convert_to(content, 'UTF8'), content = NULL
           WHERE workspace_id = $1 AND hash IN (
             SELECT hash FROM fs_blobs
             WHERE workspace_id = $1 AND content IS NOT NULL
             ORDER BY hash LIMIT 200)`,
          [NEW]
        );
        return h.convertTextBlobs();
      },
    ],
    // Every blob is chunked by now: the read still tests each against the
    // visible tree.
    [
      "backfillChunks",
      FILES,
      () =>
        new PgFileSystem({
          db: explaining(client, log),
          workspaceId: NEW,
          chunking: true,
        }).backfillChunks(),
    ],
    [
      "indexChunkEmbeddings (every chunk a miss)",
      FILES,
      async () => {
        await client.query(
          "DELETE FROM fs_chunk_embeddings WHERE workspace_id = $1",
          [NEW]
        );
        return new PgFileSystem({
          db: explaining(client, log),
          workspaceId: NEW,
          embed: async (texts) => texts.map((t) => [t.length % 5, 0.5, 0.2]),
          embeddingDimensions: 3,
        }).indexChunkEmbeddings();
      },
    ],
    ["grepCount", FILES, (h) => h.grepCount("TODO revisit", { path: "/" })],
    ["grepFiles", FILES, (h) => h.grepFiles("TODO revisit", { path: "/" })],
    [
      "grepFiles (small directory)",
      // The probe reads every matching blob of the workspace.
      FILES,
      (h) => h.grepFiles("TODO revisit", { path: "/tiny" }),
    ],
    [
      "grepFiles -L",
      FILES,
      (h) => h.grepFiles("TODO revisit", { path: "/", withMatch: false }),
    ],
    [
      "grep lines",
      FILES,
      (h) => h.grep("Line [0-9]+ of file 1[0-9]{3}", { path: "/", limit: 100 }),
    ],
    [
      "listHistory paths",
      FILES,
      (h) => h.listHistory({ limit: 20, includeChanges: "paths" }),
    ],
    [
      "listHistory paths (fork)",
      FILES,
      () => fork().listHistory({ limit: 20, includeChanges: "paths" }),
    ],
    [
      "versionDiff",
      30,
      async () => {
        const f = fork();
        const history = await f.listHistory({ limit: 1 });
        const [head] = history.entries;
        return f.versionDiff(head!.versionId, { includeContent: true });
      },
    ],
    [
      "diff with content",
      FILES,
      (h) => h.diff("fork", { includeContent: true }),
    ],
    // A dry-run merge is the merge statement with its writes gated off.
    [
      "merge dryRun",
      FILES,
      (h) => h.merge("fork", { dryRun: true, includeContent: true }),
    ],
    [
      "merge dryRun (big version)",
      FILES,
      () => fork().merge("big", { dryRun: true, includeContent: true }),
    ],
    [
      "listHistory full (big version)",
      FILES,
      () => fork("big").listHistory({ limit: 20, includeChanges: true }),
    ],
    [
      "versionDiff (big version)",
      BIG,
      async () => {
        const f = fork("big");
        const history = await f.listHistory({ limit: 1 });
        const [head] = history.entries;
        return f.versionDiff(head!.versionId);
      },
    ],
  ];

  async function expectLinear(scale: number, run: () => Promise<unknown>) {
    log.length = 0;
    await run();
    for (const e of log) {
      // Fixed headroom for catalog and index-root reads, which vary with
      // concurrent load; a collapse reads about a thousand times the bound.
      expect(e.buffers, e.sql).toBeLessThan(PER_FILE * scale + 1000);
      expect(e.joinFiltered, e.sql).toBeLessThan(
        FILTERED_PER_FILE * scale + 200
      );
    }
  }

  for (const [name, scale, run] of cases) {
    it(`${name}: stays linear in the files it reads`, async () => {
      await fs.exists("/");
      await expectLinear(scale, () => run(fs));
    }, 120_000);
    // A new handle resolves its version inside its first statement.
    it(`${name}: stays linear on a new handle`, async () => {
      const cold = new PgFileSystem({
        db: explaining(client, log),
        workspaceId: NEW,
      });
      await expectLinear(scale, () => run(cold));
    }, 120_000);
  }

  it("the scan branch (no trigram index) stays linear too", async () => {
    await client.query(`DROP INDEX IF EXISTS ${GREP_TRGM_INDEX}`);
    await expectLinear(FILES, () =>
      fs.grepCount("TODO revisit", { path: "/" })
    );
    await expectLinear(FILES, () =>
      fs.grepFiles("TODO revisit", { path: "/" })
    );
    await expectLinear(FILES, () =>
      fs.grepFiles("TODO revisit", { path: "/", withMatch: false })
    );
  }, 120_000);
});

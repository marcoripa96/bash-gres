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
import { queryWithSettings } from "../lib/core/tx-settings.js";
import { SqlError } from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";
import type { SqlClient } from "./helpers.js";

const WS = "chunk-embed-workspace";

const PAGE = (fetchedAt: string, team = "Two hundred people.") =>
  [
    "---",
    'title: "Widget Co"',
    `fetchedAt: ${fetchedAt}`,
    "---",
    "",
    "We build widgets.",
    "",
    "## Shipping",
    "",
    "Free over fifty euros.",
    "",
    "## Team",
    "",
    team,
  ].join("\n");

/** Batch embedder double: records every call, returns deterministic dim-3 vectors. */
function fakeEmbedder(dims = 3) {
  const calls: string[][] = [];
  return {
    calls,
    embed: async (texts: string[]): Promise<number[][]> => {
      calls.push(texts);
      return texts.map((t) =>
        Array.from({ length: dims }, (_, i) => (t.length % (i + 3)) / 10)
      );
    },
  };
}

async function cacheRowCount(client: SqlClient, ws: string): Promise<number> {
  const r = await client.query<{ count: number | string }>(
    "SELECT COUNT(*) AS count FROM fs_chunk_embeddings WHERE workspace_id = $1",
    [ws]
  );
  return Number(r.rows[0]?.count ?? 0);
}

/** Simulate a database migrated without vector search. */
function missingEmbeddingTableClient(real: SqlClient): SqlClient {
  return {
    query(text, params) {
      if (text.includes("fs_chunk_embeddings")) {
        throw new SqlError(
          'relation "fs_chunk_embeddings" does not exist',
          "42P01"
        );
      }
      return real.query(text, params);
    },
    transaction(fn) {
      return real.transaction((tx) => fn(missingEmbeddingTableClient(tx)));
    },
  };
}

describe.each(TEST_ADAPTERS)("indexChunkEmbeddings [%s]", (_name, factory) => {
  let client: SqlClient;
  let teardown: () => Promise<void>;

  const makeFs = (embed?: (texts: string[]) => Promise<number[][]>) =>
    new PgFileSystem({
      db: client,
      workspaceId: WS,
      chunking: { volatileFrontmatterKeys: ["fetchedAt"] },
      embed,
      embeddingDimensions: 3,
    });

  beforeAll(async () => {
    await ensureSetup();
    const test = factory();
    ({ client, teardown } = test);
    await setup(client, {
      enableRLS: false,
      enableFullTextSearch: false,
      enableVectorSearch: true,
      embeddingDimensions: 3,
    });
  });

  afterAll(async () => {
    await teardown();
  });

  beforeEach(async () => {
    await resetWorkspace(client, WS);
    // No FK ties the cache to chunk rows (by design), so resetWorkspace
    // doesn't reach it — clear it explicitly.
    await client.query(
      "DELETE FROM fs_chunk_embeddings WHERE workspace_id = $1",
      [WS]
    );
  });

  it("one read, then one statement per embedded batch", async () => {
    const { embed } = fakeEmbedder();
    await makeFs(embed).init();
    await makeFs(embed).writeFile("/a.md", PAGE("2026-01-01"));
    for (const cold of [true, false]) {
      const counter = { n: 0 };
      const fs = new PgFileSystem({
        db: {
          query: (t, p) => {
            counter.n++;
            return client.query(t, p);
          },
          transaction: (fn) => {
            counter.n += 2;
            return client.transaction(fn);
          },
          queryWithSettings: (s, t, p, plan) => {
            counter.n++;
            return queryWithSettings(client, s, t, p, plan);
          },
        },
        workspaceId: WS,
        chunking: { volatileFrontmatterKeys: ["fetchedAt"] },
        embed,
        embeddingDimensions: 3,
      });
      if (!cold) {
        await fs.exists("/");
      }
      counter.n = 0;
      const result = await fs.indexChunkEmbeddings();
      // The first pass embeds (one batch), the second finds all cached.
      expect({ n: counter.n, embedded: result.embedded > 0 }).toEqual(
        cold ? { n: 2, embedded: true } : { n: 1, embedded: false }
      );
    }
  });

  it("embeds every distinct chunk content once, in one batch", async () => {
    const { calls, embed } = fakeEmbedder();
    const fs = makeFs(embed);
    await fs.init();
    await fs.writeFile("/a.md", PAGE("2026-01-01"));

    const result = await fs.indexChunkEmbeddings();
    expect(result.chunks).toBeGreaterThan(0);
    expect(result).toMatchObject({
      embedded: result.chunks,
      cacheHits: 0,
    });
    // one batch, not one call per chunk
    expect(calls).toHaveLength(1);
    expect(await cacheRowCount(client, WS)).toBe(result.chunks);
  });

  it("re-embeds only the edited section (the two-level dedup)", async () => {
    const { calls, embed } = fakeEmbedder();
    const fs = makeFs(embed);
    await fs.init();
    await fs.writeFile("/a.md", PAGE("2026-01-01"));
    const first = await fs.indexChunkEmbeddings();

    // Edit one section of the page; everything else is byte-identical.
    await fs.writeFile("/a.md", PAGE("2026-01-01", "Three hundred people."));
    calls.length = 0;
    const second = await fs.indexChunkEmbeddings();

    // Version-scoped counts: the page still serves the same number of
    // sections; all but the edited one cache-hit, and the replaced
    // content (now invisible) no longer counts at all.
    expect(second.chunks).toBe(first.chunks);
    expect(second.embedded).toBe(1);
    expect(second.cacheHits).toBe(first.chunks - 1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    expect(calls[0]![0]).toContain("Three hundred people.");
  });

  it("volatile front matter alone triggers no re-embedding (re-crawl case)", async () => {
    const { calls, embed } = fakeEmbedder();
    const fs = makeFs(embed);
    await fs.init();
    await fs.writeFile("/a.md", PAGE("2026-01-01"));
    await fs.indexChunkEmbeddings();

    // A re-crawl rewrites the page with a fresh fetchedAt and nothing else:
    // new blob, new chunk rows — but identical indexed contents.
    await fs.writeFile("/a.md", PAGE("2026-08-12"));
    calls.length = 0;
    const result = await fs.indexChunkEmbeddings();
    expect(result.embedded).toBe(0);
    expect(result.cacheHits).toBe(result.chunks);
    expect(calls).toHaveLength(0);
  });

  it("identical sections in different files share one cached vector", async () => {
    const { calls, embed } = fakeEmbedder();
    const fs = makeFs(embed);
    await fs.init();
    const common = "## Common\n\nshared paragraph";
    await fs.writeFile("/a.md", `# T\n\n${common}\n\n## OnlyA\n\naaa`);
    await fs.writeFile("/b.md", `# T\n\n${common}\n\n## OnlyB\n\nbbb`);

    await fs.indexChunkEmbeddings();
    const sent = calls.flat();
    expect(sent.filter((t) => t.includes("shared paragraph"))).toHaveLength(1);
  });

  it("is idempotent and survives losing the chunk rows (no FK by design)", async () => {
    const { calls, embed } = fakeEmbedder();
    const fs = makeFs(embed);
    await fs.init();
    await fs.writeFile("/a.md", PAGE("2026-01-01"));
    const first = await fs.indexChunkEmbeddings();

    calls.length = 0;
    expect(await fs.indexChunkEmbeddings()).toEqual({
      chunks: first.chunks,
      cacheHits: first.chunks,
      embedded: 0,
    });
    expect(calls).toHaveLength(0);

    // Simulate a blob sweep: chunk rows cascade away, the cache stays.
    await client.query("DELETE FROM fs_blobs WHERE workspace_id = $1", [WS]);
    expect(await cacheRowCount(client, WS)).toBe(first.chunks);

    // The same content re-crawled re-chunks but never re-embeds.
    const fs2 = makeFs(embed);
    await fs2.init();
    await fs2.writeFile("/a.md", PAGE("2026-02-02"));
    const after = await fs2.indexChunkEmbeddings();
    expect(after.embedded).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("scopes to the handle's version: branch → index → promote", async () => {
    const { calls, embed } = fakeEmbedder();
    const fs = makeFs(embed);
    await fs.init();
    await fs.writeFile("/a.md", PAGE("2026-01-01"));
    await fs.writeFile("/stale.md", "# Stale\n\nsuperseded on the branch");
    // main fully cached
    await fs.indexChunkEmbeddings();

    const branch = await fs.fork("crawl");
    await branch.writeFile("/stale.md", "# Fresh\n\nfresh crawl body");
    await branch.writeFile("/new.md", "# New\n\nbrand new page");

    calls.length = 0;
    const res = await branch.indexChunkEmbeddings();
    const sent = calls.flat();

    // Only branch-visible misses cost a call; the blob the branch's
    // /stale.md shadows lives on main only and must never be embedded.
    expect(sent.some((t) => t.includes("fresh crawl body"))).toBe(true);
    expect(sent.some((t) => t.includes("brand new page"))).toBe(true);
    expect(sent.some((t) => t.includes("superseded"))).toBe(false);

    // Counts describe the branch's version, not the workspace.
    const aChunks = (await branch.readFileChunks("/a.md")).length;
    const freshChunks = (await branch.readFileChunks("/stale.md")).length;
    const newChunks = (await branch.readFileChunks("/new.md")).length;
    expect(res).toEqual({
      chunks: aChunks + freshChunks + newChunks,
      // unchanged-from-main content
      cacheHits: aChunks,
      embedded: freshChunks + newChunks,
    });

    // Promote: a fresh main handle is fully indexed the moment the new
    // main becomes visible — zero misses, zero embedder calls.
    await branch.promoteTo("main");
    calls.length = 0;
    const after = await makeFs(embed).indexChunkEmbeddings();
    expect(after).toEqual({
      chunks: res.chunks,
      cacheHits: res.chunks,
      embedded: 0,
    });
    expect(calls).toHaveLength(0);
  });

  it("skips excluded and unmounted content (search will never surface it)", async () => {
    const { calls, embed } = fakeEmbedder();
    const fs = makeFs(embed);
    await fs.init();
    await fs.writeFile("/content/a.md", "# A\n\npublic body");
    await fs.writeFile("/secret.md", "# S\n\nsecret notes");
    const publicChunks = (await fs.readFileChunks("/content/a.md")).length;

    const excluded = new PgFileSystem({
      db: client,
      workspaceId: WS,
      chunking: { volatileFrontmatterKeys: ["fetchedAt"] },
      embed,
      embeddingDimensions: 3,
      exclude: ["secret.md"],
    });
    const res = await excluded.indexChunkEmbeddings();
    expect(calls.flat().some((t) => t.includes("secret notes"))).toBe(false);
    expect(calls.flat().some((t) => t.includes("public body"))).toBe(true);
    expect(res.chunks).toBe(publicChunks);

    // Same through a mounted view.
    calls.length = 0;
    await client.query(
      "DELETE FROM fs_chunk_embeddings WHERE workspace_id = $1",
      [WS]
    );
    const mounted = new PgFileSystem({
      db: client,
      workspaceId: WS,
      chunking: { volatileFrontmatterKeys: ["fetchedAt"] },
      embed,
      embeddingDimensions: 3,
      mount: [{ path: "/content" }],
    });
    const res2 = await mounted.indexChunkEmbeddings();
    expect(calls.flat().some((t) => t.includes("secret notes"))).toBe(false);
    expect(res2.chunks).toBe(publicChunks);
  });

  it("isolates workspaces: the cache never leaks across them", async () => {
    const OTHER = "chunk-embed-other";
    await resetWorkspace(client, OTHER);
    await client.query(
      "DELETE FROM fs_chunk_embeddings WHERE workspace_id = $1",
      [OTHER]
    );
    const a = fakeEmbedder();
    const fs = makeFs(a.embed);
    await fs.init();
    await fs.writeFile("/a.md", PAGE("2026-01-01"));
    await fs.indexChunkEmbeddings();

    const b = fakeEmbedder();
    const other = new PgFileSystem({
      db: client,
      workspaceId: OTHER,
      chunking: { volatileFrontmatterKeys: ["fetchedAt"] },
      embed: b.embed,
      embeddingDimensions: 3,
    });
    await other.init();
    await other.writeFile("/a.md", PAGE("2026-01-01"));
    const result = await other.indexChunkEmbeddings();
    // same content, but no cross-workspace hits
    expect(result.cacheHits).toBe(0);
    expect(result.embedded).toBe(result.chunks);
    await resetWorkspace(client, OTHER);
    await client.query(
      "DELETE FROM fs_chunk_embeddings WHERE workspace_id = $1",
      [OTHER]
    );
  });

  it("validates the embedder's output shape", async () => {
    // wrong dims
    const fs = makeFs(async (texts) => texts.map(() => [1, 2]));
    await fs.init();
    await fs.writeFile("/a.md", PAGE("2026-01-01"));
    await expect(fs.indexChunkEmbeddings()).rejects.toThrow(
      /dimension mismatch/iu
    );

    // one vector for N texts
    const short = makeFs(async () => [[1, 2, 3]]);
    await expect(short.indexChunkEmbeddings()).rejects.toThrow(/vectors for/u);
  });

  it("guards: requires the embedder, write permission, and the cache table", async () => {
    const none = makeFs(undefined);
    await expect(none.indexChunkEmbeddings()).rejects.toThrow(/embed/u);

    const readonly = new PgFileSystem({
      db: client,
      workspaceId: WS,
      embed: async (t) => t.map(() => [0, 0, 0]),
      permissions: { read: true, write: false },
    });
    await expect(readonly.indexChunkEmbeddings()).rejects.toThrow(
      /EPERM|read-only/u
    );

    const fs = makeFs(fakeEmbedder().embed);
    await fs.init();
    await fs.writeFile("/a.md", PAGE("2026-01-01"));
    const old = new PgFileSystem({
      db: missingEmbeddingTableClient(client),
      workspaceId: WS,
      embed: async (t) => t.map(() => [0, 0, 0]),
    });
    await expect(old.indexChunkEmbeddings()).rejects.toThrow(
      /enableVectorSearch/u
    );
  });
});

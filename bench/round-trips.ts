// bun bench/round-trips.ts  (RT_DB names its database; dropped and recreated; RT_ONLY=regex picks ops)
// Round trips per public op (postgres.js): a transaction counts BEGIN + COMMIT,
// queryWithSettings counts 1 (pipelined). Warm = handle that already wrote.
import postgres from "postgres";

import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { textMergeResolver } from "../lib/core/index.js";
import { setup } from "../lib/core/setup.js";
import { queryWithSettings } from "../lib/core/tx-settings.js";
import type { PgFileSystemOptions, SqlClient } from "../lib/core/types.js";

const DB = process.env["RT_DB"] ?? "bashgres_round_trips";
const base = "postgres://postgres:postgres@127.0.0.1:5435";
const admin = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
await admin.unsafe(`CREATE DATABASE ${DB}`);
await admin.end();
const sql = postgres(`${base}/${DB}`, { onnotice: () => {} });
const raw = createPostgresClient(sql);
await setup(raw, {
  enableRLS: true,
  enableFullTextSearch: true,
  enableVectorSearch: true,
  embeddingDimensions: 3,
  enableTrigramSearch: true,
});
/** A deterministic 3-d embedder: no network, so only database trips count. */
const embed = async (texts: string[]): Promise<number[][]> =>
  texts.map((t) => [(t.length % 7) + 1, t.includes("hello") ? 1 : 0.1, 0.5]);
const c = { n: 0, tx: 0 };
/** RT_TRACE=1: each statement's first line, as it is counted. */
const trace = process.env["RT_TRACE"]
  ? (kind: string, t = "") =>
      console.log(
        `    ${kind} ${t.trim().split("\n")[0]!.replaceAll(/\s+/gu, " ").slice(0, 100)}`
      )
  : () => {};
function counting(inner: SqlClient, inTx = false): SqlClient {
  return {
    query: (t, p) => {
      c.n++;
      trace(inTx ? "tx" : "q", t);
      return inner.query(t, p);
    },
    transaction: (fn) => {
      c.n += 2;
      c.tx++;
      trace("BEGIN+COMMIT");
      return inner.transaction((tx) => fn(counting(tx, true)));
    },
    ...(inTx
      ? {}
      : {
          queryWithSettings: (s, t, p, plan) => {
            c.n++;
            trace("qs", t);
            return queryWithSettings(inner, s, t, p, plan);
          },
        }),
  };
}
const db = counting(raw);
let k = 0;
type Setup = (fs: PgFileSystem) => Promise<string | void>;
/** Options of the measured handle (not of the one that prepares the workspace). */
type HandleOptions = Partial<Omit<PgFileSystemOptions, "db">>;
async function measure(
  name: string,
  setupFn: Setup,
  op: (fs: PgFileSystem) => Promise<unknown>,
  retain = false,
  handle: HandleOptions = {}
) {
  const ws = `inv-${k++}`;
  const historyRetention = retain ? ("retain" as const) : ("discard" as const);
  const prep = new PgFileSystem({
    db: raw,
    workspaceId: ws,
    historyRetention,
    chunking: true,
    embed,
    embeddingDimensions: 3,
  });
  await prep.init();
  await prep.writeFiles([
    { path: "/d/a.txt", content: "hello\nTODO x\n" },
    { path: "/d/b.txt", content: "b\n" },
    { path: "/d/sub/c.txt", content: "c\n" },
    { path: "/e/x.txt", content: "x\n" },
  ]);
  await prep.symlink("/d/a.txt", "/d/link");
  let version = (await setupFn(prep)) ?? "main";
  const out: string[] = [];
  for (const warm of [false, true]) {
    const fs = new PgFileSystem({
      db,
      workspaceId: ws,
      version,
      historyRetention,
      ...handle,
    });
    if (warm) {
      await warmUp(fs);
    }
    c.n = 0;
    c.tx = 0;
    let err = "";
    try {
      await op(fs);
    } catch (error) {
      err = ` ERR ${(error as { code?: string }).code ?? (error as Error).message.slice(0, 40)}`;
    }
    out.push(`${c.n}${c.tx ? ` (${c.tx}tx)` : ""}${err}`);
    // undo nothing: second run on a fresh workspace would be cleaner, but ops below are idempotent-ish
    if (!warm) {
      version = (await setupFn(prep).catch(() => {})) ?? "main";
    }
  }
  console.log(`| ${name} | ${out[0]} | ${out[1]} |`);
}
const none: Setup = async () => {};
/** Resolves and caches the handle's ids: a write where it may, else a read. */
async function warmUp(fs: PgFileSystem): Promise<void> {
  try {
    await fs.writeFile("/warm.txt", "w");
  } catch {
    await fs.exists("/");
  }
}
console.log("| op | cold handle | warm handle |\n|---|---|---|");
const only = process.env["RT_ONLY"]
  ? new RegExp(process.env["RT_ONLY"], "u")
  : null;
const R = async (
  n: string,
  op: (fs: PgFileSystem) => Promise<unknown>,
  s: Setup = none,
  retain = false,
  handle: HandleOptions = {}
) => {
  if (!only || only.test(n)) {
    await measure(n, s, op, retain, handle);
  }
};
let seq = 0;
const label = (p: string) => `${p}${seq++}`;
/** A new fork of main with one write of its own; the handle opens it. */
const freshFork: Setup = async (p) => {
  const l = label("v");
  const f = await p.fork(l);
  await f.writeFile(`/own${l}.txt`, l);
  return l;
};
/** Source "src" forked from main with a change; main also changed (no fast-forward). */
/**
 * Sibling forks of main: the handle opens "dst", the merge source is "src".
 * Both change /d/b.txt (a conflict) or each writes a file of its own.
 */
let srcLabel = "";
const mergeSource =
  (conflict: boolean): Setup =>
  async (p) => {
    const l = label("src");
    const d = label("dst");
    const src = await p.fork(l);
    const dst = await p.fork(d);
    await src.writeFile(`/m${l}.txt`, "m");
    await src.writeFile("/d/b.txt", `theirs ${l}\n`);
    await (conflict
      ? dst.writeFile("/d/b.txt", `ours ${l}\n`)
      : dst.writeFile(`/o${l}.txt`, "o"));
    srcLabel = l;
    return d;
  };
await R("exists", (fs) => fs.exists("/d/a.txt"));
await R("stat", (fs) => fs.stat("/d/a.txt"));
await R("lstat", (fs) => fs.lstat("/d/link"));
await R("readFile", (fs) => fs.readFile("/d/a.txt"));
await R("readFile via symlink", (fs) => fs.readFile("/d/link"));
await R("readFiles x3", (fs) =>
  fs.readFiles(["/d/a.txt", "/d/b.txt", "/e/x.txt"])
);
await R("readFileBuffer", (fs) => fs.readFileBuffer("/d/a.txt"));
await R("readFileLines", (fs) =>
  fs.readFileLines("/d/a.txt", { offset: 1, limit: 1 })
);
await R("readFileRange", (fs) =>
  fs.readFileRange("/d/a.txt", { offset: 1, limit: 3 })
);
await R("readFileChunks", (fs) => fs.readFileChunks("/d/a.txt"));
await R("readlink", (fs) => fs.readlink("/d/link"));
await R("realpath", (fs) => fs.realpath("/d/link"));
await R("readdir", (fs) => fs.readdir("/d"));
await R("readdirWithFileTypes", (fs) => fs.readdirWithFileTypes("/d"));
await R("readdirWithStats", (fs) => fs.readdirWithStats("/d"));
await R("walk", (fs) => fs.walk("/d"));
await R("glob", (fs) => fs.glob("/d/**/*.txt"));
await R("grep", (fs) => fs.grep("TODO", { path: "/" }));
await R("grepFiles", (fs) => fs.grepFiles("TODO", { path: "/" }));
await R("grepCount", (fs) => fs.grepCount("TODO", { path: "/" }));
await R("textSearch", (fs) => fs.textSearch("hello"));
await R("getUsage", (fs) => fs.getUsage());
await R("writeFile new", (fs) => fs.writeFile(`/d/n${Math.random()}.txt`, "n"));
await R("writeFile overwrite", (fs) =>
  fs.writeFile("/d/a.txt", `o${Math.random()}`)
);
await R("writeFile missing parent", (fs) =>
  fs.writeFile(`/new${Math.random()}/f.txt`, "n")
);
await R("writeFile binary", (fs) =>
  fs.writeFile(`/d/bin${Math.random()}`, new Uint8Array([0, 1, 2]))
);
await R("writeFiles x3", (fs) =>
  fs.writeFiles(
    [1, 2, 3].map((i) => ({
      path: `/w${Math.random()}/${i}.txt`,
      content: "x",
    }))
  )
);
await R("appendFile existing", (fs) => fs.appendFile("/d/b.txt", "more\n"));
await R("appendFile new", (fs) =>
  fs.appendFile(`/d/ap${Math.random()}.txt`, "x\n")
);
await R("mkdir", (fs) => fs.mkdir(`/d/m${Math.random()}`));
await R("mkdir -p", (fs) =>
  fs.mkdir(`/p${Math.random()}/a/b`, { recursive: true })
);
await R(
  "rm file",
  (fs) => fs.rm("/d/b.txt"),
  async (p) => {
    await p.writeFile("/d/b.txt", "b\n");
  }
);
await R(
  "rm -r dir",
  (fs) => fs.rm("/d/sub", { recursive: true }),
  async (p) => {
    await p.writeFile("/d/sub/c.txt", "c\n");
  }
);
await R("rm -f missing", (fs) => fs.rm("/nope", { force: true }));
await R(
  "mv file",
  (fs) => fs.mv("/d/b.txt", `/e/b${Math.random()}.txt`),
  async (p) => {
    await p.writeFile("/d/b.txt", "b\n");
  }
);
await R(
  "mv dir",
  (fs) => fs.mv("/d/sub", `/e/sub${Math.random()}`),
  async (p) => {
    await p.writeFile("/d/sub/c.txt", "c\n");
  }
);
await R("cp file", (fs) => fs.cp("/d/a.txt", `/e/c${Math.random()}.txt`));
await R("cp -r dir", (fs) =>
  fs.cp("/d", `/cp${Math.random()}`, { recursive: true })
);
await R("symlink", (fs) => fs.symlink("/d/a.txt", `/d/l${Math.random()}`));
await R("link", (fs) => fs.link("/d/a.txt", `/d/h${Math.random()}`));
await R("chmod", (fs) => fs.chmod("/d/a.txt", 0o600));
await R("utimes", (fs) => fs.utimes("/d/a.txt", new Date(), new Date()));
await R("rm ENOENT (error)", (fs) => fs.rm("/nope"));
await R("mkdir EEXIST (error)", (fs) => fs.mkdir("/d"));
await R("readFile ENOENT (error)", (fs) => fs.readFile("/nope"));
await R("fork", (fs) => fs.fork(`f${Math.random()}`.replace(".", "")));
await R("listVersions", (fs) => fs.listVersions());
await R("listHistory", (fs) => fs.listHistory({ limit: 10 }));
await R("listHistory paths", (fs) =>
  fs.listHistory({ limit: 10, includeChanges: "paths" })
);
await R("listHistory full", (fs) =>
  fs.listHistory({ limit: 10, includeChanges: true })
);
await R(
  "diff",
  (fs) => fs.diff("other"),
  async (p) => {
    await p.fork("other").catch(() => {});
  }
);
await R(
  "merge",
  (fs) => fs.merge("mf"),
  async (p) => {
    await p.fork("mf").catch(() => {});
    const f = new PgFileSystem({
      db: raw,
      workspaceId: p.workspaceId,
      version: "mf",
    });
    await f.writeFile(`/m${Math.random()}.txt`, "m");
  }
);
await R(
  "merge 3-way, no conflict",
  (fs) => fs.merge(srcLabel),
  mergeSource(false)
);
await R(
  "merge dryRun",
  (fs) => fs.merge(srcLabel, { dryRun: true }),
  mergeSource(false)
);
await R("merge conflict (fail)", (fs) => fs.merge(srcLabel), mergeSource(true));
await R(
  "merge conflict + resolver",
  (fs) => fs.merge(srcLabel, { resolve: () => ({ content: "r\n" }) }),
  mergeSource(true)
);
await R("freeze", (fs) => fs.freeze(), freshFork);
await R("renameVersion", (fs) => fs.renameVersion(label("r")), freshFork);
await R(
  "renameVersion swap",
  (fs) => fs.renameVersion("main", { swap: true }),
  freshFork
);
await R(
  "deleteVersion",
  (fs) => fs.deleteVersion(srcLabel),
  async (p) => {
    srcLabel = label("del");
    await p.fork(srcLabel);
  }
);
await R(
  "deleteVersion retain",
  (fs) => fs.deleteVersion(srcLabel),
  async (p) => {
    srcLabel = label("del");
    await p.fork(srcLabel);
  },
  true
);
await R("promoteTo (detach)", (fs) => fs.promoteTo(label("p")), freshFork);
await R(
  "promoteTo retain dropPrevious",
  (fs) => fs.promoteTo("main", { dropPrevious: true }),
  freshFork,
  true
);
await R(
  "promoteTo retain freeze",
  (fs) => fs.promoteTo(label("p"), { freeze: true, dropPrevious: true }),
  freshFork,
  true
);
await R("revert", (fs) => fs.revert("main"), freshFork);
await R(
  "cherryPick",
  (fs) => fs.cherryPick(srcLabel, ["/d/b.txt"]),
  mergeSource(false)
);
await R("materialize", (fs) => fs.materialize(), freshFork, true);
await R("detach", (fs) => fs.detach(), freshFork);
let ids: [number, number] = [0, 0];
const histIds: Setup = async (p) => {
  const l = label("h");
  const f = await p.fork(l);
  await f.writeFile("/d/a.txt", "changed\n");
  const h = await f.listHistory({ limit: 2 });
  ids = [h.entries[1]!.versionId, h.entries[0]!.versionId] as [number, number];
  return l;
};
await R("diffVersions", (fs) => fs.diffVersions(ids[0], ids[1]), histIds);
await R("versionDiff", (fs) => fs.versionDiff(ids[1]), histIds);
const drain = async (it: AsyncIterable<unknown>): Promise<number> => {
  let n = 0;
  for await (const _ of it) {
    n++;
  }
  return n;
};
await R(
  "versionDiffStream (1 batch)",
  (fs) => drain(fs.versionDiffStream(ids[1])),
  histIds
);
/** A fork "other" with three files of its own: three diff rows against main. */
const otherWithThree: Setup = async (p) => {
  const o = await p.fork("other").catch(() => null);
  if (o) {
    await o.writeFiles(
      [1, 2, 3].map((i) => ({ path: `/o/${i}.txt`, content: `${i}` }))
    );
  }
};
await R("diffCount", (fs) => fs.diffCount("other"), otherWithThree);
await R(
  "diffCount missing label (error)",
  (fs) => fs.diffCount("nope"),
  otherWithThree
);
await R(
  "diffStream (1 batch)",
  (fs) => drain(fs.diffStream("other")),
  otherWithThree
);
await R(
  "diffStream (3 batches of 1, +1 empty)",
  (fs) => drain(fs.diffStream("other", { batchSize: 1 })),
  otherWithThree
);
await R("getLastModified", (fs) => fs.getLastModified());
await R("getUsage acrossVersions", (fs) =>
  fs.getUsage({ includeAcrossVersions: true })
);
await R("readdir mount-scoped", (fs) => fs.readdir("/d"), none, false, {
  mount: [{ path: "/d" }, { path: "/e", readonly: true }],
});
await R("readdir with excludes", (fs) => fs.readdir("/d"), none, false, {
  exclude: ["*.log", "/d/sub"],
});
await R("init (initialized)", (fs) => fs.init());
await R("init (new workspace)", (fs) => fs.init(), none, false, {
  workspaceId: `new-${Math.random()}`,
});
await R("dispose", (fs) => fs.dispose(), freshFork);
// writeFileWithBase: /d/a.txt is "hello\nTODO x\n" when the op starts.
const resetA: Setup = async (p) => {
  await p.writeFile("/d/a.txt", "hello\nTODO x\n");
  await p.writeFile("/d/m.txt", "ours\nline2\nline3\n");
};
await R(
  "writeFileWithBase written",
  (fs) =>
    fs.writeFileWithBase("/d/a.txt", `n${Math.random()}\n`, {
      base: { content: "hello\nTODO x\n" },
    }),
  resetA
);
await R(
  "writeFileWithBase unchanged",
  (fs) =>
    fs.writeFileWithBase("/d/a.txt", "hello\nTODO x\n", {
      base: { content: "old\n" },
    }),
  resetA
);
await R(
  "writeFileWithBase new (base null)",
  (fs) =>
    fs.writeFileWithBase(`/d/wb${Math.random()}.txt`, "n\n", { base: null }),
  resetA
);
await R(
  "writeFileWithBase merge (resolver)",
  (fs) =>
    fs.writeFileWithBase("/d/m.txt", "base\nline2\ntheirs\n", {
      base: { content: "base\nline2\nline3\n" },
      resolve: textMergeResolver,
    }),
  resetA
);
await R(
  "writeFileWithBase conflict (no resolver)",
  (fs) =>
    fs.writeFileWithBase("/d/m.txt", "base\nline2\ntheirs\n", {
      base: { content: "base\nline2\nline3\n" },
    }),
  resetA
);
await R(
  "compactHistory",
  (fs) => fs.compactHistory(),
  async (p) => {
    const l = await freshFork(p);
    const f = new PgFileSystem({
      db: raw,
      workspaceId: p.workspaceId,
      version: l as string,
      historyRetention: "retain",
    });
    await f.freeze();
    return l;
  },
  true
);
await R("sweepHistory", (fs) => fs.sweepHistory(), freshFork, true);
await R(
  "sweepHistory (4 more versions, 2 deleted)",
  (fs) => fs.sweepHistory(),
  async (p) => {
    for (let i = 0; i < 4; i++) {
      const l = await freshFork(p);
      if (i % 2 === 0) {
        await p.deleteVersion(l as string);
      }
    }
    return freshFork(p);
  },
  true
);
await R(
  "collectOrphanBlobs (1 orphan)",
  (fs) => fs.collectOrphanBlobs({ minAgeMs: 0 }),
  async (p) => {
    await p.writeFile("/d/orphan.txt", `o${Math.random()}`);
    await p.rm("/d/orphan.txt");
  }
);
await R("collectOrphanBlobs (none)", (fs) =>
  fs.collectOrphanBlobs({ minAgeMs: 0 })
);
await R(
  "backfillChunks (1 blob)",
  (fs) => fs.backfillChunks(),
  async (p) => {
    const plain = new PgFileSystem({ db: raw, workspaceId: p.workspaceId });
    await plain.writeFile("/d/plain.md", `# t\n\nplain ${Math.random()}\n`);
  },
  false,
  { chunking: true }
);
const embedded: Setup = async (p) => {
  await p.indexChunkEmbeddings();
};
const withEmbed: HandleOptions = { embed, embeddingDimensions: 3 };
await R(
  "indexChunkEmbeddings (1 miss)",
  (fs) => fs.indexChunkEmbeddings(),
  async (p) => {
    await p.indexChunkEmbeddings();
    await p.writeFile("/d/new.md", `# n\n\nnew ${Math.random()}\n`);
  },
  false,
  withEmbed
);
await R(
  "indexChunkEmbeddings (all cached)",
  (fs) => fs.indexChunkEmbeddings(),
  embedded,
  false,
  withEmbed
);
await R(
  "semanticSearch",
  (fs) => fs.semanticSearch("hello"),
  embedded,
  false,
  withEmbed
);
await R(
  "hybridSearch",
  (fs) => fs.hybridSearch("hello"),
  embedded,
  false,
  withEmbed
);
await R("mkdir versioned", (fs) =>
  fs.mkdir(`/vr${Math.random()}`.replace(".", ""), { versioned: true })
);
const versionedRoot: Setup = async (p) => {
  await p.mkdir("/vr", { versioned: true });
  const v = await p.versioned("/vr");
  await v.writeFile("/f.txt", "v");
};
await R(
  "versioned()",
  (fs) => fs.versioned("/vr"),
  async (p) => {
    await versionedRoot(p).catch(() => {});
  }
);
await R(
  "versioned() + readFile",
  async (fs) => {
    const v = await fs.versioned("/vr");
    return v.readFile("/f.txt");
  },
  async (p) => {
    await versionedRoot(p).catch(() => {});
  }
);
let vrPath = "";
await R(
  "rm deleteVersionRoot",
  (fs) => fs.rm(vrPath, { recursive: true, deleteVersionRoot: true }),
  async (p) => {
    vrPath = `/${label("vroot")}`;
    await p.mkdir(vrPath, { versioned: true });
    const v = await p.versioned(vrPath);
    await v.writeFile("/f.txt", "v");
  }
);
await R("transaction: readFile", (fs) =>
  fs.transaction((tx) => tx.readFile("/d/a.txt"))
);
await R("transaction: writeFile", (fs) =>
  fs.transaction((tx) => tx.writeFile("/d/t.txt", `t${Math.random()}`))
);
await R("transaction: writeFile + readFile", (fs) =>
  fs.transaction(async (tx) => {
    await tx.writeFile("/d/t.txt", `t${Math.random()}`);
    return tx.readFile("/d/t.txt");
  })
);
await sql.end();
const drop = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
await drop.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
await drop.end();

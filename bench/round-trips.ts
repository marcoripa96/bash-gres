// bun bench/round-trips.ts  (RT_DB names its database; dropped and recreated)
// Round trips per public op (postgres.js): a transaction counts BEGIN + COMMIT,
// queryWithSettings counts 1 (pipelined). Warm = handle that already wrote.
import postgres from "postgres";
import { createPostgresClient } from "../lib/adapters/postgres/index.js";
import { PgFileSystem } from "../lib/core/filesystem.js";
import { setup } from "../lib/core/setup.js";
import { queryWithSettings } from "../lib/core/tx-settings.js";
import type { SqlClient } from "../lib/core/types.js";

const DB = process.env["RT_DB"] ?? "bashgres_round_trips";
const base = "postgres://postgres:postgres@127.0.0.1:5435";
const admin = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
await admin.unsafe(`CREATE DATABASE ${DB}`);
await admin.end();
const sql = postgres(`${base}/${DB}`, { onnotice: () => {} });
const raw = createPostgresClient(sql);
await setup(raw, { enableRLS: true, enableFullTextSearch: true, enableVectorSearch: false, enableTrigramSearch: true });
const c = { n: 0, tx: 0 };
function counting(inner: SqlClient, inTx = false): SqlClient {
  return {
    query: (t, p) => { c.n++; return inner.query(t, p); },
    transaction: (fn) => { c.n += 2; c.tx++; return inner.transaction((tx) => fn(counting(tx, true))); },
    ...(inTx ? {} : { queryWithSettings: (s, t, p) => { c.n++; return queryWithSettings(inner, s, t, p); } }),
  };
}
const db = counting(raw);
let k = 0;
async function measure(name: string, setupFn: (fs: PgFileSystem) => Promise<void>, op: (fs: PgFileSystem) => Promise<unknown>) {
  const ws = `inv-${k++}`;
  const prep = new PgFileSystem({ db: raw, workspaceId: ws });
  await prep.init();
  await prep.writeFiles([
    { path: "/d/a.txt", content: "hello\nTODO x\n" }, { path: "/d/b.txt", content: "b\n" },
    { path: "/d/sub/c.txt", content: "c\n" }, { path: "/e/x.txt", content: "x\n" },
  ]);
  await prep.symlink("/d/a.txt", "/d/link");
  await setupFn(prep);
  const out: string[] = [];
  for (const warm of [false, true]) {
    const fs = new PgFileSystem({ db, workspaceId: ws });
    if (warm) { await fs.writeFile("/warm.txt", "w"); }
    c.n = 0; c.tx = 0;
    let err = "";
    try { await op(fs); } catch (e) { err = ` ERR ${(e as { code?: string }).code ?? (e as Error).message.slice(0, 40)}`; }
    out.push(`${c.n}${c.tx ? ` (${c.tx}tx)` : ""}${err}`);
    // undo nothing: second run on a fresh workspace would be cleaner, but ops below are idempotent-ish
    if (!warm) { await setupFn(prep).catch(() => {}); }
  }
  console.log(`| ${name} | ${out[0]} | ${out[1]} |`);
}
const none = async () => {};
console.log("| op | cold handle | warm handle |\n|---|---|---|");
const R = (n: string, op: (fs: PgFileSystem) => Promise<unknown>, s: (fs: PgFileSystem) => Promise<void> = none) => measure(n, s, op);
await R("exists", (fs) => fs.exists("/d/a.txt"));
await R("stat", (fs) => fs.stat("/d/a.txt"));
await R("lstat", (fs) => fs.lstat("/d/link"));
await R("readFile", (fs) => fs.readFile("/d/a.txt"));
await R("readFile via symlink", (fs) => fs.readFile("/d/link"));
await R("readFiles x3", (fs) => fs.readFiles(["/d/a.txt", "/d/b.txt", "/e/x.txt"]));
await R("readFileBuffer", (fs) => fs.readFileBuffer("/d/a.txt"));
await R("readFileLines", (fs) => fs.readFileLines("/d/a.txt", { start: 1, end: 1 } as never));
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
await R("writeFile overwrite", (fs) => fs.writeFile("/d/a.txt", `o${Math.random()}`));
await R("writeFile missing parent", (fs) => fs.writeFile(`/new${Math.random()}/f.txt`, "n"));
await R("writeFile binary", (fs) => fs.writeFile(`/d/bin${Math.random()}`, new Uint8Array([0, 1, 2])));
await R("writeFiles x3", (fs) => fs.writeFiles([1, 2, 3].map((i) => ({ path: `/w${Math.random()}/${i}.txt`, content: "x" }))));
await R("appendFile existing", (fs) => fs.appendFile("/d/b.txt", "more\n"));
await R("appendFile new", (fs) => fs.appendFile(`/d/ap${Math.random()}.txt`, "x\n"));
await R("mkdir", (fs) => fs.mkdir(`/d/m${Math.random()}`));
await R("mkdir -p", (fs) => fs.mkdir(`/p${Math.random()}/a/b`, { recursive: true }));
await R("rm file", (fs) => fs.rm("/d/b.txt"), async (p) => { await p.writeFile("/d/b.txt", "b\n"); });
await R("rm -r dir", (fs) => fs.rm("/d/sub", { recursive: true }), async (p) => { await p.writeFile("/d/sub/c.txt", "c\n"); });
await R("rm -f missing", (fs) => fs.rm("/nope", { force: true }));
await R("mv file", (fs) => fs.mv("/d/b.txt", `/e/b${Math.random()}.txt`), async (p) => { await p.writeFile("/d/b.txt", "b\n"); });
await R("mv dir", (fs) => fs.mv("/d/sub", `/e/sub${Math.random()}`), async (p) => { await p.writeFile("/d/sub/c.txt", "c\n"); });
await R("cp file", (fs) => fs.cp("/d/a.txt", `/e/c${Math.random()}.txt`));
await R("cp -r dir", (fs) => fs.cp("/d", `/cp${Math.random()}`, { recursive: true }));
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
await R("listHistory paths", (fs) => fs.listHistory({ limit: 10, includeChanges: "paths" }));
await R("diff", (fs) => fs.diff("other"), async (p) => { await p.fork("other").catch(() => {}); });
await R("merge", (fs) => fs.merge("mf"), async (p) => { await p.fork("mf").catch(() => {}); const f = new PgFileSystem({ db: raw, workspaceId: p.workspaceId, version: "mf" }); await f.writeFile(`/m${Math.random()}.txt`, "m"); });
await sql.end();
const drop = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
await drop.unsafe(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`);
await drop.end();

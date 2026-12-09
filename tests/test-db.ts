/**
 * Where the tests connect. Every `bun test --parallel` worker gets a
 * database of its own, `<base>_w<BUN_TEST_WORKER_ID>`, copied from a
 * template that `scripts/test.ts` builds before it starts `bun test`, so
 * test files run in parallel without seeing each other's rows, RLS
 * switches or DDL.
 *
 * `TEST_DATABASE_URL` names the base database (default: the in-memory
 * `postgres-fast` compose service). `TEST_WORKERS` sets how many workers,
 * so how many copies.
 */
import os from "node:os";

export const BASE_TEST_DB_URL =
  process.env["TEST_DATABASE_URL"] ??
  "postgres://postgres:postgres@127.0.0.1:5435/bashgres_test";

export const TEST_WORKERS = Math.max(
  1,
  // 4 by default: about 1.6 GB at peak (workers + the in-memory Postgres).
  Number(process.env["TEST_WORKERS"] ?? Math.min(os.availableParallelism(), 4))
);

/** This worker's suffix (`w1`, `w2`, ...), for names shared across the server: databases, roles. */
export const WORKER_TAG = `w${process.env["BUN_TEST_WORKER_ID"] || "1"}`;

export function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

export function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(database)}`;
  return u.toString();
}

export const TEMPLATE_DB = `${databaseName(BASE_TEST_DB_URL)}_tpl`;

export function workerDatabase(tag: string): string {
  return `${databaseName(BASE_TEST_DB_URL)}_${tag}`;
}

/** This worker's database. */
export const TEST_DB_URL = withDatabase(
  BASE_TEST_DB_URL,
  workerDatabase(WORKER_TAG)
);

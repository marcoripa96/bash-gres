/**
 * Text or binary follows from a blob's bytes, never from the type written:
 * valid UTF-8 without a NUL byte is text (grep, search and chunks read it),
 * anything else binary. Same bytes, same row, whichever write came first.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";
import type { SqlClient } from "./helpers.js";

const WS = "blob-text";
const enc = new TextEncoder();

describe.each(TEST_ADAPTERS)("blob text or binary [%s]", (_name, factory) => {
  let client: SqlClient;
  let teardown: () => Promise<void>;
  let fs: PgFileSystem;

  beforeAll(async () => {
    await ensureSetup();
    ({ client, teardown } = factory());
  });

  afterAll(async () => {
    await teardown();
  });

  beforeEach(async () => {
    await resetWorkspace(client, WS);
    fs = new PgFileSystem({ db: client, workspaceId: WS });
    await fs.init();
  });

  /** Whether each file's blob is stored as text, by user path. */
  async function stored(): Promise<Record<string, boolean>> {
    const r = await client.query<{ name: string; text: boolean }>(
      `SELECT subpath(e.path, nlevel(e.path) - 1)::text AS name,
              b.content IS NOT NULL AS text
       FROM fs_entries e
       JOIN fs_blobs b ON b.workspace_id = e.workspace_id AND b.hash = e.blob_hash
       WHERE e.workspace_id = $1 AND e.node_type = 'file'`,
      [WS]
    );
    return Object.fromEntries(
      r.rows.map((row) => [row.name.replaceAll("_x2E_", "."), row.text])
    );
  }

  async function grepPaths(pattern: string): Promise<string[]> {
    const hits = await fs.grepFiles(pattern, { path: "/" });
    return [...hits].sort();
  }

  it("bytes that are text are stored as text, whatever wrote them", async () => {
    await fs.writeFile("/bytes.txt", enc.encode("same text\n"));
    await fs.writeFile("/string.txt", "same text\n");
    await fs.writeFiles([
      { path: "/bulk.txt", content: enc.encode("bulk text\n") },
    ]);
    await fs.writeFile("/ctl.txt", new Uint8Array([1, 9, 10]));
    expect(await stored()).toEqual({
      "bytes.txt": true,
      "string.txt": true,
      "bulk.txt": true,
      "ctl.txt": true,
    });
    expect(await grepPaths("text")).toEqual([
      "/bulk.txt",
      "/bytes.txt",
      "/string.txt",
    ]);
  });

  it("a NUL byte or invalid UTF-8 is binary, bytes kept as written", async () => {
    const nulBytes = new Uint8Array([104, 0, 105]);
    const latin1 = new Uint8Array([104, 0xe9, 10]);
    await fs.writeFile("/nul-string.txt", "a\0b");
    await fs.writeFile("/nul-bytes.bin", nulBytes);
    await fs.writeFile("/latin1.bin", latin1);
    expect(await stored()).toEqual({
      "nul-string.txt": false,
      "nul-bytes.bin": false,
      "latin1.bin": false,
    });
    expect(await fs.readFile("/nul-string.txt")).toBe("a\0b");
    expect(await fs.readFileBuffer("/nul-bytes.bin")).toEqual(nulBytes);
    expect(await fs.readFileBuffer("/latin1.bin")).toEqual(latin1);
  });

  it("a BOM survives as text", async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 104, 105]);
    await fs.writeFile("/bom.txt", bom);
    expect(await stored()).toEqual({ "bom.txt": true });
    expect(await fs.readFileBuffer("/bom.txt")).toEqual(bom);
    expect(await fs.readFile("/bom.txt")).toBe("﻿hi");
  });

  it("appending follows the merged bytes", async () => {
    await fs.writeFile("/a.txt", "text");
    await fs.appendFile("/a.txt", "\0tail");
    await fs.writeFile("/b.bin", new Uint8Array([0]));
    await fs.writeFile("/c.txt", "start ");
    await fs.appendFile("/c.txt", enc.encode("more"));
    expect(await stored()).toEqual({
      "a.txt": false,
      "b.bin": false,
      "c.txt": true,
    });
    expect(await fs.readFile("/a.txt")).toBe("text\0tail");
    expect(await fs.readFile("/c.txt")).toBe("start more");
  });

  describe("convertTextBlobs", () => {
    /** Store a text file's blob as binary, as earlier releases did for bytes. */
    async function asLegacyBinary(): Promise<void> {
      await client.query(
        `UPDATE fs_blobs SET binary_data = convert_to(content, 'UTF8'), content = NULL
         WHERE workspace_id = $1 AND content IS NOT NULL`,
        [WS]
      );
    }

    it("stores text bytes as text, keeps real binary, and re-runs as a no-op", async () => {
      await fs.writeFiles([
        { path: "/a.txt", content: "alpha text\n" },
        { path: "/b.txt", content: "beta text\n" },
        { path: "/c.md", content: "# Gamma\n\ntext" },
      ]);
      await asLegacyBinary();
      await fs.writeFile("/nul.bin", new Uint8Array([116, 0, 120]));
      await fs.writeFile("/latin1.bin", new Uint8Array([116, 0xe9]));
      expect(await grepPaths("text")).toEqual([]);
      const before = await fs.readFileBuffer("/c.md");

      const result = await fs.convertTextBlobs({ batchSize: 2 });
      expect(result).toEqual({
        blobs: 3,
        bytes:
          "alpha text\n".length +
          "beta text\n".length +
          "# Gamma\n\ntext".length,
      });
      expect(await stored()).toEqual({
        "a.txt": true,
        "b.txt": true,
        "c.md": true,
        "nul.bin": false,
        "latin1.bin": false,
      });
      expect(await grepPaths("text")).toEqual(["/a.txt", "/b.txt", "/c.md"]);
      expect(await fs.readFileBuffer("/c.md")).toEqual(before);
      expect(await fs.convertTextBlobs()).toEqual({ blobs: 0, bytes: 0 });
    });

    it("chunks what it converts on a chunking handle", async () => {
      await fs.writeFile("/c.md", "# Gamma\n\nbody");
      await asLegacyBinary();
      const chunked = new PgFileSystem({
        db: client,
        workspaceId: WS,
        chunking: true,
      });
      expect(await chunked.convertTextBlobs()).toEqual({
        blobs: 1,
        bytes: "# Gamma\n\nbody".length,
      });
      expect((await chunked.readFileChunks("/c.md")).length).toBeGreaterThan(0);
    });

    it("refuses a read-only handle", async () => {
      const ro = new PgFileSystem({
        db: client,
        workspaceId: WS,
        permissions: { read: true, write: false },
      });
      await expect(ro.convertTextBlobs()).rejects.toThrow("read-only");
    });
  });
});

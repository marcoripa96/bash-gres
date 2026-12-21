import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import { pathToLtree } from "../lib/core/path-encoding.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";
import type { SqlClient } from "./helpers.js";

/** Records the most statements of one transaction in flight at once. */
function inFlight(inner: SqlClient, seen: { max: number }): SqlClient {
  return {
    query: (text, params) => inner.query(text, params),
    transaction: (fn) =>
      inner.transaction((tx) => {
        let open = 0;
        return fn({
          ...tx,
          query: async (text, params) => {
            open++;
            seen.max = Math.max(seen.max, open);
            try {
              return await tx.query(text, params);
            } finally {
              open--;
            }
          },
        });
      }),
  };
}

describe.each(TEST_ADAPTERS)(
  "PgFileSystem versioning [%s]",
  (_name, factory) => {
    let client: SqlClient;
    let teardown: () => Promise<void>;

    beforeAll(async () => {
      await ensureSetup();
      const test = factory();
      ({ client, teardown } = test);
    });

    afterAll(async () => {
      await teardown();
    });

    beforeEach(async () => {
      await resetWorkspace(client, "version-workspace");
    });

    describe("default version", () => {
      it("defaults to 'main' when version is omitted", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        expect(fs.version).toBe("main");
        await fs.init();
        await fs.writeFile("/a.txt", "hello");
        expect(await fs.readFile("/a.txt")).toBe("hello");
      });

      it("rejects an empty version string", () => {
        expect(
          () =>
            new PgFileSystem({
              db: client,
              workspaceId: "version-workspace",
              version: "",
            })
        ).toThrow(/non-empty/u);
      });
    });

    describe("version isolation", () => {
      it("writes in one version are invisible in another", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        const v2 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v2",
        });
        await v1.init();
        await v2.init();

        await v1.writeFile("/only-in-v1.txt", "v1 content");

        expect(await v1.exists("/only-in-v1.txt")).toBe(true);
        expect(await v2.exists("/only-in-v1.txt")).toBe(false);
      });

      it("same path can hold different contents across versions", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        const v2 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v2",
        });
        await v1.init();
        await v2.init();

        await v1.writeFile("/config.json", `{"env":"staging"}`);
        await v2.writeFile("/config.json", `{"env":"prod"}`);

        expect(await v1.readFile("/config.json")).toBe(`{"env":"staging"}`);
        expect(await v2.readFile("/config.json")).toBe(`{"env":"prod"}`);
      });

      it("readdir is scoped to the current version", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        const v2 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v2",
        });
        await v1.init();
        await v2.init();

        await v1.writeFile("/a.txt", "");
        await v1.writeFile("/b.txt", "");
        await v2.writeFile("/c.txt", "");

        expect(await v1.readdir("/")).toEqual(["a.txt", "b.txt"]);
        expect(await v2.readdir("/")).toEqual(["c.txt"]);
      });
    });

    describe("fork", () => {
      it("makes every file and directory visible in the forked version through ancestor overlay", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        await v1.init();
        await v1.mkdir("/src/pages", { recursive: true });
        await v1.writeFile("/src/pages/index.ts", "export default 1;");
        await v1.writeFile("/readme.md", "# hello");

        const v2 = await v1.fork("v2");

        expect(v2.version).toBe("v2");
        expect(await v2.readFile("/readme.md")).toBe("# hello");
        expect(await v2.readFile("/src/pages/index.ts")).toBe(
          "export default 1;"
        );
        expect(await v2.readdir("/src/pages")).toEqual(["index.ts"]);
      });

      it("divergent writes do not leak back to the source version", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        await v1.init();
        await v1.writeFile("/shared.txt", "v1 original");

        const v2 = await v1.fork("v2");
        await v2.writeFile("/shared.txt", "v2 modified");
        await v2.writeFile("/added-in-v2.txt", "new");

        expect(await v1.readFile("/shared.txt")).toBe("v1 original");
        expect(await v1.exists("/added-in-v2.txt")).toBe(false);
        expect(await v2.readFile("/shared.txt")).toBe("v2 modified");
      });

      it("rejects forking to the same version", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        await v1.init();
        await expect(v1.fork("v1")).rejects.toThrow(/differ from current/u);
      });

      it("rejects forking to an existing version", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        const v2 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v2",
        });
        await v1.init();
        await v2.init();
        await expect(v1.fork("v2")).rejects.toThrow(/already exists/u);
      });
    });

    describe("listVersions", () => {
      it("returns distinct versions for the workspace", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        await v1.init();
        await v1.writeFile("/a.txt", "");
        await v1.fork("v2");
        await v1.fork("v3");

        const versions = await v1.listVersions();
        expect(versions).toEqual(["v1", "v2", "v3"]);
      });
    });

    describe("deleteVersion", () => {
      it("removes only the target version's rows", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        await v1.init();
        await v1.mkdir("/deep/nested", { recursive: true });
        await v1.writeFile("/deep/nested/file.txt", "keep me");

        const v2 = await v1.fork("v2");
        await v2.writeFile("/extra.txt", "throwaway");

        await v1.deleteVersion("v2");

        expect(await v1.listVersions()).toEqual(["v1"]);
        expect(await v1.readFile("/deep/nested/file.txt")).toBe("keep me");
      });

      it("refuses to delete the current version", async () => {
        const v1 = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
          version: "v1",
        });
        await v1.init();
        await expect(v1.deleteVersion("v1")).rejects.toThrow(
          /current version/u
        );
      });
    });

    describe("versioned directories", () => {
      it("creates a scoped facade whose versions are isolated to that directory", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/database", { versioned: true });

        const dbMain = await fs.versioned("/database");
        await dbMain.writeFile("/schema.sql", "main");
        const dbDraft = await dbMain.fork("draft");
        await dbDraft.writeFile("/schema.sql", "draft");
        await dbDraft.writeFile("/new.sql", "new");

        expect(await dbMain.readFile("/schema.sql")).toBe("main");
        expect(await dbMain.exists("/new.sql")).toBe(false);
        expect(await dbDraft.readFile("/schema.sql")).toBe("draft");
        expect(await dbDraft.readFile("/new.sql")).toBe("new");
        expect(await dbMain.listVersions()).toEqual(["draft", "main"]);
      });

      it("mkdir versioned: an existing directory, a missing parent, a file, a recursive chain", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/have");
        await fs.writeFile("/have/old.md", "old");
        await fs.writeFile("/file", "x");

        // An existing directory becomes a root, its files copied in.
        await fs.mkdir("/have", { versioned: true });
        expect(await (await fs.versioned("/have")).readFile("/old.md")).toBe(
          "old"
        );
        await expect(
          fs.mkdir("/none/vr", { versioned: true })
        ).rejects.toMatchObject({ code: "ENOENT" });
        await expect(
          fs.mkdir("/file", { versioned: true })
        ).rejects.toMatchObject({ code: "ENOTDIR" });
        await expect(
          fs.mkdir("/file/vr", { versioned: true })
        ).rejects.toMatchObject({ code: "ENOTDIR" });
        await expect(
          fs.mkdir("/file/a/vr", { recursive: true, versioned: true })
        ).rejects.toMatchObject({ code: "ENOTDIR" });
        expect(await fs.exists("/none")).toBe(false);

        await fs.mkdir("/deep/er/vr", { recursive: true, versioned: true });
        for (const dir of ["/deep", "/deep/er", "/deep/er/vr"]) {
          expect((await fs.stat(dir)).isDirectory).toBe(true);
        }
        const vr = await fs.versioned("/deep/er/vr");
        // The root's version holds the directory itself: its initialisation
        // ran after the directory was written.
        expect((await vr.stat("/")).isDirectory).toBe(true);
        await vr.writeFile("/in.md", "in");
        expect(await vr.readdir("/")).toEqual(["in.md"]);
        expect(await fs.exists("/deep/er/vr/in.md")).toBe(false);
      });

      it("allows the same version label in different versioned directories", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/database", { versioned: true });
        await fs.mkdir("/user", { versioned: true });

        const database = await fs.versioned("/database");
        const user = await fs.versioned("/user");

        await database.fork("draft");
        await user.fork("draft");

        expect(await database.listVersions()).toEqual(["draft", "main"]);
        expect(await user.listVersions()).toEqual(["draft", "main"]);
      });

      it("imports existing directory contents when making it versioned", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.writeFile("/database/schema.sql", "seed");

        await fs.mkdir("/database", { versioned: true });
        const database = await fs.versioned("/database");

        expect(await database.readFile("/schema.sql")).toBe("seed");
      });

      it("rejects scoped facades for normal directories", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/tmp");

        // Inside a transaction: the same, and the found root works.
        await fs.mkdir("/proj", { versioned: true });
        await fs.transaction(async (tx) => {
          const missing = await tx.versioned("/tmp");
          await expect(missing.readdir("/")).rejects.toMatchObject({
            code: "ENOTVERSIONED",
            path: "/tmp",
          });
        });
        await fs.transaction(async (tx) => {
          const proj = await tx.versioned("/proj");
          await proj.writeFile("/in-tx.txt", "t");
          expect(await proj.readFile("/in-tx.txt")).toBe("t");
        });
        expect(await (await fs.versioned("/proj")).readFile("/in-tx.txt")).toBe(
          "t"
        );

        // A transaction on the handle, and an exact-version handle: the
        // same error, naming the path given to versioned().
        const lazy = await fs.versioned("/tmp");
        await expect(
          lazy.transaction((t) => t.readdir("/"))
        ).rejects.toMatchObject({ code: "ENOTVERSIONED", path: "/tmp" });
        const exact = await fs.versioned("/tmp", { versionId: 1 });
        await expect(exact.readdir("/")).rejects.toMatchObject({
          code: "ENOTVERSIONED",
          path: "/tmp",
        });
        await expect(exact.readFile("/x.txt")).rejects.toMatchObject({
          code: "ENOTVERSIONED",
        });

        // The handle makes no query; its first call fails.
        const scoped = await fs.versioned("/tmp");
        await expect(scoped.readdir("/")).rejects.toMatchObject({
          code: "ENOTVERSIONED",
        });
        await expect(scoped.writeFile("/x.txt", "x")).rejects.toMatchObject({
          code: "ENOTVERSIONED",
        });
        expect(await fs.exists("/tmp/x.txt")).toBe(false);
      });

      it("rejects nested versioned directories", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/database", { versioned: true });

        await expect(
          fs.mkdir("/database/migrations", {
            recursive: true,
            versioned: true,
          })
        ).rejects.toMatchObject({ code: "EINVAL" });
      });

      it("deleteVersionRoot sends the tombstones, the guard and the deletes together", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/vr", { versioned: true });
        await (await fs.versioned("/vr")).writeFile("/f.md", "f");
        const seen = { max: 0 };
        const traced = new PgFileSystem({
          db: inFlight(client, seen),
          workspaceId: "version-workspace",
        });
        await traced.exists("/");
        await traced.rm("/vr", { recursive: true, deleteVersionRoot: true });
        expect(seen.max).toBeGreaterThanOrEqual(3);

        // On a frozen version the tombstones fail first: EPERM, not the
        // aborted transaction the statements after them report.
        await fs.mkdir("/vr2", { versioned: true });
        const frozen = await fs.fork("frozen");
        await frozen.freeze();
        await expect(
          frozen.rm("/vr2", { recursive: true, deleteVersionRoot: true })
        ).rejects.toMatchObject({ code: "EPERM" });
        expect(await (await fs.versioned("/vr2")).readdir("/")).toEqual([]);
        await expect(
          (await fs.versioned("/vr")).readdir("/")
        ).rejects.toMatchObject({ code: "ENOTVERSIONED" });
        expect(await fs.exists("/vr")).toBe(false);
      });

      it("deleteVersionRoot on a versioned directory tears down the version root entirely", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/database", { versioned: true });
        const database = await fs.versioned("/database");
        await database.writeFile("/schema.sql", "main");
        const draft = await database.fork("draft");
        await draft.writeFile("/schema.sql", "draft");
        await draft.writeFile("/migrations/001.sql", "migrate");

        const dbLtree = pathToLtree("/database", "version-workspace");
        const rootBefore = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM fs_version_roots
         WHERE workspace_id = $1 AND path = $2::ltree`,
          ["version-workspace", dbLtree]
        );
        expect(Number(rootBefore.rows[0]!.count)).toBe(1);

        await fs.rm("/database", { recursive: true, deleteVersionRoot: true });

        const rootAfter = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM fs_version_roots
         WHERE workspace_id = $1 AND path = $2::ltree`,
          ["version-workspace", dbLtree]
        );
        expect(Number(rootAfter.rows[0]!.count)).toBe(0);

        const orphanVersions = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM fs_versions v
         LEFT JOIN fs_version_roots r ON r.id = v.version_root_id
         WHERE v.workspace_id = $1 AND v.version_root_id IS NOT NULL AND r.id IS NULL`,
          ["version-workspace"]
        );
        expect(Number(orphanVersions.rows[0]!.count)).toBe(0);

        expect(await fs.exists("/database")).toBe(false);
        await expect(
          (await fs.versioned("/database")).readdir("/")
        ).rejects.toMatchObject({
          code: "ENOTVERSIONED",
        });

        await fs.mkdir("/database", { versioned: true });
        const reborn = await fs.versioned("/database");
        expect(await reborn.listVersions()).toEqual(["main"]);
        expect(await reborn.exists("/schema.sql")).toBe(false);
      });

      it("rm -r without force leaves the version root intact", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/database", { versioned: true });
        const database = await fs.versioned("/database");
        await database.writeFile("/schema.sql", "main");

        await fs.rm("/database", { recursive: true });

        const dbLtree = pathToLtree("/database", "version-workspace");
        const rootAfter = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM fs_version_roots
         WHERE workspace_id = $1 AND path = $2::ltree`,
          ["version-workspace", dbLtree]
        );
        expect(Number(rootAfter.rows[0]!.count)).toBe(1);
        expect(await fs.exists("/database")).toBe(false);

        const revived = await fs.versioned("/database");
        expect(await revived.readFile("/schema.sql")).toBe("main");
      });

      it("force does not tear down a version root", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/database", { versioned: true });
        const database = await fs.versioned("/database");
        await database.writeFile("/schema.sql", "main");

        await fs.rm("/database", { recursive: true, force: true });

        const revived = await fs.versioned("/database");
        expect(await revived.readFile("/schema.sql")).toBe("main");
      });

      it("deleteVersionRoot removes a hidden version root", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/database", { versioned: true });
        await fs.rm("/database", { recursive: true });

        await fs.rm("/database", { recursive: true, deleteVersionRoot: true });

        await expect(
          (await fs.versioned("/database")).readdir("/")
        ).rejects.toMatchObject({
          code: "ENOTVERSIONED",
        });
      });

      it("requires recursive for deleteVersionRoot", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/database", { versioned: true });

        await expect(
          fs.rm("/database", { deleteVersionRoot: true })
        ).rejects.toMatchObject({ code: "EINVAL" });
      });

      it("force never tears down the workspace root version", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.writeFile("/a.txt", "hi");

        await fs.rm("/", { recursive: true, force: true });

        const rootLtree = pathToLtree("/", "version-workspace");
        const rootRows = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM fs_version_roots
         WHERE workspace_id = $1 AND path = $2::ltree`,
          ["version-workspace", rootLtree]
        );
        expect(Number(rootRows.rows[0]!.count)).toBe(1);
        expect(await fs.exists("/a.txt")).toBe(false);
      });

      it("rm -rf on a regular directory does not touch any version root", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/database", { versioned: true });
        await fs.mkdir("/plain");
        await fs.writeFile("/plain/note.txt", "hello");

        await fs.rm("/plain", { recursive: true, force: true });

        const dbLtree = pathToLtree("/database", "version-workspace");
        const versionedStillThere = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM fs_version_roots
         WHERE workspace_id = $1 AND path = $2::ltree`,
          ["version-workspace", dbLtree]
        );
        expect(Number(versionedStillThere.rows[0]!.count)).toBe(1);
      });

      it("deleteVersionRoot rejects regular directories", async () => {
        const fs = new PgFileSystem({
          db: client,
          workspaceId: "version-workspace",
        });
        await fs.init();
        await fs.mkdir("/plain");

        await expect(
          fs.rm("/plain", { recursive: true, deleteVersionRoot: true })
        ).rejects.toMatchObject({ code: "ENOTVERSIONED" });
        expect(await fs.exists("/plain")).toBe(true);
      });
    });
  }
);

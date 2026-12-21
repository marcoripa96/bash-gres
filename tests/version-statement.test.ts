import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";

import { PgFileSystem } from "../lib/core/filesystem.js";
import {
  queryWithSettings,
  settingsLiteralSql,
  settingsStatements,
} from "../lib/core/tx-settings.js";
import type {
  SqlClient,
  SqlParam,
  TxPlan,
  TxSettings,
} from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";

const WS = "version-statement";

/** The statements sent with settings, as text, through `inner`. */
function recording(inner: SqlClient, texts: string[]): SqlClient {
  return {
    query: (text: string, params?: SqlParam[]) => inner.query(text, params),
    transaction: (fn) => inner.transaction(fn),
    queryWithSettings: (settings, text, params, plan) => {
      texts.push(text);
      return queryWithSettings(inner, settings, text, params, plan);
    },
  };
}

describe.each(TEST_ADAPTERS)("version statement [%s]", (_name, factory) => {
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
    await resetWorkspace(client, WS);
    const prep = new PgFileSystem({ db: client, workspaceId: WS });
    await prep.init();
    await prep.writeFiles([
      { path: "/d/a.txt", content: "a\n" },
      { path: "/d/b.txt", content: "b\n" },
    ]);
  });

  const ops: [string, (fs: PgFileSystem) => Promise<unknown>][] = [
    ["readFile", (fs) => fs.readFile("/d/a.txt")],
    ["readdir", (fs) => fs.readdir("/d")],
    ["getUsage", (fs) => fs.getUsage()],
    ["listHistory", (fs) => fs.listHistory({ limit: 5 })],
    ["writeFile", (fs) => fs.writeFile("/d/a.txt", "x")],
    ["mkdir", (fs) => fs.mkdir("/m", { recursive: true })],
  ];

  for (const [name, op] of ops) {
    it(`${name}: a new handle sends the statement a resolved one sends`, async () => {
      const cold: string[] = [];
      await op(
        new PgFileSystem({ db: recording(client, cold), workspaceId: WS })
      );
      const warm: string[] = [];
      const fs = new PgFileSystem({
        db: recording(client, warm),
        workspaceId: WS,
      });
      await fs.stat("/d");
      warm.length = 0;
      await op(fs);
      expect(cold).toEqual(warm);
    });
  }

  it("refuses an adapter that does not return settingsRow", async () => {
    const dropping: SqlClient = {
      query: (text, params) => client.query(text, params),
      transaction: (fn) => client.transaction(fn),
      queryWithSettings: async <T>(
        settings: TxSettings,
        text: string,
        params?: SqlParam[],
        plan?: TxPlan
      ) => {
        const { rows, rowCount } = await queryWithSettings<T>(
          client,
          settings,
          text,
          params,
          plan
        );
        return { rows, rowCount };
      },
    };
    const fs = new PgFileSystem({ db: dropping, workspaceId: WS });
    await expect(fs.readFile("/d/a.txt")).rejects.toThrow(/settingsRow/u);
  });
});

describe("version statement plan", () => {
  const settings: TxSettings = [["app.workspace_id", "w"]];
  const byId = (versionId: number): TxPlan => ({
    version: { kind: "id", root: "w_w", versionId, lock: false },
  });

  it("takes an integer id, and a label only as hex", () => {
    expect(settingsLiteralSql(settings, byId(12))).toContain("id = 12");
    for (const bad of [1.5, Number.NaN, 0, -1]) {
      expect(() => settingsLiteralSql(settings, byId(bad))).toThrow(
        /invalid version id/u
      );
      expect(() =>
        settingsLiteralSql(settings, {
          version: { kind: "lock", versionId: bad },
        })
      ).toThrow(/invalid version id/u);
    }
    // The label travels hex-encoded, never as text in the statement.
    expect(
      settingsLiteralSql(settings, {
        version: { kind: "label", root: "w_w", label: "x'--", lock: false },
      })
    ).not.toContain("x'--");
  });

  it("needs the workspace among the settings", () => {
    expect(() =>
      settingsStatements([["statement_timeout", "1000"]], {
        blobGuard: "shared",
      })
    ).toThrow(/app\.workspace_id/u);
  });
});

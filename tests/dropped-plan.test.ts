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
  PLAN_DROPPED_MESSAGE,
  queryWithSettings,
} from "../lib/core/tx-settings.js";
import type { SqlClient } from "../lib/core/types.js";
import { ensureSetup } from "./global-setup.js";
import { TEST_ADAPTERS, resetWorkspace } from "./helpers.js";

const WS = "dropped-plan";

/**
 * A wrapper that forwards `queryWithSettings` without its 4th argument
 * (the TxPlan) while `state.drop` is set: the version-row lock, quota lock
 * and blob guard the core asked for are never taken.
 */
function droppingPlan(inner: SqlClient, state: { drop: boolean }): SqlClient {
  return {
    query: (text, params) => inner.query(text, params),
    transaction: (fn) => inner.transaction(fn),
    queryWithSettings: (settings, text, params, plan) =>
      queryWithSettings(
        inner,
        settings,
        text,
        params,
        state.drop ? undefined : plan
      ),
  };
}

describe.each(TEST_ADAPTERS)("dropped TxPlan [%s]", (_name, factory) => {
  let client: SqlClient;
  let teardown: () => Promise<void>;

  beforeAll(async () => {
    await ensureSetup();
    ({ client, teardown } = factory());
  });

  afterAll(async () => {
    await teardown();
  });

  beforeEach(async () => {
    await resetWorkspace(client, WS);
    const prep = new PgFileSystem({ db: client, workspaceId: WS });
    await prep.init();
    await prep.writeFiles([{ path: "/d/a.txt", content: "a\n" }]);
  });

  /** What a handle with the plan intact sees afterwards. */
  async function unchanged(): Promise<void> {
    const check = new PgFileSystem({ db: client, workspaceId: WS });
    expect(await check.readFile("/d/a.txt")).toBe("a\n");
    expect(await check.exists("/d/new.txt")).toBe(false);
    expect(await check.exists("/e")).toBe(false);
  }

  it("a write on a warm handle throws and writes nothing", async () => {
    const state = { drop: false };
    const fs = new PgFileSystem({
      db: droppingPlan(client, state),
      workspaceId: WS,
    });
    // Warm: the version id is cached, so writes lock it by id.
    expect(await fs.readFile("/d/a.txt")).toBe("a\n");
    state.drop = true;
    await expect(fs.writeFile("/d/new.txt", "new\n")).rejects.toThrow(
      PLAN_DROPPED_MESSAGE
    );
    await expect(fs.writeFile("/d/a.txt", "changed\n")).rejects.toThrow(
      PLAN_DROPPED_MESSAGE
    );
    await expect(fs.mkdir("/e")).rejects.toThrow(PLAN_DROPPED_MESSAGE);
    await expect(fs.rm("/d/a.txt")).rejects.toThrow(PLAN_DROPPED_MESSAGE);
    // Its fast path takes the blob guard through the plan.
    await expect(
      fs.writeFileWithBase("/d/a.txt", "changed\n", {
        base: { content: "a\n" },
      })
    ).rejects.toThrow(PLAN_DROPPED_MESSAGE);
    await unchanged();
  });

  it("a write on a cold handle throws and writes nothing", async () => {
    const fs = new PgFileSystem({
      db: droppingPlan(client, { drop: true }),
      workspaceId: WS,
    });
    await expect(fs.writeFile("/d/new.txt", "new\n")).rejects.toThrow(
      PLAN_DROPPED_MESSAGE
    );
    // Warm, it locks the version row in its own statement: no plan.
    await expect(
      fs.writeFileWithBase("/d/a.txt", "changed\n", {
        base: { content: "a\n" },
      })
    ).rejects.toThrow(PLAN_DROPPED_MESSAGE);
    await unchanged();
  });

  it("a locked version op throws and writes nothing", async () => {
    const state = { drop: false };
    const fs = new PgFileSystem({
      db: droppingPlan(client, state),
      workspaceId: WS,
    });
    const fork = await fs.fork("child");
    await fork.writeFile("/d/new.txt", "new\n");
    await fs.writeFile("/d/b.txt", "b\n");
    state.drop = true;
    await expect(fork.detach()).rejects.toThrow(PLAN_DROPPED_MESSAGE);
    await expect(fs.merge("child")).rejects.toThrow(PLAN_DROPPED_MESSAGE);
    await unchanged();
  });
});

import { describe, it, expect } from "bun:test";

import { nodePgQueryWithSettings } from "../lib/adapters/node-postgres/index.js";
import type { NodePgPool } from "../lib/adapters/node-postgres/index.js";
import { VERSION_LOCK_SETTING } from "../lib/core/tx-settings.js";
import type { TxSettings } from "../lib/core/types.js";

/**
 * A pool whose COMMIT takes 30 ms to answer: records when the call under
 * test resolved relative to its COMMIT.
 */
function slowCommitPool(pipeline: boolean): {
  pool: NodePgPool;
  log: string[];
} {
  const log: string[] = [];
  const client = {
    pipeline,
    query: (text: string) => {
      if (text === "COMMIT") {
        return new Promise<{ rows: []; rowCount: null }>((resolve) => {
          setTimeout(() => {
            log.push("commit");
            resolve({ rows: [], rowCount: null });
          }, 30);
        });
      }
      return Promise.resolve({ rows: [{ ok: 1 }], rowCount: 1 });
    },
    release: () => {},
  };
  return {
    pool: {
      query: client.query,
      connect: () => Promise.resolve(client),
    },
    log,
  };
}

const READ: TxSettings = [["app.workspace_id", "w"]];
const WRITE: TxSettings = [
  ["app.workspace_id", "w"],
  [VERSION_LOCK_SETTING, "7"],
];

describe("node-postgres queryWithSettings and COMMIT", () => {
  for (const pipeline of [true, false]) {
    it(`a write resolves after its COMMIT (pipeline: ${pipeline})`, async () => {
      const { pool, log } = slowCommitPool(pipeline);
      await nodePgQueryWithSettings(pool, WRITE, "SELECT 1", []);
      log.push("resolved");
      expect(log).toEqual(["commit", "resolved"]);
    });

    it(`a read does not wait for its COMMIT (pipeline: ${pipeline})`, async () => {
      const { pool, log } = slowCommitPool(pipeline);
      await nodePgQueryWithSettings(pool, READ, "SELECT 1", []);
      log.push("resolved");
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      expect(log).toEqual(["resolved", "commit"]);
    });
  }
});

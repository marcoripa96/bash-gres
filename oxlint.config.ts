import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  extends: [core],
  globals: {
    Bun: "readonly",
  },
  rules: {
    "sort-keys": "off",
    // SQL statements run one after another on purpose (one connection,
    // lock order, a transaction's statements).
    "no-await-in-loop": "off",
    "no-plusplus": "off",
    // At driver and row boundaries where the value is known present.
    "typescript/no-non-null-assertion": "off",
  },
  ignorePatterns: [
    ...core.ignorePatterns,
    "dist/**",
    "dist-bench/**",
    "tests/fixtures/**",
    // Not part of the library (local working folders).
    "content/**",
    ".kanby/**",
  ],
});

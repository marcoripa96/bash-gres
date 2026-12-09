import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  extends: [core],
  globals: {
    Bun: "readonly",
  },
  rules: {
    "sort-keys": "off",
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

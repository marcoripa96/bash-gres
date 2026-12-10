import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  extends: [core],
  globals: {
    Bun: "readonly",
  },
  rules: {
    "sort-keys": "off",
    // As datatalk: function declarations (the preset wants `const` arrows).
    // Declarations are hoisted: turning ~530 of them into `const` would
    // put callers ahead of a TDZ binding. Arrows stay allowed.
    "func-style": ["error", "declaration", { allowArrowFunctions: true }],
    // Hoisted helpers sit below the op that calls them; variables and
    // classes are still checked.
    "no-use-before-define": [
      "error",
      { functions: false, classes: true, variables: true },
    ],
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

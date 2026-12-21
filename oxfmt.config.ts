import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    "dist/**",
    "dist-bench/**",
    "tests/fixtures/**",
    // Not part of the library (local working folders).
    "content/**",
    ".kanby/**",
    // Local agent settings and worktrees (each worktree is a full checkout).
    ".claude/**",
    // Markdown is hand-wrapped prose with tables and SQL; the formatter
    // would rewrap it and churn every doc for no reader benefit.
    "**/*.md",
  ],
});

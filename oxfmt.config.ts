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
    "**/*.md",
  ],
});

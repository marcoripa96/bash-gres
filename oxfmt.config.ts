import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    "dist/**",
    "dist-bench/**",
    "tests/fixtures/**",
    "**/*.md",
  ],
});

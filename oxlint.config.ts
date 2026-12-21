import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  extends: [core],
  globals: {
    Bun: "readonly",
  },
  rules: {
    // Object keys follow meaning (SQL params, option groups), not the
    // alphabet; sorting would scatter related fields.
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
    // Counters and `${n++}` parameter numbering read clearer as ++ than
    // as += 1, and nothing relies on automatic semicolon insertion.
    "no-plusplus": "off",
    // At driver and row boundaries where the value is known present.
    "typescript/no-non-null-assertion": "off",
    // `toSorted` / `toReversed` are ES2023: the README supports Node.js 18,
    // which lacks them, and tsconfig targets ES2022. Raising the floor is a
    // separate decision.
    "unicorn/no-array-sort": "off",
    "unicorn/no-array-reverse": "off",
    // Nearly every hit implements an async contract (IFileSystem methods,
    // ops, SqlClient fakes, `embed` callbacks) and returns a promise without
    // awaiting. Dropping `async` turns a synchronous throw into an exception
    // at the call instead of a rejection.
    "require-await": "off",
    // Objects only. `const [row] = r.rows` reads the rows through the array
    // iterator where `r.rows[0]` is a plain index (rows come from drivers and
    // users' SqlClients), and `const [, , , max] = m` hides which group it is.
    "prefer-destructuring": [
      "error",
      {
        VariableDeclarator: { array: false, object: true },
        AssignmentExpression: { array: false, object: true },
      },
    ],
    // Small helpers (several build SQL fragments) sit next to their only
    // caller; at module level they would sit away from the code they serve,
    // and moving a SQL builder means re-indenting its statement text.
    "unicorn/consistent-function-scoping": "off",
    // The constructor is the way to a deferred (the Coalescer's waiters,
    // test gates) and to a timer as a promise without a Node import.
    "promise/avoid-new": "off",
    // Flags every rejection handler named `error`. The ones here are
    // deliberate: trace and the Coalescer settle on the same promise
    // without an extra tick, run-io rethrows with a hint, scripts end with
    // `main().catch(...)`.
    "promise/prefer-await-to-callbacks": "off",
    // `join`, `dirname` and `relative` as named imports from node:path, as
    // node:fs and node:fs/promises are imported.
    "unicorn/import-style": [
      "error",
      { styles: { "node:path": { named: true } } },
    ],
    // A ternary only for one-line branches; multi-line branches (awaited
    // calls, long templates) read better as if/else.
    "unicorn/prefer-ternary": ["error", "only-single-line"],
    // The flags these loops test (`stop`, `cancelled`, `collecting`) are
    // flipped by another async task, which the rule cannot see.
    "no-unmodified-loop-condition": "off",
    // The long functions are the grep option parser and runner, the POSIX
    // regex translator, Myers' bisection, the markdown chunker, the fused
    // write builders: one pass each, kept whole so the order of their cases
    // stays visible. Splitting them is a rewrite, not a lint fix.
    complexity: "off",
    // IFileSystem methods (resolvePath, getAllPaths) and a hook subclasses
    // override (settingsVersionLookup) stay instance methods.
    "class-methods-use-this": [
      "error",
      {
        ignoreOverrideMethods: true,
        exceptMethods: ["getAllPaths", "resolvePath", "settingsVersionLookup"],
      },
    ],
  },
  overrides: [
    {
      // Regexes whose result the `u` flag would change: glob and exclude
      // patterns compiled to `[^/]` and `.` (one code unit today, one code
      // point with `u`, so `?` would match an astral character), and the
      // read-only SQL check, where `iu` folds U+017F and U+212A into s and k.
      // Literals elsewhere got `u` where the result is the same.
      files: [
        "lib/core/exclude.ts",
        "lib/core/filesystem/internals/glob.ts",
        "lib/core/readonly.ts",
      ],
      rules: { "require-unicode-regexp": "off" },
    },
    {
      // Structural interfaces that driver objects (pg Pool, postgres.js
      // Sql, Drizzle db) and users' SqlClient implementations must match.
      // Method signatures are bivariant in their parameters; property
      // signatures would check them contravariantly and could reject a
      // driver or client that typechecks today.
      files: [
        "lib/adapters/drizzle/**",
        "lib/adapters/node-postgres/**",
        "lib/adapters/postgres/**",
        "lib/core/types.ts",
      ],
      rules: { "typescript/method-signature-style": "off" },
    },
    {
      files: ["tests/**", "**/*.test.ts"],
      rules: {
        // `expect((await fs.stat(p)).mode).toBe(...)` is one assertion on
        // one result; a temporary per assertion doubles the lines, and
        // hoisting an await out of `expect(await a()).toBe((await b()).x)`
        // would reorder the calls.
        "unicorn/no-await-expression-member": "off",
        // Cases generated in a loop read the suite's fixtures (`client`,
        // `fs`) that beforeAll assigns; that late binding is the point.
        "no-loop-func": "off",
      },
    },
    {
      // As the preset does for test files: in test helpers, benches and dev
      // scripts, `onnotice: () => {}` silences the driver and
      // `.catch(() => {})` ignores an expected failure.
      files: ["tests/**", "bench/**", "scripts/**"],
      rules: {
        "no-empty-function": "off",
        // A bench's timing loop closes over its live statement counter.
        "no-loop-func": "off",
        // File modes are masked with `& 0o777`, test bytes with `& 0xff`,
        // and a bench hashes words with `>>> 0`.
        "no-bitwise": "off",
        // The read-api-sweep bench's fake embedding hashes UTF-16 code units;
        // `codePointAt` would change its vectors for astral characters.
        "unicorn/prefer-code-point": "off",
        // A setup step returns the version label to open, or nothing:
        // `Promise<string | void>` accepts `async () => {}`.
        "typescript/no-invalid-void-type": "off",
      },
    },
    {
      // `settleOne` passes both handlers to one `then`: a `catch` after it
      // would also catch a throw from the resolve loop, and nothing awaits
      // the result (waiters are settled from the handlers).
      files: ["lib/core/filesystem/internals/coalescer.ts"],
      rules: {
        "promise/always-return": "off",
        "promise/catch-or-return": "off",
        "promise/prefer-catch": "off",
      },
    },
    {
      // The error classes sit with the types they carry; the package root
      // re-exports them from here.
      files: ["lib/core/types.ts"],
      rules: { "max-classes-per-file": "off" },
    },
    {
      // `PgFileSystem` is a class merged with an interface: the interface
      // types the ops `installFilesystemOps` puts on the prototype. The ops
      // context's getters need the handle as `self`, since a getter's own
      // `this` is the context object.
      files: ["lib/core/filesystem.ts"],
      rules: {
        "no-redeclare": "off",
        "typescript/no-empty-interface": "off",
        "typescript/no-empty-object-type": "off",
        "typescript/no-this-alias": "off",
        "typescript/no-unsafe-declaration-merging": "off",
        "unicorn/no-this-assignment": "off",
      },
    },
  ],
  ignorePatterns: [
    ...core.ignorePatterns,
    "dist/**",
    "dist-bench/**",
    "tests/fixtures/**",
    // Not part of the library (local working folders).
    "content/**",
    ".kanby/**",
    // Local agent settings and worktrees (each worktree is a full checkout).
    ".claude/**",
  ],
});

/**
 * Read commands that fetch their files in one query: `cat a b c`, `wc -l
 * *.ts` and `xargs cat` read their files one at a time, one round trip
 * each. These commands first hand their arguments to
 * `PgFileSystem.prefetchFiles` (one statement per filesystem), then run
 * just-bash's built-in, whose reads the read cache answers.
 *
 *     new Bash({ fs, customCommands: createReadCommands({ fs }) })
 *
 * Output, options and errors are the built-in's: the command only fetches
 * ahead. Any argument not starting with `-` (all after `--`) counts as a
 * path; one that is not (`head -n 5`'s `5`) costs nothing past a row
 * that is not there. Needs `statCacheMs` on the `PgFileSystem`: without
 * it the prefetch is skipped and the built-in reads as before.
 */
import type { Command, CommandContext, IFileSystem } from "just-bash";

import type { PgFileSystem } from "../../core/filesystem.js";
import { runBuiltin } from "./builtin.js";
import { routePath } from "./route-path.js";

/** The built-ins `createReadCommands` wraps unless told otherwise. */
export const READ_COMMAND_NAMES = [
  "cat",
  "head",
  "tail",
  "wc",
  "sort",
  "diff",
  "cut",
  "nl",
  "md5sum",
  "sha256sum",
] as const;

export interface CreateReadCommandsOptions {
  /**
   * The session's filesystem: the `fs` passed to `new Bash({ fs })`, a
   * `PgFileSystem` or a `MountableFs` over them (see `createGrepCommand`).
   * Default: `ctx.fs`.
   */
  fs?: IFileSystem;
  /** Built-ins to wrap. Default: `READ_COMMAND_NAMES`. */
  names?: readonly string[];
}

/** The arguments that may be paths: not options, and everything after `--`. */
function pathArgs(args: string[]): string[] {
  const out: string[] = [];
  let options = true;
  for (const arg of args) {
    if (options && arg === "--") {
      options = false;
    } else if (!options || (!arg.startsWith("-") && arg !== "")) {
      out.push(arg);
    }
  }
  return out;
}

/**
 * Prefetch `args`' paths: one call per `PgFileSystem` that serves some.
 * Returns what frees them.
 */
async function prefetch(
  sessionFs: IFileSystem,
  args: string[],
  ctx: CommandContext
): Promise<() => void> {
  const byFs = new Map<PgFileSystem, string[]>();
  for (const arg of pathArgs(args)) {
    const route = routePath(sessionFs, ctx.fs.resolvePath(ctx.cwd, arg));
    if (route) {
      const paths = byFs.get(route.pg) ?? [];
      paths.push(route.inner);
      byFs.set(route.pg, paths);
    }
  }
  const releases = await Promise.all(
    [...byFs]
      // One path reads in one round trip either way.
      .filter(([, paths]) => paths.length > 1)
      .map(([pg, paths]) => pg.prefetchFiles(paths))
  );
  return () => {
    for (const release of releases) {
      release();
    }
  };
}

/**
 * Build the read commands. Register them on a session whose fs is a
 * `PgFileSystem` with `statCacheMs`, or a just-bash `MountableFs` with
 * such mounts, and give them that same filesystem.
 */
export function createReadCommands(
  options: CreateReadCommandsOptions = {}
): Command[] {
  return (options.names ?? READ_COMMAND_NAMES).map((name) => ({
    name,
    async execute(args, ctx) {
      const release = await prefetch(options.fs ?? ctx.fs, args, ctx);
      try {
        // just-bash hands a command the built-in it replaces: no nested
        // shell, no copy of the output. Absent when `execute` is called
        // from a command under a name that is no built-in's.
        return await (ctx.origCommand
          ? ctx.origCommand(args)
          : runBuiltin(name, args, ctx));
      } finally {
        release();
      }
    },
  }));
}

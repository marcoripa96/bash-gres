/**
 * `grep` for just-bash sessions over a `PgFileSystem`: a grep that reads
 * files runs as one `PgFileSystem.grep()` / `grepCount()` / `grepFiles()`
 * statement per filesystem, whatever the number of files, instead of
 * just-bash's built-in grep reading every file.
 *
 *     new Bash({ fs, customCommands: [createGrepCommand()] })
 *
 * The command replaces the session's built-in `grep` and hands it, as is,
 * every call it does not serve:
 *
 * - grep on stdin (no file argument without `-r`, or `-`);
 * - an option outside the supported set (`-z`, `-Z`, `-P`, `-f`, `-T`,
 *   `--color=always`, binary-file options other than `-I`, ...);
 * - a file argument not on a `PgFileSystem`: the session's fs is a
 *   just-bash `MountableFs` and the path is on another mount, or its
 *   subtree holds one (`grep -r x /` with a `PgFileSystem` at `/pg` and
 *   an in-memory fs at `/`).
 *
 * Served: `-r -R -E -F -G -e -i -y -w -x -v -c -l -L -o -q -s -n -b -h -H
 * -m -A -B -C -NUM -I`, their long forms, `--include` / `--exclude` (base
 * name globs), `--exclude-dir`, `--group-separator`,
 * `--no-group-separator`, combined short options (`-rni`, `-m5`, `-C2`).
 * Output follows GNU grep (checked against it in the tests).
 *
 * Differences from GNU grep: a recursive grep lists files in path order
 * (GNU uses directory order); binary files are skipped (GNU prints
 * "Binary file x matches"); symlinks below a directory argument are not
 * followed, with `-R` either. Output stops at `GREP_COMMAND_MAX_LINES`
 * lines with a note on stderr.
 */
import type {
  Command,
  CommandContext,
  ExecResult,
  IFileSystem,
} from "just-bash";

import { PgFileSystem } from "../../core/filesystem.js";
import { GrepPatternError } from "../../core/grep-pattern.js";
import type { GrepMatch, GrepOptions } from "../../core/types.js";

/** Lines printed at most; past it the output is cut, with a note on stderr. */
export const GREP_COMMAND_MAX_LINES = 100_000;

export interface CreateGrepCommandOptions {
  /**
   * Run calls the command does not serve. Default: just-bash's built-in
   * grep (`runBuiltinGrep`). Hosts that build the session with their own
   * commands or limits can pass their own.
   */
  fallback?: (args: string[], ctx: CommandContext) => Promise<ExecResult>;
  /**
   * The session's filesystem: the `fs` passed to `new Bash({ fs })`, a
   * `PgFileSystem` or a `MountableFs` over them. Needed whenever just-bash's
   * defense in depth is on (its default, and the case on Bun): commands
   * then see the filesystem through a wrapper that hides what it is, and
   * the command cannot route to Postgres. Default: `ctx.fs`.
   */
  fs?: IFileSystem;
}

interface ParsedGrep {
  patterns: string[];
  operands: string[];
  recursive: boolean;
  syntax: "basic" | "extended" | "fixed";
  ignoreCase: boolean;
  wordMatch: boolean;
  lineMatch: boolean;
  invert: boolean;
  count: boolean;
  /** "with" for -l, "without" for -L. */
  listFiles: "with" | "without" | null;
  onlyMatching: boolean;
  quiet: boolean;
  noMessages: boolean;
  lineNumbers: boolean;
  byteOffsets: boolean;
  /** true / false when -H / -h was given, else null (GNU's default). */
  withFilename: boolean | null;
  maxCount: number | null;
  before: number | null;
  after: number | null;
  /** `-NUM` / `-C`: both sides, unless -A / -B say otherwise. */
  context: number | null;
  groupSeparator: string | null;
  /** `--include` / `--exclude` in order: the last that matches decides. */
  fileRules: { include: boolean; re: RegExp }[];
  excludeDir: RegExp[];
}

/** An accepted option that changes nothing here (no color, no buffering). */
function noEffect(): void {
  // Nothing to set.
}

/** Short options that take no argument, and what they set. */
const SHORT_FLAGS: Record<string, (p: ParsedGrep) => void> = {
  r: (p) => (p.recursive = true),
  R: (p) => (p.recursive = true),
  n: (p) => (p.lineNumbers = true),
  b: (p) => (p.byteOffsets = true),
  i: (p) => (p.ignoreCase = true),
  y: (p) => (p.ignoreCase = true),
  w: (p) => (p.wordMatch = true),
  x: (p) => (p.lineMatch = true),
  v: (p) => (p.invert = true),
  c: (p) => (p.count = true),
  l: (p) => (p.listFiles = "with"),
  L: (p) => (p.listFiles = "without"),
  o: (p) => (p.onlyMatching = true),
  F: (p) => (p.syntax = "fixed"),
  E: (p) => (p.syntax = "extended"),
  G: (p) => (p.syntax = "basic"),
  q: (p) => (p.quiet = true),
  s: (p) => (p.noMessages = true),
  h: (p) => (p.withFilename = false),
  H: (p) => (p.withFilename = true),
  // Binary files are skipped anyway.
  I: noEffect,
};

const LONG_FLAGS: Record<string, (p: ParsedGrep) => void> = {
  recursive: SHORT_FLAGS["r"]!,
  "dereference-recursive": SHORT_FLAGS["R"]!,
  "line-number": SHORT_FLAGS["n"]!,
  "byte-offset": SHORT_FLAGS["b"]!,
  "ignore-case": SHORT_FLAGS["i"]!,
  "word-regexp": SHORT_FLAGS["w"]!,
  "line-regexp": SHORT_FLAGS["x"]!,
  "invert-match": SHORT_FLAGS["v"]!,
  count: SHORT_FLAGS["c"]!,
  "files-with-matches": SHORT_FLAGS["l"]!,
  "files-without-match": SHORT_FLAGS["L"]!,
  "only-matching": SHORT_FLAGS["o"]!,
  "fixed-strings": SHORT_FLAGS["F"]!,
  "extended-regexp": SHORT_FLAGS["E"]!,
  "basic-regexp": SHORT_FLAGS["G"]!,
  quiet: SHORT_FLAGS["q"]!,
  silent: SHORT_FLAGS["q"]!,
  "no-messages": SHORT_FLAGS["s"]!,
  "no-filename": SHORT_FLAGS["h"]!,
  "with-filename": SHORT_FLAGS["H"]!,
  "no-group-separator": (p) => (p.groupSeparator = null),
  color: noEffect,
  colour: noEffect,
  "color=never": noEffect,
  "colour=never": noEffect,
  "color=auto": noEffect,
  "colour=auto": noEffect,
  "binary-files=without-match": noEffect,
  "line-buffered": noEffect,
};

/** Options that take a value: short letter, long name, how it applies. */
const VALUE_OPTIONS: Record<string, (p: ParsedGrep, v: string) => boolean> = {
  e: (p, v) => {
    p.patterns.push(v);
    return true;
  },
  regexp: (p, v) => {
    p.patterns.push(v);
    return true;
  },
  m: (p, v) => setCount(v, (n) => (p.maxCount = n)),
  "max-count": (p, v) => setCount(v, (n) => (p.maxCount = n)),
  A: (p, v) => setCount(v, (n) => (p.after = n)),
  "after-context": (p, v) => setCount(v, (n) => (p.after = n)),
  B: (p, v) => setCount(v, (n) => (p.before = n)),
  "before-context": (p, v) => setCount(v, (n) => (p.before = n)),
  C: (p, v) => setCount(v, (n) => (p.context = n)),
  context: (p, v) => setCount(v, (n) => (p.context = n)),
  "group-separator": (p, v) => {
    p.groupSeparator = v;
    return true;
  },
  include: (p, v) => {
    p.fileRules.push({ include: true, re: fnmatchRegex(v) });
    return true;
  },
  exclude: (p, v) => {
    p.fileRules.push({ include: false, re: fnmatchRegex(v) });
    return true;
  },
  // GNU strips trailing slashes from --exclude-dir.
  "exclude-dir": (p, v) => {
    p.excludeDir.push(fnmatchRegex(v.replace(/(?<last>.)\/+$/u, "$1")));
    return true;
  },
};

/**
 * GNU grep's long options, served or not: a prefix names an option when
 * it names one of these alone (`--group=XYZ`, `--no-gr`).
 */
const GNU_LONG_OPTIONS = [
  "after-context",
  "basic-regexp",
  "before-context",
  "binary-files",
  "byte-offset",
  "binary",
  "color",
  "colour",
  "context",
  "count",
  "dereference-recursive",
  "devices",
  "directories",
  "exclude",
  "exclude-dir",
  "exclude-from",
  "extended-regexp",
  "file",
  "files-with-matches",
  "files-without-match",
  "fixed-strings",
  "group-separator",
  "help",
  "ignore-case",
  "include",
  "initial-tab",
  "invert-match",
  "label",
  "line-buffered",
  "line-number",
  "line-regexp",
  "max-count",
  "no-filename",
  "no-group-separator",
  "no-ignore-case",
  "no-messages",
  "null",
  "null-data",
  "only-matching",
  "perl-regexp",
  "quiet",
  "recursive",
  "regexp",
  "silent",
  "text",
  "version",
  "with-filename",
  "word-regexp",
];

/** The long option a name or unambiguous prefix stands for; null if none. */
function longName(given: string): string | null {
  if (GNU_LONG_OPTIONS.includes(given)) {
    return given;
  }
  const matches = GNU_LONG_OPTIONS.filter((o) => o.startsWith(given));
  return matches.length === 1 ? matches[0]! : null;
}

function setCount(raw: string, set: (n: number) => void): boolean {
  if (!/^\d+$/u.test(raw)) {
    return false;
  }
  set(Number(raw));
  return true;
}

/**
 * Parse the arguments the command serves; null when it hands the call
 * to the fallback (an option it does not serve, or stdin).
 */
export function parseGrepArgs(args: string[]): ParsedGrep | null {
  const p: ParsedGrep = {
    patterns: [],
    operands: [],
    recursive: false,
    syntax: "basic",
    ignoreCase: false,
    wordMatch: false,
    lineMatch: false,
    invert: false,
    count: false,
    listFiles: null,
    onlyMatching: false,
    quiet: false,
    noMessages: false,
    lineNumbers: false,
    byteOffsets: false,
    withFilename: null,
    maxCount: null,
    before: null,
    after: null,
    context: null,
    groupSeparator: "--",
    fileRules: [],
    excludeDir: [],
  };
  let patternGiven = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = longName(eq === -1 ? arg.slice(2) : arg.slice(2, eq));
      if (name === null) {
        return null;
      }
      const valued = VALUE_OPTIONS[name];
      if (valued && name.length > 1) {
        const v = eq === -1 ? args[++i] : arg.slice(eq + 1);
        if (v === undefined || !valued(p, v)) {
          return null;
        }
        if (name === "regexp") {
          patternGiven = true;
        }
        continue;
      }
      const flag = LONG_FLAGS[eq === -1 ? name : `${name}${arg.slice(eq)}`];
      if (!flag) {
        return null;
      }
      flag(p);
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      // Digits in one argument form one -NUM; a later -NUM replaces it.
      let digits = "";
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j]!;
        if (/\d/u.test(c)) {
          digits += c;
          continue;
        }
        const valued = VALUE_OPTIONS[c];
        if (valued) {
          const rest = arg.slice(j + 1);
          const v = rest === "" ? args[++i] : rest;
          if (v === undefined || !valued(p, v)) {
            return null;
          }
          if (c === "e") {
            patternGiven = true;
          }
          break;
        }
        const flag = SHORT_FLAGS[c];
        if (!flag) {
          return null;
        }
        flag(p);
      }
      if (digits !== "") {
        p.context = Number(digits);
      }
      continue;
    }
    positional.push(arg);
  }

  if (!patternGiven) {
    const first = positional.shift();
    if (first === undefined) {
      return null;
    }
    p.patterns.push(first);
  }
  // A pattern holds one pattern per line, as in GNU grep.
  p.patterns = p.patterns.flatMap((pat) => pat.split("\n"));
  // Stdin: no file argument without -r, or `-`.
  if (positional.includes("-")) {
    return null;
  }
  if (positional.length === 0 && !p.recursive) {
    return null;
  }
  p.operands = positional;
  return p;
}

/** A path argument resolved to the `PgFileSystem` that holds it. */
interface Route {
  operand: string;
  /** How output paths start: the argument as written; "" for none. */
  display: string;
  pg: PgFileSystem;
  /** Path inside `pg`. */
  inner: string;
}

interface MountListing {
  getMounts: () => readonly { mountPoint: string; filesystem: IFileSystem }[];
}

function hasMounts(fs: IFileSystem): fs is IFileSystem & MountListing {
  return typeof (fs as Partial<MountListing>).getMounts === "function";
}

function isInside(path: string, dir: string): boolean {
  return dir === "/" || path === dir || path.startsWith(`${dir}/`);
}

/**
 * The `PgFileSystem` serving `abs`, and the path inside it; null when the
 * path, or any part of its subtree, is on another filesystem.
 */
function routePath(
  sessionFs: IFileSystem,
  abs: string
): { pg: PgFileSystem; inner: string } | null {
  if (sessionFs instanceof PgFileSystem) {
    return { pg: sessionFs, inner: abs };
  }
  if (!hasMounts(sessionFs)) {
    return null;
  }
  const mounts = sessionFs.getMounts();
  let best: { mountPoint: string; filesystem: IFileSystem } | null = null;
  for (const m of mounts) {
    if (
      isInside(abs, m.mountPoint) &&
      (!best || m.mountPoint.length > best.mountPoint.length)
    ) {
      best = m;
    }
  }
  if (!best || !(best.filesystem instanceof PgFileSystem)) {
    return null;
  }
  // A deeper mount inside the subtree serves part of it.
  const nested = mounts.some(
    (m) => m !== best && isInside(m.mountPoint, abs) && m.mountPoint !== abs
  );
  if (nested) {
    return null;
  }
  const rest = abs.slice(best.mountPoint === "/" ? 0 : best.mountPoint.length);
  return { pg: best.filesystem, inner: rest === "" ? "/" : rest };
}

/**
 * just-bash's built-in grep, run through a nested `Bash` on the session's
 * fs: the command's default fallback, exported for hosts that wrap it.
 */
export async function runBuiltinGrep(
  args: string[],
  ctx: CommandContext
): Promise<ExecResult> {
  // A value import here only: the rest of the adapter needs just-bash's
  // types alone. Given a cwd, Bash creates no default layout on the fs.
  const { Bash } = await import("just-bash");
  const nested = new Bash({
    fs: ctx.fs,
    cwd: ctx.cwd,
    env: Object.fromEntries(ctx.env),
  });
  // just-bash 3 carries stdin as a ByteString, a latin1 byte view: String()
  // reveals it unchanged (and is the string itself on 2.x, which ignores
  // stdinKind), and "bytes" keeps exec from encoding it again.
  const r = await nested.exec("grep", {
    args,
    stdin: String(ctx.stdin),
    stdinKind: "bytes",
    cwd: ctx.cwd,
  });
  return {
    stdout: r.stdout,
    stderr: r.stderr,
    exitCode: r.exitCode,
    ...(r.stdoutKind === undefined ? {} : { stdoutKind: r.stdoutKind }),
  };
}

function joinDisplay(display: string, rel: string): string {
  if (display === "") {
    return rel;
  }
  if (rel === "") {
    return display;
  }
  // As gnulib's fts: trailing slashes cut to one past two characters
  // (`d//` gives `d/a`, `//` stays).
  let dir = display;
  while (dir.length > 2 && dir.endsWith("//")) {
    dir = dir.slice(0, -1);
  }
  return dir.endsWith("/") ? dir + rel : `${dir}/${rel}`;
}

/** An argument after `stat`: what to search, or why not. */
interface Target extends Route {
  /** The resolved path inside `pg` (a symlink argument followed). */
  scope: string;
  isDir: boolean;
}

/**
 * Build the `grep` command. Register it on a session whose fs is a
 * `PgFileSystem`, or a just-bash `MountableFs` with `PgFileSystem` mounts,
 * and give it that same filesystem:
 * `new Bash({ fs, customCommands: [createGrepCommand({ fs })] })`.
 */
export function createGrepCommand(
  options: CreateGrepCommandOptions = {}
): Command {
  const fallback = options.fallback ?? runBuiltinGrep;
  const sessionFs = options.fs;
  return {
    name: "grep",
    async execute(args: string[], ctx: CommandContext): Promise<ExecResult> {
      const parsed = parseGrepArgs(args);
      if (!parsed) {
        return fallback(args, ctx);
      }

      const operands = parsed.operands.length > 0 ? parsed.operands : ["."];
      const routes: Route[] = [];
      for (const operand of operands) {
        const route = routePath(
          sessionFs ?? ctx.fs,
          ctx.fs.resolvePath(ctx.cwd, operand)
        );
        if (!route) {
          return fallback(args, ctx);
        }
        routes.push({
          operand,
          // With no path argument GNU prints paths relative to `.`, bare.
          display: parsed.operands.length === 0 ? "" : operand,
          ...route,
        });
      }

      try {
        return await runServed(parsed, routes);
      } catch (error) {
        if (error instanceof GrepPatternError) {
          return {
            stdout: "",
            stderr: `grep: ${error.message}\n`,
            exitCode: 2,
          };
        }
        throw error;
      }
    },
  };
}

/** Stat every argument (concurrently: `stat` calls share one query). */
async function resolveTargets(
  parsed: ParsedGrep,
  routes: Route[]
): Promise<(Target | { error: string })[]> {
  return Promise.all(
    routes.map(async (route): Promise<Target | { error: string }> => {
      try {
        const st = await route.pg.lstat(route.inner);
        let scope = route.inner;
        let isDir = st.isDirectory;
        if (st.isSymbolicLink) {
          // Follows a symlink given as an argument, as grep does.
          scope = await route.pg.realpath(route.inner);
          const target = await route.pg.stat(scope);
          isDir = target.isDirectory;
        }
        if (isDir && !parsed.recursive) {
          return { error: `grep: ${route.operand}: Is a directory` };
        }
        return { ...route, scope, isDir };
      } catch {
        return { error: `grep: ${route.operand}: No such file or directory` };
      }
    })
  );
}

async function runServed(
  parsed: ParsedGrep,
  routes: Route[]
): Promise<ExecResult> {
  const targets = await resolveTargets(parsed, routes);
  let stderr = "";
  let error = false;
  // --include / --exclude / --exclude-dir apply to file and directory
  // arguments too (matched on any "/"-suffix), but not to the implicit ".".
  const valid = targets.filter(
    (t): t is Target =>
      !("error" in t) &&
      (parsed.operands.length === 0 ||
        !skippedOperand(parsed, t.operand, t.isDir))
  );

  const validSet = new Set<Target>(valid);
  const showName =
    parsed.withFilename ??
    (operandsCount(parsed) > 1 || valid.some((t) => t.isDir));
  const contextOn =
    parsed.before !== null || parsed.after !== null || parsed.context !== null;
  const before = parsed.before ?? parsed.context ?? 0;
  const after = parsed.after ?? parsed.context ?? 0;

  const base: GrepOptions = {
    syntax: parsed.syntax,
    ignoreCase: parsed.ignoreCase,
    wordMatch: parsed.wordMatch,
    lineMatch: parsed.lineMatch,
    invert: parsed.invert,
  };
  if (parsed.maxCount !== null) {
    base.maxPerFile = parsed.maxCount;
  }

  // One statement per filesystem, over all of its arguments.
  const byFs = new Map<PgFileSystem, Target[]>();
  for (const t of valid) {
    const list = byFs.get(t.pg) ?? [];
    list.push(t);
    byFs.set(t.pg, list);
  }
  const results = new Map<PgFileSystem, Result>();
  await Promise.all(
    [...byFs].map(async ([pg, list]) => {
      const opts = { ...base, path: [...new Set(list.map((t) => t.scope))] };
      if (parsed.listFiles === "without" && !parsed.quiet) {
        // -L lists the files without a selected line, but its status says
        // whether any line was selected (GNU 3.5+): counts capped at one
        // give both, at the cost of -l.
        const counts = await pg.grepCount(parsed.patterns, {
          ...opts,
          maxPerFile: Math.min(opts.maxPerFile ?? 1, 1),
        });
        results.set(pg, { kind: "without", counts });
      } else if (parsed.quiet || parsed.listFiles) {
        results.set(pg, {
          kind: "files",
          files: await pg.grepFiles(parsed.patterns, opts),
        });
      } else if (parsed.count) {
        results.set(pg, {
          kind: "count",
          counts: await pg.grepCount(parsed.patterns, opts),
        });
      } else {
        results.set(pg, {
          kind: "lines",
          lines: await pg.grep(parsed.patterns, {
            ...opts,
            before,
            after,
            onlyMatching: parsed.onlyMatching,
            byteOffsets: parsed.byteOffsets,
            limit: GREP_COMMAND_MAX_LINES + 1,
          }),
        });
      }
    })
  );

  const out: string[] = [];
  let selected = false;
  let truncated = false;
  // Context: a separator between groups of lines that are not adjacent.
  let lastFile: string | null = null;
  let lastLine = -1;
  let printedAny = false;
  // A group starts at a line that may print nothing (-o): its separator
  // waits for the next printed line.
  let pendingSeparator = false;

  // Arguments in order, as GNU reads them: -q stops at the first selected
  // line, so an error for a later argument is never reported.
  for (const t of targets) {
    if ("error" in t) {
      error = true;
      if (!parsed.noMessages) {
        stderr += `${t.error}\n`;
      }
      continue;
    }
    if (!validSet.has(t)) {
      continue;
    }
    const result = results.get(t.pg)!;
    const name = (path: string): string => {
      const rel = t.isDir
        ? path.slice(t.scope === "/" ? 1 : t.scope.length + 1)
        : "";
      return t.isDir ? joinDisplay(t.display, rel) : t.display;
    };
    const keep = (path: string): boolean => {
      if (path !== t.scope && !(t.isDir && isInside(path, t.scope))) {
        return false;
      }
      const rel = t.isDir
        ? path.slice(t.scope === "/" ? 1 : t.scope.length + 1)
        : path;
      return passesFilters(parsed, rel);
    };

    if (result.kind === "without") {
      for (const { path, count } of result.counts) {
        if (!keep(path)) {
          continue;
        }
        if (count > 0) {
          selected = true;
        } else {
          out.push(name(path));
        }
      }
    } else if (result.kind === "files") {
      for (const path of result.files) {
        if (!keep(path)) {
          continue;
        }
        selected = true;
        if (parsed.quiet) {
          break;
        }
        out.push(name(path));
      }
    } else if (result.kind === "count") {
      for (const { path, count } of result.counts) {
        if (!keep(path)) {
          continue;
        }
        if (count > 0) {
          selected = true;
        }
        out.push(showName ? `${name(path)}:${count}` : String(count));
      }
    } else {
      for (const m of result.lines) {
        if (!keep(m.path)) {
          continue;
        }
        if (out.length >= GREP_COMMAND_MAX_LINES) {
          truncated = true;
          break;
        }
        if (!m.context) {
          selected = true;
        }
        const fileKey = `${t.operand}\0${m.path}`;
        if (fileKey !== lastFile || m.line !== lastLine + 1) {
          pendingSeparator = true;
        }
        lastFile = fileKey;
        lastLine = m.line;
        const lines = render(parsed, m, showName ? name(m.path) : null);
        if (lines.length === 0) {
          continue;
        }
        if (
          contextOn &&
          pendingSeparator &&
          printedAny &&
          parsed.groupSeparator !== null
        ) {
          out.push(parsed.groupSeparator);
        }
        pendingSeparator = false;
        out.push(...lines);
        printedAny = true;
      }
    }
    if ((parsed.quiet && selected) || truncated) {
      break;
    }
  }

  if (truncated) {
    stderr += `grep: output cut at ${GREP_COMMAND_MAX_LINES} lines\n`;
  }
  const stdout = parsed.quiet || out.length === 0 ? "" : `${out.join("\n")}\n`;
  // GNU: an error makes the status 2, unless -q selected a line.
  let exitCode = selected ? 0 : 1;
  if (error && !(parsed.quiet && selected)) {
    exitCode = 2;
  }
  return { stdout, stderr, exitCode };
}

type Result =
  | { kind: "files"; files: string[] }
  | { kind: "count"; counts: { path: string; count: number }[] }
  | { kind: "without"; counts: { path: string; count: number }[] }
  | { kind: "lines"; lines: GrepMatch[] };

function operandsCount(parsed: ParsedGrep): number {
  return parsed.operands.length;
}

/** The printed lines for one output line: itself, or its matching parts (-o). */
function render(
  parsed: ParsedGrep,
  m: GrepMatch,
  name: string | null
): string[] {
  const sep = m.context ? "-" : ":";
  const prefix = (offset: number | undefined) =>
    (name === null ? "" : name + sep) +
    (parsed.lineNumbers ? `${m.line}${sep}` : "") +
    (parsed.byteOffsets ? `${offset ?? 0}${sep}` : "");
  if (parsed.onlyMatching) {
    // GNU prints the parts of the lines that match: the selected ones, or
    // with -v the context lines.
    if (m.context !== parsed.invert) {
      return [];
    }
    return (m.parts ?? []).map((p) => prefix(p.byteOffset) + p.text);
  }
  return [prefix(m.byteOffset) + m.text];
}

/**
 * A file found under a directory argument, by its path relative to it:
 * `--include` / `--exclude` on its base name, `--exclude-dir` on each
 * directory between, whole names (GNU matches what it reads in each
 * directory).
 */
function passesFilters(p: ParsedGrep, rel: string): boolean {
  const parts = rel.split("/").filter(Boolean);
  const base = parts.at(-1) ?? rel;
  if (excludedFile(p, base, true)) {
    return false;
  }
  for (const dir of parts.slice(0, -1)) {
    if (p.excludeDir.some((r) => r.test(dir))) {
      return false;
    }
  }
  return true;
}

/** A file or directory argument the options leave out. */
function skippedOperand(
  p: ParsedGrep,
  operand: string,
  isDir: boolean
): boolean {
  const name = operand.replace(/(?<last>.)\/+$/u, "$1");
  if (isDir) {
    return p.excludeDir.some((r) => suffixMatch(r, name));
  }
  return excludedFile(p, name, false);
}

/**
 * GNU's rule (gnulib `excluded_file_name`): the last `--include` /
 * `--exclude` that matches decides; when none does, the file is left out
 * only if the first of them is an `--include`.
 */
function excludedFile(p: ParsedGrep, name: string, anchored: boolean): boolean {
  if (p.fileRules.length === 0) {
    return false;
  }
  let excluded = p.fileRules[0]!.include;
  for (const rule of p.fileRules) {
    if (anchored ? rule.re.test(name) : suffixMatch(rule.re, name)) {
      excluded = !rule.include;
    }
  }
  return excluded;
}

/** The pattern matches the name, or the part after one of its slashes. */
function suffixMatch(re: RegExp, name: string): boolean {
  if (re.test(name)) {
    return true;
  }
  for (let i = name.indexOf("/"); i !== -1; i = name.indexOf("/", i + 1)) {
    if (re.test(name.slice(i + 1))) {
      return true;
    }
  }
  return false;
}

const POSIX_CLASSES: Record<string, string> = {
  alpha: "\\p{L}",
  digit: "0-9",
  alnum: "\\p{L}0-9",
  upper: "\\p{Lu}",
  lower: "\\p{Ll}",
  space: "\\s",
  punct: "!-\\/:-@\\[-`{-~",
  xdigit: "0-9A-Fa-f",
  blank: " \\t",
};

/**
 * A shell wildcard as fnmatch reads it without FNM_PATHNAME (GNU grep's
 * `--include` / `--exclude`): `*` and `?` match "/" too; brackets take
 * `!` or `^` negation and `[:class:]`; a backslash quotes.
 */
function fnmatchRegex(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      out += "[\\s\\S]*";
    } else if (c === "?") {
      out += "[\\s\\S]";
    } else if (c === "\\" && i + 1 < glob.length) {
      out += escapeRe(glob[++i]!);
    } else if (c === "[") {
      const end = bracketEnd(glob, i);
      if (end === -1) {
        out += "\\[";
        continue;
      }
      let body = glob.slice(i + 1, end);
      let neg = "";
      if (body[0] === "!" || body[0] === "^") {
        neg = "^";
        body = body.slice(1);
      }
      let cls = "";
      for (let j = 0; j < body.length; j++) {
        const m = /^\[:(?<name>\w+):\]/u.exec(body.slice(j));
        if (m) {
          cls += POSIX_CLASSES[m[1]!] ?? "";
          j += m[0].length - 1;
        } else if (body[j] === "-" && j > 0 && j < body.length - 1) {
          cls += "-";
        } else {
          cls += escapeRe(body[j]!);
        }
      }
      out += `[${neg}${cls}]`;
      i = end;
    } else {
      out += escapeRe(c);
    }
  }
  return new RegExp(`${out}$`, "u");
}

/** Index of the "]" closing the bracket opened at `start`; -1 if none. */
function bracketEnd(glob: string, start: number): number {
  let i = start + 1;
  if (glob[i] === "!" || glob[i] === "^") {
    i++;
  }
  if (glob[i] === "]") {
    i++;
  }
  for (; i < glob.length; i++) {
    if (glob[i] === "[" && glob[i + 1] === ":") {
      const close = glob.indexOf(":]", i + 2);
      if (close !== -1) {
        i = close + 1;
        continue;
      }
    }
    if (glob[i] === "]") {
      return i;
    }
  }
  return -1;
}

function escapeRe(c: string): string {
  return c.replaceAll(/[.*+?^${}()|[\]\\/-]/gu, (m) => `\\${m}`);
}

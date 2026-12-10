/**
 * What the just-bash commands that replace a built-in share: which
 * `PgFileSystem` serves a path of the session, and the built-in itself.
 */
import type { CommandContext, ExecResult, IFileSystem } from "just-bash";

import { PgFileSystem } from "../../core/filesystem.js";

interface MountListing {
  getMounts: () => readonly { mountPoint: string; filesystem: IFileSystem }[];
}

function hasMounts(fs: IFileSystem): fs is IFileSystem & MountListing {
  return typeof (fs as Partial<MountListing>).getMounts === "function";
}

export function isInside(path: string, dir: string): boolean {
  return dir === "/" || path === dir || path.startsWith(`${dir}/`);
}

/**
 * The `PgFileSystem` serving `abs`, and the path inside it; null when the
 * path, or any part of its subtree, is on another filesystem.
 */
export function routePath(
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

/** Where the nested script redirects the built-in's stdout. */
const CAPTURE_PATH = "/dev/.bash-gres-builtin-stdout";

/** A command name safe to put in the nested script as is. */
const COMMAND_NAME = /^[\w.+-]+$/u;

/** `bytes` as a latin1 string, one char per byte (just-bash's byte view). */
function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCodePoint(...bytes.subarray(i, i + 8192));
  }
  return out;
}

/** What a redirect writes, as latin1 bytes: "binary" content is bytes already. */
function writtenBytes(data: unknown, options: unknown): string {
  if (data instanceof Uint8Array) {
    return latin1(data);
  }
  const encoding =
    typeof options === "string"
      ? options
      : (options as { encoding?: string } | undefined)?.encoding;
  const text = String(data);
  return encoding === "binary" || encoding === "latin1"
    ? text
    : latin1(new TextEncoder().encode(text));
}

/**
 * `fs` with one more file, at CAPTURE_PATH, kept in memory: every call on
 * another path goes to `fs` unchanged, and no listing shows it.
 */
function capturingFs(fs: IFileSystem): {
  fs: IFileSystem;
  stdout: () => string;
} {
  let stdout: string | null = null;
  const own: Record<string, (...args: unknown[]) => Promise<unknown>> = {
    exists: () => Promise.resolve(stdout !== null),
    stat: () =>
      Promise.resolve({
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
        mode: 0o644,
        size: stdout?.length ?? 0,
        mtime: new Date(),
      }),
    writeFile: (_path, data, options) => {
      stdout = writtenBytes(data, options);
      return Promise.resolve();
    },
    appendFile: (_path, data, options) => {
      stdout = (stdout ?? "") + writtenBytes(data, options);
      return Promise.resolve();
    },
  };
  own["lstat"] = own["stat"]!;
  const proxy = new Proxy(fs, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") {
        return value;
      }
      const mine = typeof key === "string" ? own[key] : undefined;
      return (...args: unknown[]) =>
        mine && args[0] === CAPTURE_PATH
          ? mine(...args)
          : (value as (...a: unknown[]) => unknown).apply(target, args);
    },
  });
  return { fs: proxy, stdout: () => stdout ?? "" };
}

/**
 * just-bash's built-in `name`, run through a nested `Bash` on the session's
 * fs: what a command that replaces a built-in hands its calls to.
 *
 * `Bash.exec` returns stdout as text and drops whether it was bytes: a
 * binary file's output (`cat x.bin | od`) would come back re-encoded. So the
 * nested script redirects the command to CAPTURE_PATH, a file only the
 * nested shell sees (`capturingFs`), which a redirect writes as exact
 * bytes; `args` go to the script's first command, `name`.
 */
export async function runBuiltin(
  name: string,
  args: string[],
  ctx: CommandContext
): Promise<ExecResult> {
  if (!COMMAND_NAME.test(name)) {
    throw new TypeError(`not a command name: ${JSON.stringify(name)}`);
  }
  // A value import here only: the rest of the adapter needs just-bash's
  // types alone. Given a cwd, Bash creates no default layout on the fs.
  const { Bash } = await import("just-bash");
  const capture = capturingFs(ctx.fs);
  const nested = new Bash({
    fs: capture.fs,
    cwd: ctx.cwd,
    env: Object.fromEntries(ctx.env),
  });
  // just-bash 3 carries stdin as a ByteString, a latin1 byte view: String()
  // reveals it unchanged (and is the string itself on 2.x, which ignores
  // stdinKind), and "bytes" keeps exec from encoding it again.
  const r = await nested.exec(`${name} > ${CAPTURE_PATH}`, {
    args,
    stdin: String(ctx.stdin),
    stdinKind: "bytes",
    cwd: ctx.cwd,
  });
  return {
    stdout: capture.stdout(),
    stderr: r.stderr,
    exitCode: r.exitCode,
    stdoutKind: "bytes",
  };
}

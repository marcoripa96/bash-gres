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

/**
 * just-bash's built-in `name`, run through a nested `Bash` on the session's
 * fs: what a command that replaces a built-in hands its calls to.
 */
export async function runBuiltin(
  name: string,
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
  const r = await nested.exec(name, {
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

/**
 * Which `PgFileSystem` serves a path of a just-bash session: shared by the
 * commands that replace a built-in (grep, the read commands).
 */
import type { IFileSystem } from "just-bash";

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

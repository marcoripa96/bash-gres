import { isDevNull, parentPath } from "../../path-encoding.js";
import type { WriteFilesEntry, WriteFilesResult } from "../../types.js";
import { FsError } from "../../types.js";
import { sortByInternalPath } from "../internals/entry-shapes.js";
import type { InternalEntryShape } from "../internals/entry-shapes.js";
import { prepareBlob } from "../internals/hashes.js";
import type { PreparedBlob } from "../internals/hashes.js";
import { op } from "./context.js";

const FILE_MODE = 0o644;
const DIR_MODE = 0o755;

/** Proper ancestors of `path`, shallowest first, without `/`. */
function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  for (let p = parentPath(path); p !== "/"; p = parentPath(p)) {
    out.push(p);
  }
  return out.reverse();
}

/**
 * Write many files in one transaction: all of them or none. Each file gets
 * what `writeFile` would give it (missing parent directories are created,
 * an existing file or symlink at the path is replaced, mode 0644), but the
 * statement count does not grow with the batch: one visibility lookup for
 * every target and ancestor, one node-count check, multi-row blob, chunk and
 * entry inserts (split only past a size bound).
 *
 * One statement where the batch fits one (`tryFusedWriteFiles`), else a
 * transaction.
 *
 * Refuses the batch, writing nothing, when a path repeats (`EINVAL`), is a
 * visible directory (`EISDIR`), or has a visible non-directory ancestor or
 * is itself an ancestor of another path in the batch (`ENOTDIR`). Paths are
 * checked against mounts and excludes like `writeFile`; `/dev/null` entries
 * are dropped.
 */
export const writeFiles = op(
  async (ctx, files: WriteFilesEntry[]): Promise<WriteFilesResult> => {
    const targets = new Map<string, PreparedBlob>();
    for (const f of files) {
      if (isDevNull(f.path)) {
        continue;
      }
      const internal = ctx.guardWrite(f.path);
      ctx.validateWrite(internal, f.content);
      if (targets.has(internal)) {
        throw new FsError("EINVAL", "duplicate path, writeFiles", f.path);
      }
      targets.set(internal, prepareBlob(f.content));
    }
    if (targets.size === 0) {
      return { created: [], overwritten: [], directories: [] };
    }

    const paths = [...targets.keys()].sort();
    const ancestors = new Set<string>();
    for (const p of paths) {
      for (const a of ancestorsOf(p)) {
        ancestors.add(a);
      }
    }
    for (const p of paths) {
      if (!ancestors.has(p)) {
        continue;
      }
      const child = paths.find((q) => q.startsWith(`${p}/`))!;
      throw new FsError(
        "ENOTDIR",
        "not a directory, open",
        ctx.toUserPath(child)
      );
    }

    // A versioned() handle's first write also creates the directories above
    // its root, as writeFile does; they have no path on this handle.
    const root = ctx.toInternalPath("/");
    const inRoot = (p: string) => root === "/" || p.startsWith(`${root}/`);
    const user = (list: Iterable<string>) =>
      [...list].map((p) => ctx.toUserPath(p)).sort();

    const fused = await ctx.tryFusedWriteFiles(paths, targets, [...ancestors]);
    if (fused) {
      const created = new Set(fused.created);
      return {
        created: user(created),
        overwritten: user(paths.filter((p) => !created.has(p))),
        directories: user(fused.directories.filter(inRoot)),
      };
    }

    return ctx.withWorkspace(async (tx) => {
      const versionId = await ctx.getCurrentVersionId(tx);
      // The quota lock before the version row, in writeFile's order: storing
      // the blobs below checks the quota with the version row locked.
      await ctx.lockWorkspaceQuota(tx);
      // Lock the version row before reading: every write bumps it, so a
      // concurrent write lands either before the lookups below or after this
      // batch commits, never between the checks and the inserts.
      const locked = await tx.query(
        `SELECT 1 FROM fs_versions
       WHERE workspace_id = $1 AND id = $2
       FOR NO KEY UPDATE`,
        [ctx.workspaceId, versionId]
      );
      if (locked.rows.length === 0) {
        throw ctx.forgetVersionError();
      }

      const visible = await ctx.resolveEntries(tx, [...ancestors, ...paths]);

      const created: string[] = [];
      const overwritten: string[] = [];
      const missingDirs = new Set<string>();
      for (const p of paths) {
        for (const a of ancestorsOf(p)) {
          const row = visible.get(a) ?? null;
          if (row === null) {
            missingDirs.add(a);
          } else if (row.node_type !== "directory") {
            throw new FsError(
              "ENOTDIR",
              "not a directory, open",
              ctx.toUserPath(p)
            );
          }
        }
        const row = visible.get(p) ?? null;
        if (row?.node_type === "directory") {
          throw new FsError(
            "EISDIR",
            "illegal operation on a directory, open",
            ctx.toUserPath(p)
          );
        }
        (row === null ? created : overwritten).push(p);
      }

      const releaseNodes = await ctx.reserveNodes(
        tx,
        versionId,
        created.length + missingDirs.size
      );
      try {
        await ctx.storeBlobs(
          tx,
          paths.map((p) => ({
            userPath: ctx.toUserPath(p),
            blob: targets.get(p)!,
          }))
        );
        await ctx.writeEntryShapes(
          tx,
          versionId,
          entryWrites(missingDirs, paths, targets)
        );
      } catch (error) {
        releaseNodes();
        throw error;
      }

      return {
        created: user(created),
        overwritten: user(overwritten),
        directories: user([...missingDirs].filter(inRoot)),
      };
    });
  }
);

/** Entry rows for the batch: missing parents, then files, in path order. */
function entryWrites(
  missingDirs: Set<string>,
  paths: string[],
  targets: Map<string, PreparedBlob>
): { internalPath: string; shape: InternalEntryShape }[] {
  const mtime = new Date();
  const writes: { internalPath: string; shape: InternalEntryShape }[] = [];
  for (const d of missingDirs) {
    writes.push({
      internalPath: d,
      shape: {
        type: "directory",
        blobHash: null,
        symlinkTarget: null,
        mode: DIR_MODE,
        sizeBytes: 0,
        mtime,
      },
    });
  }
  for (const p of paths) {
    const blob = targets.get(p)!;
    writes.push({
      internalPath: p,
      shape: {
        type: "file",
        blobHash: blob.hash,
        symlinkTarget: null,
        mode: FILE_MODE,
        sizeBytes: blob.sizeBytes,
        mtime,
      },
    });
  }
  return sortByInternalPath(writes);
}

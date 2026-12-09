import { isDevNull } from "../../path-encoding.js";
import { FsError } from "../../types.js";
import {
  checkReadRow,
  fetchReadRows,
  rowBytes,
  rowText,
  symlinkLoopError,
} from "../internals/read-rows.js";
import type { BatchReadRow } from "../internals/read-rows.js";
import type { FileReadRow } from "../internals/rows.js";
import { op } from "./context.js";
import type { FilesystemOpsContext } from "./context.js";

/** Most distinct paths one statement looks up. */
const MAX_PATHS = 1000;

/**
 * File content bytes one statement carries at most. The first file of a
 * statement always ships, so a single file over the budget still reads.
 */
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;

/** One requested path on its way to content: follows symlinks in place. */
interface Slot<T> {
  userPath: string;
  internal: string;
  hopsLeft: number;
  content?: T;
  error?: unknown;
}

/** What separates readFiles from readFilesBuffer. */
interface ReadKind<T> {
  /** `E2BIG` past this; readFileBuffer applies none. */
  maxReadSize: number | undefined;
  decode: (row: FileReadRow) => T;
  /** What `/dev/null` reads. */
  empty: () => T;
}

/**
 * Read many files in a few statements: `Promise.all(paths.map(readFile))`
 * without a query per file. Returns the contents in the order of `paths`.
 *
 * Each path gets `readFile`'s semantics (symlinks followed, `ENOENT`,
 * `EISDIR`, `ELOOP`, `E2BIG` past `maxReadSize`, binary decoded as UTF-8,
 * `/dev/null` reads empty, mounts and excludes). If any path fails, the call
 * throws the error of the first failing path in `paths`; no content after
 * that path is read.
 *
 * One statement looks up every path and returns content up to a byte budget;
 * the files past it are looked up again, by path, in the next statement
 * (never fetched by blob hash: a hash read earlier can be collected since).
 * That is about one statement per 16 MiB of content and per 1000 paths, plus
 * one round per symlink hop. Like separate `readFile` calls, each file is
 * read whole from one statement, but the batch is not one snapshot unless it
 * runs inside `transaction()`.
 */
export const readFiles = op((ctx, paths: string[]): Promise<string[]> =>
  readBatch(ctx, paths, {
    maxReadSize: ctx.maxReadSize,
    decode: rowText,
    empty: () => "",
  })
);

/**
 * `readFiles` returning bytes, as `readFileBuffer` does: binary content as
 * stored, text encoded as UTF-8, and no `maxReadSize` check.
 */
export const readFilesBuffer = op(
  (ctx, paths: string[]): Promise<Uint8Array[]> =>
    readBatch(ctx, paths, {
      maxReadSize: undefined,
      decode: rowBytes,
      empty: () => new Uint8Array(0),
    })
);

async function readBatch<TFs, T>(
  ctx: FilesystemOpsContext<TFs>,
  paths: string[],
  kind: ReadKind<T>
): Promise<T[]> {
  const slots = paths.map((userPath): Slot<T> => {
    const slot: Slot<T> = {
      userPath,
      internal: "",
      hopsLeft: ctx.maxSymlinkDepth,
    };
    try {
      if (isDevNull(userPath)) {
        slot.content = kind.empty();
      } else {
        slot.internal = ctx.guardRead(userPath);
      }
    } catch (error) {
      slot.error = error;
    }
    return slot;
  });

  return ctx.withReadOnlyWorkspace(async (tx) => {
    for (;;) {
      // Only the paths ahead of the first known failure still matter: one of
      // them may fail too, and then its error is the one to throw.
      const failedAt = slots.findIndex((slot) => slot.error !== undefined);
      const open = (failedAt === -1 ? slots : slots.slice(0, failedAt)).filter(
        (slot) => slot.content === undefined
      );
      if (open.length === 0) {
        if (failedAt !== -1) {
          throw slots[failedAt]!.error;
        }
        return slots.map((slot) => slot.content!);
      }

      const hidden = open.filter((slot) =>
        ctx.isHiddenFromReads(slot.internal)
      );
      if (hidden.length > 0) {
        for (const slot of hidden) {
          slot.error = new FsError(
            "ENOENT",
            "no such file or directory",
            slot.userPath
          );
        }
        continue;
      }

      const wanted = new Set<string>();
      for (const slot of open) {
        if (wanted.size === MAX_PATHS) {
          break;
        }
        wanted.add(slot.internal);
      }
      const versionId = await ctx.getCurrentVersionId(tx);
      const rows = await fetchReadRows(
        tx,
        ctx.workspaceId,
        versionId,
        [...wanted],
        {
          maxShipSize: kind.maxReadSize,
          maxBytes: MAX_CONTENT_BYTES,
        }
      );
      for (const slot of open) {
        if (wanted.has(slot.internal)) {
          advance(ctx, slot, rows.get(slot.internal) ?? null, kind);
        }
      }
    }
  });
}

/**
 * Apply one looked-up row to a slot: an error, content, a symlink hop (the
 * slot now aims at the target), or nothing when the file's content did not
 * fit this statement's budget.
 */
function advance<TFs, T>(
  ctx: FilesystemOpsContext<TFs>,
  slot: Slot<T>,
  row: BatchReadRow | null,
  kind: ReadKind<T>
): void {
  try {
    const step = checkReadRow(row, slot.userPath, kind.maxReadSize);
    if ("file" in step) {
      if (!step.file.blob_hash || step.file.shipped) {
        slot.content = kind.decode(step.file);
      }
      return;
    }
    if (slot.hopsLeft <= 0) {
      throw symlinkLoopError(slot.userPath);
    }
    slot.internal = ctx.resolveLinkTargetPath(slot.internal, step.follow);
    slot.hopsLeft--;
  } catch (error) {
    slot.error = error;
  }
}

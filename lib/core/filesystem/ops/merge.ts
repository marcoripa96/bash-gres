import {
  ltreeToPath,
  normalizePath,
  pathToLtree,
} from "../../path-encoding.js";
import type {
  ConflictEntry,
  MergeOptions,
  MergeResolution,
  MergeResolver,
  MergeResult,
  MergeSide,
  MergeStrategy,
  SqlClient,
} from "../../types.js";
import {
  blobText,
  entryShapeEqual,
  toMergeSide,
  toPublicEntryShape,
} from "../internals/entry-shapes.js";
import type {
  BlobColumns,
  InternalEntryShape,
} from "../internals/entry-shapes.js";
import { prepareBlob } from "../internals/hashes.js";
import type { PreparedBlob } from "../internals/hashes.js";
import { applyError, runApply } from "./apply-changes.js";
import type {
  ApplyConflict,
  ApplyPlan,
  ApplyResult,
  Settlement,
} from "./apply-changes.js";
import { op } from "./context.js";
import { checkResolution } from "./resolution.js";

/**
 * Resolver rounds before a merge whose conflicts keep changing (writes to
 * the destination, or a moving source) gives up.
 */
const MAX_RESOLVE_ROUNDS = 8;

/**
 * A round that stored blobs and then did not write (held, or refused):
 * thrown out of its transaction so the blobs roll back with it.
 */
class UnwrittenRoundError extends Error {
  readonly result: ApplyResult;
  constructor(result: ApplyResult) {
    super("merge: round rolled back");
    this.name = "UnwrittenRoundError";
    this.result = result;
  }
}

/**
 * Apply path-level changes from `source` into the current version using a
 * three-way comparison against the LCA. Equality is over `node_type`,
 * `blob_hash`, `mode`, and `symlink_target` (mtime/size_bytes ignored).
 *
 * Classification (one rule covers the whole conflict matrix):
 *
 *   - `ours == theirs` (semantically): skip (no-op).
 *   - else `base == ours`: only theirs changed -> apply theirs.
 *   - else `base == theirs`: only ours changed -> keep ours.
 *   - else: conflict.
 *
 * `null` (deleted / never-existed) compares like any other value, so the
 * deletion rows in the proposal's matrix collapse cleanly: `(- - X)` ->
 * `base == ours` -> apply (add); `(X X -)` -> `base == ours` -> apply
 * tombstone; `(X - X)` -> `base == theirs` -> skip; etc.
 *
 * Strategies on conflict:
 *
 *   - `fail` (default): no writes; conflicts returned, applied/skipped both
 *     empty.
 *   - `ours`: keep destination, conflicts still reported, path goes in
 *     `skipped`.
 *   - `theirs`: apply source, conflicts still reported (so callers can see
 *     the override), path goes in `applied`.
 *
 * Resolver: `resolve` is called for each conflict whose present sides are
 * all regular files, with the three texts, before the strategy applies. A
 * returned `{ content }` / `{ remove: true }` settles the path (listed in
 * `resolved`, and in `applied` or `skipped`); `undefined` leaves it a
 * conflict. `includeContent` adds the three texts to each `ConflictEntry`.
 * Blob contents are fetched in one query, only for conflicting paths, and
 * only when either option is set.
 *
 * Filters: `paths` matches each entry as either an exact path or a path
 * prefix (so a directory entry pulls in its descendants visible in any of
 * base/ours/theirs); `pathScope` restricts to one subtree; supplying both
 * intersects them. `dryRun: true` returns the same `MergeResult` without
 * writing.
 *
 * Source and base are read-only. Only the current destination version
 * receives `fs_entries` writes; `parent_version_id` and `version_ancestors`
 * are never modified. A frozen destination is refused with `EPERM` (a dry
 * run is still answered: it writes nothing).
 *
 * Concurrency: each statement of a merge (not a dry run) locks the
 * destination's version row before reading it, so a concurrent write to
 * the destination waits for that statement to commit, whichever path it
 * writes: every write takes the version row before any entry or blob row
 * (`VERSION_LOCKED_CTE`), the same order as the merge, so the two cannot
 * deadlock. The merge is never computed from a stale view of the
 * destination. A write that was already running when the merge committed
 * still applies what it read before waiting, as between two concurrent
 * writes. Between rounds (while the resolver runs) nothing is locked:
 * inside `transaction()` the destination stays locked from the first
 * statement to commit.
 *
 * Merge parents: a full merge (no `paths`/`pathScope`, not a dry run, not
 * refused) of a frozen source records `(destination, source)` in
 * `fs_version_merges`, so later merge bases account for it. As with a git
 * merge commit, conflicts settled by `strategy: "ours" | "theirs"` count as
 * merged: the destination chose its side. An unfrozen source is not
 * recorded: it could change after the merge. Nor is a fast-forward
 * (destination an ancestor of source), which would make a cycle.
 *
 * Round trips: one statement (`runApply`), sent with its settings, when
 * no conflict needs the resolver, whatever the size of the change. With a
 * resolver and such a conflict: that statement wrote nothing; the resolver
 * answers the conflicts it returned with nothing locked (it may be slow: a
 * model call), and the same locked statement runs with the answers: two
 * statements. It takes an answer only where the conflict's sides are still
 * the ones the resolver saw, so a write that lands meanwhile is never
 * lost: its conflicts are asked about again. With `chunking` or
 * `maxWorkspaceBytes`, the second round is a transaction (quota lock, row
 * lock, blob store, the statement). Inside `transaction()` the resolver
 * runs in the caller's transaction, after the destination row is locked.
 *
 * Implicit parent directories: when an applied non-null file or symlink
 * lands under a path whose ancestors are not visible in the destination,
 * those ancestors are copied from the source view (theirs preferred, then
 * ours, then base) and reported in `applied`.
 */
export const merge = op(
  async (ctx, source: string, opts?: MergeOptions): Promise<MergeResult> => {
    if (!source || source.length === 0) {
      throw new Error("merge: source must be a non-empty version label");
    }
    if (source === ctx.versionLabel) {
      throw new Error(
        `merge: source must differ from current version '${ctx.versionLabel}'`
      );
    }
    const strategy: MergeStrategy = opts?.strategy ?? "fail";
    const dryRun = opts?.dryRun ?? false;

    const scopeUser = opts?.pathScope ? normalizePath(opts.pathScope) : "/";
    ctx.guardRead(scopeUser);
    const internalScope = ctx.toInternalPath(scopeUser);

    const pathFilters: string[] = [];
    if (opts?.paths && opts.paths.length > 0) {
      for (const p of opts.paths) {
        ctx.guardRead(p);
        pathFilters.push(ctx.toInternalPath(normalizePath(p)));
      }
    }

    const resolve = opts?.resolve;
    const plan: ApplyPlan = {
      mode: "merge",
      opName: "merge",
      source,
      scopeLtree: pathToLtree(internalScope, ctx.workspaceId),
      filters: pathFilters.map((f) => pathToLtree(f, ctx.workspaceId)),
      strategy,
      dryRun,
      hold: resolve !== undefined,
      wantTexts: resolve !== undefined || opts?.includeContent === true,
      checkScope: internalScope !== "/",
      recordMerge: pathFilters.length === 0 && scopeUser === "/",
    };

    /**
     * Ask the resolver about every conflict the statement held, run it
     * again with the answers (and the resolved contents) through `runRound`,
     * until it no longer holds: a conflict whose sides changed in between
     * is held again, with its new sides.
     */
    const settle = async (
      first: ApplyResult,
      runRound: (
        settled: Settlement[],
        blobs: { path: string; blob: PreparedBlob }[]
      ) => Promise<ApplyResult>
    ): Promise<ApplyResult> => {
      let res = first;
      let settled: Settlement[] = [];
      for (let round = 0; res.status === "hold"; round++) {
        if (round === MAX_RESOLVE_ROUNDS) {
          throw new Error(
            "merge: the conflicts kept changing during the merge (writes to the destination or a moving source)"
          );
        }
        for (const c of res.conflicts) {
          if (!c.resolvable || c.settled !== null) {
            continue;
          }
          const p = pathToLtree(c.internalPath, ctx.workspaceId);
          settled = settled.filter((s) => s.p !== p);
          const answer = await askResolver(
            resolve!,
            ctx.toUserPath(c.internalPath),
            c
          );
          if (answer === null) {
            settled.push({
              p,
              sig: c.sig,
              k: "decline",
              shape: null,
              blob: null,
            });
          } else if (entryShapeEqual(c.ours, answer.shape)) {
            settled.push({ p, sig: c.sig, k: "skip", shape: null, blob: null });
          } else {
            if (answer.blob) {
              ctx.validateWrite(
                c.internalPath,
                answer.blob.text ?? answer.blob.binary!
              );
            }
            settled.push({ p, sig: c.sig, k: "write", ...answer });
          }
        }
        res = await runRound(
          settled,
          dryRun
            ? []
            : settled.flatMap((s) =>
                s.k === "write" && s.blob ? [{ path: s.p, blob: s.blob }] : []
              )
        );
      }
      return res;
    };

    /** A round on `client`: the statement, its blobs stored beforehand. */
    const roundOn =
      (client: SqlClient) =>
      async (
        settled: Settlement[],
        blobs: { path: string; blob: PreparedBlob }[]
      ): Promise<ApplyResult> => {
        if (blobs.length > 0 && ctx.blobsNeedUpkeep) {
          // Quota and chunk index: storeBlobs' statements, in the same
          // transaction (a refused merge rolls them back).
          await ctx.storeBlobs(
            client,
            blobs.map((b) => ({ userPath: ltreeToPath(b.path), blob: b.blob }))
          );
        }
        return runApply(
          ctx,
          client,
          plan,
          settled,
          ctx.blobsNeedUpkeep ? [] : blobs.map((b) => b.blob)
        );
      };

    const finish = (res: ApplyResult): MergeResult => {
      const error = applyError(ctx, plan, internalScope, res);
      if (error) {
        throw error;
      }
      if (res.status === "uptodate") {
        return { applied: [], conflicts: [], skipped: [], resolved: [] };
      }
      const user = (p: string) => ctx.toUserPath(p);
      const applied = [...res.apply, ...res.expanded].map(user);
      const skipped = [...res.same, ...res.keep].map(user);
      const resolved: string[] = [];
      const conflicts: ConflictEntry[] = [];
      for (const c of res.conflicts) {
        const path = user(c.internalPath);
        if (c.settled === "write" || c.settled === "skip") {
          resolved.push(path);
          (c.settled === "write" ? applied : skipped).push(path);
          continue;
        }
        const conflict: ConflictEntry = {
          path,
          base: toPublicEntryShape(c.base),
          ours: toPublicEntryShape(c.ours),
          theirs: toPublicEntryShape(c.theirs),
        };
        if (opts?.includeContent) {
          conflict.baseContent = sideText(c.base, c.texts?.base ?? null);
          conflict.oursContent = sideText(c.ours, c.texts?.ours ?? null);
          conflict.theirsContent = sideText(c.theirs, c.texts?.theirs ?? null);
        }
        conflicts.push(conflict);
        if (strategy === "ours") {
          skipped.push(path);
        } else if (strategy === "theirs") {
          applied.push(path);
        }
      }
      if (res.status === "conflicts") {
        return { applied: [], conflicts, skipped: [], resolved: [] };
      }
      applied.sort();
      skipped.sort();
      return { applied, conflicts, skipped, resolved };
    };

    const lock = { lock: !dryRun, quota: !dryRun };
    if (resolve && !dryRun && !ctx.inTransaction) {
      // One statement when no conflict needs the resolver. Otherwise the
      // resolver answers the held conflicts with nothing locked, and each
      // further round is the same locked statement with the answers: it
      // reads afresh and takes an answer only where the conflict's sides
      // are still the ones the resolver saw (else it holds again, and
      // settle asks about the new sides).
      const first = await ctx.withVersionOp(lock, (client) =>
        runApply(ctx, client, plan, [], [])
      );
      if (first.status !== "hold") {
        return finish(first);
      }
      // Storing with upkeep (quota, chunks) takes statements of its own: a
      // transaction then holds the row from the store to the write.
      return finish(
        await settle(first, (settled, blobs) =>
          ctx.blobsNeedUpkeep && blobs.length > 0
            ? ctx
                .withWorkspace(async (tx) => {
                  await ctx.lockWorkspaceQuota(tx);
                  await tx.query(
                    `SELECT 1 FROM fs_versions
                     WHERE workspace_id = $1 AND id = $2
                     FOR UPDATE`,
                    [ctx.workspaceId, await ctx.getCurrentVersionId(tx)]
                  );
                  const res = await roundOn(tx)(settled, blobs);
                  // Anything but a write leaves the stored blobs unused.
                  if (res.status !== "ok") {
                    throw new UnwrittenRoundError(res);
                  }
                  return res;
                })
                .catch((error: unknown) => {
                  if (error instanceof UnwrittenRoundError) {
                    return error.result;
                  }
                  throw error;
                })
            : ctx.withVersionOp(lock, (client) =>
                roundOn(client)(settled, blobs)
              )
        )
      );
    }
    return ctx.withVersionOp(dryRun ? {} : lock, async (client) =>
      finish(
        await settle(await runApply(ctx, client, plan, [], []), roundOn(client))
      )
    );
  }
);

/**
 * Ask the resolver about one conflict. Returns the destination's new shape
 * (`null` for a removal) and, for new content, its prepared blob; or `null`
 * when the resolver leaves the path a conflict.
 */
async function askResolver(
  resolve: MergeResolver,
  path: string,
  c: ApplyConflict
): Promise<{
  shape: InternalEntryShape | null;
  blob: PreparedBlob | null;
} | null> {
  const side = (
    s: InternalEntryShape | null,
    blob: BlobColumns | null
  ): MergeSide | null => toMergeSide(s, sideText(s, blob));
  const resolution: MergeResolution | null | undefined = await resolve({
    path,
    base: side(c.base, c.texts?.base ?? null),
    ours: side(c.ours, c.texts?.ours ?? null),
    theirs: side(c.theirs, c.texts?.theirs ?? null),
  });
  const checked = checkResolution(resolution, "merge", path);
  if (checked === null) {
    return null;
  }
  if ("remove" in checked) {
    return { shape: null, blob: null };
  }
  const blob = prepareBlob(checked.content);
  const { base, ours, theirs } = c;
  return {
    blob,
    shape: {
      type: "file",
      blobHash: blob.hash,
      symlinkTarget: null,
      mode: ours?.mode ?? theirs?.mode ?? base?.mode ?? 0o644,
      sizeBytes: blob.sizeBytes,
      mtime: new Date(),
    },
  };
}

/** A file side's text: `null` for non-files and blobs that are not UTF-8. */
function sideText(
  s: InternalEntryShape | null,
  blob: BlobColumns | null
): string | null {
  if (s === null || s.type !== "file") {
    return null;
  }
  if (!s.blobHash) {
    return "";
  }
  return blob ? blobText(blob) : null;
}

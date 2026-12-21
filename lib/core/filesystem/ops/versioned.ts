import type { VersionedDirectoryOptions } from "../../types.js";
import { DEFAULT_VERSION } from "../internals/constants.js";
import { op } from "./context.js";

/**
 * A handle on the version root at `path`. It makes no query: the root is
 * looked up with the handle's first statement, which fails ENOTVERSIONED
 * when `path` is not a version root.
 */
export const versioned = op(
  async (ctx, path: string, options?: VersionedDirectoryOptions) => {
    const internal = ctx.guardRead(path);
    const versionId = options?.versionId;
    if (versionId !== undefined) {
      if (options?.version !== undefined) {
        throw new Error(
          "versioned: version and versionId are mutually exclusive"
        );
      }
      if (!Number.isSafeInteger(versionId) || versionId <= 0) {
        throw new Error("versioned: versionId must be a positive safe integer");
      }
    }
    const version = options?.version ?? DEFAULT_VERSION;
    if (version.length === 0) {
      throw new Error("versioned: version must be a non-empty string");
    }

    // No lookup here: the handle resolves its root with its first
    // statement (the version statement looks it up by path), and a
    // directory that is not a version root fails there, ENOTVERSIONED.
    return ctx.createVersionedFilesystem(internal, version, null, versionId);
  }
);

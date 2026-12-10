import {
  VERSION_ID_SETTING,
  VERSION_ROOT_ID_SETTING,
} from "../../tx-settings.js";

/**
 * The handle's version (or version root) id as a statement parameter: the
 * id, or null on a client that resolves the version in its own statements
 * (`FsVersionBase.resolvingClient`, a handle that has not cached it yet).
 * A statement that takes one names it through `versionIdSql` /
 * `versionRootIdSql`, never as a bare `$n`: with null, `$n` matches
 * nothing. `versionIdParam` / `versionRootIdParam` give it; a builder takes
 * this type, not `number`, only when every reference it writes goes
 * through the helpers.
 */
export type VersionIdParam = number | null;

/**
 * `$n` (a `VersionIdParam`) as the version id: the parameter, or when it
 * is NULL the id the version statement set (VERSION_ID_SETTING; NULL when
 * it found none). A custom plan folds a non-NULL `$n` to the constant; a
 * generic plan keeps the expression as an index condition, as it keeps a
 * bare `$n`, and estimates it as it estimates a parameter.
 */
export function versionIdSql(n: number): string {
  return `COALESCE($${n}::bigint, NULLIF(current_setting('${VERSION_ID_SETTING}', true), '')::bigint)`;
}

/** `versionIdSql` for the version root id (VERSION_ROOT_ID_SETTING). */
export function versionRootIdSql(n: number): string {
  return `COALESCE($${n}::bigint, NULLIF(current_setting('${VERSION_ROOT_ID_SETTING}', true), '')::bigint)`;
}

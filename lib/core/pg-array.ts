/**
 * A JS array as Postgres array text (`{"a","b",NULL}`), every element
 * quoted. Adapters send arrays this way instead of relying on the driver:
 * postgres.js and Bun SQL encode an array from the types they fetched when
 * the connection opened, so for a type they do not know (`ltree[]` on a
 * connection opened before `setup()` created the extension) they send `a,b`
 * without braces, which fails with 22P02. The `$n::ltree[]` casts in the
 * core's SQL parse the text form on every driver.
 */
export function pgArrayLiteral(arr: readonly unknown[]): string {
  return `{${arr
    .map((v) =>
      v === null || v === undefined
        ? "NULL"
        : `"${String(v).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
    )
    .join(",")}}`;
}

/** `params` with every array as `pgArrayLiteral` text (the input when none is). */
export function arraysAsLiterals<T>(params: readonly T[]): (T | string)[] {
  return params.some((p) => Array.isArray(p))
    ? params.map((p) => (Array.isArray(p) ? pgArrayLiteral(p) : p))
    : (params as T[]);
}

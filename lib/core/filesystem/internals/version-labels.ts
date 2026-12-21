import { SqlError } from "../../types.js";

/**
 * Map a PostgreSQL unique-violation (`23505`) on the version-label index
 * to a clear public error. Other errors pass through unchanged.
 */
export function mapVersionLabelUniqueViolation(
  e: unknown,
  label: string
): unknown {
  if (
    e instanceof SqlError &&
    e.code === "23505" &&
    (e.constraint === "unique_workspace_version_label" ||
      e.constraint === "unique_workspace_version_root_label" ||
      (e.detail ?? "").includes("workspace_id") ||
      e.message.includes("unique_workspace_version_label") ||
      e.message.includes("unique_workspace_version_root_label"))
  ) {
    return new Error(
      `renameVersion: label '${label}' is already used by another version.`
    );
  }
  return e;
}

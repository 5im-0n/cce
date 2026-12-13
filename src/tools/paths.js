const path = require("path");

/**
 * Resolve a tool path without falling back to the extension host's working directory.
 * @param {string | undefined} workspaceRoot - First workspace folder, if open.
 * @param {unknown} value - Absolute or workspace-relative filesystem path.
 * @returns {string | undefined} Resolved path, or undefined if unusable.
 */
function resolveToolPath(workspaceRoot, value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return undefined;
  if (process.platform === "win32" && /^[a-z]:(?![\\/])/i.test(value)) return undefined;
  // A Windows path like \src has no drive, so it's only meaningful with a base.
  const root = path.parse(value).root;
  const fullyQualified = path.isAbsolute(value) && (process.platform !== "win32" || root.length > 1);
  if (fullyQualified) return path.resolve(value);
  return workspaceRoot ? path.resolve(workspaceRoot, value) : undefined;
}

module.exports = { resolveToolPath };

/**
 * Cross-chat conflict detection for the approval card.
 *
 * Several CCE chats can run at the same time. Nothing here blocks anything:
 * when a tool that can modify files is about to run, the chat asks this
 * module whether another chat is currently touching
 * the same file (or running a shell command), and shows a warning in the
 * approval card so the user can decide. Serialization is deliberately not
 * implemented — the user juggles.
 *
 * Pure module (no `vscode`), so the rules are unit-testable.
 */
const path = require("path");
const { resolveToolPath } = require("../tools/paths");

/**
 * @typedef {Object} ConflictTarget
 * @property {"file"|"unbounded"} type - "file" for path-scoped tools, "unbounded"
 *   for shell commands, sub-agents, and other tools with unknown effects.
 * @property {string} [path] - Normalized absolute path ("file" only).
 */

/**
 * @typedef {Object} ChatActivity
 * @property {string} chatId
 * @property {string} chatTitle
 * @property {string} toolName
 * @property {Array<ConflictTarget>} targets
 */

/**
 * @typedef {Object} Conflict
 * @property {string} chatId
 * @property {string} chatTitle
 * @property {string} toolName
 * @property {string} target - Absolute file path, or empty for unbounded effects.
 */

/**
 * The filesystem targets a tool call touches.
 *
 * @param {string} toolName
 * @param {Record<string, any>} [args]
 * @param {string} [workspaceRoot] - Base for workspace-relative paths.
 * @returns {Array<ConflictTarget>}
 */
function targets(toolName, args, workspaceRoot) {
  const a = args && typeof args === "object" ? args : {};
  switch (toolName) {
    case "write_file":
    case "edit_file":
    case "delete_files": {
      const p = resolveToolPath(workspaceRoot, a.path);
      return p ? [{ type: "file", path: p }] : [{ type: "unbounded" }];
    }
    case "run_command":
    case "agent":
      return [{ type: "unbounded" }];
    default:
      return toolName.startsWith("mcp__") ? [{ type: "unbounded" }] : [];
  }
}

/**
 * Whether two targets can interfere with each other. An unbounded target
 * always interferes; two file targets interfere when they are the same path or
 * one is a parent directory of the other (delete_files targets directories).
 *
 * @param {ConflictTarget} a
 * @param {ConflictTarget} b
 * @returns {boolean}
 */
function overlaps(a, b) {
  if (a.type === "unbounded" || b.type === "unbounded") return true;
  if (!a.path || !b.path) return true;
  // Fold case on platforms where case-insensitive filesystems are common.
  const fold = (/** @type {string} */ p) => process.platform === "linux" ? p : p.toLowerCase();
  const p = fold(a.path);
  const q = fold(b.path);
  const prefix = (/** @type {string} */ p) => p.endsWith(path.sep) ? p : p + path.sep;
  return p === q || p.startsWith(prefix(q)) || q.startsWith(prefix(p));
}

/**
 * Find in-flight tool calls from *other* chats that overlap this one.
 *
 * @param {Array<ChatActivity>} activity - Tools currently executing, all chats.
 * @param {string} selfChatId - The chat about to run `toolName`.
 * @param {string} toolName
 * @param {Record<string, any>} [args]
 * @param {string} [workspaceRoot] - Base for workspace-relative paths.
 * @returns {Array<Conflict>}
 */
function findConflicts(activity, selfChatId, toolName, args, workspaceRoot) {
  const mine = targets(toolName, args, workspaceRoot);
  if (mine.length === 0) return [];
  /** @type {Array<Conflict>} */
  const conflicts = [];
  for (const other of Array.isArray(activity) ? activity : []) {
    if (!other || other.chatId === selfChatId) continue;
    for (const theirs of other.targets || []) {
      const hit = mine.find((t) => overlaps(t, theirs));
      if (!hit) continue;
      conflicts.push({
        chatId: other.chatId,
        chatTitle: other.chatTitle,
        toolName: other.toolName,
        target: theirs.path || "",
      });
      break; // one warning per other chat is enough
    }
  }
  return conflicts;
}

/**
 * Render a conflict as a one-line warning for the approval card.
 *
 * @param {Conflict} conflict
 * @returns {string}
 */
function describeConflict(conflict) {
  const title = conflict.chatTitle || "Another chat";
  const action = conflict.toolName === "run_command" ? "is running a command"
    : conflict.target ? "is modifying " + conflict.target : "is running " + conflict.toolName;
  return "Chat \u201c" + title + "\u201d " + action + " right now.";
}

module.exports = { targets, overlaps, findConflicts, describeConflict };

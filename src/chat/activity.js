const { targets, findConflicts, describeConflict } = require("./conflict");

/**
 * Registry of tool calls currently executing, across every chat.
 *
 * Each chat announces the tool it is about to run and clears it afterwards.
 * When another chat asks for approval on a tool that touches the same target,
 * the approval card can warn that someone else is already working there.
 * Nothing is blocked — the warning is advisory.
 */

/**
 * @typedef {Object} ActivityRegistry
 * @property {(chatId: string, chatTitle: string, toolName: string, args: Record<string, any>) => void} start
 * @property {(chatId: string) => void} end
 * @property {(chatId: string, chatTitle: string) => () => void} trackBackground
 * @property {(chatId: string, toolName: string, args: Record<string, any>) => Array<string>} warningsFor
 */

/**
 * @param {() => string | undefined} [getWorkspaceRoot] - Base for relative paths.
 * @returns {ActivityRegistry}
 */
function createActivityRegistry(getWorkspaceRoot) {
  /** @type {Map<string, import("./conflict").ChatActivity>} */
  const inFlight = new Map();
  /** @type {Set<import("./conflict").ChatActivity>} */
  const background = new Set();

  return {
    trackBackground(chatId, chatTitle) {
      const entry = { chatId, chatTitle, toolName: "run_command", targets: targets("run_command") };
      background.add(entry);
      return () => { background.delete(entry); };
    },

    /**
     * @param {string} chatId
     * @param {string} chatTitle
     * @param {string} toolName
     * @param {Record<string, any>} args
     */
    start(chatId, chatTitle, toolName, args) {
      const list = targets(toolName, args, getWorkspaceRoot?.());
      if (list.length === 0) {
        inFlight.delete(chatId);
        return;
      }
      inFlight.set(chatId, { chatId, chatTitle, toolName, targets: list });
    },

    /**
     * @param {string} chatId
     */
    end(chatId) {
      inFlight.delete(chatId);
    },

    /**
     * @param {string} chatId
     * @param {string} toolName
     * @param {Record<string, any>} args
     * @returns {Array<string>} One warning line per conflicting chat.
     */
    warningsFor(chatId, toolName, args) {
      const conflicts = findConflicts([...inFlight.values(), ...background], chatId, toolName, args, getWorkspaceRoot?.());
      const byChat = new Map();
      for (const conflict of conflicts) {
        if (!byChat.has(conflict.chatId)) byChat.set(conflict.chatId, describeConflict(conflict));
      }
      return Array.from(byChat.values());
    },
  };
}

module.exports = { createActivityRegistry };

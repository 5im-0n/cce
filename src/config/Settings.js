const vscode = require("vscode");
const sessionStore = require("./sessionStore");
const { getBuiltinReasoningDefaults, parseReasoningConfig } = require("./reasoning");

/**
 * Persistent config backed by VSCode globalState (model definitions, tools, etc.)
 * and secrets (API keys stored in OS keychain).
 *
 * Sessions are stored per-workspace when a workspace/folder is open;
 * otherwise they fall back to globalState (single-file mode).
 */

/** @type {vscode.ExtensionContext} */
let _ctx;

const MODELS_KEY = "cce.models";
const DEFAULT_MODEL_KEY = "cce.defaultModel";
const SYSTEM_PROMPT_KEY = "cce.systemPrompt";
const TOOLS_KEY = "cce.tools";
const APPROVAL_MODES_KEY = "cce.toolApprovalModes";
const MCP_APPROVAL_MODES_KEY = "cce.mcpApprovalModes";
const CONTEXT_KEY = "cce.contextFlags";
const SESSIONS_KEY = "cce.sessions";
const CURRENT_SESSION_KEY = "cce.currentSessionId";
const SESSIONS_MAX_AGE_KEY = "cce.sessionsMaxAge";
const REASONING_DEFAULTS_KEY = "cce.reasoningDefaults";
const REASONING_EFFORT_KEY = "cce.reasoningEffort";
const MCP_KEY = "cce.mcpServers";
const API_KEY_PREFIX = "cce.apiKey.";
const COMPACTION_KEY = "cce.compaction";
const MAX_SIMULTANEOUS_AGENTS_KEY = "cce.maxSimultaneousAgents";
const AUTO_CLOSE_AGENTS_KEY = "cce.autoCloseAgents";
const DEFAULT_MAX_SIMULTANEOUS_AGENTS = 10;
const MIN_SIMULTANEOUS_AGENTS = 1;
const MAX_SIMULTANEOUS_AGENTS = 10;

/**
 * Must be called once during activate() with the extension context.
 * @param {vscode.ExtensionContext} context
 */
function init(context) {
  _ctx = context;
}

/**
 * Returns workspaceState when a workspace/folder is open, globalState
 * otherwise.  Used for session storage so each workspace gets its own
 * sessions while single-file windows still persist.
 * @returns {vscode.Memento}
 */
function _getMemento() {
  if (_ctx && vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
    return _ctx.workspaceState;
  }
  return _ctx.globalState;
}

/**
 * @returns {ModelConfig[]}
 */
function getModels() {
  return _ctx.globalState.get(MODELS_KEY, []);
}

/**
 * @param {ModelConfig[]} models
 */
async function setModels(models) {
  await _ctx.globalState.update(MODELS_KEY, models);
}

/**
 * @returns {string}
 */
function getDefaultModel() {
  return _ctx.globalState.get(DEFAULT_MODEL_KEY, "");
}

/**
 * @param {string} modelId
 */
async function setDefaultModel(modelId) {
  await _ctx.globalState.update(DEFAULT_MODEL_KEY, modelId);
}

/**
 * Retrieve an API key from the OS keychain.
 * @param {string} configId
 * @returns {Promise<string | undefined>}
 */
async function getApiKey(configId) {
  return await _ctx.secrets.get(API_KEY_PREFIX + configId);
}

/**
 * Store or delete an API key in the OS keychain.
 * Pass an empty string to delete.
 * @param {string} configId
 * @param {string} key
 */
async function setApiKey(configId, key) {
  if (key) {
    await _ctx.secrets.store(API_KEY_PREFIX + configId, key);
  } else {
    await _ctx.secrets.delete(API_KEY_PREFIX + configId);
  }
}

/**
 * @typedef {Object} ModelConfig
 * @property {string} id        - Unique config ID (UUID)
 * @property {string} name      - Display name shown in dropdown
 * @property {string} provider  - "openai" | "anthropic" | "ollama"
 * @property {string} modelId   - Actual model identifier (e.g. "gpt-4o")
 * @property {string} endpoint  - API base URL
 * @property {Record<string, any>} [requestParameters] - Per-model JSON request-body overrides.
 * @property {import('./reasoning').ReasoningConfig} [reasoning] - Overrides the global reasoning defaults when present.
 */

/**
 * @returns {string}
 */
function getSystemPrompt() {
  return _ctx.globalState.get(SYSTEM_PROMPT_KEY, "");
}

/**
 * @param {string} prompt
 */
async function setSystemPrompt(prompt) {
  await _ctx.globalState.update(SYSTEM_PROMPT_KEY, prompt);
}

/**
 * @returns {Record<string, boolean>}
 */
function getToolSettings() {
  return _ctx.globalState.get(TOOLS_KEY, {});
}

/**
 * @param {string} toolName
 * @param {boolean} enabled
 */
async function setToolEnabled(toolName, enabled) {
  const tools = getToolSettings();
  tools[toolName] = enabled;
  await _ctx.globalState.update(TOOLS_KEY, tools);
}

/**
 * Per-tool approval mode overrides.
 * Map of toolName -> "auto" | "ask" | "deny". Missing entries fall back
 * to the default derived from the tool's risk classification.
 * @returns {Record<string, "auto"|"ask"|"deny">}
 */
function getToolApprovalModes() {
  return _ctx.globalState.get(APPROVAL_MODES_KEY, {});
}

/**
 * Set or clear the approval mode override for a tool.
 * @param {string} toolName
 * @param {"auto"|"ask"|"deny"} mode
 */
async function setToolApprovalMode(toolName, mode) {
  const modes = getToolApprovalModes();
  modes[toolName] = mode;
  await _ctx.globalState.update(APPROVAL_MODES_KEY, modes);
}

/**
 * Maximum number of concurrently running sub-agents.
 * @returns {number}
 */
function getMaxSimultaneousAgents() {
  const value = _ctx.globalState.get(MAX_SIMULTANEOUS_AGENTS_KEY, DEFAULT_MAX_SIMULTANEOUS_AGENTS);
  if (!Number.isInteger(value)) return DEFAULT_MAX_SIMULTANEOUS_AGENTS;
  return Math.min(MAX_SIMULTANEOUS_AGENTS, Math.max(MIN_SIMULTANEOUS_AGENTS, value));
}

/**
 * Set the maximum number of concurrently running sub-agents. Values are clamped
 * to the supported range so invalid settings cannot disable the safety limit.
 * @param {number} value
 */
async function setMaxSimultaneousAgents(value) {
  const numericValue = Number(value);
  const normalized = Number.isFinite(numericValue)
    ? Math.min(MAX_SIMULTANEOUS_AGENTS, Math.max(MIN_SIMULTANEOUS_AGENTS, Math.floor(numericValue)))
    : DEFAULT_MAX_SIMULTANEOUS_AGENTS;
  await _ctx.globalState.update(MAX_SIMULTANEOUS_AGENTS_KEY, normalized);
}

/**
 * Whether completed sub-agent tabs should close automatically.
 * @returns {boolean}
 */
function getAutoCloseAgents() {
  return _ctx.globalState.get(AUTO_CLOSE_AGENTS_KEY) === true;
}

/**
 * @param {boolean} enabled
 */
async function setAutoCloseAgents(enabled) {
  await _ctx.globalState.update(AUTO_CLOSE_AGENTS_KEY, enabled === true);
}

/**
 * Per-MCP-server approval mode overrides.
 * Map of serverId -> "auto" | "ask" | "deny". Missing entries fall back
 * to "ask" (MCP tools are classified as dangerous). Applies to every
 * tool exposed by the server; per-tool overrides do not apply to MCP.
 * @returns {Record<string, "auto"|"ask"|"deny">}
 */
function getMcpApprovalModes() {
  return _ctx.globalState.get(MCP_APPROVAL_MODES_KEY, {});
}

/**
 * Set the approval mode override for an MCP server.
 * @param {string} serverId
 * @param {"auto"|"ask"|"deny"} mode
 */
async function setMcpApprovalMode(serverId, mode) {
  const modes = getMcpApprovalModes();
  modes[serverId] = mode;
  await _ctx.globalState.update(MCP_APPROVAL_MODES_KEY, modes);
}

/**
 * Remove any stored approval mode for an MCP server (e.g. on delete).
 * @param {string} serverId
 */
async function clearMcpApprovalMode(serverId) {
  const modes = getMcpApprovalModes();
  if (modes[serverId] === undefined) return;
  delete modes[serverId];
  await _ctx.globalState.update(MCP_APPROVAL_MODES_KEY, modes);
}

/**
 * @returns {Record<string, boolean>}
 */
function getContextFlags() {
  return _ctx.globalState.get(CONTEXT_KEY, {});
}

/**
 * @param {string} flag
 * @param {boolean} enabled
 */
async function setContextFlag(flag, enabled) {
  const flags = getContextFlags();
  flags[flag] = enabled;
  await _ctx.globalState.update(CONTEXT_KEY, flags);
}

/** @returns {boolean} */
function getUseAgentsMd() {
  return _ctx.globalState.get("cce.useAgentsMd", true);
}
/** @param {boolean} v */
async function setUseAgentsMd(v) {
  await _ctx.globalState.update("cce.useAgentsMd", v);
}
/** @returns {string} */
function getAgentsMdPath() {
  return _ctx.globalState.get("cce.agentsMdPath", "AGENTS.md");
}
/** @param {string} v */
async function setAgentsMdPath(v) {
  await _ctx.globalState.update("cce.agentsMdPath", v);
}

/**
 * @returns {Session[]}
 */
function getSessions() {
  return _getMemento().get(SESSIONS_KEY, []);
}

// NOTE: there is deliberately no `setSessions(wholeArray)` writer. Several
// chats can save at the same time, and a blind whole-array write would drop
// another chat's save (or resurrect a session it deleted). Every writer goes
// through `mutateSessions`, which serializes the read-modify-write.

/**
 * Serialized read-modify-write over the stored session array.
 *
 * Every writer (any chat saving its own session, the settings panel deleting
 * one, expiry cleanup) goes through this queue so concurrent saves cannot drop
 * one another's writes — the whole array is rewritten on each save.
 *
 * @param {(sessions: Session[]) => (Session[] | void)} fn - Mutate in place or return a new array.
 * @returns {Promise<Session[]>} The persisted array.
 */
function mutateSessions(fn) {
  return sessionStore.mutateSessions(_getMemento(), SESSIONS_KEY, fn);
}

/**
 * @returns {string}
 */
function getCurrentSessionId() {
  return _getMemento().get(CURRENT_SESSION_KEY, "");
}

/**
 * @param {string} id
 */
async function setCurrentSessionId(id) {
  await _getMemento().update(CURRENT_SESSION_KEY, id);
}

/**
 * Max age in days before sessions are auto-deleted. 0 = never.
 * Stored in globalState so it applies everywhere.
 * @returns {number}
 */
function getSessionsMaxAge() {
  return _ctx.globalState.get(SESSIONS_MAX_AGE_KEY, 0);
}

/**
 * @param {number} age - days (0 = never)
 */
async function setSessionsMaxAge(age) {
  await _ctx.globalState.update(SESSIONS_MAX_AGE_KEY, age);
}

/**
 * Return all sessions from BOTH scopes, each tagged with its origin.
 * Workspace sessions are only included when a workspace/folder is open.
 * @returns {Array<Session & { scope: "global" | "workspace" }>}
 */
function getAllSessions() {
  /** @type {Session[]} */
  const globalRaw = _ctx.globalState.get(SESSIONS_KEY, []) || [];
  const globalSessions = globalRaw.map((s) => /** @type {Session & { scope: "global" }} */ ({ ...s, scope: "global" }));
  const hasWorkspace = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0;
  if (!hasWorkspace) {
    return globalSessions;
  }
  /** @type {Session[]} */
  const workspaceRaw = _ctx.workspaceState.get(SESSIONS_KEY, []) || [];
  const workspaceSessions = workspaceRaw.map((s) => /** @type {Session & { scope: "workspace" }} */ ({ ...s, scope: "workspace" }));
  // Merge: workspace sessions first (most relevant), then global
  return [...workspaceSessions, ...globalSessions];
}

/**
 * Select roots and remove their subtrees from the latest stored sessions inside
 * one queued mutation. Report only IDs actually removed from this memento.
 * @param {vscode.Memento} memento
 * @param {(sessions: Session[]) => Iterable<string>} selectRoots
 * @returns {Promise<string[]>}
 */
async function _deleteSessionSubtrees(memento, selectRoots) {
  const deletedIds = new Set();
  await sessionStore.mutateSessions(memento, SESSIONS_KEY, (sessions) => {
    const ids = sessionStore.collectSessionSubtreeIds(sessions, selectRoots(sessions));
    return sessions.filter((session) => {
      if (!session || !ids.has(session.id)) return true;
      deletedIds.add(session.id);
      return false;
    });
  });
  return [...deletedIds];
}

/**
 * Delete a session and all descendants in its scope.
 * @param {string} sessionId
 * @param {"global"|"workspace"} [scope] - Defaults to the current session memento.
 * @returns {Promise<string[]>} IDs removed from storage.
 */
function deleteSession(sessionId, scope) {
  const memento = scope === undefined ? _getMemento() : scope === "workspace" ? _ctx.workspaceState : _ctx.globalState;
  return _deleteSessionSubtrees(memento, () => [sessionId]);
}

/**
 * Delete expired sessions and their descendants in global storage and, when
 * open, the current workspace. A recent descendant does not keep a root alive.
 * @returns {Promise<string[]>} Unique IDs removed from storage.
 */
async function deleteExpiredSessions() {
  const maxAge = getSessionsMaxAge();
  if (!Number.isFinite(maxAge) || maxAge <= 0) return [];
  const cutoff = Date.now() - maxAge * 86400000;
  /** @param {Session[]} sessions */
  const expiredIds = (sessions) => sessions
    // As before, discard sessions without a valid timestamp too.
    .filter((session) => session && !(new Date(session.updatedAt).getTime() >= cutoff))
    .map((session) => session.id);

  /** @type {vscode.Memento[]} */
  const mementos = [_ctx.globalState];
  if (_getMemento() === _ctx.workspaceState) mementos.push(_ctx.workspaceState);
  const deleted = await Promise.all(mementos.map((memento) => _deleteSessionSubtrees(memento, expiredIds)));
  return [...new Set(deleted.flat())];
}

/**
 * @typedef {Object} Session
 * @property {string} id
 * @property {string} [parentSessionId] - Parent session in the same memento.
 * @property {string} title
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {Array<import("../context/estimate").ConversationMessage>} messages
 * @property {string} [summary] - Rolling summary of compacted messages
 * @property {number} [summaryTurns] - Number of user turns covered by the summary
 * @property {number} [summaryCoversUpTo] - Number of leading conversation messages covered by the summary (non-destructive compaction)
 * @property {string} [modelId] - Model chosen for this chat (per-chat model selection)
 * @property {string} [reasoningEffort] - Explicit chat override; absent means use the model's default.
 */

/**
 * @typedef {Object} CompactionSettings
 * @property {"off"|"auto"|"ask"} mode
 * @property {number} threshold - Trigger threshold in tokens
 * @property {number} keepTurns - Number of recent user turns kept verbatim in the model view
 */

/**
 * @returns {CompactionSettings}
 */
function getCompaction() {
  /** @type {Partial<CompactionSettings>} */
  const cfg = _ctx.globalState.get(COMPACTION_KEY, {});
  return {
    mode: cfg.mode === "auto" || cfg.mode === "ask" ? cfg.mode : "off",
    threshold: typeof cfg.threshold === "number" && cfg.threshold > 0 ? cfg.threshold : 300000,
    keepTurns: typeof cfg.keepTurns === "number" && cfg.keepTurns > 0 ? cfg.keepTurns : 2,
  };
}

/**
 * @param {Partial<CompactionSettings>} cfg
 */
async function setCompaction(cfg) {
  const current = getCompaction();
  const next = {
    mode: cfg && (cfg.mode === "auto" || cfg.mode === "ask") ? cfg.mode : "off",
    threshold: cfg && typeof cfg.threshold === "number" && cfg.threshold > 0 ? cfg.threshold : current.threshold,
    keepTurns: cfg && typeof cfg.keepTurns === "number" && cfg.keepTurns > 0 ? cfg.keepTurns : current.keepTurns,
  };
  await _ctx.globalState.update(COMPACTION_KEY, next);
}

/**
 * Read the global reasoning defaults, falling back to the previous default
 * effort if no valid configuration has been saved.
 * @returns {import('./reasoning').ReasoningConfig}
 */
function getReasoningDefaults() {
  const stored = _ctx.globalState.get(REASONING_DEFAULTS_KEY);
  if (stored !== undefined) {
    try {
      return parseReasoningConfig(stored);
    } catch {
      // Keep the settings and chat usable if persisted defaults are invalid.
    }
  }
  return getBuiltinReasoningDefaults(_ctx.globalState.get(REASONING_EFFORT_KEY));
}

/**
 * Validate and persist global reasoning defaults without rewriting the legacy effort.
 * @param {unknown} config
 * @returns {Promise<void>}
 */
async function setReasoningDefaults(config) {
  await _ctx.globalState.update(REASONING_DEFAULTS_KEY, parseReasoningConfig(config));
}

/**
 * @typedef {Object} McpServer
 * @property {string} id       - Unique config ID
 * @property {string} name     - Display name
 * @property {string} [url]    - Server URL (for HTTP transport)
 * @property {Record<string, string>} [headers] - Optional HTTP headers
 * @property {string} [command] - Shell command to spawn (for stdio transport)
 * @property {string[]} [args]  - Arguments for the command
 * @property {boolean} [enabled] - Whether the server is active
 */

/**
 * @returns {McpServer[]}
 */
function getMcpServers() {
  return _ctx.globalState.get(MCP_KEY, []);
}

/**
 * @param {McpServer[]} servers
 */
async function setMcpServers(servers) {
  await _ctx.globalState.update(MCP_KEY, servers);
}

module.exports = { init, getModels, setModels, getDefaultModel, setDefaultModel, getApiKey, setApiKey, getSystemPrompt, setSystemPrompt, getToolSettings, setToolEnabled, getToolApprovalModes, setToolApprovalMode, getMaxSimultaneousAgents, setMaxSimultaneousAgents, getAutoCloseAgents, setAutoCloseAgents, getMcpApprovalModes, setMcpApprovalMode, clearMcpApprovalMode, getContextFlags, setContextFlag, getUseAgentsMd, setUseAgentsMd, getAgentsMdPath, setAgentsMdPath, getSessions, mutateSessions, getCurrentSessionId, setCurrentSessionId, getSessionsMaxAge, setSessionsMaxAge, getAllSessions, deleteSession, deleteExpiredSessions, getReasoningDefaults, setReasoningDefaults, getMcpServers, setMcpServers, getCompaction, setCompaction };


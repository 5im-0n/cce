/**
 * Per-chat model and reasoning-effort resolution.
 *
 * Every chat (sidebar or editor tab) remembers its own model and effort on
 * the session it is attached to. These helpers decide what a chat should use
 * given the session's stored values, the global default and the models that
 * currently exist — without touching `vscode` or any storage, so the rules are
 * unit-testable.
 */

const { parseReasoningConfig } = require("../config/reasoning");

/**
 * @typedef {Object} ModelIdentity
 * @property {string} id
 * @property {string} name
 */

/**
 * Pick the model a chat should use.
 *
 * Priority: the chat's own model (if it still exists) → the persisted global
 * default (if it still exists) → the first configured model → "".
 *
 * @param {Array<ModelIdentity>} models - Configured models, in display order.
 * @param {string} [sessionModelId] - Model stored on the chat's session.
 * @param {string} [defaultModelId] - Persisted global default.
 * @returns {string} A model id present in `models`, or "" when none exist.
 */
function resolveModelId(models, sessionModelId, defaultModelId) {
  const list = Array.isArray(models) ? models : [];
  if (list.length === 0) return "";
  if (sessionModelId && list.some((m) => m.id === sessionModelId)) return sessionModelId;
  if (defaultModelId && list.some((m) => m.id === defaultModelId)) return defaultModelId;
  return list[0].id;
}

/** @typedef {import('../config/reasoning').ReasoningConfig} ReasoningConfig */

/**
 * Choose the active model's list, or use the shared one. Only OpenAI-compatible
 * models use the chat reasoning selector.
 * @param {import('../config/Settings').ModelConfig | undefined} model
 * @param {ReasoningConfig} shared
 * @returns {ReasoningConfig | null}
 */
function getModelReasoning(model, shared) {
  if (!model || model.provider !== "openai") return null;
  if (model.reasoning) {
    try {
      return parseReasoningConfig(model.reasoning);
    } catch {
      // An invalid stored model override can still inherit the shared defaults.
    }
  }
  return shared;
}

/**
 * Use the chat override if the active model supports it, otherwise use its default.
 * @param {ReasoningConfig | null} config
 * @param {string} [sessionEffort]
 * @returns {{ effort: string, override: string }} Empty override means use default.
 */
function resolveEffort(config, sessionEffort) {
  const override = sessionEffort && config?.levels.includes(sessionEffort) ? sessionEffort : "";
  return { effort: override || config?.defaultEffort || "off", override };
}

module.exports = { resolveModelId, getModelReasoning, resolveEffort };

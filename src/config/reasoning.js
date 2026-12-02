/** @type {readonly string[]} */
const BASE_REASONING_LEVELS = Object.freeze(["off", "low", "medium", "high", "max"]);

/**
 * @typedef {Object} ReasoningConfig
 * @property {string[]} levels - Ordered, case-sensitive API values.
 * @property {string} defaultEffort - One of the listed values.
 */

/**
 * Validate reasoning settings received from the webview or storage. Labels are
 * API values, so only surrounding whitespace is trimmed; case is preserved.
 * @param {unknown} config
 * @returns {ReasoningConfig}
 */
function parseReasoningConfig(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Enter a list of reasoning levels and select a default.");
  }
  const { levels, defaultEffort } = /** @type {{levels?: unknown, defaultEffort?: unknown}} */ (config);
  if (!Array.isArray(levels) || levels.length === 0) {
    throw new Error("Enter at least one reasoning level.");
  }
  const values = new Set();
  for (const level of levels) {
    if (typeof level !== "string" || !level.trim() || /[\r\n]/.test(level.trim())) {
      throw new Error("Each reasoning level must be a non-empty value on one line.");
    }
    const value = level.trim();
    if (values.has(value)) throw new Error("Reasoning levels must be unique.");
    values.add(value);
  }
  if (typeof defaultEffort !== "string" || !values.has(defaultEffort.trim())) {
    throw new Error("Select a default from the list of reasoning levels.");
  }
  return { levels: [...values], defaultEffort: defaultEffort.trim() };
}

/**
 * Return the initial shared settings, preserving the legacy default if valid.
 * @param {string} [legacyEffort]
 * @returns {ReasoningConfig}
 */
function getBuiltinReasoningDefaults(legacyEffort) {
  return {
    levels: [...BASE_REASONING_LEVELS],
    defaultEffort: legacyEffort && BASE_REASONING_LEVELS.includes(legacyEffort) ? legacyEffort : "medium",
  };
}

module.exports = { BASE_REASONING_LEVELS, parseReasoningConfig, getBuiltinReasoningDefaults };

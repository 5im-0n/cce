/**
 * Token throughput meter for a single model request.
 *
 * Providers do not report exact usage while streaming, so the rate is
 * estimated the same way the context budget is (chars / 4, see
 * `src/context/estimate.js`) over the time the request actually produced
 * tokens: from the first streamed token to the last one, which is pure
 * generation speed without time-to-first-token or tool/approval waits. A
 * request that yields a single chunk (or does not stream at all) has no
 * generation window, so the whole request time is the only interval left.
 *
 * Pure module (no vscode dependency) so it can run under `node --test`
 * without an extension host.
 */

const { estimateTextTokens } = require("../context/estimate");

const DEFAULT_REPORT_INTERVAL_MS = 250;

/**
 * Estimated tokens in one tool call: the JSON arguments plus the call
 * envelope. Uses the same formula as `estimateToolCallTokens` in
 * `src/context/estimate.js`, but only depends on `estimateTextTokens`.
 * @param {{ function?: { arguments?: string } }} tc
 * @returns {number}
 */
function estimateToolCallCost(tc) {
  const args = tc && tc.function && typeof tc.function.arguments === "string" ? tc.function.arguments : "";
  return estimateTextTokens(args) + 4;
}

/**
 * @typedef {Object} ThroughputSample
 * @property {number} tokens - estimated tokens produced by this request so far
 * @property {number} durationMs - measured generation time, in milliseconds
 * @property {number} tokensPerSecond - rounded to one decimal
 */

/**
 * Create a meter for one model request. Start it right before the request is
 * sent; feed it streamed text (`add`), then the final tool calls
 * (`addToolCalls`), and read the result with `liveSample` while streaming and
 * `final` once the request has settled.
 *
 * @param {Object} [options]
 * @param {() => number} [options.now] - clock in milliseconds (injectable for tests)
 * @param {(text: string) => number} [options.countTokens] - token estimator for streamed text
 * @param {number} [options.reportIntervalMs] - minimum gap between live samples
 * @returns {{
 *   add: (text: string) => void,
 *   addToolCalls: (toolCalls: Array<any> | undefined) => void,
 *   liveSample: () => ThroughputSample | null,
 *   final: () => ThroughputSample | null,
 * }}
 */
function createTokenMeter(options = {}) {
  const now = typeof options.now === "function" ? options.now : Date.now;
  const countTokens = typeof options.countTokens === "function" ? options.countTokens : estimateTextTokens;
  const reportIntervalMs =
    Number.isFinite(options.reportIntervalMs) && options.reportIntervalMs > 0
      ? options.reportIntervalMs
      : DEFAULT_REPORT_INTERVAL_MS;

  const startedAt = now();
  /** @type {number | null} */
  let firstTokenAt = null;
  /** @type {number | null} */
  let lastTokenAt = null;
  let tokens = 0;
  /** @type {number | null} */
  let lastLiveAt = null;

  /**
   * @param {number} count
   * @returns {void}
   */
  function record(count) {
    if (!Number.isFinite(count) || count <= 0) return;
    const at = now();
    if (firstTokenAt === null) firstTokenAt = at;
    lastTokenAt = at;
    tokens += count;
  }

  /**
   * Current measurement, or null before a token has been seen (or when the
   * request was too instantaneous to time).
   * @returns {ThroughputSample | null}
   */
  function sample() {
    if (tokens <= 0 || lastTokenAt === null) return null;
    // A real stream has a window between its first and last chunk; that is the
    // generation speed. A single chunk (or a non-streaming provider) leaves
    // only the time since the request started.
    const from = firstTokenAt !== null && lastTokenAt > firstTokenAt ? firstTokenAt : startedAt;
    const durationMs = lastTokenAt - from;
    if (!(durationMs > 0)) return null;
    const tokensPerSecond = Math.round((tokens / (durationMs / 1000)) * 10) / 10;
    return { tokens, durationMs, tokensPerSecond };
  }

  return {
    /**
     * Record streamed text: visible content or reasoning tokens.
     * @param {string} text
     */
    add(text) {
      if (typeof text !== "string" || text.length === 0) return;
      record(countTokens(text));
    },

    /**
     * Record the tool-call payloads the model produced for this request.
     * They accumulate into the final count; there is no streaming callback
     * for them, so they can only be attributed at the end.
     * @param {Array<any>} [toolCalls]
     */
    addToolCalls(toolCalls) {
      if (!Array.isArray(toolCalls) || toolCalls.length === 0) return;
      let count = 0;
      for (const tc of toolCalls) count += estimateToolCallCost(tc);
      record(count);
    },

    /**
     * A measurement to push to the UI while streaming, or null when the
     * request is too young or the previous live sample is too recent.
     * @returns {ThroughputSample | null}
     */
    liveSample() {
      const current = sample();
      if (!current) return null;
      // An early burst can produce a wild rate; wait a reporting interval
      // before showing the first live number.
      if (current.durationMs < reportIntervalMs) return null;
      if (lastLiveAt !== null && lastTokenAt - lastLiveAt < reportIntervalMs) return null;
      lastLiveAt = lastTokenAt;
      return current;
    },

    /**
     * The measurement to keep in the UI once the request settles (finished,
     * stopped or failed). Null when nothing was measured.
     * @returns {ThroughputSample | null}
     */
    final() {
      return sample();
    },
  };
}

module.exports = { createTokenMeter, DEFAULT_REPORT_INTERVAL_MS };

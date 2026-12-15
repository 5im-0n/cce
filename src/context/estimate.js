/**
 * Token estimation helpers.
 *
 * These are rough heuristics — good enough to trigger compaction before the
 * API rejects the request, not exact tokenizers. Text counts as ~4 chars per
 * token; images count as a base cost plus a size-proportional cost, since
 * providers downscale images before encoding them.
 *
 * Pure module (no vscode dependency) so it can run under `node --test`
 * without an extension host.
 */

/**
 * @typedef {Object} ContentPart
 * @property {"text" | "image_url"} [type]
 * @property {string} [text]
 * @property {{ url?: string }} [image_url]
 */

/**
 * @typedef {Omit<import("../tools/background-jobs").BackgroundJob, "status"> & {status: import("../tools/background-jobs").BackgroundJob["status"] | "interrupted"}} ArchivedJob
 */

/**
 * @typedef {Object} ConversationMessage
 * @property {string} role
 * @property {string | Array<ContentPart> | null | undefined} [content]
 * @property {string} [id] - stable id on user messages, used by the edit feature
 * @property {string} [turnId] - unique revision of a user turn, replaced when it is edited
 * @property {boolean} [synthetic] - app-written user-role message (background command completion report), not a human turn
 * @property {string} [jobId] - background job a synthetic completion report belongs to
 * @property {Array<{ id: string, name: string, dataUrl: string, size: number, warning: boolean }>} [images]
 * @property {Array<{ id: string, type?: string, function: { name: string, arguments: string } }>} [tool_calls] - tool-call payload on assistant messages
 * @property {string} [tool_call_id] - which tool call a tool result answers
 * @property {Array<{ job: ArchivedJob, args: string, turnId?: string }>} [backgroundJobCards] - persisted shell snapshots
 * @property {boolean} [notice] - transcript furniture (a retention marker), rendered as a notice line rather than a message
 * @property {number} [removedRounds] - how many tool rounds a notice marker stands in for
 */

/**
 * Estimate the token count of a text string (chars / 4).
 * @param {string} text
 * @returns {number}
 */
function estimateTextTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Estimate the token cost of an attached image.
 * Images are downscaled by providers, so a base cost plus a linear
 * size-based cost stays in the right order of magnitude.
 * @param {{ size?: number, dataUrl?: string }} image
 * @returns {number}
 */
function estimateImageTokens(image) {
  let bytes = image.size || 0;
  if (!bytes && image.dataUrl) {
    // dataUrl is "data:<mime>;base64,<payload>" — payload chars × 3/4 = bytes
    const comma = image.dataUrl.indexOf(",");
    const payload = comma >= 0 ? image.dataUrl.length - comma - 1 : 0;
    bytes = Math.floor((payload * 3) / 4);
  }
  return Math.ceil(500 + bytes / 2048);
}

/**
 * Estimate the token count of a tool call: the JSON arguments text plus a
 * small fixed overhead for the call envelope (id, name, role).
 * @param {{ function?: { arguments?: string } }} tc
 * @returns {number}
 */
function estimateToolCallTokens(tc) {
  const args = tc && tc.function && typeof tc.function.arguments === "string" ? tc.function.arguments : "";
  return estimateTextTokens(args) + 4;
}

/**
 * Estimate the token count of a single conversation message.
 * @param {ConversationMessage} msg
 * @returns {number}
 */
function estimateMessageTokens(msg) {
  // Job cards and follow-up replies are UI history. Legacy completion entries
  // may contain raw output; only budgeted metadata derived from cards is sent.
  if (msg.role === "background_completion" || msg.role === "background_job_cards" || msg.role === "background_followup") return 0;
  let tokens = estimateTextTokens(typeof msg.content === "string" ? msg.content : "");
  for (const img of msg.images || []) {
    tokens += estimateImageTokens(img);
  }
  for (const tc of msg.tool_calls || []) {
    tokens += estimateToolCallTokens(tc);
  }
  return tokens;
}

/**
 * Estimate the total token count of an array of chat messages (system prompt,
 * conversation history, tool rounds).
 * @param {ConversationMessage[]} messages
 * @returns {number}
 */
function estimateMessages(messages) {
  let tokens = 0;
  for (const m of messages) tokens += estimateMessageTokens(m);
  return tokens;
}

/**
 * Estimate the total request size: system prompt + optional rolling summary
 * + conversation messages.
 * @param {string} systemPrompt
 * @param {ConversationMessage[]} messages
 * @param {string} [summary]
 * @returns {number}
 */
function estimateRequestTokens(systemPrompt, messages, summary) {
  let tokens = estimateTextTokens(systemPrompt);
  if (summary) tokens += estimateTextTokens(summary);
  for (const m of messages) {
    tokens += estimateMessageTokens(m);
  }
  return tokens;
}

/**
 * Format a token count for display: 1500 -> "1.5K", 1048576 -> "1.05M".
 * @param {number} n
 * @returns {string}
 */
function formatTokenCount(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return Math.round(n / 1e3) + "K";
  return String(n);
}

module.exports = { estimateTextTokens, estimateImageTokens, estimateMessageTokens, estimateToolCallTokens, estimateRequestTokens, estimateMessages, formatTokenCount };

const Settings = require("../config/Settings");
const processManager = require("./processManager");
const { httpRpcCall, mcpError } = require("./http");
const { abortReason } = require("../chat/abort");

/** @typedef {import('../config/Settings').McpServer} McpServer */
/** @typedef {{ name: string, description?: string, inputSchema?: object }} McpToolInfo */
/** @typedef {{ tools: McpToolInfo[], nextCursor?: string }} McpToolPage */
/** @typedef {{ content?: Array<{ type: string, text?: string }> }} McpCallResult */

/** @param {any} result @returns {result is McpToolPage} */
function isToolPage(result) {
  return Array.isArray(result?.tools) && result.tools.every(tool =>
    typeof tool?.name === "string" && !!tool.name.trim()) &&
    (result.nextCursor === undefined || typeof result.nextCursor === "string");
}

/**
 * Discover one server's tools; throw a safe error with optional host-only HTTP diagnostics.
 * An aborted `signal` (chat Stop) rejects at once with the signal's abort
 * reason instead of a server error, so cancellation is never reported as a
 * broken server.
 * @param {McpServer} server
 * @param {{ captureDiagnostics?: boolean, signal?: AbortSignal }} [options]
 * @returns {Promise<McpToolInfo[]>}
 */
async function discoverMcpTools(server, { captureDiagnostics = false, signal } = {}) {
  /** @type {McpToolInfo[]} */
  const tools = [];
  const seenCursors = new Set();
  let cursor;
  do {
    if (signal?.aborted) throw abortReason(signal);
    const params = cursor ? { cursor } : {};
    /** @param {any} result */
    const validatePage = result => isToolPage(result) && !seenCursors.has(result.nextCursor);
    /** @type {McpToolPage} */
    let page;
    if (server.command) {
      try {
        page = await processManager.sendRequest(server.id, "tools/list", params, signal);
      } catch (err) {
        // A cancelled chat is not a stdio failure: keep the abort visible.
        if (signal?.aborted) throw abortReason(signal);
        // Only propagate messages created locally by the process manager, not
        // arbitrary server errors (the raw process log is kept separately).
        throw mcpError(err instanceof Error ? err.message : "MCP stdio request failed.");
      }
      if (signal?.aborted) throw abortReason(signal);
      if (!validatePage(page)) throw mcpError("MCP server returned an invalid tools list or repeated a pagination cursor.");
    } else {
      page = await httpRpcCall(server, "tools/list", params, captureDiagnostics, validatePage, signal);
      if (signal?.aborted) throw abortReason(signal);
    }
    for (const tool of page.tools) {
      tools.push({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: tool.inputSchema,
      });
    }
    cursor = page.nextCursor;
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return tools;
}

/**
 * Collect tools for a chat turn. A failing server never hides tools from another.
 * When `signal` aborts, every in-flight discovery is cancelled and a cancelled
 * server is not reported to `onFailure`: Stop is not a broken MCP server.
 * @param {(server: McpServer, message: string) => void} [onFailure]
 * @param {AbortSignal} [signal] - chat turn cancellation
 * @returns {Promise<import('../tools/definitions').ToolDefinition[]>}
 */
async function fetchMcpTools(onFailure, signal) {
  if (signal?.aborted) throw abortReason(signal);
  const servers = Settings.getMcpServers().filter(server => server.enabled !== false);
  const perServer = await Promise.all(servers.map(async server => {
    try {
      const tools = await discoverMcpTools(server, { signal });
      return tools.map(tool => ({
        type: /** @type {const} */ ("function"),
        function: {
          name: `mcp__${server.id}__${tool.name}`,
          description: tool.description || "",
          parameters: tool.inputSchema || { type: "object", properties: {} },
        },
      }));
    } catch (error) {
      // Cancellation is the caller's own doing, not a server failure.
      if (signal?.aborted) return [];
      onFailure?.(server, error instanceof Error ? error.message : "Discovery failed.");
      return [];
    }
  }));
  if (signal?.aborted) throw abortReason(signal);
  return perServer.flat();
}

/**
 * Call one MCP tool. Server failures come back as an "MCP error: …" result
 * for the model, but cancellation (`signal` aborted by Stop) is rethrown so
 * the chat loop can stop the turn instead of reporting an error the model
 * might retry.
 * @param {string} serverId
 * @param {string} toolName
 * @param {object} args
 * @param {AbortSignal} [signal] - chat turn cancellation
 * @returns {Promise<string>}
 */
async function callMcpTool(serverId, toolName, args, signal) {
  if (signal?.aborted) throw abortReason(signal);
  const server = Settings.getMcpServers().find(s => s.id === serverId && s.enabled !== false);
  if (!server) return "Error: MCP server not found or disabled.";

  /** @type {McpCallResult} */
  let result;
  const params = { name: toolName, arguments: args };
  try {
    result = server.command
      ? await processManager.sendRequest(server.id, "tools/call", params, signal)
      : await httpRpcCall(server, "tools/call", params, false, value => value !== null && typeof value === "object", signal);
  } catch (err) {
    if (signal?.aborted) throw abortReason(signal);
    return "MCP error: " + (err instanceof Error ? err.message : String(err));
  }
  return (result?.content || [])
    .map(c => c.type === "text" ? c.text : JSON.stringify(c)).join("\n") || "(no output)";
}

module.exports = { discoverMcpTools, fetchMcpTools, callMcpTool };

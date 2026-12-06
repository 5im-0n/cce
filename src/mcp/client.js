const Settings = require("../config/Settings");
const processManager = require("./processManager");
const { httpRpcCall, mcpError } = require("./http");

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
 * @param {McpServer} server
 * @param {{ captureDiagnostics?: boolean }} [options]
 * @returns {Promise<McpToolInfo[]>}
 */
async function discoverMcpTools(server, { captureDiagnostics = false } = {}) {
  /** @type {McpToolInfo[]} */
  const tools = [];
  const seenCursors = new Set();
  let cursor;
  do {
    const params = cursor ? { cursor } : {};
    /** @param {any} result */
    const validatePage = result => isToolPage(result) && !seenCursors.has(result.nextCursor);
    /** @type {McpToolPage} */
    let page;
    if (server.command) {
      try {
        page = await processManager.sendRequest(server.id, "tools/list", params);
      } catch (err) {
        // Only propagate messages created locally by the process manager, not
        // arbitrary server errors (the raw process log is kept separately).
        throw mcpError(err instanceof Error ? err.message : "MCP stdio request failed.");
      }
      if (!validatePage(page)) throw mcpError("MCP server returned an invalid tools list or repeated a pagination cursor.");
    } else {
      page = await httpRpcCall(server, "tools/list", params, captureDiagnostics, validatePage);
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
 * @param {(server: McpServer, message: string) => void} [onFailure]
 * @returns {Promise<import('../tools/definitions').ToolDefinition[]>}
 */
async function fetchMcpTools(onFailure) {
  const servers = Settings.getMcpServers().filter(server => server.enabled !== false);
  const perServer = await Promise.all(servers.map(async server => {
    try {
      const tools = await discoverMcpTools(server);
      return tools.map(tool => ({
        type: /** @type {const} */ ("function"),
        function: {
          name: `mcp__${server.id}__${tool.name}`,
          description: tool.description || "",
          parameters: tool.inputSchema || { type: "object", properties: {} },
        },
      }));
    } catch (error) {
      onFailure?.(server, error instanceof Error ? error.message : "Discovery failed.");
      return [];
    }
  }));
  return perServer.flat();
}

/**
 * @param {string} serverId
 * @param {string} toolName
 * @param {object} args
 * @returns {Promise<string>}
 */
async function callMcpTool(serverId, toolName, args) {
  const server = Settings.getMcpServers().find(s => s.id === serverId && s.enabled !== false);
  if (!server) return "Error: MCP server not found or disabled.";

  /** @type {McpCallResult} */
  let result;
  const params = { name: toolName, arguments: args };
  try {
    result = server.command
      ? await processManager.sendRequest(server.id, "tools/call", params)
      : await httpRpcCall(server, "tools/call", params, false, value => value !== null && typeof value === "object");
  } catch (err) {
    return "MCP error: " + (err instanceof Error ? err.message : String(err));
  }
  return (result?.content || [])
    .map(c => c.type === "text" ? c.text : JSON.stringify(c)).join("\n") || "(no output)";
}

module.exports = { discoverMcpTools, fetchMcpTools, callMcpTool };

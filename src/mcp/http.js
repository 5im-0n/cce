const { randomUUID } = require("node:crypto");
const { abortReason } = require("../chat/abort");

/** @typedef {import('../config/Settings').McpServer} McpServer */

/**
 * A failure has a safe summary for the UI/model and optional host-only details.
 * @param {string} message
 * @param {{ request: string, response: string }} [httpPreview]
 * @param {string} [diagnostics] - Never send this to the webview, model, or logs.
 * @returns {Error & { userMessage: string, httpPreview?: { request: string, response: string }, diagnostics?: string }}
 */
function mcpError(message, httpPreview, diagnostics) {
  return Object.assign(new Error(message), { userMessage: message, httpPreview, diagnostics });
}

/** @param {string} text @param {string} id */
function parseSse(text, id) {
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) continue;
    try {
      const json = JSON.parse(data);
      if (json?.id === id || (json?.id === null && json.error)) return json;
    } catch {
      // Ignore events that are not JSON-RPC responses.
    }
  }
  return undefined;
}

/**
 * Execute one HTTP JSON-RPC request. Capture the failing exchange only for
 * explicitly requested Settings diagnostics; normal chat sees a safe error.
 * @param {McpServer} server
 * @param {string} method
 * @param {object} params
 * @param {boolean} captureDiagnostics
 * @param {(result: any) => boolean} isValidResult
 * @param {AbortSignal} [signal] - caller cancellation (Stop); aborts the request at once
 * @returns {Promise<any>}
 */
async function httpRpcCall(server, method, params, captureDiagnostics, isValidResult, signal) {
  // A cancelled caller must not send the request at all.
  if (signal?.aborted) throw abortReason(signal);
  const id = randomUUID();
  const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  /** @type {[string, string][]} */
  const defaults = [["Content-Type", "application/json"], ["Accept", "application/json, text/event-stream"]];
  /** @type {Map<string, [string, string]>} */
  const byName = new Map();
  for (const [name, value] of [...defaults, ...Object.entries(server.headers || {})]) {
    byName.set(name.toLowerCase(), [name, value]);
  }
  const configured = [...byName.values()];
  /** @type {Headers | undefined} */
  let headers;
  /** @type {Response | undefined} */
  let response;
  let text = "";
  let complete = false;
  let message = "MCP HTTP request failed.";
  const controller = new AbortController();
  const onAbort = () => controller.abort(abortReason(signal));
  signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    if (!server.url) {
      message = "MCP server has no HTTP URL configured.";
      throw new Error(message);
    }
    let url;
    try {
      url = new URL(server.url);
    } catch (error) {
      message = "MCP server has an invalid HTTP URL.";
      throw error;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      message = "MCP URL must use HTTP or HTTPS.";
      throw new Error(message);
    }
    try {
      headers = new Headers(configured);
    } catch (error) {
      message = "MCP server has invalid HTTP headers.";
      throw error;
    }
    // Don't forward configured credentials to a redirect destination.
    response = await fetch(url, { method: "POST", headers, body, signal: controller.signal, redirect: "manual" });
    const sse = /^text\/event-stream\b/i.test(response.headers.get("content-type") || "");
    let envelope;
    if (response.body && (captureDiagnostics || response.ok)) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) {
            text += decoder.decode();
            complete = true;
            break;
          }
          text += decoder.decode(chunk.value, { stream: true });
          if (response.ok && sse && !envelope) {
            const end = Math.max(text.lastIndexOf("\n\n"), text.lastIndexOf("\r\n\r\n"));
            if (end !== -1) envelope = parseSse(text.slice(0, end), id);
            // A successful Streamable HTTP response need not close its stream.
            if (envelope?.id === id && !envelope.error && isValidResult(envelope.result)) return envelope.result;
            if (envelope?.error) message = rpcErrorMessage(envelope.error);
            if (envelope && !captureDiagnostics) break;
          }
        }
      } finally {
        if (!complete) void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } else {
      complete = !response.body;
      if (response.body) void response.body.cancel().catch(() => {});
    }
    if (!response.ok) {
      message = `MCP server returned HTTP ${response.status}.`;
      throw new Error(message);
    }
    if (!envelope) {
      try {
        envelope = JSON.parse(text);
      } catch {
        envelope = parseSse(text, id);
      }
    }
    if (envelope?.error) {
      message = rpcErrorMessage(envelope.error);
      throw new Error(message);
    }
    if (envelope?.id !== id || !isValidResult(envelope.result)) {
      message = "MCP server returned an invalid JSON-RPC result.";
      throw new Error(message);
    }
    return envelope.result;
  } catch (err) {
    // A cancelled chat is not a server failure: propagate the abort so the
    // turn unwinds instead of reporting a timeout or HTTP error.
    if (signal?.aborted) throw abortReason(signal);
    if (controller.signal.aborted) {
      const timeoutMessage = response
        ? `Timed out reading the MCP HTTP response (HTTP ${response.status}).`
        : "MCP HTTP request timed out.";
      message = message === "MCP HTTP request failed." ? timeoutMessage : `${message} ${timeoutMessage}`;
    } else if (response && !response.ok) {
      message = `MCP server returned HTTP ${response.status}.`;
    }
    if (!captureDiagnostics) throw mcpError(message);

    // Redaction is by construction. Remote headers, status text, and body may
    // echo arbitrary secrets; even a custom request header can be a credential.
    const requestPreview = `POST [URL hidden]\n[Header values hidden]\n\nJSON-RPC method: ${method}`;
    const responsePreview = response ? `HTTP ${response.status}\n[Headers and body hidden${complete ? "" : "; response incomplete"}]` : "No HTTP response received.";
    const requestHeaders = headers ? formatHeaders(headers) : configured.map(([key, value]) => `${key}: ${value}`).join("\n");
    const responseText = response
      ? `HTTP ${response.status} ${response.statusText}\n${formatHeaders(response.headers)}\n\n${text}${complete ? "" : "\n\n[Response stream did not complete; all received text is shown above.]"}`
      : "No HTTP response received.";
    const error = err instanceof Error ? `${err.name}: ${err.message}${err.cause ? `\nCause: ${String(err.cause)}` : ""}` : String(err);
    const diagnostics = `${message}\n${error}\n\nHTTP REQUEST\nPOST ${server.url || "(no URL configured)"}\n${requestHeaders}\n\n${body}\n\nHTTP RESPONSE\n${responseText}`;
    throw mcpError(message, { request: requestPreview, response: responsePreview }, diagnostics);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** @param {{ code?: unknown }} error */
function rpcErrorMessage(error) {
  const code = error.code;
  return `MCP server returned a JSON-RPC error${Number.isSafeInteger(code) ? ` (code ${code})` : ""}.`;
}

/** @param {Headers} headers */
function formatHeaders(headers) {
  const lines = [];
  headers.forEach((value, key) => lines.push(`${key}: ${value}`));
  return lines.join("\n");
}

module.exports = { httpRpcCall, mcpError };

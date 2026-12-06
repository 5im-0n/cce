const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const originalLoad = Module._load;
let servers = [];
let client;
try {
  Module._load = function (request, parent, isMain) {
    if (parent?.filename.endsWith("client.js") && request === "../config/Settings") {
      return { getMcpServers: () => servers };
    }
    if (request === "./processManager") return { sendRequest: async () => { throw new Error("Process exited with code 1"); } };
    return originalLoad(request, parent, isMain);
  };
  client = require("../src/mcp/client");
} finally {
  Module._load = originalLoad;
}

const remote = { id: "remote", name: "Remote", url: "https://mcp.example.test/private?key=query-secret", headers: { Authorization: "Bearer request-secret", "X-Unknown": "other-secret" } };
const local = { id: "local", name: "Local", command: "mock" };
const parse = options => JSON.parse(options.body);
const success = (options, result) => Response.json({ jsonrpc: "2.0", id: parse(options).id, result });

test("chat uses the healthy MCP servers even if another fails", async t => {
  servers = [local, remote, { ...remote, id: "disabled", enabled: false }];
  const fetch = t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(parse(options).method, "tools/list");
    return success(options, { tools: [{ name: "sample_tool", description: "Example", inputSchema: { type: "object" } }] });
  });
  const failures = [];
  const tools = await client.fetchMcpTools((server, message) => failures.push([server.id, message]));
  assert.deepEqual(tools, [{ type: "function", function: { name: "mcp__remote__sample_tool", description: "Example", parameters: { type: "object" } } }]);
  assert.deepEqual(failures, [["local", "Process exited with code 1"]]);
  assert.equal(fetch.mock.callCount(), 1);
});

test("HTTP status failure captures entire response text and keeps it out of the preview", async t => {
  const responseBody = "long response: " + "x".repeat(100_000) + " response-secret";
  let sent;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    sent = options.body;
    assert.equal(options.redirect, "manual");
    return new Response(responseBody, { status: 403, statusText: "sensitive-reason", headers: { "set-cookie": "response-token=secret" } });
  });
  await assert.rejects(client.discoverMcpTools(remote, { captureDiagnostics: true }), error => {
    assert.equal(error.userMessage, "MCP server returned HTTP 403.");
    assert.match(error.httpPreview.response, /HTTP 403/);
    const view = JSON.stringify(error.httpPreview);
    for (const secret of ["query-secret", "request-secret", "other-secret", "response-secret", "sensitive-reason", "response-token"]) {
      assert.ok(!view.includes(secret));
    }
    for (const text of [remote.url, "authorization: Bearer request-secret", "x-unknown: other-secret", sent, "HTTP 403 sensitive-reason", "set-cookie: response-token=secret", responseBody]) {
      assert.ok(error.diagnostics.includes(text), `full dump contains ${text.slice(0, 80)}`);
    }
    return true;
  });
  await assert.rejects(client.discoverMcpTools(remote), error => !error.diagnostics && !error.httpPreview);
});

test("JSON-RPC errors in HTTP 200 are not an empty list; a valid empty list is allowed", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url, options) => Response.json({
    jsonrpc: "2.0", id: parse(options).id, error: { code: -32000, message: "Not initialized: private-token" },
  }));
  await assert.rejects(client.discoverMcpTools(remote, { captureDiagnostics: true }), error => {
    assert.match(error.userMessage, /JSON-RPC error \(code -32000\)/);
    assert.doesNotMatch(JSON.stringify(error.httpPreview) + error.message, /private-token/);
    assert.match(error.diagnostics, /Not initialized: private-token/);
    return true;
  });
  fetch.mock.mockImplementation(async (_url, options) => success(options, { tools: [] }));
  assert.deepEqual(await client.discoverMcpTools(remote), []);
});

test("network failure says when no response was received", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("network-secret"); });
  await assert.rejects(client.discoverMcpTools(remote, { captureDiagnostics: true }), error => {
    assert.equal(error.httpPreview.response, "No HTTP response received.");
    assert.match(error.diagnostics, /network-secret/);
    assert.match(error.diagnostics, /No HTTP response received/);
    assert.doesNotMatch(error.message, /network-secret/);
    return true;
  });
});

test("SSE discovery uses the matching JSON-RPC id without waiting for stream closure", async t => {
  const encode = new TextEncoder();
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const id = parse(options).id;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encode.encode("data: {\"id\":\"other\",\"result\":{\"tools\":[]}}\r\n\r\n"));
        controller.enqueue(encode.encode(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [{ name: "first" }], nextCursor: "next" } })}\r\n\r\n`));
      },
      cancel() { cancelled = true; },
    });
    if (parse(options).params.cursor === "next") return success(options, { tools: [{ name: "second" }] });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  });
  const tools = await client.discoverMcpTools(remote, { captureDiagnostics: true });
  assert.deepEqual(tools.map(tool => tool.name), ["first", "second"]);
  assert.equal(cancelled, true);
});

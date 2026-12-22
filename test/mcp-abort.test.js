/**
 * Cancellation of MCP traffic.
 *
 * Stop used to be unable to interrupt MCP discovery or an MCP tool call: the
 * requests had no AbortSignal, so the turn stayed "Thinking…" until the 15 s
 * HTTP timeout or the 30 s stdio timeout expired. These tests pin that an
 * aborted signal cancels the request at once, is never reported as a broken
 * server, and leaves a shared stdio process alive for other chats.
 *
 * Run with: node --test test/mcp-abort.test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");
const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

// processManager pulls in the vscode-backed logger, and the client reads its
// server list from Settings. Stub only those edges while the modules load.
const originalLoad = Module._load;
const log = { appendLine() {} };
let spawnChild = spawn;
let mcpServers = [];

Module._load = function (request, parent, isMain) {
  if (request === "vscode") return { window: { createOutputChannel: () => log } };
  if (request === "child_process" && parent?.filename.endsWith("processManager.js")) {
    return { spawn: (...args) => spawnChild(...args) };
  }
  if (request === "../config/Settings" && parent?.filename.endsWith("client.js")) {
    return { getMcpServers: () => mcpServers };
  }
  return originalLoad(request, parent, isMain);
};

let httpRpcCall;
let pm;
let client;
try {
  ({ httpRpcCall } = require("../src/mcp/http"));
  pm = require("../src/mcp/processManager");
  client = require("../src/mcp/client");
} finally {
  Module._load = originalLoad;
}

/** Serve until the test ends; `handler` decides how each request behaves. */
async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + server.address().port;
}

/** An SSE response that never finishes: only cancellation can settle the call. */
function hang(req, res) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(": keepalive\n\n");
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return predicate();
}

function fakeChild(pid) {
  return Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killed: false,
    kill() {
      this.killed = true;
      return true;
    },
  });
}

// ── HTTP ────────────────────────────────────────────────────

test("aborting an in-flight HTTP MCP request rejects at once with the abort reason", async (t) => {
  const url = await startServer(t, hang);
  const controller = new AbortController();
  const started = Date.now();
  const pending = httpRpcCall({ id: "remote", url }, "tools/list", {}, true, () => true, controller.signal);
  setTimeout(() => controller.abort(), 50);

  await assert.rejects(pending, (error) => {
    assert.equal(error.name, "AbortError");
    assert.equal(error.userMessage, undefined, "a Stop is not wrapped as an MCP failure");
    assert.equal(error.diagnostics, undefined, "a Stop carries no diagnostics");
    return true;
  });
  assert.ok(Date.now() - started < 2000, "Stop must not wait for the 15 s HTTP timeout");
});

test("an already-aborted signal never sends an HTTP MCP request", async (t) => {
  let requests = 0;
  const url = await startServer(t, (_req, res) => {
    requests++;
    res.end();
  });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    httpRpcCall({ id: "remote", url }, "tools/list", {}, false, () => true, controller.signal),
    { name: "AbortError" }
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(requests, 0);
});

test("an uncancelled HTTP discovery still succeeds with a signal attached", async (t) => {
  const url = await startServer(t, (req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "sample" }] } }));
    });
  });
  const controller = new AbortController();
  const tools = await client.discoverMcpTools({ id: "remote", name: "Remote", url }, { signal: controller.signal });
  assert.deepEqual(tools.map((tool) => tool.name), ["sample"]);
});

test("fetchMcpTools surfaces cancellation instead of reporting a broken server", async (t) => {
  const url = await startServer(t, hang);
  mcpServers = [{ id: "remote", name: "Remote", url }];
  const failures = [];
  const controller = new AbortController();
  const pending = client.fetchMcpTools((server, message) => failures.push([server.id, message]), controller.signal);
  setTimeout(() => controller.abort(), 50);

  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(failures, [], "a Stop is not an MCP server failure");
});

test("callMcpTool rethrows cancellation instead of returning an MCP error result", async (t) => {
  const url = await startServer(t, hang);
  mcpServers = [{ id: "remote", name: "Remote", url }];
  const controller = new AbortController();
  const pending = client.callMcpTool("remote", "slow", {}, controller.signal);
  setTimeout(() => controller.abort(), 50);

  await assert.rejects(pending, { name: "AbortError" });
});

// ── stdio ───────────────────────────────────────────────────

test("aborting a stdio MCP request rejects at once and leaves the shared process running", async (t) => {
  const child = fakeChild(301);
  spawnChild = () => child;
  t.after(() => {
    spawnChild = spawn;
    pm.stopAll();
  });
  pm.start({ id: "abort-stdio", command: "fake" });
  const sent = [];
  child.stdin.on("data", (data) => sent.push(JSON.parse(data.toString())));

  const controller = new AbortController();
  const pending = pm.sendRequest("abort-stdio", "tools/call", {}, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.ok(await waitFor(() => sent.length === 1), "the request was sent before cancellation");

  // The reply to the abandoned request arrives late and changes nothing.
  child.stdout.write(JSON.stringify({ id: sent[0].id, result: { late: true } }) + "\n");

  // The server process is shared: the next request still works on it.
  assert.equal(pm.isRunning("abort-stdio"), true);
  const next = pm.sendRequest("abort-stdio", "tools/list", {});
  assert.ok(await waitFor(() => sent.length === 2), "the next request reached the server");
  child.stdout.write(JSON.stringify({ id: sent[1].id, result: { tools: [{ name: "ok" }] } }) + "\n");
  assert.deepEqual(await next, { tools: [{ name: "ok" }] });

  // An already-aborted signal never writes to the server.
  const already = new AbortController();
  already.abort();
  await assert.rejects(pm.sendRequest("abort-stdio", "tools/list", {}, already.signal), { name: "AbortError" });
  assert.equal(sent.length, 2);
});

test("fetchMcpTools cancels a stdio discovery without reporting a failed server", async (t) => {
  const child = fakeChild(302);
  spawnChild = () => child;
  t.after(() => {
    spawnChild = spawn;
    pm.stopAll();
  });
  pm.start({ id: "stdio-client", command: "fake" });
  const sent = [];
  child.stdin.on("data", (data) => sent.push(JSON.parse(data.toString())));
  mcpServers = [{ id: "stdio-client", name: "Local", command: "fake" }];
  const failures = [];
  const controller = new AbortController();
  const pending = client.fetchMcpTools((server, message) => failures.push([server.id, message]), controller.signal);
  assert.ok(await waitFor(() => sent.length === 1), "discovery reached the server");

  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(failures, [], "a Stop is not a stdio failure");
  // A late reply for the cancelled request is ignored, and the process lives on.
  child.stdout.write(JSON.stringify({ id: sent[0].id, result: { tools: [{ name: "late" }] } }) + "\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pm.isRunning("stdio-client"), true);
});

const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: nextTurn } = require("node:timers/promises");

const window = { createOutputChannel: () => ({ appendLine() {} }) };
const workspace = {};
const processManager = {};
const client = {};
const vscode = {
  window, workspace, ViewColumn: { Active: 1 },
  Uri: {
    joinPath: () => ({ path: "icon" }),
    from: ({ scheme, path }) => ({ scheme, path, toString: () => `${scheme}:${path}` }),
  },
};

// Keep the real Settings, panel message handler, and diagnostics editor together.
const originalLoad = Module._load;
let Settings, ModelConfigPanel;
try {
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscode;
    if (request === "../mcp/processManager") return processManager;
    if (request === "../mcp/client") return client;
    return originalLoad(request, parent, isMain);
  };
  Settings = require("../src/config/Settings");
  ModelConfigPanel = require("../src/config/ModelConfigPanel");
} finally {
  Module._load = originalLoad;
}

function setup(t, { servers = [], running = [], logs = {}, discover = async () => [] } = {}) {
  const state = new Map([["cce.mcpServers", servers]]);
  const runningIds = new Set(running);
  const posted = [];
  const providers = new Map();
  let receive, dispose;
  Object.assign(window, {
    createWebviewPanel: () => ({
      webview: {
        onDidReceiveMessage: handler => { receive = handler; },
        postMessage: message => { posted.push(structuredClone(message)); },
      },
      onDidDispose: handler => { dispose = handler; },
    }),
    showWarningMessage: t.mock.fn(),
    showErrorMessage: t.mock.fn(),
    showTextDocument: t.mock.fn(),
  });
  Object.assign(workspace, {
    registerTextDocumentContentProvider: t.mock.fn((scheme, provider) => {
      providers.set(scheme, provider);
      return { dispose: () => providers.delete(scheme) };
    }),
    openTextDocument: t.mock.fn(async uri => {
      const provider = providers.get(uri.scheme);
      assert.ok(provider, "diagnostics must be opened through a registered content provider");
      const text = await provider.provideTextDocumentContent(uri);
      return { uri, getText: () => text };
    }),
  });
  Object.assign(processManager, {
    getRunningIds: () => [...runningIds],
    isRunning: id => runningIds.has(id),
    start: t.mock.fn(server => { runningIds.add(server.id); }),
    stop: t.mock.fn(id => { runningIds.delete(id); }),
    getDiagnostics: id => logs[id],
  });
  client.discoverMcpTools = t.mock.fn(discover);

  const extensionPath = path.resolve(__dirname, "..");
  const context = {
    extensionPath,
    extensionUri: { path: extensionPath },
    globalState: {
      get: (key, fallback) => state.has(key) ? structuredClone(state.get(key)) : fallback,
      update: async (key, value) => { state.set(key, structuredClone(value)); },
    },
  };
  Settings.init(context);
  ModelConfigPanel.createOrShow(context);
  t.after(dispose);
  return {
    receive, dispose, posted, providers,
    discoveries: id => posted.filter(msg => msg.type === "mcpDiscovery" && msg.serverId === id).map(msg => msg.discovery),
    snapshot: () => posted.findLast(msg => msg.type === "dataLoaded").mcpServers,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const calls = stub => stub.mock.calls.map(call => call.arguments);
const remote = { id: "remote", name: "Remote", url: "https://example.test/mcp" };
const local = { id: "local", name: "Local", command: "test-mcp", args: ["--stdio"] };
const loading = { phase: "loading" };
const ready = (name, description = "") => ({ phase: "ready", tools: [{ name, description }], hasDetails: false });

function assertNoDiagnosticsEditor() {
  assert.equal(workspace.registerTextDocumentContentProvider.mock.callCount(), 0);
  assert.equal(workspace.openTextDocument.mock.callCount(), 0);
  assert.equal(window.showTextDocument.mock.callCount(), 0);
}

test("MCP refresh probes eligible servers and posts only per-server tool summaries", async t => {
  const stopped = { ...local, id: "stopped" };
  const disabled = { ...remote, id: "disabled", enabled: false };
  const { receive, posted, discoveries } = setup(t, {
    servers: [remote, local, stopped, disabled], running: [local.id],
    discover: async server => [{ name: server.id + "-tool", description: "A tool", inputSchema: { type: "object" } }],
  });

  await receive({ type: "refreshMcpTools" });
  assert.deepEqual(calls(client.discoverMcpTools), [[remote, { captureDiagnostics: true }], [local, { captureDiagnostics: true }]]);
  assert.deepEqual(discoveries(remote.id), [loading, ready("remote-tool", "A tool")]);
  assert.deepEqual(discoveries(local.id), [loading, ready("local-tool", "A tool")]);
  assert.deepEqual(discoveries(stopped.id), [{ phase: "idle", message: "Local process is not running.", hasDetails: false }]);
  assert.deepEqual(discoveries(disabled.id), [{ phase: "disabled" }]);
  assert.ok(posted.every(msg => msg.type === "mcpDiscovery"));

  const before = posted.length;
  await receive({ type: "refreshMcpTools", serverId: remote.id });
  assert.deepEqual(posted.slice(before), [loading, ready("remote-tool", "A tool")].map(discovery => ({
    type: "mcpDiscovery", serverId: remote.id, discovery,
  })));
  assert.equal(client.discoverMcpTools.mock.callCount(), 3);
  assert.deepEqual(calls(processManager.start), []);
  assert.deepEqual(calls(processManager.stop), []);
});

test("MCP add starts discovery, disabling drops a pending result, and enabling probes again", async t => {
  const first = deferred();
  const { receive, posted, discoveries, snapshot } = setup(t, { discover: () => first.promise });
  const add = receive({ type: "addMcpServer", server: { name: local.name, transport: "stdio", command: local.command, args: local.args } });
  await nextTurn();
  const [added] = Settings.getMcpServers();
  assert.ok(added.id);
  assert.deepEqual(added, { ...local, id: added.id });
  assert.deepEqual(snapshot(), [{ ...added, transport: "stdio", enabled: undefined }]);
  assert.deepEqual(calls(processManager.start), [[added]]);
  assert.deepEqual(calls(client.discoverMcpTools), [[added, { captureDiagnostics: true }]]);
  assert.deepEqual(discoveries(added.id), [loading]);

  // A blocked discovery must not hold the settings mutation queue.
  const disable = receive({ type: "setMcpEnabled", serverId: added.id, enabled: false });
  await nextTurn();
  assert.deepEqual(Settings.getMcpServers(), [{ ...added, enabled: false }]);
  assert.equal(snapshot()[0].enabled, false);
  assert.deepEqual(calls(processManager.stop), [[added.id]]);
  assert.deepEqual(discoveries(added.id), [loading, { phase: "disabled" }]);
  assert.equal(client.discoverMcpTools.mock.callCount(), 1);

  const beforeLateResult = posted.length;
  first.resolve([{ name: "late-tool" }]);
  await Promise.all([add, disable]);
  assert.equal(posted.length, beforeLateResult);

  client.discoverMcpTools.mock.mockImplementation(async () => [{ name: "enabled-tool" }]);
  await receive({ type: "setMcpEnabled", serverId: added.id, enabled: true });
  const enabled = { ...added, enabled: true };
  assert.deepEqual(Settings.getMcpServers(), [enabled]);
  assert.equal(snapshot()[0].enabled, true);
  assert.deepEqual(calls(processManager.start), [[added], [enabled]]);
  assert.deepEqual(calls(client.discoverMcpTools).at(-1), [enabled, { captureDiagnostics: true }]);
  assert.deepEqual(discoveries(added.id).slice(-2), [loading, ready("enabled-tool")]);
});

test("MCP refreshes finish independently and an older rejection cannot replace a newer result", async t => {
  const slow = deferred();
  const fast = deferred();
  const { receive, posted, discoveries } = setup(t, {
    servers: [remote, local], running: [local.id],
    discover: server => server.id === remote.id ? slow.promise : fast.promise,
  });
  const all = receive({ type: "refreshMcpTools" });
  assert.deepEqual(discoveries(remote.id), [loading]);
  assert.deepEqual(discoveries(local.id), [loading]);

  fast.resolve([{ name: "fast-tool" }]);
  await nextTurn();
  assert.deepEqual(discoveries(local.id), [loading, ready("fast-tool")]);
  assert.deepEqual(discoveries(remote.id), [loading]);

  client.discoverMcpTools.mock.mockImplementation(async () => [{ name: "current-tool" }]);
  await receive({ type: "refreshMcpTools", serverId: remote.id });
  assert.deepEqual(discoveries(remote.id), [loading, loading, ready("current-tool")]);
  const beforeLateError = posted.length;
  slow.reject(Object.assign(new Error("stale failure"), { diagnostics: "stale raw response" }));
  await all;
  assert.equal(posted.length, beforeLateError);
  await receive({ type: "openMcpDiagnostics", serverId: remote.id });
  assert.deepEqual(calls(window.showWarningMessage), []);
});

test("HTTP settings snapshots omit stored credentials and blank edits preserve them on the host", async t => {
  const server = {
    ...remote, enabled: true,
    url: "https://url-user:url-password@example.test/private-path?key=query-secret#private-fragment",
    headers: { Authorization: "Bearer header-secret", "X-Key": "custom-secret" },
  };
  const malformed = { ...remote, id: "malformed", url: "malformed-url-secret", enabled: false };
  const { receive, posted, snapshot } = setup(t, { servers: [server, malformed] });

  await receive({ type: "requestData" });
  const safe = { id: server.id, name: server.name, enabled: true, transport: "http", hasUrl: true,
    urlOrigin: "https://example.test", headerNames: ["Authorization", "X-Key"] };
  assert.deepEqual(snapshot(), [safe, {
    id: malformed.id, name: malformed.name, enabled: false, transport: "http", hasUrl: true,
    urlOrigin: undefined, headerNames: [],
  }]);

  await receive({
    type: "updateMcpServer", serverId: server.id,
    server: { transport: "http", name: "Renamed", url: " ", headers: { authorization: "" } },
  });
  const updated = { ...server, name: "Renamed" };
  assert.deepEqual(Settings.getMcpServers(), [updated, malformed]);
  assert.deepEqual(calls(client.discoverMcpTools), [[updated, { captureDiagnostics: true }]]);
  assert.deepEqual(snapshot()[0], { ...safe, name: updated.name });
  const wire = JSON.stringify(posted);
  for (const secret of ["url-user", "url-password", "private-path", "query-secret", "private-fragment",
    "header-secret", "custom-secret", "malformed-url-secret"]) {
    assert.ok(!wire.includes(secret), `webview messages must not contain ${secret}`);
  }
});

test("raw HTTP diagnostics reach a text document provider only after modal confirmation", async t => {
  const raw = "POST /mcp\nAuthorization: Bearer raw-token\n\nHTTP 503\nprivate-body";
  const http = { request: "POST /mcp\nAuthorization: [redacted]", response: "HTTP 503" };
  const message = "MCP server unavailable.";
  const { receive, posted, discoveries, providers, dispose } = setup(t, {
    servers: [remote],
    discover: async () => { throw Object.assign(new Error("raw error message"), {
      userMessage: message, httpPreview: { ...http, internal: "raw preview metadata" }, diagnostics: raw,
    }); },
  });
  await receive({ type: "refreshMcpTools", serverId: remote.id });
  assert.deepEqual(discoveries(remote.id), [loading, { phase: "error", message, http, hasDetails: true }]);
  assertNoDiagnosticsEditor();

  const request = { type: "openMcpDiagnostics", serverId: remote.id };
  await receive(request); // Dismiss the first warning.
  assertNoDiagnosticsEditor();
  const confirmation = deferred();
  window.showWarningMessage.mock.mockImplementation(() => confirmation.promise);
  const opening = receive(request);
  const [warning, options, action] = calls(window.showWarningMessage).at(-1);
  assert.match(warning, /credentials/i);
  assert.equal(options.modal, true);
  assert.equal(action, "Open Diagnostics");
  assertNoDiagnosticsEditor();

  confirmation.resolve(action);
  await opening;
  const [[scheme, provider]] = calls(workspace.registerTextDocumentContentProvider);
  const [[uri]] = calls(workspace.openTextDocument);
  const [[document, showOptions]] = calls(window.showTextDocument);
  assert.equal(scheme, "cce-mcp-diagnostics");
  assert.equal(uri.scheme, scheme);
  assert.doesNotMatch(uri.toString(), /raw-token|private-body/);
  assert.equal(document.uri, uri);
  assert.equal(document.getText(), raw);
  assert.deepEqual(showOptions, { preview: true });
  assert.equal(provider.provideTextDocumentContent(uri), "", "provider must release the raw snapshot after opening");
  assert.doesNotMatch(JSON.stringify(posted), /raw-token|private-body|raw error message|raw preview metadata/);
  dispose();
  assert.equal(providers.size, 0);
});

test("refresh invalidates an outstanding confirmation for raw stdio logs", async t => {
  const raw = "stderr: raw-stdio-token";
  const { receive, posted, discoveries } = setup(t, { servers: [local], logs: { [local.id]: raw } });
  const refresh = { type: "refreshMcpTools", serverId: local.id };
  await receive(refresh);
  assert.deepEqual(discoveries(local.id), [{ phase: "idle", message: "Local process is not running.", hasDetails: true }]);

  const confirmation = deferred();
  window.showWarningMessage.mock.mockImplementation(() => confirmation.promise);
  const request = { type: "openMcpDiagnostics", serverId: local.id };
  const staleOpening = receive(request);
  assert.equal(window.showWarningMessage.mock.callCount(), 1);
  await receive(refresh);
  confirmation.resolve("Open Diagnostics");
  await staleOpening;
  assertNoDiagnosticsEditor();

  await receive(request);
  const [[document]] = calls(window.showTextDocument);
  assert.equal(document.getText(), `Stdio logs\n\n${raw}`);
  assert.doesNotMatch(JSON.stringify(posted), /raw-stdio-token/);
});

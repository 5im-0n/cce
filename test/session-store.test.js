const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const {
  mutateSessions,
  upsertSession,
  newSessionId,
  titleFromConversation,
  withoutEmptySessions,
  buildSessionTree,
  collectSessionSubtreeIds,
  _resetQueue,
  whenIdle,
} = require("../src/config/sessionStore");

const workspace = {};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return { workspace, window: { createOutputChannel: () => ({ appendLine() {} }) } };
  return originalLoad(request, parent, isMain);
};
const Settings = require("../src/config/Settings");
const ModelConfigPanel = require("../src/config/ModelConfigPanel");
Module._load = originalLoad;

const KEY = "cce.sessions";

/**
 * In-memory memento with an async update, mimicking VSCode's memento contract
 * (get is synchronous, update returns a thenable).
 * @param {Array<any>} initial
 */
function memoryMemento(initial = []) {
  /** @type {any} */
  const store = { [KEY]: initial };
  return {
    get: (key, defaultValue) => (key in store ? store[key] : defaultValue),
    update: async (key, value) => {
      // Yield so interleaved writers really interleave.
      await new Promise((resolve) => setImmediate(resolve));
      store[key] = value;
    },
    peek: () => store[KEY],
  };
}

test("two interleaved mutations both persist", async () => {
  _resetQueue();
  const memento = memoryMemento([{ id: "a", messages: [{ role: "user", content: "a" }] }]);

  const first = mutateSessions(memento, KEY, (sessions) => {
    upsertSession(sessions, "b", { messages: [{ role: "user", content: "b" }] });
  });
  const second = mutateSessions(memento, KEY, (sessions) => {
    upsertSession(sessions, "c", { messages: [{ role: "user", content: "c" }] });
  });
  await Promise.all([first, second]);

  const ids = memento.peek().map((s) => s.id).sort();
  assert.deepEqual(ids, ["a", "b", "c"]);
});

test("a mutation that throws does not deadlock later writes", async () => {
  _resetQueue();
  const memento = memoryMemento([]);

  await assert.rejects(mutateSessions(memento, KEY, () => {
    throw new Error("boom");
  }));

  await mutateSessions(memento, KEY, (sessions) => {
    upsertSession(sessions, "after", { messages: [] });
  });
  assert.equal(memento.peek().length, 1);
  assert.equal(memento.peek()[0].id, "after");
});

test("deleting a session during a save does not resurrect it", async () => {
  _resetQueue();
  const memento = memoryMemento([
    { id: "keep", messages: [{ role: "user", content: "keep" }] },
    { id: "gone", messages: [{ role: "user", content: "gone" }] },
  ]);

  const save = mutateSessions(memento, KEY, (sessions) => {
    const kept = sessions.filter((s) => s.id !== "gone");
    sessions.length = 0;
    sessions.push(...kept);
    upsertSession(sessions, "keep", { messages: [{ role: "user", content: "keep2" }] });
  });
  const late = mutateSessions(memento, KEY, (sessions) => {
    // A stale writer that still knows about "gone" must not bring it back:
    // the delete already happened in queue order.
    upsertSession(sessions, "keep", { messages: [{ role: "user", content: "keep3" }] });
  });
  await Promise.all([save, late]);

  const ids = memento.peek().map((s) => s.id);
  assert.deepEqual(ids, ["keep"]);
  assert.equal(memento.peek()[0].messages[0].content, "keep3");
});

test("upsertSession updates in place and appends when missing", () => {
  const sessions = [{ id: "a", title: "A" }];
  const updated = upsertSession(sessions, "a", { title: "A2" });
  assert.equal(updated.title, "A2");
  assert.equal(sessions.length, 1);

  const added = upsertSession(sessions, "b", { title: "B" });
  assert.equal(added.id, "b");
  assert.equal(sessions.length, 2);
});

test("newSessionId returns look-alike UUID v4 values that are unique", () => {
  const first = newSessionId();
  const second = newSessionId();
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first, second);
});

test("titleFromConversation uses the first user message, collapsed and clipped", () => {
  assert.equal(titleFromConversation([{ role: "assistant", content: "hi" }]), "Chat");
  assert.equal(titleFromConversation([]), "Chat");
  assert.equal(
    titleFromConversation([{ role: "user", content: "line one\nline two" }]),
    "line one line two"
  );
  const long = titleFromConversation([{ role: "user", content: "x".repeat(80) }]);
  assert.equal(long.length, 50);
  assert.equal(titleFromConversation([{ role: "user", content: 42 }]), "Chat");
});

test("titleFromConversation never takes an app-written completion report as the title", () => {
  const msgs = [
    { role: "user", content: "CCE background command completion (not a user request):\n{}", synthetic: true, jobId: "j1" },
    { role: "assistant", content: "The job finished." },
    { role: "user", content: "what failed?" },
  ];
  assert.equal(titleFromConversation(msgs), "what failed?");
  assert.equal(titleFromConversation([msgs[0]]), "Chat");
});

test("withoutEmptySessions drops placeholders without messages", () => {
  const sessions = [
    { id: "a", messages: [{ role: "user" }] },
    { id: "b", messages: [] },
    { id: "c" },
    null,
  ];
  assert.deepEqual(withoutEmptySessions(sessions).map((s) => s.id), ["a"]);
  assert.deepEqual(withoutEmptySessions(undefined), []);
});

test("whenIdle resolves after queued writes settle", async () => {
  _resetQueue();
  const memento = memoryMemento([]);
  mutateSessions(memento, KEY, (sessions) => {
    upsertSession(sessions, "x", { messages: [] });
  });
  await whenIdle();
  assert.equal(memento.peek().length, 1);
});

test("buildSessionTree copies sessions and preserves root and sibling order", () => {
  const grandchild = Object.freeze({ id: "grandchild", parentSessionId: "first" });
  const first = Object.freeze({ id: "first", parentSessionId: "parent", messages: [{ role: "user", content: "hi" }] });
  const standalone = Object.freeze({ id: "standalone" });
  const second = Object.freeze({ id: "second", parentSessionId: "parent" });
  const parent = Object.freeze({ id: "parent", title: "Parent" });
  const sessions = Object.freeze([grandchild, first, standalone, second, parent]);

  const tree = buildSessionTree(sessions);
  assert.deepEqual(tree, [
    { ...standalone, children: [] },
    { ...parent, children: [
      { ...first, children: [{ ...grandchild, children: [] }] },
      { ...second, children: [] },
    ] },
  ]);
  assert.notEqual(tree[1], parent);
  assert.notEqual(tree[1].children[0], first);
  assert.notEqual(tree[1].children[0].children, tree[1].children[1].children);
  assert.deepEqual(buildSessionTree([]), []);
});

test("buildSessionTree exposes orphans and cycles as roots without losing their children", () => {
  const tree = buildSessionTree([
    { id: "branch", parentSessionId: "b" },
    { id: "a", parentSessionId: "b" },
    { id: "orphan", parentSessionId: "missing" },
    { id: "b", parentSessionId: "a" },
    { id: "self", parentSessionId: "self" },
    { id: "orphan-child", parentSessionId: "orphan" },
    null,
  ]);
  assert.deepEqual(tree.map(({ id, children }) => [id, children.map((child) => child.id)]), [
    ["a", []], ["orphan", ["orphan-child"]], ["b", ["branch"]], ["self", []],
  ]);
  assert.doesNotThrow(() => JSON.stringify(tree));
});

test("session links resolve only within their own scope even when IDs repeat", () => {
  const sessions = [
    { id: "shared", scope: "global" },
    { id: "shared", scope: "workspace" },
    { id: "workspace-child", parentSessionId: "shared", scope: "workspace" },
    { id: "global-child", parentSessionId: "shared", scope: "global" },
    { id: "cross-scope-orphan", parentSessionId: "global-child", scope: "workspace" },
    { id: "untagged-orphan", parentSessionId: "shared" },
  ];
  assert.deepEqual(buildSessionTree(sessions).map(({ id, scope, children }) => [id, scope, children.map((s) => s.id)]), [
    ["shared", "global", ["global-child"]],
    ["shared", "workspace", ["workspace-child"]],
    ["cross-scope-orphan", "workspace", []],
    ["untagged-orphan", undefined, []],
  ]);
  assert.deepEqual(collectSessionSubtreeIds(sessions, ["shared"]), new Set(["shared", "workspace-child", "global-child"]));
});

test("collectSessionSubtreeIds handles overlapping roots and cycles without following missing roots", () => {
  const sessions = [
    { id: "parent" },
    { id: "sibling", parentSessionId: "parent" },
    { id: "child", parentSessionId: "parent" },
    { id: "grandchild", parentSessionId: "child" },
    { id: "orphan", parentSessionId: "missing" },
    { id: "a", parentSessionId: "b" },
    { id: "b", parentSessionId: "a" },
    { id: "branch", parentSessionId: "a" },
  ];
  assert.deepEqual(collectSessionSubtreeIds(sessions, new Set(["child", "grandchild", "missing"])), new Set(["child", "grandchild"]));
  assert.deepEqual(collectSessionSubtreeIds(sessions, ["a"]), new Set(["a", "b", "branch"]));
  assert.deepEqual(collectSessionSubtreeIds(sessions, []), new Set());
});

function setupSettings({ global = [], local = [], hasWorkspace = true } = {}) {
  const globalState = memoryMemento(global);
  const workspaceState = memoryMemento(local);
  workspace.workspaceFolders = hasWorkspace ? [{}] : undefined;
  Settings.init({ globalState, workspaceState });
  return { globalState, workspaceState };
}

test("deleteSession defaults to the current memento and cascades only in the selected scope", async () => {
  const { globalState, workspaceState } = setupSettings({
    global: [
      { id: "parent" },
      { id: "global-child", parentSessionId: "parent" },
      { id: "global-orphan", parentSessionId: "child" },
    ],
    local: [
      { id: "parent" },
      { id: "child", parentSessionId: "parent" },
      { id: "grandchild", parentSessionId: "child" },
      { id: "sibling", parentSessionId: "parent" },
      { id: "workspace-orphan", parentSessionId: "global-child" },
    ],
  });
  assert.deepEqual(await Settings.deleteSession("child"), ["child", "grandchild"]);
  assert.deepEqual(workspaceState.peek().map((s) => s.id), ["parent", "sibling", "workspace-orphan"]);
  assert.deepEqual(globalState.peek().map((s) => s.id), ["parent", "global-child", "global-orphan"]);

  assert.deepEqual(await Settings.deleteSession("parent", "global"), ["parent", "global-child"]);
  assert.deepEqual(globalState.peek().map((s) => s.id), ["global-orphan"]);
  assert.deepEqual(await Settings.deleteSession("parent", "workspace"), ["parent", "sibling"]);
  assert.deepEqual(workspaceState.peek().map((s) => s.id), ["workspace-orphan"]);
  assert.deepEqual(await Settings.deleteSession("parent"), []);
});

test("deleteSession sees descendants written by an earlier queued save", async () => {
  const { globalState, workspaceState } = setupSettings({
    global: [{ id: "parent" }, { id: "keep" }],
    local: [{ id: "parent" }],
    hasWorkspace: false,
  });
  const save = Settings.mutateSessions((sessions) => {
    upsertSession(sessions, "child", { parentSessionId: "parent" });
  });
  const deletion = Settings.deleteSession("parent");
  await save;
  assert.deepEqual(await deletion, ["parent", "child"]);
  assert.deepEqual(globalState.peek().map((s) => s.id), ["keep"]);
  assert.deepEqual(workspaceState.peek().map((s) => s.id), ["parent"]);
});

function timestamp(daysAgo) {
  return new Date(Date.now() - daysAgo * 86400000).toISOString();
}

test("expiry cascades through recent descendants but not ancestors, siblings, or other scopes", async () => {
  const old = timestamp(10);
  const recent = timestamp(0);
  const { globalState, workspaceState } = setupSettings({
    global: [
      { id: "old-parent", updatedAt: old },
      { id: "recent-child", parentSessionId: "old-parent", updatedAt: recent },
      { id: "recent-grandchild", parentSessionId: "recent-child", updatedAt: recent },
      { id: "recent-parent", updatedAt: recent },
      { id: "old-agent", parentSessionId: "recent-parent", updatedAt: old },
      { id: "agent-child", parentSessionId: "old-agent", updatedAt: recent },
      { id: "recent-sibling", parentSessionId: "recent-parent", updatedAt: recent },
    ],
    local: [
      { id: "old-parent", updatedAt: recent },
      { id: "workspace-child", parentSessionId: "old-parent", updatedAt: recent },
      { id: "workspace-old", updatedAt: old },
      { id: "workspace-recent", parentSessionId: "workspace-old", updatedAt: recent },
      { id: "refreshed", updatedAt: old },
    ],
  });
  assert.deepEqual(await Settings.deleteExpiredSessions(), []);
  await Settings.setSessionsMaxAge(5);
  const save = Settings.mutateSessions((sessions) => {
    upsertSession(sessions, "refreshed", { updatedAt: recent });
  });
  const deletion = Settings.deleteExpiredSessions();
  await save;
  assert.deepEqual(new Set(await deletion), new Set([
    "old-parent", "recent-child", "recent-grandchild", "old-agent", "agent-child", "workspace-old", "workspace-recent",
  ]));
  assert.deepEqual(globalState.peek().map((s) => s.id), ["recent-parent", "recent-sibling"]);
  assert.deepEqual(workspaceState.peek().map((s) => s.id), ["old-parent", "workspace-child", "refreshed"]);
  assert.deepEqual(await Settings.deleteExpiredSessions(), []);
});

test("expiry without an open workspace only touches global sessions", async () => {
  const old = timestamp(10);
  const { globalState, workspaceState } = setupSettings({
    global: [{ id: "global", updatedAt: old }],
    local: [{ id: "workspace", updatedAt: old }],
    hasWorkspace: false,
  });
  await Settings.setSessionsMaxAge(5);
  assert.deepEqual(await Settings.deleteExpiredSessions(), ["global"]);
  assert.deepEqual(globalState.peek(), []);
  assert.deepEqual(workspaceState.peek(), [{ id: "workspace", updatedAt: old }]);
});

test("settings panel posts the tree and notifies listeners once per deletion with persisted IDs", async (t) => {
  const recent = timestamp(0);
  const { globalState, workspaceState } = setupSettings({
    local: [{ id: "parent", updatedAt: recent }, { id: "child", parentSessionId: "parent", updatedAt: recent }],
    global: [{ id: "expired", updatedAt: timestamp(10) }, { id: "agent", parentSessionId: "expired", updatedAt: recent }],
  });
  await Settings.setSessionsMaxAge(5);
  const posted = [];
  const events = [];
  ModelConfigPanel._panel = { webview: { postMessage: (message) => posted.push(message) } };
  const unregister = ModelConfigPanel.addSessionListener((ids) => {
    events.push({ ids, remaining: [...workspaceState.peek(), ...globalState.peek()].map((s) => s.id) });
  });
  t.after(() => { ModelConfigPanel._panel = null; unregister(); });

  ModelConfigPanel._postData();
  const loaded = posted.find((message) => message.type === "dataLoaded");
  assert.deepEqual(loaded.sessions.map(({ id, scope, children }) => [id, scope, children.map((s) => s.id)]), [
    ["parent", "workspace", ["child"]], ["expired", "global", ["agent"]],
  ]);
  await ModelConfigPanel._deleteSession("parent", "workspace");
  await ModelConfigPanel._deleteSession("parent", "workspace");
  await ModelConfigPanel._deleteExpiredSessions();
  await ModelConfigPanel._deleteExpiredSessions();
  assert.deepEqual(events, [
    { ids: ["parent", "child"], remaining: ["expired", "agent"] },
    { ids: ["expired", "agent"], remaining: [] },
  ]);
  assert.deepEqual(posted.findLast((message) => message.type === "dataLoaded").sessions, []);
});

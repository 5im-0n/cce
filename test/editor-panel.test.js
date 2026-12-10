const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const context = { extensionUri: { path: ROOT }, extensionPath: ROOT };
const vscodeStub = {
  Uri: { joinPath: () => ({ path: "icon" }) },
  ViewColumn: { Beside: -2 },
  window: { createOutputChannel: () => ({ appendLine() {} }) },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return vscodeStub;
  return originalLoad(request, parent, isMain);
};
const { createChatGroup, createSidebarViewHost, createEditorChatPanel, attachEditorChatPanel } = require("../src/chat/view");
Module._load = originalLoad;

function makeView() {
  const posts = [];
  let receiver;
  const disposalHandlers = [];
  const revealed = [];
  return {
    posts,
    revealed,
    title: "",
    webview: {
      html: "",
      options: {},
      onDidReceiveMessage: (handler) => {
        receiver = handler;
        return {
          dispose() {
            if (receiver === handler) receiver = null;
          },
        };
      },
      postMessage: async (msg) => {
        posts.push(msg);
        return true;
      },
    },
    onDidDispose: (handler) => {
      disposalHandlers.push(handler);
      return { dispose() {} };
    },
    reveal: (column) => revealed.push(column),
    dispose() {
      for (const handleDispose of disposalHandlers) handleDispose();
    },
    ask: (msg) => receiver?.(msg),
    ready: () => receiver?.({ type: "requestChatGroup" }),
    getReceiver: () => receiver,
    states: () => posts.filter((msg) => msg.type === "persistPanelState"),
  };
}

function makeController(id, sessionId = null) {
  let sink = null;
  const handled = [];
  const copies = [];
  let attaches = 0;
  let detaches = 0;
  const controller = {
    id,
    attach(nextSink) {
      attaches++;
      sink = nextSink;
      nextSink({ type: "modelsLoaded", models: [] });
      nextSink({ type: "sessionsLoaded", sessions: [] });
    },
    detach() {
      detaches++;
      sink = null;
    },
    handleMessage(msg, webview) {
      handled.push(msg);
      if (msg.type === "requestState") sink?.({ type: "historyRestored", messages: [] });
      if (msg.type === "copyText") {
        copies.push(async () => webview.postMessage({ type: "copyResult", requestId: msg.requestId, ok: true }));
      }
    },
    getSessionId: () => sessionId,
    getTitle: () => "Chat",
  };
  return {
    controller,
    handled,
    copies,
    getSink: () => sink,
    emit: (msg) => sink?.(msg),
    setSessionId: (id) => { sessionId = id; },
    counters: () => ({ attaches, detaches }),
  };
}

function setupEditor(sessionId, onClosed = () => {}) {
  const panel = makeView();
  const root = makeController("root", sessionId);
  const group = createChatGroup(root.controller);
  const host = attachEditorChatPanel(context, panel, root.controller, group, onClosed);
  return { panel, root, group, host };
}

test("restored and sidebar chats allow only the file link command", () => {
  const { panel, group } = setupEditor("s1");
  const sidebar = makeView();
  createSidebarViewHost(context, () => group).provider.resolveWebviewView(sidebar);
  assert.deepEqual(panel.webview.options.enableCommandUris, ["cce.openFileLink"]);
  assert.deepEqual(sidebar.webview.options.enableCommandUris, ["cce.openFileLink"]);
});

const rootTab = { chatId: "root", label: "Main chat" };

test("handshake posts the ordered roster first, then replays every chat and selects the latest reveal", () => {
  const { panel, root, group } = setupEditor("s1");
  const agent1 = makeController("agent-1");
  const agent2 = makeController("agent-2");
  assert.equal(group.addChat(agent1.controller, "Agent 1", "Review", () => {}), true);
  assert.equal(group.addChat(agent2.controller, "Agent 2", undefined, () => {}), true);
  assert.equal(group.addChat(agent1.controller, "Duplicate", "Other", () => {}), false);
  assert.equal(group.addChat(root.controller, "Not the root", "Other", () => {}), false);
  group.selectChat("agent-1");
  group.selectChat("agent-2");
  group.selectChat("unknown");
  root.emit({ type: "busyChanged", busy: true });
  panel.ask({ type: "sendMessage", chatId: "root", text: "Not ready" });
  assert.deepEqual(panel.posts, []);
  assert.deepEqual(root.handled, []);

  panel.ready();
  assert.deepEqual(panel.posts[0], {
    type: "chatTabs", rootChatId: "root", tabs: [
      rootTab,
      { chatId: "agent-1", label: "Agent 1", task: "Review", status: "running" },
      { chatId: "agent-2", label: "Agent 2", status: "running" },
    ],
  });
  assert.deepEqual(panel.states(), [{ type: "persistPanelState", sessionId: "s1" }]);
  assert.deepEqual(panel.posts.filter((msg) => msg.type === "historyRestored").map((msg) => msg.chatId),
    ["root", "agent-1", "agent-2"]);
  for (const chat of [root, agent1, agent2]) assert.deepEqual(chat.handled, [{ type: "requestState" }]);
  assert.deepEqual(panel.posts.at(-1), { type: "selectChat", chatId: "agent-2" });

  group.selectChat("root");
  assert.deepEqual(panel.posts.at(-1), { type: "selectChat", chatId: "root" });
});

test("a late child gets a roster entry before its attach replay and routes independently", () => {
  const { panel, root, group } = setupEditor();
  panel.ready();
  const agent = makeController("agent", "child-session");
  const start = panel.posts.length;
  assert.equal(group.addChat(agent.controller, "Agent", "Review", () => {}), true);
  assert.deepEqual(panel.posts.slice(start), [
    { type: "chatTabs", rootChatId: "root", tabs: [rootTab, { chatId: "agent", label: "Agent", task: "Review", status: "running" }] },
    { type: "modelsLoaded", models: [], chatId: "agent" },
    { type: "sessionsLoaded", sessions: [], chatId: "agent" },
  ]);
  group.setAgentStatus("agent", "completed");
  assert.equal(panel.posts.at(-1).tabs[1].status, "completed");
  assert.equal(panel.posts[start].tabs[1].status, "running");

  const send = { type: "sendMessage", chatId: "agent", text: "Follow up" };
  panel.ask(send);
  panel.ask({ type: "sendMessage", chatId: "unknown" });
  panel.ask({ type: "sendMessage" });
  panel.ask({ chatId: "agent" });
  panel.ask(null);
  assert.deepEqual(agent.handled, [send]);
  assert.deepEqual(root.handled, [{ type: "requestState" }]);

  agent.emit({ type: "busyChanged", busy: true, chatId: "root" });
  assert.deepEqual(panel.posts.at(-1), { type: "busyChanged", busy: true, chatId: "agent" });
  assert.deepEqual(panel.states(), [{ type: "persistPanelState", sessionId: null }]);
});

test("closing a tab calls only the registered child callback; removal stops routing", () => {
  const { panel, root, group } = setupEditor();
  const agent = makeController("agent");
  let closes = 0;
  group.addChat(agent.controller, "Agent", undefined, () => {
    closes++;
    group.removeChat("agent");
  });
  group.removeChat("root");
  group.setAgentStatus("root", "completed");
  panel.ready();
  const oldSink = agent.getSink();
  panel.ask({ type: "closeChatTab", chatId: "root" });
  panel.ask({ type: "closeChatTab", chatId: "unknown" });
  assert.deepEqual(root.handled, [{ type: "requestState" }]);
  assert.equal(closes, 0);
  panel.ask({ type: "closeChatTab", chatId: "agent" });
  panel.ask({ type: "closeChatTab", chatId: "agent" });
  panel.ask({ type: "sendMessage", chatId: "agent" });
  group.selectChat("agent");
  oldSink({ type: "busyChanged" });
  assert.equal(closes, 1);
  assert.equal(agent.counters().detaches, 1);
  assert.deepEqual(agent.handled, [{ type: "requestState" }]);
  assert.deepEqual(panel.posts.at(-1), { type: "chatTabs", rootChatId: "root", tabs: [rootTab] });
});

test("removing a chat drops its queued selection, even if the chat id is reused before readiness", () => {
  const { panel, group } = setupEditor();
  const agent = makeController("agent");
  group.addChat(agent.controller, "Agent", undefined, () => {});
  group.selectChat("agent");
  group.removeChat("agent");
  assert.equal(group.addChat(agent.controller, "Agent", undefined, () => {}), true);
  panel.ready();
  assert.equal(panel.posts.some((msg) => msg.type === "selectChat"), false);
});

test("panel persistence follows only root session changes, including a first save", () => {
  const { panel, root, group } = setupEditor();
  const agent = makeController("agent");
  group.addChat(agent.controller, "Agent", undefined, () => {});
  assert.deepEqual(panel.states(), []);
  panel.ready();
  root.emit({ type: "sessionsLoaded", sessions: [] });
  agent.setSessionId("child");
  agent.emit({ type: "sessionSwitched", sessionId: "child" });
  panel.ask({ type: "requestState", chatId: "agent" });
  assert.deepEqual(panel.states(), [{ type: "persistPanelState", sessionId: null }]);

  root.setSessionId("first-save");
  root.emit({ type: "sessionsLoaded", sessions: [] });
  root.setSessionId("other-session");
  root.emit({ type: "sessionSwitched", sessionId: "other-session" });
  root.emit({ type: "sessionsLoaded", sessions: [] });
  assert.deepEqual(panel.states().map((msg) => msg.sessionId), [null, "first-save", "other-session"]);
});

test("a second handshake replays on the same webview and forces root persistence", () => {
  const { panel, root, group } = setupEditor("s1");
  const agent = makeController("agent");
  group.addChat(agent.controller, "Agent", undefined, () => {});
  group.selectChat("agent");
  panel.ready();
  panel.posts.length = 0;
  panel.ready();

  assert.equal(panel.posts[0].type, "chatTabs");
  assert.deepEqual(panel.states(), [{ type: "persistPanelState", sessionId: "s1" }]);
  for (const chat of [root, agent]) {
    assert.deepEqual(chat.handled, [{ type: "requestState" }, { type: "requestState" }]);
    assert.deepEqual(chat.counters(), { attaches: 1, detaches: 0 });
  }
  assert.equal(panel.posts.some((msg) => msg.type === "selectChat"), false);
});

test("closing the editor unbinds every chat before reporting the root once and closes the group", () => {
  const closedIds = [];
  const agent = makeController("agent");
  const { panel, root, group } = setupEditor("s1", (chatId) => {
    assert.equal(root.getSink(), null);
    assert.equal(agent.getSink(), null);
    assert.equal(panel.getReceiver(), null);
    assert.equal(group.addChat(makeController("other").controller, "Other", undefined, () => {}), false);
    closedIds.push(chatId);
  });
  group.addChat(agent.controller, "Agent", undefined, () => assert.fail("editor close must only notify the root"));
  panel.ready();
  panel.dispose();
  panel.dispose();
  assert.deepEqual(closedIds, ["root"]);
  assert.equal(root.counters().detaches, 1);
  assert.equal(agent.counters().detaches, 1);
});

test("creating an editor uses a single panel and keeps title and reveal behavior", () => {
  const root = makeController("root");
  const group = createChatGroup(root.controller);
  const panel = makeView();
  const creations = [];
  vscodeStub.window.createWebviewPanel = (...args) => {
    creations.push(args);
    return panel;
  };
  const host = createEditorChatPanel(context, root.controller, group, () => {});
  panel.ready();
  group.addChat(makeController("agent").controller, "Agent", undefined, () => {});
  assert.deepEqual(creations, [["cceChat", "CCE: Chat", -2, {
    enableScripts: true, enableCommandUris: ["cce.openFileLink"], retainContextWhenHidden: true,
  }]]);
  host.setTitle("Login flow");
  host.reveal();
  assert.equal(panel.title, "CCE: Login flow");
  assert.deepEqual(panel.revealed, [-2]);
});

test("sidebar disposal allows unbound additions and stale disposal cannot unbind a newer view", () => {
  const root = makeController("root", "sidebar-session");
  const group = createChatGroup(root.controller);
  const host = createSidebarViewHost(context, () => group);
  const first = makeView();
  host.provider.resolveWebviewView(first);
  first.ready();
  first.dispose();
  assert.equal(host.current(), null);
  assert.deepEqual(root.counters(), { attaches: 1, detaches: 1 });

  const agent = makeController("agent");
  const unused = makeController("unused");
  assert.equal(group.addChat(agent.controller, "Agent", "Review", () => {}), true);
  assert.equal(group.addChat(unused.controller, "Unused", undefined, () => {}), true);
  group.removeChat("unused");
  assert.deepEqual(agent.counters(), { attaches: 0, detaches: 0 });
  assert.deepEqual(unused.counters(), { attaches: 0, detaches: 0 });
  group.setAgentStatus("agent", "completed");
  group.selectChat("agent");

  const second = makeView();
  const third = makeView();
  host.provider.resolveWebviewView(second);
  const staleReceiver = second.getReceiver();
  host.provider.resolveWebviewView(third);
  first.dispose();
  second.dispose();
  staleReceiver({ type: "requestChatGroup" });
  assert.equal(second.getReceiver(), null);
  assert.deepEqual(second.posts, []);
  assert.equal(host.current(), third);
  assert.deepEqual(agent.counters(), { attaches: 2, detaches: 1 });
  assert.deepEqual(third.posts, []);

  third.ready();
  root.emit({ type: "sessionsLoaded", sessions: [] });
  assert.deepEqual(third.posts[0].tabs, [rootTab, { chatId: "agent", label: "Agent", task: "Review", status: "completed" }]);
  assert.ok(third.posts.some((msg) => msg.type === "selectChat" && msg.chatId === "agent"));
  assert.deepEqual(first.states(), []);
  assert.deepEqual(third.states(), []);
});

test("clipboard replies are scoped to their chat registration and webview document", async () => {
  const root = makeController("root");
  const group = createChatGroup(root.controller);
  const host = createSidebarViewHost(context, () => group);
  const view = makeView();
  host.provider.resolveWebviewView(view);
  const agent = makeController("agent");
  group.addChat(agent.controller, "Agent", undefined, () => {});
  view.ready();
  const askForCopy = (target, chatId, requestId) => target.ask({ type: "copyText", chatId, requestId, text: "text" });

  askForCopy(view, "agent", "current");
  assert.equal(await agent.copies[0](), true);
  assert.deepEqual(view.posts.at(-1), { type: "copyResult", chatId: "agent", requestId: "current", ok: true });

  askForCopy(view, "agent", "removed");
  group.removeChat("agent");
  group.addChat(agent.controller, "Replacement", undefined, () => {});
  assert.equal(await agent.copies[1](), false);

  askForCopy(view, "root", "reinitialized");
  view.ready();
  assert.equal(await root.copies[0](), false);

  askForCopy(view, "root", "rebound");
  view.dispose();
  const replacement = makeView();
  host.provider.resolveWebviewView(replacement);
  replacement.ready();
  assert.equal(await root.copies[1](), false);
  assert.deepEqual(view.posts.filter((msg) => msg.type === "copyResult").map((msg) => msg.requestId), ["current"]);
  assert.ok(replacement.posts.every((msg) => msg.type !== "copyResult"));
});

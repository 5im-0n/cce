const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const originalLoad = Module._load;
const window = { createOutputChannel: () => ({ appendLine() {} }) };
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return { workspace: {}, window, ViewColumn: { Active: 1 }, Uri: { joinPath() {} } };
  if (request === "../mcp/processManager") return { getRunningIds: () => [] };
  return originalLoad(request, parent, isMain);
};
const Settings = require("../src/config/Settings");
const ModelConfigPanel = require("../src/config/ModelConfigPanel");
Module._load = originalLoad;

function setup(t) {
  const state = new Map();
  const secrets = new Map();
  const posted = [];
  const notices = [];
  const changes = [];
  let receive;
  let dispose;
  window.createWebviewPanel = () => ({
    webview: {
      onDidReceiveMessage: handler => { receive = handler; },
      postMessage: message => posted.push(message),
    },
    onDidDispose: handler => { dispose = handler; },
  });
  window.showErrorMessage = message => notices.push(message);
  const globalState = {
    get: (key, fallback) => state.has(key) ? structuredClone(state.get(key)) : fallback,
    update: async (key, value) => { state.set(key, structuredClone(value)); },
  };
  const context = {
    extensionPath: path.join(__dirname, ".."),
    globalState,
    secrets: {
      get: async key => secrets.get(key),
      store: async (key, value) => { secrets.set(key, value); },
      delete: async key => { secrets.delete(key); },
    },
  };
  Settings.init(context);
  const unregister = ModelConfigPanel.addListener(() => {
    changes.push({ models: Settings.getModels(), reasoningDefaults: Settings.getReasoningDefaults() });
  });
  ModelConfigPanel.createOrShow(context);
  t.after(() => { dispose(); unregister(); });
  return { state, secrets, posted, notices, changes, globalState, receive };
}

const baseLevels = ["off", "low", "medium", "high", "max"];
const custom = { levels: ["off", "fast", "Fast"], defaultEffort: "Fast" };
const override = { levels: ["low", "xHigh"], defaultEffort: "xHigh" };
const config = { name: "Model", provider: "openai", modelId: "test", endpoint: "https://example.test" };

function lastModelSave(posted) {
  return posted.findLast(message => message.type === "dataLoaded").modelSave;
}

test("reasoning defaults fall back to a valid legacy effort or medium without writing storage", (t) => {
  const { state } = setup(t);
  assert.deepEqual(Settings.getReasoningDefaults(), { levels: baseLevels, defaultEffort: "medium" });
  for (const [legacy, expected] of [["off", "off"], ["max", "max"], ["MAX", "medium"]]) {
    state.set("cce.reasoningEffort", legacy);
    assert.deepEqual(Settings.getReasoningDefaults(), { levels: baseLevels, defaultEffort: expected });
  }
  assert.equal(state.has("cce.reasoningDefaults"), false);
  state.set("cce.reasoningEffort", "high");
  state.set("cce.reasoningDefaults", { levels: [], defaultEffort: "high" });
  assert.deepEqual(Settings.getReasoningDefaults(), { levels: baseLevels, defaultEffort: "high" });
});

test("settings data and save acknowledgments report the effective reasoning defaults", async (t) => {
  const { state, receive, posted, changes } = setup(t);
  state.set("cce.reasoningEffort", "high");
  await receive({ type: "requestData" });
  assert.deepEqual(posted[0].reasoningDefaults, { levels: baseLevels, defaultEffort: "high" });
  posted.length = 0;

  await receive({ type: "saveReasoningDefaults", reasoning: custom });
  assert.deepEqual(state.get("cce.reasoningDefaults"), custom);
  assert.equal(state.get("cce.reasoningEffort"), "high");
  assert.deepEqual(posted, [{ type: "reasoningDefaultsSaved", reasoningDefaults: custom }]);
  assert.deepEqual(changes, [{ models: [], reasoningDefaults: custom }]);

  await receive({ type: "saveReasoningDefaults", reasoning: { levels: ["fast"], defaultEffort: "Fast" } });
  const { error, ...ack } = posted.at(-1);
  assert.ok(error);
  assert.deepEqual(ack, { type: "reasoningDefaultsSaved", reasoningDefaults: custom });
  assert.deepEqual(Settings.getReasoningDefaults(), custom);
  assert.equal(changes.length, 1);
});

test("reasoning defaults save waits behind an in-flight model change and reports storage failures", async (t) => {
  const { globalState, receive, posted, changes } = setup(t);
  let beginModel;
  let finishModel;
  const modelStarted = new Promise(resolve => { beginModel = resolve; });
  const modelBlocked = new Promise(resolve => { finishModel = resolve; });
  const update = globalState.update;
  const writes = [];
  t.mock.method(globalState, "update", async (key, value) => {
    writes.push(key);
    if (key === "cce.models") {
      beginModel();
      await modelBlocked;
    }
    if (key === "cce.reasoningDefaults") throw new Error("Storage unavailable");
    await update(key, value);
  });

  const modelSave = receive({ type: "addModel", config });
  await modelStarted;
  const defaultsSave = receive({ type: "saveReasoningDefaults", reasoning: custom });
  await Promise.resolve();
  const pendingWrites = [...writes];
  finishModel();
  await Promise.all([modelSave, defaultsSave]);

  assert.deepEqual(pendingWrites, ["cce.models"]);
  assert.deepEqual(writes, ["cce.models", "cce.defaultModel", "cce.reasoningDefaults"]);
  assert.deepEqual(lastModelSave(posted), { saved: true });
  assert.deepEqual(posted.at(-1), {
    type: "reasoningDefaultsSaved",
    reasoningDefaults: { levels: baseLevels, defaultEffort: "medium" },
    error: "Storage unavailable",
  });
  assert.equal(changes.length, 1);
});

test("model overrides persist, survive omitted updates, clone independently, and clear on null", async (t) => {
  const { receive, posted } = setup(t);
  await receive({ type: "addModel", config: { ...config, reasoning: override } });
  const [original] = Settings.getModels();
  assert.deepEqual(original.reasoning, override);
  assert.deepEqual(lastModelSave(posted), { saved: true });

  await receive({ type: "updateModel", configId: original.id, config: { name: "Renamed" } });
  assert.deepEqual(Settings.getModels()[0].reasoning, override);
  await receive({ type: "cloneModel", configId: original.id });
  const [, clone] = Settings.getModels();
  assert.deepEqual(clone.reasoning, override);
  assert.deepEqual(posted.at(-1), { type: "modelsChanged", models: Settings.getModels() });

  await receive({ type: "updateModel", configId: original.id, config: { reasoning: custom } });
  assert.deepEqual(Settings.getModels()[0].reasoning, custom);
  assert.deepEqual(Settings.getModels()[1].reasoning, override);

  await receive({ type: "updateModel", configId: original.id, config: { reasoning: null } });
  assert.equal(Object.hasOwn(Settings.getModels()[0], "reasoning"), false);
  assert.deepEqual(lastModelSave(posted), { saved: true });
  assert.deepEqual(Settings.getModels()[1].reasoning, override);
  await receive({ type: "cloneModel", configId: original.id });
  assert.equal(Object.hasOwn(Settings.getModels()[1], "reasoning"), false);
});

test("adding a model with a null override inherits the shared defaults", async (t) => {
  const { receive, posted } = setup(t);
  await receive({ type: "addModel", config: { ...config, reasoning: null } });
  assert.equal(Settings.getModels().length, 1);
  assert.equal(Object.hasOwn(Settings.getModels()[0], "reasoning"), false);
  assert.deepEqual(lastModelSave(posted), { saved: true });
});

test("invalid model overrides are rejected before changing models or secrets", async (t) => {
  const { receive, posted, changes, secrets, notices } = setup(t);
  const invalid = { levels: ["low", "low"], defaultEffort: "low" };
  for (const reasoning of [invalid, { levels: [], defaultEffort: "medium" }]) {
    await receive({ type: "addModel", config: { ...config, apiKey: "new-key", reasoning } });
    assert.ok(lastModelSave(posted).error);
  }
  assert.deepEqual(Settings.getModels(), []);
  assert.equal(secrets.size, 0);

  const original = { ...config, id: "one", reasoning: override };
  await Settings.setModels([original]);
  await Settings.setApiKey(original.id, "original-key");
  await receive({ type: "updateModel", configId: original.id, config: { reasoning: invalid, apiKey: "new-key" } });
  assert.ok(lastModelSave(posted).error);
  assert.deepEqual(Settings.getModels(), [original]);

  const corrupt = { ...original, reasoning: invalid };
  await Settings.setModels([corrupt]);
  await receive({ type: "cloneModel", configId: original.id });
  assert.match(notices.at(-1), /Could not clone/);
  assert.deepEqual(Settings.getModels(), [corrupt]);
  assert.deepEqual([...secrets.values()], ["original-key"]);
  assert.equal(changes.length, 0);
});

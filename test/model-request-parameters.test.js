const Module = require("node:module");
const test = require("node:test");
const assert = require("node:assert/strict");
const originalLoad = Module._load;
const errors = [];
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return { workspace: {}, window: {
    createOutputChannel: () => ({ appendLine() {} }),
    showErrorMessage: (message) => { errors.push(message); },
  } };
  if (request === "../mcp/processManager") return { getRunningIds: () => [], isRunning: () => false };
  return originalLoad(request, parent, isMain);
};
const Settings = require("../src/config/Settings");
const ModelConfigPanel = require("../src/config/ModelConfigPanel");
Module._load = originalLoad;

/** In-memory extension storage with JSON roundtrips matching persisted settings. */
function setup(t, initialModels = []) {
  const state = new Map([["cce.models", initialModels]]);
  const secrets = new Map();
  const posted = [];
  let changes = 0;
  Settings.init({
    globalState: {
      get: (key, fallback) => state.has(key) ? JSON.parse(JSON.stringify(state.get(key))) : fallback,
      update: async (key, value) => { state.set(key, JSON.parse(JSON.stringify(value))); },
    },
    secrets: {
      get: async key => secrets.get(key),
      store: async (key, value) => { secrets.set(key, value); },
      delete: async key => { secrets.delete(key); },
    },
  });
  ModelConfigPanel._panel = { webview: { postMessage: message => posted.push(message) } };
  const listener = () => { changes++; };
  const unregister = ModelConfigPanel.addListener(listener);
  t.after(() => { ModelConfigPanel._panel = null; unregister(); });
  return { state, secrets, posted, changes: () => changes };
}

const config = { name: "Router", provider: "openai", modelId: "test", endpoint: "https://openrouter.ai/api/v1" };
const parameters = { provider: { quantizations: ["fp16", "bf16"] }, reasoning: { effort: "xHigh" } };

test("settings panel reports defaults for unset compaction turns and agent capacity without overriding saved values", async (t) => {
  const { posted } = setup(t);
  ModelConfigPanel._postData();
  const defaults = posted.find(message => message.type === "dataLoaded");
  assert.equal(defaults.compaction.keepTurns, 2);
  assert.equal(defaults.maxSimultaneousAgents, 10);

  await Settings.setCompaction({ keepTurns: 10 });
  await Settings.setMaxSimultaneousAgents(3);
  posted.length = 0;
  ModelConfigPanel._postData();
  const saved = posted.find(message => message.type === "dataLoaded");
  assert.equal(saved.compaction.keepTurns, 10);
  assert.equal(saved.maxSimultaneousAgents, 3);
});

test("maximum simultaneous agent setting clamps to one through ten", async (t) => {
  setup(t);
  await Settings.setMaxSimultaneousAgents(0);
  assert.equal(Settings.getMaxSimultaneousAgents(), 1);
  await Settings.setMaxSimultaneousAgents(12);
  assert.equal(Settings.getMaxSimultaneousAgents(), 10);
});

test("auto-close is enabled only by a stored boolean true", async (t) => {
  const { state } = setup(t);
  assert.equal(Settings.getAutoCloseAgents(), false);
  await Settings.setAutoCloseAgents(true);
  assert.equal(Settings.getAutoCloseAgents(), true);
  await Settings.setAutoCloseAgents(false);
  assert.equal(Settings.getAutoCloseAgents(), false);
  state.set("cce.autoCloseAgents", "true");
  assert.equal(Settings.getAutoCloseAgents(), false);
});

test("adding a model persists parameters and acknowledges saving without exposing its key", async (t) => {
  const storage = setup(t);
  await ModelConfigPanel._addModel({ ...config, apiKey: "secret", requestParameters: parameters });
  const models = Settings.getModels();
  assert.equal(models.length, 1);
  assert.deepEqual(models[0].requestParameters, parameters);
  assert.equal(Settings.getDefaultModel(), models[0].id);
  assert.equal(await Settings.getApiKey(models[0].id), "secret");
  assert.equal(Object.hasOwn(models[0], "apiKey"), false);
  const loaded = storage.posted.find(message => message.type === "dataLoaded");
  assert.deepEqual(loaded.modelSave, { saved: true });
  assert.deepEqual(loaded.models, models);
  assert.equal(JSON.stringify(loaded).includes("secret"), false);
  assert.equal(storage.changes(), 1);
});

test("editing persists overrides, omitted values retain them and empty object clears them", async (t) => {
  const storage = setup(t, [{ id: "one", ...config }, { id: "two", ...config, requestParameters: { temperature: 0.8 } }]);
  await ModelConfigPanel._updateModel("one", { requestParameters: parameters });
  assert.deepEqual(Settings.getModels()[0].requestParameters, parameters);
  await ModelConfigPanel._updateModel("one", { name: "Renamed" });
  assert.deepEqual(Settings.getModels()[0].requestParameters, parameters);
  await ModelConfigPanel._updateModel("one", { requestParameters: {} });
  assert.deepEqual(Settings.getModels()[0].requestParameters, {});
  assert.deepEqual(Settings.getModels()[1].requestParameters, { temperature: 0.8 });
  assert.equal(storage.changes(), 3);
});

test("legacy models load unchanged and can save without request parameters", async (t) => {
  setup(t, [{ id: "old", ...config }]);
  assert.equal(Settings.getModels()[0].requestParameters, undefined);
  await ModelConfigPanel._updateModel("old", { name: "Renamed" });
  assert.equal(Settings.getModels()[0].requestParameters, undefined);
  await ModelConfigPanel._addModel(config);
  assert.deepEqual(Settings.getModels()[1].requestParameters, {});
});

test("invalid add is rejected on the host without creating a model or storing its key", async (t) => {
  const storage = setup(t);
  for (const invalid of ["{", [], null, { stream: false }, JSON.parse('{"a":[{"constructor":{}}]}')]) {
    await ModelConfigPanel._addModel({ ...config, apiKey: "secret", requestParameters: invalid });
    assert.deepEqual(Settings.getModels(), []);
    assert.equal(storage.secrets.size, 0);
    assert.equal(storage.changes(), 0);
    assert.ok(storage.posted.filter(message => message.type === "dataLoaded").at(-1).modelSave.error);
  }
});

test("invalid edit leaves the stored model, key and overrides intact", async (t) => {
  const initial = { id: "one", ...config, requestParameters: parameters };
  const storage = setup(t, [initial]);
  await Settings.setApiKey("one", "old-key");
  await ModelConfigPanel._updateModel("one", { name: "Should not change", apiKey: "new-key", requestParameters: { messages: [] } });
  assert.deepEqual(Settings.getModels(), [initial]);
  assert.equal(await Settings.getApiKey("one"), "old-key");
  assert.equal(storage.changes(), 0);
  assert.match(storage.posted.find(message => message.type === "dataLoaded").modelSave.error, /managed by CCE/);
});

test("editing a missing model reports an error so the editor does not stay pending", async (t) => {
  const storage = setup(t);
  await ModelConfigPanel._updateModel("missing", { name: "New" });
  assert.match(storage.posted.find(message => message.type === "dataLoaded").modelSave.error, /no longer exists/);
});

test("cloning saves an independent copy next to the source and refreshes only the model list", async (t) => {
  const original = { ...config, id: "one", requestParameters: parameters };
  const other = { ...config, id: "two", name: "Other" };
  const storage = setup(t, [original, other]);
  await Settings.setApiKey(original.id, "original-secret");
  await Settings.setDefaultModel(original.id);

  await ModelConfigPanel._cloneModel(original.id);

  const models = Settings.getModels();
  assert.equal(models.length, 3);
  const [, clone] = models;
  assert.ok(clone.id);
  assert.notEqual(clone.id, original.id);
  assert.notEqual(clone.id, other.id);
  assert.deepEqual(models, [original, { ...original, id: clone.id, name: "Router (copy)" }, other]);
  assert.equal(Settings.getDefaultModel(), original.id);
  assert.equal(await Settings.getApiKey(clone.id), "original-secret");
  assert.deepEqual(storage.posted, [{ type: "modelsChanged", models }]);
  assert.equal(JSON.stringify(storage.posted).includes("original-secret"), false);
  assert.equal(storage.changes(), 1);

  await ModelConfigPanel._updateModel(clone.id, { apiKey: "clone-secret", requestParameters: { temperature: 0.5 } });
  assert.deepEqual(Settings.getModels()[0], original);
  assert.equal(await Settings.getApiKey(original.id), "original-secret");
});

test("rapid clones of a model without an API key get distinct names and IDs", async (t) => {
  const original = { ...config, id: "one" };
  const storage = setup(t, [original]);
  await Promise.all([
    ModelConfigPanel._queueModelChange(() => ModelConfigPanel._cloneModel(original.id)),
    ModelConfigPanel._queueModelChange(() => ModelConfigPanel._cloneModel(original.id)),
  ]);

  const models = Settings.getModels();
  assert.deepEqual(models.map(model => model.name), ["Router", "Router (copy 2)", "Router (copy)"]);
  assert.equal(new Set(models.map(model => model.id)).size, 3);
  assert.ok(models.every(model => !Object.hasOwn(model, "requestParameters")));
  assert.equal(storage.secrets.size, 0);
  assert.equal(storage.changes(), 2);
});

test("cloning a missing model leaves settings unchanged", async (t) => {
  const storage = setup(t);
  await ModelConfigPanel._cloneModel("missing");
  assert.match(errors.at(-1), /no longer exists/);
  assert.deepEqual(Settings.getModels(), []);
  assert.equal(storage.secrets.size, 0);
  assert.equal(storage.posted.length, 0);
  assert.equal(storage.changes(), 0);
});

test("a failed clone save removes the copied key and leaves the original intact", async (t) => {
  const original = { ...config, id: "one" };
  const storage = setup(t, [original]);
  await Settings.setApiKey(original.id, "original-secret");
  t.mock.method(Settings, "setModels", async () => { throw new Error("Storage unavailable"); });

  await ModelConfigPanel._cloneModel(original.id);

  assert.match(errors.at(-1), /Could not clone/);
  assert.deepEqual(Settings.getModels(), [original]);
  assert.deepEqual([...storage.secrets.values()], ["original-secret"]);
  assert.equal(storage.posted.length, 0);
  assert.equal(storage.changes(), 0);
});

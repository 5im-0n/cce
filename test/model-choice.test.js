const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveModelId, getModelReasoning, resolveEffort } = require("../src/chat/model-choice");
const { getBuiltinReasoningDefaults } = require("../src/config/reasoning");

const MODELS = [
  { id: "m1", name: "First" },
  { id: "m2", name: "Second" },
];

test("a chat keeps its own model when it still exists", () => {
  assert.equal(resolveModelId(MODELS, "m2", "m1"), "m2");
});

test("the global default is used when the chat has no model yet", () => {
  assert.equal(resolveModelId(MODELS, undefined, "m2"), "m2");
  assert.equal(resolveModelId(MODELS, "", "m2"), "m2");
});

test("a deleted model falls back to the first configured model", () => {
  assert.equal(resolveModelId(MODELS, "deleted", "also-deleted"), "m1");
});

test("no models resolves to an empty id", () => {
  assert.equal(resolveModelId([], "m1", "m1"), "");
  assert.equal(resolveModelId(undefined, "m1", "m1"), "");
});

test("model reasoning inherits unless a valid per-model list replaces it", () => {
  const shared = getBuiltinReasoningDefaults("high");
  const model = { id: "m1", name: "Custom", modelId: "custom", endpoint: "https://example.com", provider: "openai" };
  assert.equal(getModelReasoning(model, shared), shared);
  assert.equal(getModelReasoning({ ...model, reasoning: { levels: [], defaultEffort: "invalid" } }, shared), shared);
  const reasoning = { levels: ["off", "xxxHigh"], defaultEffort: "xxxHigh" };
  assert.deepEqual(getModelReasoning({ ...model, reasoning }, shared), reasoning);
  assert.equal(getModelReasoning({ ...model, provider: "anthropic" }, shared), null);
});

test("effort: exact matching override wins, otherwise use the active list's default", () => {
  const config = { levels: ["xxxHigh", "low"], defaultEffort: "low" };
  assert.deepEqual(resolveEffort(config, "xxxHigh"), { effort: "xxxHigh", override: "xxxHigh" });
  assert.deepEqual(resolveEffort(config, "xxxhigh"), { effort: "low", override: "" });
  assert.deepEqual(resolveEffort(config), { effort: "low", override: "" });
  assert.deepEqual(resolveEffort(null, "medium"), { effort: "off", override: "" });
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { getBuiltinReasoningDefaults, parseReasoningConfig } = require("../src/config/reasoning");

test("built-in reasoning options preserve the last valid legacy default", () => {
  assert.deepEqual(getBuiltinReasoningDefaults(), {
    levels: ["off", "low", "medium", "high", "max"], defaultEffort: "medium",
  });
  assert.equal(getBuiltinReasoningDefaults("off").defaultEffort, "off");
  assert.equal(getBuiltinReasoningDefaults("unknown").defaultEffort, "medium");
});

test("custom levels are ordered and case-sensitive and do not require off", () => {
  const config = { levels: [" xxxHigh ", "xxxhigh", "high"], defaultEffort: "xxxHigh" };
  const parsed = parseReasoningConfig(config);
  assert.deepEqual(parsed, { levels: ["xxxHigh", "xxxhigh", "high"], defaultEffort: "xxxHigh" });
  assert.notEqual(parsed.levels, config.levels);
});

test("reasoning configs reject empty, duplicate and unlisted values", () => {
  assert.throws(() => parseReasoningConfig(null), /select a default/);
  assert.throws(() => parseReasoningConfig({ levels: [] }), /at least one/);
  assert.throws(() => parseReasoningConfig({ levels: [" ", "high"] }), /non-empty/);
  assert.throws(() => parseReasoningConfig({ levels: ["foo\nbar"] }), /one line/);
  assert.throws(() => parseReasoningConfig({ levels: ["high", " high"] }), /unique/);
  assert.throws(() => parseReasoningConfig({ levels: ["xxxHigh"], defaultEffort: "xxxhigh" }), /from the list/);
});

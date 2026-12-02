const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createDropdowns() {
  const html = fs.readFileSync(path.join(__dirname, "../webview-ui/chat.html"), "utf8");
  const source = html.slice(html.indexOf("    function populateModels("), html.indexOf("    // ── event listeners ──"));
  const modelSelect = { appendChild() {} };
  const reasoningSelect = {
    options: [],
    appendChild(option) { this.options.push(option); },
    replaceChildren() { this.options.length = 0; },
  };
  const populate = vm.runInNewContext(`${source}\npopulateModels`, {
    modelSelect, reasoningSelect, currentModelId: "", CONFIGURE_VALUE: "__configure__",
    document: { createElement: () => ({}) },
  });
  return { populate, reasoningSelect };
}

test("the reasoning dropdown shows the default and the exact levels of the active model", () => {
  const { populate, reasoningSelect } = createDropdowns();
  const models = [{ id: "test", name: "Test" }, { id: "other", name: "Other" }];
  populate(models, "test", { levels: ["off", "xxxHigh", "xxxhigh"], defaultEffort: "off" }, "xxxHigh");
  assert.equal(reasoningSelect.hidden, false);
  assert.deepEqual(reasoningSelect.options.map((o) => [o.value, o.textContent]), [
    ["", "Use default (off)"], ["off", "off"], ["xxxHigh", "xxxHigh"], ["xxxhigh", "xxxhigh"],
  ]);
  assert.equal(reasoningSelect.value, "xxxHigh");

  populate(models, "other", null, "");
  assert.equal(reasoningSelect.hidden, true);
  assert.equal(reasoningSelect.disabled, true);
  assert.deepEqual(reasoningSelect.options, []);
});

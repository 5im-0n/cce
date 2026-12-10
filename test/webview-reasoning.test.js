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

test("shared defaults have their own tab, and the model form link preserves drafts", () => {
  const html = fs.readFileSync(path.join(__dirname, "../webview-ui/settings.html"), "utf8");
  const nav = html.slice(html.indexOf('<nav class="tab-sidebar">'), html.indexOf("</nav>"));
  assert.deepEqual([...nav.matchAll(/data-tab="([^"]+)"/g)].slice(0, 2).map((match) => match[1]), ["models", "reasoning"]);
  const models = html.slice(html.indexOf('id="tab-models"'), html.indexOf('id="tab-reasoning"'));
  assert.match(models, /id="editReasoningDefaultsLink" href="#tab-reasoning"/);
  assert.doesNotMatch(models, /id="reasoningDefaultsLevels"/);
  assert.match(html.slice(html.indexOf('id="tab-reasoning"')), /id="reasoningDefaultsLevels"/);

  const element = (active = false) => {
    const classes = new Set(active ? ["active"] : []);
    return {
      classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
      addEventListener(type, listener) { this[type] = listener; },
    };
  };
  const modelsBtn = { ...element(true), dataset: { tab: "models" } };
  const reasoningBtn = { ...element(), dataset: { tab: "reasoning" } };
  const modelsTab = element(true);
  const reasoningTab = element();
  const link = element();
  let focused = false;
  const byId = {
    "tab-models": modelsTab, "tab-reasoning": reasoningTab, reasoningTabBtn: reasoningBtn,
    editReasoningDefaultsLink: link, reasoningDefaultsTitle: { focus: () => { focused = true; } },
    displayName: { value: "Unsaved model" }, reasoningDefaultsLevels: { value: "off\nxxxHigh" },
  };
  const tabScript = html.slice(html.indexOf("    var tabBtns ="), html.indexOf("    // ── Models tab ──\n    var modelListEl"));
  vm.runInNewContext(tabScript, {
    document: {
      getElementById: (id) => byId[id],
      querySelectorAll: (selector) => selector === ".tab-btn" ? [modelsBtn, reasoningBtn] : [modelsTab, reasoningTab],
    },
  });
  let prevented = false;
  link.click({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(focused, true);
  assert.equal(reasoningBtn.classList.contains("active"), true);
  assert.equal(reasoningTab.classList.contains("active"), true);
  assert.equal(modelsTab.classList.contains("active"), false);

  modelsBtn.click();
  assert.equal(modelsTab.classList.contains("active"), true);
  assert.equal(reasoningTab.classList.contains("active"), false);
  assert.equal(byId.displayName.value, "Unsaved model");
  assert.equal(byId.reasoningDefaultsLevels.value, "off\nxxxHigh");
});

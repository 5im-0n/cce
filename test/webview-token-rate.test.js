const test = require("node:test");
const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../webview-ui/chat.html"), "utf8");
const script = html.slice(html.indexOf("<script>") + "<script>".length, html.indexOf("</script>"));

/** Minimal DOM double for the real chat-pane script. */
function element(tag = "div", dataUi = "") {
  const handlers = new Map();
  return {
    tag, dataUi, children: [], parent: null, dataset: {}, style: {}, hidden: false,
    className: "", textContent: "", value: "",
    get innerHTML() { return this.html || ""; },
    set innerHTML(value) { this.html = value; for (const child of [...this.children]) child.remove(); },
    get classList() {
      return {
        add: (name) => { if (!this.classList.contains(name)) this.className += " " + name; },
        remove: (name) => { this.className = this.className.split(" ").filter((cls) => cls !== name).join(" "); },
        contains: (name) => this.className.split(" ").includes(name),
        toggle: (name, force) => (force ? this.classList.add(name) : this.classList.remove(name)),
      };
    },
    addEventListener(name, handler) { handlers.set(name, handler); },
    dispatch(name, event = {}) { handlers.get(name)?.(event); },
    click() { if (!this.disabled) this.dispatch("click", { target: this }); },
    focus() {},
    scrollIntoView(options) { this.scrolledIntoView = options || true; },
    setAttribute(name, value) { this[name] = value; },
    appendChild(child) { return this.insertBefore(child, null); },
    insertBefore(child, next) {
      child.remove();
      child.parent = this;
      this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
      return child;
    },
    remove() {
      if (!this.parent) return;
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    },
    matches(selector) {
      const data = /^\[data-ui="(.*)"\]$/.exec(selector);
      if (data) return this.dataUi === data[1];
      if (selector.startsWith(".")) return selector.slice(1).split(".").every(name => this.classList.contains(name));
      return this.tag === selector;
    },
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; },
    querySelectorAll(selector) {
      return this.children.flatMap(child => (child.matches(selector) ? [child] : []).concat(child.querySelectorAll(selector)));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    contains(node) { return this === node || this.children.some(child => child.contains(node)); },
  };
}

/** Initialize chat panes without running the VS Code bootstrap. */
function setup() {
  const sandbox = {
    AbortController,
    crypto: webcrypto,
    marked: require("../webview-ui/marked"),
    document: { createElement: tag => element(tag), addEventListener() {} },
    window: { addEventListener() {}, getSelection: () => null },
  };
  vm.runInNewContext(script.slice(0, script.indexOf("  // One host connection;")), sandbox);
  return function pane() {
    const root = element();
    for (const [, name] of html.matchAll(/data-ui="(\w+)"/g)) root.appendChild(element("div", name));
    const ui = name => root.querySelector(`[data-ui="${name}"]`);
    const messages = ui("messages");
    const composer = ui("sendBtn");
    const input = ui("userInput");
    composer.title = "Send";
    ui("editBanner").style.display = "none";
    ui("sendStatus").hidden = true;
    messages.appendChild(Object.assign(element(), { className: "empty-state" }));
    const sent = [];
    const { receive } = sandbox.createChatPane(root, message => sent.push(structuredClone(message)), () => {});
    return { root, ui, messages, composer, input, sent, receive };
  };
}

test("the token rate sits next to the attach button, after the background jobs indicator", () => {
  const pane = setup()();
  const rate = pane.ui("tokenRate");
  assert.ok(rate, "the pane has a token-rate element");
  assert.equal(rate.hidden, true, "hidden until a rate has been measured");

  const toolbar = html.slice(html.indexOf('<div class="toolbar-left">'), html.indexOf('<div class="toolbar-right">'));
  const attachAt = toolbar.indexOf('data-ui="attachBtn"');
  const jobsAt = toolbar.indexOf('data-ui="jobsBtn"');
  const rateAt = toolbar.indexOf('data-ui="tokenRate"');
  assert.ok(attachAt >= 0 && jobsAt > attachAt && rateAt > jobsAt,
    "the rate renders to the right of the jobs indicator, which is to the right of the attach button");
});

test("a live rate shows while streaming and stays visible after the turn finishes", () => {
  const pane = setup()();
  const rate = pane.ui("tokenRate");

  pane.receive({ type: "tokenRate", messageId: "m1", active: true, tokens: 20, durationMs: 250, tokensPerSecond: 80 });
  assert.equal(rate.hidden, false);
  // The rate is an estimate, so both the label and the tooltip say so.
  assert.equal(rate.textContent, "≈80.0 t/s");
  assert.match(rate.title, /≈20 tokens in 0\.3s/, "the tooltip explains the measurement");
  assert.match(rate.title, /generating/);

  pane.receive({ type: "tokenRate", messageId: "m1", active: false, tokens: 40, durationMs: 500, tokensPerSecond: 80 });
  assert.equal(rate.hidden, false);
  assert.equal(rate.textContent, "≈80.0 t/s");
  assert.doesNotMatch(rate.title, /generating/);

  pane.receive({ type: "partialResponse", messageId: "m1", text: "Done." });
  pane.receive({ type: "responseComplete", messageId: "m1" });
  pane.receive({ type: "busyChanged", busy: false });
  assert.equal(rate.hidden, false, "the number stays visible after the response finishes");
  assert.equal(rate.textContent, "≈80.0 t/s");
});

test("fast and slow rates are formatted readably", () => {
  const pane = setup()();
  const rate = pane.ui("tokenRate");

  pane.receive({ type: "tokenRate", messageId: "m1", active: false, tokens: 1000, durationMs: 4000, tokensPerSecond: 123.6 });
  assert.equal(rate.textContent, "≈124 t/s", "three-digit rates drop the decimal");

  pane.receive({ type: "tokenRate", messageId: "m1", active: false, tokens: 100, durationMs: 1000, tokensPerSecond: 99.4 });
  assert.equal(rate.textContent, "≈99.4 t/s");

  pane.receive({ type: "tokenRate", messageId: "m1", active: false, tokens: 5, durationMs: 1000, tokensPerSecond: 4.25 });
  assert.equal(rate.textContent, "≈4.3 t/s");
});

test("a measurement without tokens is ignored instead of flashing a zero", () => {
  const pane = setup()();
  const rate = pane.ui("tokenRate");
  pane.receive({ type: "tokenRate", messageId: "m1", active: false, tokens: 0, durationMs: 0, tokensPerSecond: 0 });
  assert.equal(rate.hidden, true);
  assert.equal(rate.textContent, "");

  pane.receive({ type: "tokenRate", messageId: "m1", active: false, tokens: 10, durationMs: 250, tokensPerSecond: 40 });
  assert.equal(rate.hidden, false);
  pane.receive({ type: "tokenRate", messageId: "m2", active: false, tokens: 0, durationMs: 0, tokensPerSecond: NaN });
  assert.equal(rate.textContent, "≈40.0 t/s", "a later invalid measurement keeps the previous number");
});

test("switching, clearing or replaying a session resets the indicator", () => {
  const pane = setup()();
  const rate = pane.ui("tokenRate");
  const measured = { type: "tokenRate", messageId: "m1", active: false, tokens: 40, durationMs: 500, tokensPerSecond: 80 };

  pane.receive(measured);
  pane.receive({ type: "sessionSwitched", sessionId: "s2" });
  assert.equal(rate.hidden, true);
  assert.equal(rate.textContent, "");

  pane.receive(measured);
  pane.receive({ type: "clearChat" });
  assert.equal(rate.hidden, true);

  pane.receive(measured);
  pane.receive({ type: "historyRestored", messages: [], jobs: [] });
  assert.equal(rate.hidden, true);
  assert.equal(rate.textContent, "");
});

test("each chat pane keeps its own indicator", () => {
  const createPane = setup();
  const main = createPane();
  const agent = createPane();
  main.receive({ type: "tokenRate", messageId: "m1", active: false, tokens: 40, durationMs: 500, tokensPerSecond: 80 });
  assert.equal(main.ui("tokenRate").hidden, false);
  assert.equal(agent.ui("tokenRate").hidden, true, "another chat tab is not affected");
});

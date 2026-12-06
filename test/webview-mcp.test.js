const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../webview-ui/settings.html"), "utf8");
const script = new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1], { filename: "settings.html" });

/** Run the actual settings script with just the DOM operations exercised by these tests. */
function createSettings() {
  const messages = [];
  const elements = new Map();
  const makeElement = (tag) => {
    const events = new Map();
    const children = [];
    let text = "";
    return {
      tag, children, value: "", style: {}, dataset: {}, classList: new Set(),
      get firstChild() { return children[0] || null; },
      get nextSibling() {
        const siblings = this.parent.children;
        return siblings[siblings.indexOf(this) + 1] || null;
      },
      set textContent(value) { this.replaceChildren(); text = String(value); },
      get textContent() { return text + children.map((child) => child.textContent).join(""); },
      replaceChildren() { while (children.length) children[0].remove(); text = ""; },
      remove() {
        if (!this.parent) return;
        const siblings = this.parent.children;
        siblings.splice(siblings.indexOf(this), 1);
        this.parent = null;
      },
      appendChild(child) { this.insertBefore(child, null); },
      insertBefore(child, next) {
        child.remove();
        children.splice(next ? children.indexOf(next) : children.length, 0, child);
        child.parent = this;
      },
      setAttribute() {},
      querySelectorAll(selector) {
        return children.flatMap((child) => [
          ...(child.tag === selector ? [child] : []), ...child.querySelectorAll(selector),
        ]);
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
      addEventListener(type, fn) { events.set(type, fn); },
      click() { if (!this.disabled && !this.hidden) events.get("click")(); },
    };
  };
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  const tabs = ["models", "mcp"].map((tab) => {
    const button = get(tab);
    button.dataset.tab = tab;
    button.classList.remove = button.classList.delete;
    button.classList.contains = button.classList.has;
    if (tab === "models") button.classList.add("active");
    const content = get(`tab-${tab}`);
    content.classList.remove = content.classList.delete;
    return button;
  });
  let onMessage;
  script.runInNewContext({
    acquireVsCodeApi: () => ({ postMessage: (msg) => messages.push(JSON.parse(JSON.stringify(msg))) }),
    document: {
      getElementById: get,
      createElement: makeElement,
      querySelectorAll: (selector) => selector === ".tab-btn" ? tabs : [get("tab-models"), get("tab-mcp")],
    },
    window: { addEventListener: (type, fn) => { assert.equal(type, "message"); onMessage = fn; } },
  });
  const receive = (data) => onMessage({ data });
  return {
    get, messages, receive,
    load: (mcpServers) => receive({ type: "dataLoaded", mcpServers }),
    discover: (serverId, discovery) => receive({ type: "mcpDiscovery", serverId, discovery }),
    cards: get("mcpDiagnosticsList").children,
  };
}

const http = { id: "http", name: "Remote <server>", hasUrl: true, urlOrigin: "https://example.test", headerNames: ["X-Test"] };
const local = { id: "local", name: "Local", command: "local&command", args: ["<arg>"] };

test("diagnostics follows Add Server and refreshes on entry and reentry only", () => {
  assert.match(html, /id="mcpSaveBtn">Add Server<\/button>[\s\S]*?<\/div>\s*<section class="mcp-diagnostics"/);
  const ui = createSettings();
  ui.get("mcp").click();
  ui.get("mcp").click();
  ui.get("models").click();
  ui.get("mcp").click();
  assert.deepEqual(ui.messages, [
    { type: "requestData" }, { type: "refreshMcpTools" }, { type: "refreshMcpTools" },
  ]);
});

test("server diagnostics start collapsed and keep their independent state through refreshes", () => {
  const ui = createSettings();
  ui.load([http, local]);
  const [remoteCard, localCard] = ui.cards;
  for (const card of ui.cards) {
    assert.equal(card.tag, "details");
    assert.equal(card.firstChild.tag, "summary");
    assert.equal(card.open, false);
    assert.equal(card.firstChild.querySelector("button"), null);
  }
  assert.deepEqual(remoteCard.firstChild.children.map((el) => el.textContent), [http.name, "Not yet checked."]);

  remoteCard.open = true;
  ui.discover(http.id, { phase: "loading" });
  ui.discover(http.id, { phase: "ready", tools: [{ name: "lookup" }] });
  ui.discover(local.id, { phase: "error", message: "Connection refused" });
  ui.load([local, http]);
  assert.deepEqual(ui.cards, [localCard, remoteCard]);
  assert.equal(remoteCard.open, true);
  assert.equal(localCard.open, false);
  assert.equal(remoteCard.firstChild.children[1].textContent, "1 tool");
  assert.equal(localCard.firstChild.children[1].textContent, "Error");
  assert.equal(localCard.querySelector("p").textContent, "Connection refused");

  remoteCard.open = false;
  ui.discover(http.id, { phase: "error", message: "Unavailable" });
  assert.equal(remoteCard.open, false);
});

test("incremental discovery renders safe text per server and does not reset unrelated UI", () => {
  const ui = createSettings();
  ui.load([http, local]);
  const [remoteCard, localCard] = ui.cards;
  const [refresh, full] = remoteCard.querySelectorAll("button");
  assert.equal(remoteCard.firstChild.children[0].textContent, http.name);
  assert.equal(remoteCard.firstChild.children[1].textContent, "Not yet checked.");
  remoteCard.open = true;
  assert.equal(full.hidden, true);
  refresh.click();
  assert.deepEqual(ui.messages.at(-1), { type: "refreshMcpTools", serverId: http.id });

  ui.discover(local.id, { phase: "ready", tools: [] });
  assert.match(localCard.textContent, /no tools reported/);
  ui.discover(http.id, { phase: "loading" });
  assert.match(remoteCard.textContent, /Discovering tools/);
  assert.equal(refresh.disabled, true);
  const tool = { name: "<tool>", description: "Handles <em>literal</em> & text" };
  ui.discover(http.id, { phase: "ready", tools: [tool] });
  assert.equal(refresh.disabled, false);
  assert.equal(remoteCard.querySelector("strong").textContent, tool.name);
  assert.equal(remoteCard.querySelector("li").textContent, tool.name + tool.description);

  const message = "Server returned <html>";
  const request = "POST /\nAuthorization: [redacted]";
  const response = "HTTP 503\n<error>Unavailable</error>";
  ui.get("systemPrompt").value = "Unsaved prompt";
  ui.get("mcpName").value = "Unsaved server name";
  ui.get("mcpList").innerHTML = "unchanged server list";
  ui.discover(http.id, { phase: "error", message, http: { request, response }, hasDetails: true });
  const details = remoteCard.querySelector("details");
  assert.equal(details.open, false);
  assert.equal(remoteCard.firstChild.children[1].textContent, "Error");
  assert.equal(remoteCard.querySelector("p").textContent, message);
  assert.deepEqual(details.querySelectorAll("pre").map((el) => el.textContent), [request, response]);
  assert.equal(full.hidden, false);
  full.click();
  assert.deepEqual(ui.messages.at(-1), { type: "openMcpDiagnostics", serverId: http.id });

  details.open = true;
  ui.discover(local.id, { phase: "loading" });
  assert.equal(remoteCard.querySelector("details"), details);
  assert.equal(details.open, true);
  assert.equal(ui.get("systemPrompt").value, "Unsaved prompt");
  assert.equal(ui.get("mcpName").value, "Unsaved server name");
  assert.equal(ui.get("mcpList").innerHTML, "unchanged server list");
  ui.receive({ type: "mcpStatus", statuses: {} });
  ui.load([local, http]);
  assert.deepEqual(ui.cards, [localCard, remoteCard]);
  assert.equal(remoteCard.querySelector("details"), details);
  assert.equal(details.open, true);
  assert.match(localCard.textContent, /Discovering tools/);
  assert.match(ui.get("mcpList").innerHTML, /example\.test — Headers: X-Test/);
  assert.match(ui.get("mcpList").innerHTML, /local&amp;command &lt;arg&gt;/);
});

test("settings snapshots reconcile new, disabled and removed servers without issuing more probes", () => {
  const ui = createSettings();
  ui.load([{ ...http, enabled: false }]);
  assert.equal(ui.cards[0].firstChild.children[1].textContent, "Disabled.");
  assert.equal(ui.cards[0].querySelector("button").disabled, true);
  ui.discover(http.id, { phase: "disabled" });
  ui.discover(local.id, { phase: "loading" });
  assert.equal(ui.cards.length, 1);
  ui.load([http, local]);
  assert.equal(ui.cards[0].firstChild.children[1].textContent, "Not yet checked.");
  assert.match(ui.cards[1].textContent, /Discovering tools/);
  ui.discover(http.id, { phase: "ready", tools: [{ name: "old-tool" }] });
  ui.load([{ ...http, enabled: false }, local]);
  assert.equal(ui.cards[0].firstChild.children[1].textContent, "Disabled.");
  assert.doesNotMatch(ui.cards[0].textContent, /old-tool/);
  ui.discover(http.id, { phase: "loading" });
  ui.load([http, local]);
  assert.match(ui.cards[0].textContent, /Discovering tools/);
  ui.load([local]);
  ui.discover(http.id, { phase: "ready", tools: [{ name: "late-tool" }] });
  assert.equal(ui.cards.length, 1);
  ui.load([]);
  assert.equal(ui.cards.length, 0);
  assert.equal(ui.get("mcpDiagnosticsEmpty").hidden, false);
  ui.load([http]);
  assert.equal(ui.cards[0].firstChild.children[1].textContent, "Not yet checked.");
  assert.equal(ui.cards[0].open, false);
  assert.deepEqual(ui.messages, [{ type: "requestData" }]);
});

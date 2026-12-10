const test = require("node:test");
const assert = require("node:assert/strict");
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
      };
    },
    addEventListener(name, handler) { handlers.set(name, handler); },
    click() { handlers.get("click")?.(); },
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
    querySelectorAll(selector) {
      const data = /^\[data-ui="(.*)"\]$/.exec(selector);
      const classes = selector.startsWith(".") ? selector.slice(1).split(".") : null;
      return this.children.flatMap(child => {
        const matches = data ? child.dataUi === data[1] : classes ? classes.every(name => child.classList.contains(name)) : child.tag === selector;
        return (matches ? [child] : []).concat(child.querySelectorAll(selector));
      });
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    contains(node) { return this === node || this.children.some(child => child.contains(node)); },
  };
}

/** Initialize chat panes without running the VS Code bootstrap. */
function setup() {
  const sandbox = {
    AbortController,
    marked: { parse: text => text },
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
    messages.appendChild(Object.assign(element(), { className: "empty-state" }));
    const sent = [];
    const { receive } = sandbox.createChatPane(root, message => sent.push({ ...message }), () => {});
    return { root, messages, composer, input, sent, receive };
  };
}

function snapshot(pane, ...jobs) {
  pane.receive({ type: "backgroundJobsChanged", jobs });
}

function launchBox(pane, jobId) {
  const call = { toolName: "run_command", toolId: "call-" + jobId, args: '{"background":true}' };
  pane.receive({ type: "toolStart", ...call, runningText: "Running run_command" });
  const box = pane.messages.querySelectorAll(".tool-call").at(-1);
  pane.receive({ type: "toolCall", ...call, backgroundJobId: jobId });
  return box;
}

test("snapshots update only the original tool box, with a running accent and plain-text output", () => {
  const createPane = setup();
  const main = createPane();
  const other = createPane();
  const command = "<b>example</b>";
  const tail = "<img src=x>\n";
  const job = { id: "j", command, status: "running", elapsedSeconds: 1, timeoutSeconds: 20,
    logPath: "/tmp/<b>output</b>.log", stdoutTail: "x".repeat(5000) + tail, stderrTail: "<error>", stderrTruncated: true };
  snapshot(main, job);
  assert.equal(main.root.querySelector('[data-ui="backgroundJobs"]'), null);
  assert.equal(main.messages.querySelector(".tool-call"), null);
  assert.equal(other.messages.querySelector(".tool-call"), null);
  const box = launchBox(main, "j");
  assert.equal(box.open, false);
  assert.equal(box.classList.contains("background-active"), true);
  assert.equal(box.querySelector(".background-job-label").textContent, "Running");
  const [header, log, output] = box.querySelector(".background-job").children;
  assert.equal(log.hidden, false);
  assert.equal(log.textContent, "Output so far: /tmp/<b>output</b>.log");
  assert.equal(log.innerHTML, "");
  const [status, stop] = header.children;
  assert.equal(status.textContent, "1s elapsed · 20s timeout");
  const [stdout, stderr] = output.children;
  assert.equal(stdout.children[1].textContent, "[Output truncated]\n" + "x".repeat(4000 - tail.length) + tail);
  assert.equal(stderr.children[1].textContent, "[Output truncated]\n<error>");
  assert.equal(stdout.children[1].innerHTML, "");

  box.open = true;
  snapshot(main, { ...job, status: "exited", exitCode: 0, elapsedSeconds: 3 });
  assert.equal(main.messages.querySelector(".tool-call"), box);
  assert.equal(box.open, true);
  assert.equal(box.classList.contains("background-active"), false);
  assert.equal(box.querySelector(".background-job-label").textContent, "Exited 0");
  assert.equal(status.textContent, "3s elapsed · 20s timeout");
  assert.equal(log.textContent, "Full stdout and stderr: /tmp/<b>output</b>.log");
  assert.equal(stop.hidden, true);
  snapshot(main);
  assert.equal(main.messages.querySelector(".tool-call"), box);
  assert.equal(box.querySelector(".background-job-label").textContent, "Exited 0");
});

test("history rebuilds inline boxes without treating an old running snapshot as live", () => {
  const pane = setup()();
  const running = { id: "j", status: "running", stdoutTail: "last saved output" };
  const card = { role: "background_job", job: running, args: "saved arguments" };
  pane.receive({ type: "historyRestored", messages: [card], jobs: [] });
  let box = pane.messages.querySelector(".tool-call");
  assert.equal(box.open, false);
  assert.equal(box.classList.contains("background-active"), false);
  assert.equal(box.querySelector(".background-job-label").textContent, "Interrupted");
  assert.equal(box.querySelector("pre").textContent, "last saved output");
  assert.equal(box.querySelector("button").hidden, true);

  pane.receive({ type: "historyRestored", messages: [card], jobs: [running] });
  box = pane.messages.querySelector(".tool-call");
  assert.equal(box.classList.contains("background-active"), true);
  assert.equal(box.querySelector("button").hidden, false);
  launchBox(pane, "j");
  assert.deepEqual(pane.messages.querySelectorAll(".tool-call"), [box]);
});

test("stopping a job is separate from cancelling an assistant-only follow-up", () => {
  const pane = setup()();
  pane.input.value = "unsent draft";
  snapshot(pane, { id: "j", status: "running" });
  const stop = launchBox(pane, "j").querySelector("button");
  stop.click();
  assert.equal(pane.composer.title, "Send");

  pane.receive({ type: "backgroundTurnStarted", messageId: "follow-up" });
  assert.equal(pane.input.value, "unsent draft");
  assert.equal(pane.messages.querySelector(".empty-state"), null);
  assert.equal(pane.messages.querySelector(".thinking").dataset.msgId, "follow-up");
  assert.equal(pane.messages.querySelector(".message.user"), null);
  assert.equal(pane.composer.title, "Stop");
  stop.click();
  pane.composer.click();
  assert.deepEqual(pane.sent, [
    { type: "stopBackgroundJob", jobId: "j" },
    { type: "stopBackgroundJob", jobId: "j" },
    { type: "cancelMessage" },
  ]);

  pane.receive({ type: "partialResponse", messageId: "follow-up", text: "Job finished." });
  pane.receive({ type: "responseComplete", messageId: "follow-up" });
  assert.equal(pane.messages.querySelector(".thinking"), null);
  assert.equal(pane.messages.querySelector(".message.assistant").querySelector(".message-content").innerHTML, "Job finished.");
  assert.equal(pane.messages.querySelector(".message.user"), null);
  assert.equal(pane.composer.title, "Send");
  assert.equal(stop.hidden, false);
});

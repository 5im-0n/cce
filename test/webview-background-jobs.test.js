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

test("a completion report renders as a user bubble without an edit pencil", () => {
  const pane = setup()();
  const report = "CCE background command completion:\n{\"job_id\":\"j\"}";
  pane.receive({ type: "historyRestored", messages: [{ role: "user", id: "u1", content: "run the tests", images: [] }] });
  pane.receive({ type: "userMessage", messageId: "background-1", text: report, synthetic: true });
  const bubbles = pane.messages.querySelectorAll(".message.user");
  assert.equal(bubbles.length, 2);
  assert.equal(bubbles[1].textContent, report, "the notice is shown like a normal user turn");
  assert.equal(bubbles[1].classList.contains("synthetic"), true);
  assert.equal(bubbles[1].dataset.msgId, undefined, "a completion report is not an editable message");
  assert.equal(bubbles[1].querySelector(".edit-btn"), null);
  assert.equal(bubbles[0].classList.contains("editable"), true, "the last real user message stays editable");
  assert.equal(bubbles[0].querySelector(".edit-btn") !== null, true);
  pane.receive({ type: "backgroundTurnStarted", messageId: "background-1" });
  assert.equal(bubbles[0].classList.contains("editable"), false, "no pencil while the wake turn streams");
  pane.receive({ type: "partialResponse", messageId: "background-1", text: "Done." });
  pane.receive({ type: "responseComplete", messageId: "background-1" });
  pane.receive({ type: "busyChanged", busy: false });
  assert.equal(bubbles[0].classList.contains("editable"), true, "the pencil comes back to the real user message");
  assert.equal(bubbles[1].classList.contains("editable"), false);

  pane.receive({ type: "historyRestored", messages: [
    { role: "user", id: "u1", content: "run the tests", images: [] },
    { role: "user", content: report, synthetic: true },
    { role: "assistant", content: "Done." },
  ] });
  const restored = pane.messages.querySelectorAll(".message.user");
  assert.equal(restored.length, 2);
  assert.equal(restored[1].textContent, report);
  assert.equal(restored[1].classList.contains("synthetic"), true);
  assert.equal(restored[1].dataset.msgId, undefined);
  assert.equal(restored[0].querySelector(".edit-btn") !== null, true, "the real user message keeps the pencil after replay");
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
  assert.equal(pane.messages.querySelector(".message.assistant").querySelector(".message-content").innerHTML, "<p>Job finished.</p>\n");
  assert.equal(pane.messages.querySelector(".message.user"), null);
  assert.equal(pane.composer.title, "Send");
  assert.equal(stop.hidden, false);
});

test("a running-jobs indicator appears by the attach button and lists only active jobs", () => {
  const pane = setup()();
  const jobsBtn = pane.ui("jobsBtn");
  const jobsMenu = pane.ui("jobsMenu");
  const jobsCount = pane.ui("jobsCount");
  assert.equal(jobsBtn.hidden, true);
  assert.equal(jobsMenu.hidden, true);

  snapshot(pane,
    { id: "run", command: "npm test", status: "running", elapsedSeconds: 1.2, timeoutSeconds: 0 },
    { id: "stop", command: "node watch.cjs", status: "stopping", elapsedSeconds: 3.4 },
    { id: "done", command: "echo done", status: "exited", exitCode: 0 });
  assert.equal(jobsBtn.hidden, false);
  assert.equal(jobsCount.hidden, false);
  assert.equal(jobsCount.textContent, "2");
  assert.equal(jobsBtn.title, "2 background jobs running");
  assert.equal(jobsBtn["aria-label"], "2 background jobs running");

  jobsBtn.click();
  assert.equal(jobsMenu.hidden, false);
  assert.equal(jobsBtn["aria-expanded"], "true");
  const items = jobsMenu.children;
  assert.equal(items.length, 2);
  assert.equal(items[0].children[0].textContent, "npm test");
  assert.equal(items[0].children[1].textContent, "Running");
  assert.equal(items[1].children[0].textContent, "node watch.cjs");
  assert.equal(items[1].children[1].textContent, "Stopping");
  assert.equal(items[0].disabled, true, "a job without a rendered bubble cannot jump");

  jobsBtn.click();
  assert.equal(jobsMenu.hidden, true);
  assert.equal(jobsBtn["aria-expanded"], "false");

  snapshot(pane, { id: "done", command: "echo done", status: "exited", exitCode: 0 });
  assert.equal(jobsBtn.hidden, true);
  assert.equal(jobsCount.hidden, true);
  assert.equal(jobsMenu.hidden, true);
});

test("selecting a running job opens and jumps to its bubble where it can be stopped", () => {
  const pane = setup()();
  const jobsBtn = pane.ui("jobsBtn");
  const jobsMenu = pane.ui("jobsMenu");
  const job = { id: "j", command: "npm test", status: "running", elapsedSeconds: 2, timeoutSeconds: 0,
    stdoutTail: "running tests", logPath: "/tmp/output.log" };
  snapshot(pane, job);
  const box = launchBox(pane, "j");
  assert.equal(box.open, false);
  jobsBtn.click();
  const [item] = jobsMenu.children;
  assert.equal(item.disabled, false);
  assert.equal(item.children[0].textContent, "npm test");
  item.click();
  assert.equal(jobsMenu.hidden, true);
  assert.equal(box.open, true);
  assert.equal(box.classList.contains("background-jump"), true);
  assert.equal(box.scrolledIntoView.block, "center");
  box.dispatch("animationend");
  assert.equal(box.classList.contains("background-jump"), false);
  assert.equal(box.querySelector(".background-job-label").textContent, "Running");
  assert.equal(box.querySelector("pre").textContent, "running tests");
  box.querySelector("button").click();
  assert.deepEqual(pane.sent, [{ type: "stopBackgroundJob", jobId: "j" }]);
  assert.equal(pane.composer.title, "Send");
});

test("the jobs list updates while open, closes on session switch and resets with the transcript", () => {
  const pane = setup()();
  const jobsBtn = pane.ui("jobsBtn");
  const jobsMenu = pane.ui("jobsMenu");
  const one = { id: "one", command: "first", status: "running" };
  snapshot(pane, one);
  jobsBtn.click();
  assert.equal(jobsMenu.children.length, 1);
  snapshot(pane, one, { id: "two", command: "second", status: "running" });
  assert.equal(jobsMenu.hidden, false);
  assert.equal(jobsMenu.children.length, 2);
  assert.equal(pane.ui("jobsCount").textContent, "2");

  pane.receive({ type: "sessionSwitched", sessionId: "other" });
  assert.equal(jobsMenu.hidden, true);
  jobsBtn.click();
  assert.equal(jobsMenu.hidden, false);

  snapshot(pane, { id: "one", command: "first", status: "running", stdoutTail: "live" });
  pane.receive({ type: "clearChat" });
  assert.equal(jobsMenu.hidden, true);
  assert.equal(pane.ui("jobsBtn").hidden, true);
  assert.equal(pane.ui("jobsCount").hidden, true);
});

test("an interim agent reply leaves Stop available while it waits for a job", () => {
  const pane = setup()();
  pane.receive({ type: "busyChanged", busy: true });
  pane.receive({ type: "partialResponse", messageId: "agent-progress", text: "Tests started." });
  pane.receive({ type: "responseComplete", messageId: "agent-progress", keepBusy: true });
  pane.receive({ type: "toolStatus", text: "Waiting for background commands…" });
  assert.equal(pane.composer.title, "Stop");
  assert.match(pane.messages.querySelector(".thinking").innerHTML, /Waiting for background commands/);
  pane.composer.click();
  assert.deepEqual(pane.sent, [{ type: "cancelMessage" }]);
  pane.receive({ type: "responseComplete", messageId: "agent-progress" });
  pane.receive({ type: "busyChanged", busy: false });
  assert.equal(pane.composer.title, "Send");
});

function pressEnter(pane) {
  pane.input.dispatch("keydown", { key: "Enter", preventDefault() {} });
}

function startFollowUp(pane) {
  pane.receive({ type: "backgroundTurnStarted", messageId: "follow-up" });
  pane.receive({ type: "busyChanged", busy: true });
}

function finishFollowUp(pane) {
  pane.receive({ type: "responseComplete", messageId: "follow-up" });
  pane.receive({ type: "busyChanged", busy: false });
}

const image = { id: "img-1", name: "diagram.png", dataUrl: "data:image/png;base64,YQ==", size: 1 };

test("send waits for its own acceptance without clearing the draft or rendering optimistically", () => {
  const pane = setup()();
  pane.input.value = "  my draft  ";
  pane.receive({ type: "imagesAttached", images: [image] });
  pressEnter(pane);
  const [submission] = pane.sent;
  assert.deepEqual(submission, { type: "sendMessage", messageId: submission.messageId, text: "my draft", images: [image] });
  assert.ok(submission.messageId);
  assert.equal(pane.composer.disabled, true);
  assert.equal(pane.input.readOnly, true);
  assert.equal(pane.ui("attachBtn").disabled, true);
  assert.equal(pane.ui("imagePreviewStrip").querySelector(".remove-btn").disabled, true);
  assert.equal(pane.ui("sendStatus").hidden, false);

  pane.composer.click();
  pressEnter(pane);
  pane.receive({ type: "sendAccepted", messageId: "stale" });
  pane.receive({ type: "sendRejected", messageId: "stale", reason: "not this draft" });
  pane.receive({ type: "busyChanged", busy: true });
  assert.equal(pane.sent.length, 1);
  assert.equal(pane.input.value, "  my draft  ");
  assert.equal(pane.ui("imagePreviewStrip").querySelector("img").src, image.dataUrl);
  assert.equal(pane.messages.querySelector(".message.user"), null);
  assert.equal(pane.messages.querySelector(".thinking"), null);
  assert.match(pane.ui("sendStatus").textContent, /confirmation/);

  const lateImage = { ...image, id: "img-2", name: "late.png" };
  pane.receive({ type: "imagesAttached", images: [lateImage] });
  pane.receive({ type: "sendAccepted", messageId: submission.messageId });
  assert.equal(pane.input.value, "");
  assert.equal(pane.input.readOnly, false);
  assert.deepEqual(pane.ui("imagePreviewStrip").querySelectorAll("img").map(img => img.alt), [lateImage.name]);
  assert.equal(pane.ui("sendStatus").hidden, true);
  assert.equal(pane.composer.title, "Stop");
  const bubble = pane.messages.querySelector(".message.user");
  assert.equal(bubble.dataset.msgId, submission.messageId);
  assert.equal(bubble.textContent, "my draft");
  assert.equal(bubble.querySelector("img").src, image.dataUrl);
  pane.input.value = "next draft";
  pane.receive({ type: "sendAccepted", messageId: submission.messageId });
  pane.receive({ type: "sendRejected", messageId: submission.messageId, reason: "duplicate reply" });
  assert.equal(pane.input.value, "next draft");
  assert.deepEqual(pane.messages.querySelectorAll(".message.user"), [bubble]);
  assert.equal(pane.ui("sendStatus").hidden, true);
});

test("host auto-wake beating a plain send preserves its draft and the active follow-up stream", () => {
  const pane = setup()();
  pane.input.value = "unsent question";
  pane.composer.click();
  const [submission] = pane.sent;
  startFollowUp(pane);
  assert.equal(pane.composer.disabled, false);
  assert.equal(pane.composer.title, "Stop");
  pane.composer.click();
  assert.deepEqual(pane.sent.at(-1), { type: "cancelMessage" });
  pane.receive({ type: "partialResponse", messageId: "follow-up", text: "Job " });
  const running = pane.messages.querySelector(".message.assistant");
  pane.receive({ type: "sendRejected", messageId: submission.messageId, reason: "Wait for the follow-up" });
  assert.equal(pane.input.value, "unsent question");
  assert.equal(pane.input.readOnly, false);
  assert.equal(pane.ui("sendStatus").textContent, "Wait for the follow-up");
  assert.equal(pane.ui("sendStatus").classList.contains("error"), true);
  assert.equal(pane.composer.title, "Stop");
  assert.equal(pane.messages.querySelector(".message.user"), null);
  assert.equal(pane.messages.querySelector(".message.error"), null);
  assert.equal(running.querySelector(".response-actions"), null);
  pane.receive({ type: "partialResponse", messageId: "follow-up", text: "finished." });
  finishFollowUp(pane);
  assert.deepEqual(pane.messages.querySelectorAll(".message.assistant"), [running]);
  assert.equal(running.querySelector(".message-content").innerHTML, "<p>Job finished.</p>\n");
  assert.equal(pane.composer.title, "Send");
  pane.composer.click();
  const retry = pane.sent.at(-1);
  assert.equal(retry.text, submission.text);
  assert.notEqual(retry.messageId, submission.messageId);
  pane.receive({ type: "sendAccepted", messageId: submission.messageId });
  assert.equal(pane.input.value, "unsent question");
  assert.equal(pane.composer.disabled, true);
  pane.receive({ type: "sendAccepted", messageId: retry.messageId });
  assert.equal(pane.input.value, "");
  assert.equal(pane.messages.querySelector(".message.user").dataset.msgId, retry.messageId);
});

test("host auto-wake beating an edit preserves its target and images for retry", () => {
  const pane = setup()();
  const original = { role: "user", id: "original", content: "original question", images: [image] };
  const replay = { type: "historyRestored", messages: [original] };
  pane.receive(replay);
  pane.messages.dispatch("click", { target: pane.messages.querySelector(".edit-btn") });
  assert.deepEqual(pane.sent[0], { type: "editMessage", id: original.id });
  pane.receive({ type: "editAccepted", id: original.id, content: original.content, images: [image] });
  pane.input.value = "edited question";
  pressEnter(pane);
  const submission = pane.sent.at(-1);
  assert.deepEqual(submission, {
    type: "sendMessage", messageId: submission.messageId, text: "edited question", editingId: original.id, images: [image],
  });
  assert.notEqual(submission.messageId, submission.editingId);
  assert.equal(pane.ui("cancelEditBtn").disabled, true);
  pane.receive(replay); // Transcript replay alone is not a session reset.
  startFollowUp(pane);
  const thinking = pane.messages.querySelector(".thinking");
  pane.receive({ type: "sendAccepted", messageId: original.id });
  pane.receive({ type: "sendRejected", messageId: submission.messageId, reason: "Follow-up running" });
  assert.equal(pane.messages.querySelector(".thinking"), thinking);
  assert.equal(pane.messages.querySelector(".message.user").textContent, original.content);
  assert.equal(pane.composer.title, "Stop");
  assert.equal(pane.input.value, "edited question");
  assert.equal(pane.ui("editBanner").style.display, "flex");
  assert.equal(pane.ui("cancelEditBtn").disabled, false);
  assert.equal(pane.ui("imagePreviewStrip").querySelector("img").src, image.dataUrl);
  finishFollowUp(pane);

  pressEnter(pane);
  const retry = pane.sent.at(-1);
  assert.notEqual(retry.messageId, submission.messageId);
  assert.equal(retry.editingId, original.id);
  assert.deepEqual(retry.images, [image]);
  pane.receive({ type: "sendAccepted", messageId: retry.messageId });
  assert.equal(pane.input.value, "");
  assert.equal(pane.ui("imagePreviewStrip").querySelector("img"), null);
  assert.equal(pane.ui("editBanner").style.display, "none");
  assert.equal(pane.messages.querySelectorAll(".message.user").length, 1);
  assert.equal(pane.messages.querySelector(".message.user").textContent, original.content);
  pane.receive({ type: "historyRestored", messages: [{ ...original, content: retry.text }] });
  assert.equal(pane.messages.querySelectorAll(".message.user").length, 1);
  assert.equal(pane.messages.querySelector(".message.user").textContent, retry.text);
  assert.equal(pane.composer.title, "Stop");
});

for (const type of ["sessionSwitched", "clearChat"]) {
  test(`${type} invalidates an in-flight submission without clearing the visible draft`, () => {
    const pane = setup()();
    pane.input.value = "keep this draft";
    pane.receive({ type: "imagesAttached", images: [image] });
    pane.composer.click();
    const [oldSubmission] = pane.sent;
    pane.receive({ type, sessionId: "other-session" });
    assert.equal(pane.input.readOnly, false);
    assert.equal(pane.composer.disabled, false);
    assert.equal(pane.ui("sendStatus").hidden, true);
    pane.composer.click();
    const newSubmission = pane.sent.at(-1);
    assert.notEqual(newSubmission.messageId, oldSubmission.messageId);
    pane.receive({ type: "sendAccepted", messageId: oldSubmission.messageId });
    pane.receive({ type: "sendRejected", messageId: oldSubmission.messageId, reason: "old session" });
    assert.equal(pane.composer.disabled, true);
    assert.equal(pane.input.value, "keep this draft");
    assert.equal(pane.ui("imagePreviewStrip").querySelector("img").src, image.dataUrl);
    assert.equal(pane.messages.querySelector(".message.user"), null);
    assert.match(pane.ui("sendStatus").textContent, /confirmation/);
  });
}

test("a session switch detaches a pending edit from its old target without losing the visible draft", () => {
  const pane = setup()();
  const original = { role: "user", id: "original", content: "original question" };
  pane.receive({ type: "historyRestored", messages: [original] });
  pane.messages.dispatch("click", { target: pane.messages.querySelector(".edit-btn") });
  pane.receive({ type: "editAccepted", id: original.id, content: original.content });
  pane.input.value = "edited question";
  pane.receive({ type: "imagesAttached", images: [image] });
  pressEnter(pane);
  const edit = pane.sent.at(-1);
  assert.equal(edit.editingId, original.id);

  pane.receive({ type: "sessionSwitched", sessionId: "other-session" });
  pane.receive({ type: "historyRestored", messages: [] });
  pane.receive({ type: "sendAccepted", messageId: edit.messageId });
  assert.equal(pane.ui("editBanner").style.display, "none");
  assert.equal(pane.input.value, "edited question");
  assert.equal(pane.ui("imagePreviewStrip").querySelector("img").src, image.dataUrl);
  pressEnter(pane);
  const submission = pane.sent.at(-1);
  assert.deepEqual(submission, { type: "sendMessage", messageId: submission.messageId, text: edit.text, images: [image] });
  assert.notEqual(submission.messageId, edit.messageId);
});

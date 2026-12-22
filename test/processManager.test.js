/**
 * Tests for stdio MCP server process lifecycle (src/mcp/processManager.js):
 * start/stop/stopAll, the SIGTERM-then-SIGKILL force-kill path, and the
 * exit-handler cleanup.
 * Run with: node --test test/processManager.test.js
 *
 * The module under test pulls in src/config/log.js, which requires the
 * `vscode` namespace — unavailable outside the extension host — so we
 * intercept Module._load and hand out a minimal stub before requiring it.
 */
const Module = require("node:module");
const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const logLines = [];
let spawnChild = spawn;
const _originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") {
    return {
      window: {
        createOutputChannel: () => ({ appendLine: (line) => logLines.push(line) }),
      },
    };
  }
  if (request === "child_process") {
    return { spawn: (...args) => spawnChild(...args) };
  }
  return _originalLoad(request, parent, isMain);
};
const pm = require("../src/mcp/processManager");
Module._load = _originalLoad;

// ── fixtures ────────────────────────────────────────────────
// Real child processes are used so the tests exercise actual signal
// delivery. Both fixtures keep themselves alive via stdin; both also
// self-terminate after 10s as a bound in case a signal is lost (e.g. the
// shell wrapper dies but the child survives — the bounded lifetime keeps
// any orphaned process from leaking indefinitely).

const COOP_FIXTURE = [
  'const fs = require("node:fs");',
  "const marker = process.argv[2];",
  'process.on("SIGTERM", () => {',
  '  fs.writeFileSync(marker, "sigterm");',
  "  process.exit(0);",
  "});",
  "process.stdin.resume();",
  "setTimeout(() => process.exit(0), 10000);",
].join("\n");

const STUBBORN_FIXTURE = [
  'const fs = require("node:fs");',
  "const marker = process.argv[2];",
  'process.on("SIGTERM", () => {',
  '  fs.writeFileSync(marker, "sigterm");',
  "  // deliberately do NOT exit — simulate a server that ignores SIGTERM",
  "});",
  "process.stdin.resume();",
  "setTimeout(() => process.exit(0), 10000);",
].join("\n");

let tmpDir;
let coopPath;
let stubbornPath;

const markerFor = (id) => path.join(tmpDir, "marker-" + id + ".txt");

function startServer(id, fixturePath) {
  return pm.start({
    id,
    command: process.execPath,
    args: [fixturePath, markerFor(id)],
  });
}

// ── helpers ─────────────────────────────────────────────────

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    // setImmediate stays real when only setTimeout is mocked.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return predicate();
}

const waitUntilDead = (pid, timeoutMs) => waitFor(() => !isAlive(pid), timeoutMs);
const waitForFile = (file, timeoutMs) => waitFor(() => fs.existsSync(file), timeoutMs);

// ── hooks ───────────────────────────────────────────────────

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cce-pm-"));
  coopPath = path.join(tmpDir, "cooperative.js");
  stubbornPath = path.join(tmpDir, "stubborn.js");
  fs.writeFileSync(coopPath, COOP_FIXTURE);
  fs.writeFileSync(stubbornPath, STUBBORN_FIXTURE);
});

test.after(() => {
  pm.stopAll();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ── start ───────────────────────────────────────────────────

test("start spawns the server process and registers it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pid = startServer("s1", coopPath);
  assert.equal(typeof pid, "number");
  assert.ok(pm.isRunning("s1"));
  assert.ok(pm.getRunningIds().includes("s1"));

  pm.stop("s1");
  t.mock.timers.tick(3000);
  assert.ok(!pm.isRunning("s1"));
});

test("start is a no-op for an already running server id", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.ok(startServer("dup", coopPath));
  const again = pm.start({
    id: "dup",
    command: process.execPath,
    args: [coopPath, markerFor("dup")],
  });
  assert.equal(again, undefined);
  assert.equal(pm.getRunningIds().filter((id) => id === "dup").length, 1);

  pm.stop("dup");
  t.mock.timers.tick(3000);
});

test("start with no command is a no-op", () => {
  const pid = pm.start({ id: "nocommand", args: [] });
  assert.equal(pid, undefined);
  assert.equal(pm.isRunning("nocommand"), false);
});

// spawn with shell:true concatenates an args array unescaped (Node DEP0190),
// so the module composes one quoted command line and passes a single string.
test("start passes one quoted command line instead of an args array", (t) => {
  const child = fakeChild(106);
  /** @type {unknown[][]} */
  const calls = [];
  mockSpawn(t, (...args) => { calls.push(args); return child; });
  pm.start({
    id: "quoted",
    command: "my server",
    args: ["--dir", "C:\\Program Files\\x", 'say "hi"', "a&b", ""],
  });
  child.emit("exit", 0, null);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 2, "spawn receives only the command line and options");
  assert.equal(calls[0][0], process.platform === "win32"
    ? '"my server" --dir "C:\\Program Files\\x" "say \\"hi\\"" "a&b" ""'
    : '\'my server\' \'--dir\' \'C:\\Program Files\\x\' \'say "hi"\' \'a&b\' \'\'');
});

// ── stop / force-kill ───────────────────────────────────────

test("stop terminates a cooperative process with SIGTERM", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pid = startServer("coop", coopPath);
  assert.ok(pid);

  pm.stop("coop");
  // The entry is removed from the registry immediately so restarts work.
  assert.equal(pm.isRunning("coop"), false);
  assert.ok(await waitUntilDead(pid, 3000), "cooperative server should exit on SIGTERM");

  if (process.platform !== "win32") {
    assert.ok(fs.existsSync(markerFor("coop")), "server should have received SIGTERM");
  }
  // Flush the grace timer (no-op: the process already exited).
  t.mock.timers.tick(3000);
});

test("stop force-kills a server that ignores SIGTERM", async (t) => {
  if (process.platform === "win32") {
    return t.skip(
      "Windows has no POSIX signals: kill('SIGTERM') terminates the process outright, so the force-kill branch is unreachable"
    );
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pid = startServer("stubborn", stubbornPath);
  assert.ok(pid);

  pm.stop("stubborn");
  assert.equal(pm.isRunning("stubborn"), false);

  // Prove the server received SIGTERM and chose to stay alive…
  assert.ok(
    await waitForFile(markerFor("stubborn"), 2000),
    "server should have received SIGTERM before SIGKILL"
  );
  // …then the grace timer must escalate to SIGKILL.
  t.mock.timers.tick(3000);
  assert.ok(await waitUntilDead(pid, 3000), "stubborn server should be dead after SIGKILL");
});

test("exit handler deregisters the server when the process dies", async () => {
  const pid = startServer("exit", coopPath);
  assert.ok(pid);
  assert.ok(pm.isRunning("exit"));

  process.kill(pid); // SIGTERM on POSIX; terminates the process on Windows
  assert.ok(await waitFor(() => !pm.isRunning("exit"), 3000), "exit handler should remove the entry");
  assert.ok(!pm.getRunningIds().includes("exit"));

  if (process.platform !== "win32") {
    assert.ok(await waitForFile(markerFor("exit"), 2000));
  }
});

test("stop on an unknown id is a no-op", () => {
  assert.doesNotThrow(() => pm.stop("ghost"));
  assert.equal(pm.isRunning("ghost"), false);
});

test("stopAll terminates every running server", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p1 = startServer("all-a", coopPath);
  const p2 = startServer("all-b", stubbornPath);
  assert.ok(p1 && p2);

  pm.stopAll();
  assert.deepEqual(pm.getRunningIds(), []);

  assert.ok(await waitUntilDead(p1, 3000), "cooperative server should exit on SIGTERM");
  if (process.platform !== "win32") {
    assert.ok(await waitForFile(markerFor("all-a"), 2000));
    assert.ok(await waitForFile(markerFor("all-b"), 2000));
    t.mock.timers.tick(3000); // stubborn server: escalate to SIGKILL
  }
  assert.ok(await waitUntilDead(p2, 3000), "stubborn server should be dead");
});

// ── sendRequest ─────────────────────────────────────────────

test("sendRequest rejects for a server that is not running", async () => {
  await assert.rejects(pm.sendRequest("ghost", "tools/list", {}), /not running/);
});

// Mock child events where exact ordering matters; keep the real lifecycle tests above.
function fakeChild(pid) {
  return Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killed: false,
    kill() {
      this.killed = true;
      return true;
    },
  });
}

function mockSpawn(t, impl) {
  spawnChild = impl;
  logLines.length = 0;
  t.after(() => { spawnChild = spawn; });
}

test("keeps a printable stderr tail through exit and does not log process output or args", async (t) => {
  const child = fakeChild(101);
  mockSpawn(t, () => child);
  const id = "diagnostics";
  pm.start({ id, command: "private-command", args: ["private-arg"] });
  child.stderr.write("stale-prefix" + "x".repeat(20_000));
  const utf8 = Buffer.from("é");
  child.stderr.write(utf8.subarray(0, 1));
  child.stderr.write(utf8.subarray(1));
  child.stderr.write("\x1b[31mprivate-stderr\x1b[0m\r\n\0");
  child.stdout.write("private-malformed-stdout\n");

  let request;
  child.stdin.on("data", (data) => { request = JSON.parse(data.toString()); });
  const pending = pm.sendRequest(id, "tools/list", {});
  child.stdout.write(JSON.stringify({ id: request.id, error: { code: -32603, message: "private-rpc-error" } }) + "\n");
  await assert.rejects(pending, { message: /JSON-RPC error \(code -32603\)$/ });
  assert.match(pm.getDiagnostics(id), /Started \(pid 101\)/);
  child.emit("exit", 7, null);
  child.stderr.write("final-stderr"); // exit can precede final stdio data

  const text = pm.getDiagnostics(id);
  assert.match(text, /Exited \(code=7, signal=null\)/);
  assert.match(text, /Recent stderr \(truncated\)/);
  assert.match(text, /éprivate-stderr\n\uFFFDfinal-stderr$/);
  assert.doesNotMatch(text, /stale-prefix/);
  assert.ok(!["\x1b", "\0", "\r"].some((char) => text.includes(char)));
  assert.ok(text.split("Recent stderr (truncated):\n")[1].length <= 16_384);
  assert.doesNotMatch(logLines.join("\n"), /private-|final-stderr/);
  pm.clearDiagnostics(id);
  assert.equal(pm.getDiagnostics(id), "");
});

test("stop retains diagnostics and late events cannot affect a replacement or undo a clear", async (t) => {
  const oldChild = fakeChild(102);
  const replacement = fakeChild(103);
  const children = [oldChild, replacement];
  mockSpawn(t, () => children.shift());
  const server = { id: "restart", command: "fake" };
  pm.start(server);
  oldChild.stderr.write("original-stderr\n");
  assert.equal(pm.start(server), undefined);

  let oldWriteCallback;
  t.mock.method(oldChild.stdin, "write", (_data, callback) => { oldWriteCallback = callback; });
  const stopped = assert.rejects(pm.sendRequest(server.id, "tools/list", {}), /stopped/);
  pm.stop(server.id);
  assert.match(pm.getDiagnostics(server.id), /Stopping.*SIGTERM/);
  assert.match(pm.getDiagnostics(server.id), /original-stderr/);
  assert.equal(pm.start(server), 103);
  replacement.stdin.on("data", (data) => {
    const { id } = JSON.parse(data.toString());
    replacement.stdout.write(JSON.stringify({ id, result: { tools: [] } }) + "\n");
  });

  oldWriteCallback(new Error("late-stdin-callback"));
  oldChild.stdin.emit("error", new Error("late-stdin-error"));
  oldChild.stderr.write("late-stderr");
  oldChild.emit("exit", null, "SIGTERM");
  await stopped;
  assert.ok(pm.isRunning(server.id));
  assert.deepEqual(await pm.sendRequest(server.id, "tools/list", {}), { tools: [] });
  assert.match(pm.getDiagnostics(server.id), /Started \(pid 103\)/);
  assert.doesNotMatch(pm.getDiagnostics(server.id), /original-stderr|late-|SIGTERM/);

  replacement.stderr.write("new-stderr");
  assert.match(pm.getDiagnostics(server.id), /new-stderr/);
  pm.clearDiagnostics(server.id);
  replacement.stderr.write("after-clear");
  replacement.emit("exit", 0, null);
  assert.equal(pm.getDiagnostics(server.id), "");
});

test("records synchronous and asynchronous spawn failures without leaking details into logs", async (t) => {
  const failed = fakeChild(undefined);
  const replacement = fakeChild(104);
  mockSpawn(t, (commandLine) => {
    if (commandLine.includes("invalid")) throw new Error("private-spawn-argument");
    return commandLine.includes("missing") ? failed : replacement;
  });
  const id = "spawn-failure";
  assert.equal(pm.start({ id, command: "invalid" }), undefined);
  assert.equal(pm.isRunning(id), false);
  assert.match(pm.getDiagnostics(id), /spawn failed: private-spawn-argument/);

  assert.equal(pm.start({ id, command: "missing" }), undefined);
  const pending = assert.rejects(pm.sendRequest(id, "tools/list", {}), { message: /failed to start$/ });
  failed.emit("error", new Error("spawn ENOENT private-command-line"));
  failed.emit("close", -2, null); // Node need not emit exit on spawn failure
  await pending;
  assert.equal(pm.isRunning(id), false);
  assert.match(pm.getDiagnostics(id), /Start failed\nError: spawn failed: spawn ENOENT/);
  assert.doesNotMatch(logLines.join("\n"), /private-/);
  assert.equal(pm.start({ id, command: "works" }), 104);
  replacement.emit("exit", 0, null);
});

test("stdin failure rejects pending requests and prevents more writes", async (t) => {
  const child = fakeChild(105);
  mockSpawn(t, () => child);
  const id = "broken-stdin";
  pm.start({ id, command: "fake" });
  let writeCallback;
  const write = t.mock.method(child.stdin, "write", (_data, callback) => { writeCallback = callback; });
  const pending1 = assert.rejects(pm.sendRequest(id, "tools/list", {}), { message: /stdin write failed$/ });
  const pending2 = assert.rejects(pm.sendRequest(id, "tools/list", {}), { message: /stdin write failed$/ });
  const error = new Error("EPIPE private-write-detail");
  writeCallback(error);
  child.stdin.emit("error", error);
  await Promise.all([pending1, pending2]);
  await assert.rejects(pm.sendRequest(id, "tools/list", {}), /stdin write failed/);
  assert.equal(write.mock.callCount(), 2);
  assert.match(pm.getDiagnostics(id), /stdin write failed: EPIPE private-write-detail/);
  assert.doesNotMatch(logLines.join("\n"), /private-write-detail/);
  child.emit("exit", 1, null);
});

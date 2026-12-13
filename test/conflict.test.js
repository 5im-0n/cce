const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { targets, overlaps, findConflicts, describeConflict } = require("../src/chat/conflict");
const { createActivityRegistry } = require("../src/chat/activity");

const root = path.resolve("workspace");
const inWorkspace = (p) => path.resolve(root, p);
const createRegistry = () => createActivityRegistry(() => root);

test("file tools resolve their path, run_command and agent have unbounded effects", () => {
  assert.deepEqual(targets("write_file", { path: "src/a.js" }, root), [{ type: "file", path: inWorkspace("src/a.js") }]);
  assert.deepEqual(targets("edit_file", { path: "./src/../src/a.js" }, root), [{ type: "file", path: inWorkspace("src/a.js") }]);
  assert.deepEqual(targets("delete_files", { path: "src/" }, root), [{ type: "file", path: inWorkspace("src") }]);
  assert.deepEqual(targets("run_command", { command: "npm test" }), [{ type: "unbounded" }]);
  assert.deepEqual(targets("agent", { tasks: ["x"] }), [{ type: "unbounded" }]);
  assert.deepEqual(targets("read_file", { path: "src/a.js" }, root), []);
  assert.deepEqual(targets("mcp__server__tool", {}), [{ type: "unbounded" }]);
});

test("file tools without a usable path are treated as unbounded", () => {
  assert.deepEqual(targets("write_file", {}), [{ type: "unbounded" }]);
  assert.deepEqual(targets("write_file", { path: "   " }, root), [{ type: "unbounded" }]);
  assert.deepEqual(targets("edit_file", null), [{ type: "unbounded" }]);
});

test("overlaps: same path, nested path, and unbounded targets", () => {
  const file = (p) => ({ type: "file", path: inWorkspace(p) });
  assert.equal(overlaps(file("src/a.js"), file("src/a.js")), true);
  assert.equal(overlaps(file("src"), file("src/a.js")), true);
  assert.equal(overlaps(file("src"), file("src-other/a.js")), false);
  assert.equal(overlaps(file(path.parse(root).root), file("src/a.js")), true);
  assert.equal(overlaps(file("src/a.js"), file("src/b.js")), false);
  assert.equal(overlaps({ type: "unbounded" }, file("src/a.js")), true);
  assert.equal(overlaps(file("src/a.js"), { type: "unbounded" }), true);
});

test("no conflict when the other chat is yourself or idle", () => {
  const registry = createRegistry();
  registry.start("chat-a", "Login", "edit_file", { path: "src/login.js" });
  assert.deepEqual(registry.warningsFor("chat-a", "edit_file", { path: "src/login.js" }), []);
  assert.deepEqual(registry.warningsFor("chat-b", "edit_file", { path: "src/other.js" }), []);
});

test("absolute and relative paths to the same file warn, including outside the workspace", () => {
  const registry = createRegistry();
  for (const relative of ["src/login.js", "../external/login.js"]) {
    const absolute = inWorkspace(relative);
    registry.start("chat-a", "Login", "edit_file", { path: relative });
    const warnings = registry.warningsFor("chat-b", "write_file", { path: absolute });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Login/);
    assert.ok(warnings[0].includes(absolute));
  }
});

test("absolute paths warn even when no workspace folder is open", () => {
  const registry = createActivityRegistry();
  const dir = inWorkspace("../external");
  registry.start("chat-a", "Report", "delete_files", { path: dir });
  assert.equal(registry.warningsFor("chat-b", "edit_file", { path: path.join(dir, "report.md") }).length, 1);
});

test("a tool with unbounded effects warns about any other activity", () => {
  const registry = createRegistry();
  registry.start("chat-a", "Report", "write_file", { path: "src/report.md" });
  const warnings = registry.warningsFor("chat-b", "run_command", { command: "npm test" });
  assert.equal(warnings.length, 1);
  // The warning describes what the *other* chat is doing.
  assert.match(warnings[0], /Report/);
  assert.ok(warnings[0].includes(inWorkspace("src/report.md")));
});

test("a file conflict against a running command names the action", () => {
  const registry = createRegistry();
  registry.start("chat-a", "Build", "run_command", { command: "npm test" });
  const warnings = registry.warningsFor("chat-b", "write_file", { path: "src/login.js" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /running a command/);
});

test("finishing a tool clears its conflict", () => {
  const registry = createRegistry();
  registry.start("chat-a", "Login", "write_file", { path: "src/login.js" });
  registry.end("chat-a");
  assert.deepEqual(registry.warningsFor("chat-b", "write_file", { path: "src/login.js" }), []);
});

test("background jobs keep a cross-chat warning after the launch tool returns", () => {
  const registry = createRegistry();
  const first = registry.trackBackground("chat-a", "Build");
  const second = registry.trackBackground("chat-a", "Build");
  registry.start("chat-a", "Build", "edit_file", { path: "src/other.js" });
  const args = { path: "src/login.js" };
  assert.match(registry.warningsFor("chat-b", "write_file", args)[0], /running a command/);
  registry.end("chat-a");
  assert.equal(registry.warningsFor("chat-b", "write_file", args).length, 1);
  assert.deepEqual(registry.warningsFor("chat-a", "write_file", args), []);
  first();
  assert.equal(registry.warningsFor("chat-b", "write_file", args).length, 1);
  second();
  assert.deepEqual(registry.warningsFor("chat-b", "write_file", args), []);
});

test("read tools never register activity", () => {
  const registry = createRegistry();
  registry.start("chat-a", "Login", "read_file", { path: "src/login.js" });
  assert.deepEqual(registry.warningsFor("chat-b", "write_file", { path: "src/login.js" }), []);
});

test("one warning per conflicting chat, even with several overlapping targets", () => {
  const activity = [
    { chatId: "a", chatTitle: "A", toolName: "write_file", targets: targets("write_file", { path: "src" }, root) },
    { chatId: "b", chatTitle: "B", toolName: "write_file", targets: targets("write_file", { path: "src/a.js" }, root) },
  ];
  const conflicts = findConflicts(activity, "self", "delete_files", { path: "src/a.js" }, root);
  assert.equal(conflicts.length, 2);
});

test("describeConflict names the chat, the action and the target", () => {
  const target = inWorkspace("src/q3.md");
  const line = describeConflict({ chatTitle: "Report", toolName: "write_file", target });
  assert.equal(line, `Chat \u201cReport\u201d is modifying ${target} right now.`);
  const shell = describeConflict({ chatTitle: "", toolName: "run_command", target: "" });
  assert.equal(shell, "Chat \u201cAnother chat\u201d is running a command right now.");
});

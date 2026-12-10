const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { getEnabledDefinitions } = require("../src/tools/definitions");
const { classifyTool, resolveMode } = require("../src/tools/approval");

const commandTools = ["run_command", "background_job_status", "stop_background_job"];

function definitions(settings) {
  return Object.fromEntries(getEnabledDefinitions(settings).map(({ function: tool }) => [tool.name, tool]));
}

test("run_command exposes optional background and timeout arguments and keeps shell guidance", () => {
  const command = definitions({}).run_command;
  const { background, timeout } = command.parameters.properties;
  assert.deepEqual(command.parameters.required, ["command"]);
  assert.equal(background.type, "boolean");
  assert.equal(background.default, false);
  assert.equal(timeout.type, "number");
  assert.equal(timeout.minimum, 0);
  assert.equal(timeout.default, 120);
  assert.match(timeout.description, /seconds.*either mode.*0 to disable/);
  assert.match(command.description, /Shell: /);
});

test("job tool schemas make job_id optional for status and required for stop", () => {
  const tools = definitions({});
  const status = tools.background_job_status.parameters;
  const stop = tools.stop_background_job.parameters;
  assert.equal(status.properties.job_id.type, "string");
  assert.ok(!status.required?.includes("job_id"));
  assert.equal(stop.properties.job_id.type, "string");
  assert.deepEqual(stop.required, ["job_id"]);
});

test("only the Run Command setting controls visibility of the command tool family", () => {
  for (const settings of [{}, { run_command: true, background_job_status: false, stop_background_job: false }]) {
    const tools = definitions(settings);
    for (const name of commandTools) assert.ok(tools[name], name);
    assert.ok(tools.read_file);
    assert.ok(!tools.agent);
  }
  const tools = definitions({ run_command: false, background_job_status: true, stop_background_job: true, agent: true });
  for (const name of commandTools) assert.ok(!tools[name], name);
  assert.ok(tools.read_file);
  assert.ok(tools.agent);
});

test("job controls are always auto and cannot grant approval to launch a new command", () => {
  const [run, status, stop] = commandTools;
  assert.equal(classifyTool(run), "dangerous");
  assert.equal(classifyTool(status), "read");
  assert.equal(classifyTool(stop), "modify");
  const resolve = (name, session = [], modes = {}) => resolveMode(name, new Set(session), modes, {});
  assert.equal(resolve(run), "ask");
  assert.equal(resolve(run, [status, stop], { [status]: "auto", [stop]: "auto" }), "ask");
  assert.equal(resolve(run, [], { [run]: "deny" }), "deny");
  for (const name of [status, stop]) {
    for (const runMode of ["auto", "ask", "deny"]) {
      assert.equal(resolve(name, [], { [run]: runMode, [status]: "deny", [stop]: "ask" }), "auto");
    }
  }
});

test("Settings shows only Run Command, not the bundled background job controls", () => {
  const html = fs.readFileSync(path.join(__dirname, "../webview-ui/settings.html"), "utf8");
  const source = html.slice(html.indexOf("    var TOOL_DEFS ="), html.indexOf("    // ── MCP servers ──"));
  const toolTogglesEl = { innerHTML: "", querySelectorAll: () => [] };
  const render = vm.runInNewContext(`${source}\nrenderToolToggles`, {
    toolTogglesEl, esc: (value) => value,
  });

  for (const enabled of [false, true]) {
    render({ run_command: enabled }, { stop_background_job: "deny" });
    const markup = toolTogglesEl.innerHTML;
    assert.match(markup, /<select[^>]*data-tool="run_command"/);
    assert.match(markup, new RegExp('<input type="checkbox" data-tool="run_command"' + (enabled ? " checked" : "") + ">"));
    assert.doesNotMatch(markup, /background_job_status|stop_background_job|Background Job Status|Stop Background Job/);
  }
});

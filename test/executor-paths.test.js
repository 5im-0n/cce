const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { MAX_FILES_SCANNED } = require("../src/tools/search");

/** @param {object} vscode - Stub for VS Code APIs; file operations still use the real filesystem. */
function loadExecutor(vscode) {
  const id = require.resolve("../src/tools/executor");
  const cached = require.cache[id];
  const load = Module._load;
  Module._load = function (request, parent, isMain) {
    return request === "vscode" ? vscode : load.call(this, request, parent, isMain);
  };
  delete require.cache[id];
  try {
    return require(id).executeToolCall;
  } finally {
    Module._load = load;
    if (cached) require.cache[id] = cached;
    else delete require.cache[id];
  }
}

/** @param {import("node:test").TestContext} t @param {boolean} [withWorkspace] */
function fixture(t, withWorkspace = true) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cce-tool-paths-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "workspace");
  const external = path.join(base, "external dir");
  fs.mkdirSync(root);
  fs.mkdirSync(external);

  const uri = (fsPath) => ({ fsPath });
  // Provide only the public API surface used by the executor. Each search test
  // checks the actual arguments passed to findFiles before supplying candidates.
  class RelativePattern {
    constructor(baseUri, pattern) {
      this.baseUri = baseUri;
      this.pattern = pattern;
    }
  }
  class CancellationTokenSource {
    token = { isCancellationRequested: false };
    cancel() { this.token.isCancellationRequested = true; }
    dispose() {}
  }
  const workspace = {
    workspaceFolders: withWorkspace ? [{ uri: uri(root) }] : undefined,
    asRelativePath: (file) => path.relative(root, file.fsPath),
    fs: {
      readFile: (file) => fs.promises.readFile(file.fsPath),
      readDirectory: async (dir) => (await fs.promises.readdir(dir.fsPath, { withFileTypes: true }))
        .map((entry) => [entry.name, entry.isDirectory() ? 2 : 1]),
    },
    findFiles: (include, exclude, maxResults, token) => {
      assert.fail(`Unexpected findFiles call: ${JSON.stringify({ include, exclude, maxResults, token })}`);
    },
  };
  const languages = { getDiagnostics: (file) => { assert.fail(`Unexpected diagnostics call: ${file?.fsPath}`); } };
  const execute = loadExecutor({ Uri: { file: uri }, RelativePattern, CancellationTokenSource, workspace, languages });
  return { execute, root, external, workspace, languages, uri, RelativePattern };
}

test("file tools and run_command accept paths outside an open workspace", async (t) => {
  const { execute, root, external, languages } = fixture(t);
  const file = path.join(external, "nested", "sample.txt");
  assert.match(await execute("write_file", { path: file, content: "before" }), /^Created/);
  assert.match(await execute("edit_file", { path: path.relative(root, file), oldText: "before", newText: "after" }), /^Edited/);
  assert.match(await execute("read_file", { path: file }), /\n1: after$/);
  assert.equal(await execute("list_files", { path: external }), "[dir]  nested");
  languages.getDiagnostics = (uri) => {
    assert.equal(uri.fsPath, file);
    return [];
  };
  assert.equal(await execute("get_diagnostics", { path: file }), `${file}: No issues.`);
  const printDirectory = process.platform === "win32" ? "cd" : "pwd";
  assert.equal((await execute("run_command", { command: printDirectory })).trim(), root);
  assert.equal((await execute("run_command", { command: printDirectory, cwd: external })).trim(), external);
  assert.match(await execute("delete_files", { path: external }), /directory is not empty/);
  assert.match(await execute("delete_files", { path: external, recursive: true }), /^Deleted directory/);
  assert.equal(fs.existsSync(external), false);
});

test("without an open folder, path-based tools reject implicit and relative roots", async (t) => {
  const { execute, external, languages } = fixture(t, false);
  const error = /must be an absolute path when no workspace folder is open/;
  for (const tool of ["read_file", "write_file", "edit_file", "delete_files", "list_files", "get_diagnostics", "search_code"]) {
    assert.match(await execute(tool, { path: "relative.txt", pattern: "text" }), error);
  }
  assert.match(await execute("list_files", {}), error);
  assert.match(await execute("search_code", { pattern: "text" }), error);
  const command = process.platform === "win32" ? "cd" : "pwd";
  assert.match(await execute("run_command", { command }), error);
  assert.match(await execute("run_command", { command, cwd: "." }), error);
  assert.equal((await execute("run_command", { command, cwd: external })).trim(), external);
  languages.getDiagnostics = (uri) => {
    assert.equal(uri, undefined);
    return [];
  };
  assert.equal(await execute("get_diagnostics", {}), "No diagnostics found.");

  const file = path.join(external, "example.txt");
  await execute("write_file", { path: file, content: "example" });
  assert.match(await execute("read_file", { path: file }), /\n1: example$/);
  assert.equal(await execute("list_files", { path: external }), "[file] example.txt");
});

test("search_code without a path leaves VS Code's workspace-wide scope and defaults alone", async (t) => {
  const { execute, root, workspace, uri } = fixture(t);
  const file = path.join(root, "main.js");
  fs.writeFileSync(file, "first line\ntOdO list");
  const calls = [];
  workspace.findFiles = (...args) => { calls.push(args); return [uri(file)]; };
  assert.equal(await execute("search_code", { pattern: "TODO" }), "main.js:2: tOdO list");
  assert.deepEqual(calls, [["**/*", undefined, undefined, { isCancellationRequested: false }]]);
});

for (const withWorkspace of [true, false]) {
  test(`search_code scopes to an external directory ${withWorkspace ? "with" : "without"} an open workspace`, async (t) => {
    const { execute, root, external, workspace, uri, RelativePattern } = fixture(t, withWorkspace);
    const file = path.join(external, "source.js");
    fs.writeFileSync(file, "first line\nToDo: fix\n");
    const calls = [];
    workspace.findFiles = (...args) => { calls.push(args); return [uri(file)]; };
    const result = await execute("search_code", {
      pattern: "todo:", path: withWorkspace ? path.relative(root, external) : external,
      include: "*.js,**/*.{jsx,ts}", exclude: "**/.git/**,**/dist/**",
    });
    assert.deepEqual(calls, [[
      new RelativePattern(uri(external), "{*.js,**/*.{jsx,ts}}"),
      "{**/.git/**,**/dist/**}", undefined, { isCancellationRequested: false },
    ]]);
    assert.equal(result, `${file}:2: ToDo: fix`);
    assert.match(await execute("read_file", { path: result.slice(0, result.lastIndexOf(":2:")) }), /2: ToDo: fix/);
  });
}

test("search_code rejects nonexistent paths and files as search roots before enumeration", async (t) => {
  const { execute, external, workspace } = fixture(t);
  const file = path.join(external, "file.txt");
  fs.writeFileSync(file, "text");
  let enumerated = false;
  workspace.findFiles = () => { enumerated = true; return []; };
  for (const invalidRoot of [file, path.join(external, "missing")]) {
    assert.match(await execute("search_code", { pattern: "text", path: invalidRoot }), /not an accessible directory/);
  }
  assert.equal(enumerated, false);
});

test("search_code forwards cancellation to VS Code and rejects even if findFiles returns an empty list", async (t) => {
  const { execute, external, workspace } = fixture(t);
  const controller = new AbortController();
  let token;
  workspace.findFiles = (_include, _exclude, _limit, searchToken) => {
    token = searchToken;
    controller.abort();
    return [];
  };
  await assert.rejects(execute("search_code", { pattern: "text", path: external }, controller.signal), { name: "AbortError" });
  assert.equal(token.isCancellationRequested, true);
});

test("search_code keeps the file scan cap for an explicit directory", async (t) => {
  const { execute, external, workspace, uri } = fixture(t);
  workspace.findFiles = () => Array.from({ length: MAX_FILES_SCANNED + 1 }, (_, i) => uri(path.join(external, `${i}.txt`)));
  let readCount = 0;
  workspace.fs.readFile = async () => { readCount++; return Buffer.from("no matching line"); };
  const result = await execute("search_code", { pattern: "needle", path: external });
  assert.equal(readCount, MAX_FILES_SCANNED);
  assert.ok(result.includes(`first ${MAX_FILES_SCANNED} of ${MAX_FILES_SCANNED + 1} files scanned`));
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { fileURLToPath, pathToFileURL } = require("node:url");
const Module = require("node:module");
const marked = require("../webview-ui/marked");

const calls = [];
const external = [];
const warnings = [];
const stats = [];
const workspace = path.resolve("workspace");
const root = {
  path: workspace,
  authority: "",
  scheme: "file",
};
const vscode = {
  Uri: {
    file: pathname => ({ scheme: "file", path: pathname }),
    parse: target => {
      const url = new URL(target);
      if (url.protocol !== "file:") return { toString: () => target };
      return { with: () => ({ scheme: "file", path: fileURLToPath(url) }) };
    },
    joinPath: (uri, pathname) => ({ scheme: uri.scheme, path: path.resolve(uri.path, pathname) }),
  },
  workspace: {
    workspaceFolders: [{ uri: root }],
    getWorkspaceFolder(uri) {
      return this.workspaceFolders?.find(({ uri: folder }) => {
        if (folder.scheme !== uri.scheme) return false;
        const relative = path.relative(folder.path, uri.path);
        return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
      });
    },
    fs: {
      async stat(uri) {
        stats.push(uri);
        if (uri.path.endsWith("missing.txt")) throw new Error("raw stat error");
        return { type: uri.path.endsWith("directory") ? 2 : 1 };
      },
    },
  },
  FileType: { File: 1, Directory: 2 },
  env: {
    async openExternal(uri) { external.push(uri.toString()); return true; },
  },
  Range: function (startLine, startCharacter, endLine, endCharacter) {
    this.start = [startLine, startCharacter];
    this.end = [endLine, endCharacter];
  },
  commands: {
    async executeCommand(...args) { calls.push(args); },
  },
  window: {
    showWarningMessage(message) { warnings.push(message); },
  },
};

const originalLoad = Module._load;
let links;
try {
  Module._load = function (request, parent, isMain) {
    return request === "vscode" ? vscode : originalLoad(request, parent, isMain);
  };
  links = require("../src/chat/file-links");
} finally {
  Module._load = originalLoad;
}
const { OPEN_FILE_LINK, openFileLink } = links;

const html = fs.readFileSync(path.join(__dirname, "../webview-ui/chat.html"), "utf8");
const renderMD = vm.runInNewContext(html.slice(
  html.indexOf("    function renderMD("), html.indexOf("    function escH("),
) + "\nrenderMD", { marked });

function renderedHref(markdown) {
  return renderMD(markdown).match(/<a href="([^"]+)"/)?.[1];
}

// Model VS Code's URI parser and command opener, including the extra decode.
function commandTarget(markdown) {
  const [command, query] = renderedHref(markdown).split("?");
  assert.equal(command, "command:" + OPEN_FILE_LINK);
  return JSON.parse(decodeURIComponent(decodeURIComponent(query)))[0];
}

test.beforeEach(() => {
  calls.length = external.length = warnings.length = stats.length = 0;
  vscode.workspace.workspaceFolders = [{ uri: root }];
});

test("renders native command URIs for Markdown file links without changing web links or anchors", () => {
  assert.equal(commandTarget("[file](src/main.js#L20)"), "src/main.js#L20");
  assert.equal(commandTarget("[file](README:9)"), "README:9");
  assert.equal(commandTarget("[file](C:/Docs/guide.md:22)"), "C:/Docs/guide.md:22");
  assert.equal(commandTarget("[file](../100%25%20notes%23draft.md)"), "../100%25%20notes%23draft.md");
  assert.equal(renderedHref("[web](https://example.com/docs#intro)"), "https://example.com/docs#intro");
  assert.equal(renderedHref("<https://example.com>"), "https://example.com");
  assert.equal(renderedHref("[web](//example.com/docs)"), "//example.com/docs");
  assert.equal(renderedHref("[mail](mailto:info@example.com)"), "mailto:info@example.com");
  assert.equal(renderedHref("[anchor](#intro)"), "#intro");
  assert.equal(renderedHref("`[literal](src/main.js)`"), undefined);
});

test("opens relative links from the workspace, including paths outside it and line/column jumps", async () => {
  await openFileLink(commandTarget("[in](src/main.js#L20-L22)"));
  await openFileLink(commandTarget("[out](../other/100%25%20notes%23draft.md:9:4)"));
  assert.deepEqual(calls, [
    ["vscode.open", vscode.Uri.file(path.join(workspace, "src/main.js")), { selection: new vscode.Range(19, 0, 19, 0) }],
    ["vscode.open", vscode.Uri.file(path.resolve(workspace, "../other/100% notes#draft.md")), { selection: new vscode.Range(8, 3, 8, 3) }],
  ]);
  assert.deepEqual(warnings, []);
});

test("opens absolute paths and file URIs without an open workspace", async () => {
  vscode.workspace.workspaceFolders = undefined;
  const outside = path.resolve(workspace, "../outside");
  const absolute = path.join(outside, "source.js");
  const fromUri = path.join(outside, "other docs.md");
  await openFileLink(commandTarget("[path](<" + absolute + ">)"));
  await openFileLink(commandTarget("[uri](" + pathToFileURL(fromUri).href + "#L3)"));
  assert.deepEqual(calls, [
    ["vscode.open", vscode.Uri.file(absolute), undefined],
    ["vscode.open", vscode.Uri.file(fromUri), { selection: new vscode.Range(2, 0, 2, 0) }],
  ]);
  await openFileLink("relative.md");
  assert.match(warnings[0], /Open a workspace folder/);
});

test("renders only VS Code file URLs as command links and preserves their full target", () => {
  const deepLink = "vscode://file/e:/Projects/31337.it/Jenkinsfile:11:1";
  assert.equal(commandTarget(`[Jenkinsfile:11](${deepLink})`), deepLink);
  assert.equal(renderedHref("[settings](vscode://settings/editor.wordWrap)"), "vscode://settings/editor.wordWrap");
  assert.equal(renderedHref("[extension](vscode://publisher.extension/file/test)"), "vscode://publisher.extension/file/test");
});

function vscodeFileUrl(file, scheme = "vscode") {
  return `${scheme}://file${pathToFileURL(file).pathname}`;
}

test("opens a VS Code file URL in the current window when it belongs to any workspace folder", async () => {
  const second = { ...root, path: path.resolve(workspace, "../second workspace") };
  vscode.workspace.workspaceFolders.push({ uri: second });
  const file = path.join(second.path, "build#draft", "Jenkinsfile");
  await openFileLink(commandTarget(`[build](${vscodeFileUrl(file, "vscode-insiders")}:11:4?windowId=_blank)`));
  assert.deepEqual(calls, [["vscode.open", vscode.Uri.file(file), { selection: new vscode.Range(10, 3, 10, 3) }]]);
  assert.deepEqual(external, []);
  assert.deepEqual(warnings, []);
});

test("opens the Jenkinsfile Windows deep link at line 11, column 1", { skip: process.platform !== "win32" }, async () => {
  const project = "e:\\Projects\\31337.it";
  vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(project) }];
  await openFileLink(commandTarget("[Jenkinsfile:11](vscode://file/e:/Projects/31337.it/Jenkinsfile:11:1)"));
  assert.deepEqual(calls, [["vscode.open", vscode.Uri.file(path.join(project, "Jenkinsfile")), { selection: new vscode.Range(10, 0, 10, 0) }]]);
  assert.deepEqual(external, []);
});

test("keeps external VS Code URL handling for paths outside the workspace and for folders", async () => {
  const outside = `${vscodeFileUrl(path.resolve(workspace, "../workspace-other/Jenkinsfile"))}:11:1?windowId=_blank`;
  const directoryPath = path.join(workspace, "directory");
  const folder = vscodeFileUrl(directoryPath);
  await openFileLink(commandTarget(`[outside](${outside})`));
  await openFileLink(commandTarget(`[folder](${folder})`));
  vscode.workspace.workspaceFolders = undefined;
  const withoutWorkspace = `${vscodeFileUrl(path.join(workspace, "README"))}:15`;
  await openFileLink(commandTarget(`[no workspace](${withoutWorkspace})`));
  assert.deepEqual(stats, [vscode.Uri.file(directoryPath)]);
  assert.deepEqual(external, [outside, folder, withoutWorkspace]);
  assert.deepEqual(calls, []);
});

test("only hands files to vscode.open and reports paths it cannot open", async () => {
  for (const target of [null, 42, {}, "#intro", "https://example.com", "command:some.command", "untitled:test", "//example.com/path"]) {
    await openFileLink(target);
  }
  assert.deepEqual(stats, []);
  await openFileLink("missing.txt");
  await openFileLink("directory");
  assert.deepEqual(calls, []);
  assert.deepEqual(warnings, ["Could not open the linked file.", "Could not open the linked file."]);
});

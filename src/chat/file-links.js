const path = require("path");
const vscode = require("vscode");

const OPEN_FILE_LINK = "cce.openFileLink";

/**
 * Decode a Markdown file target without treating editor coordinates as part of
 * the file name. Unrecognized fragments do not prevent opening the file.
 * @param {string} target
 * @param {boolean} fromProtocolLink - The path was taken from a VS Code file URL.
 * @returns {{ pathname: string, line?: number, column?: number } | undefined}
 */
function parseFileLink(target, fromProtocolLink) {
  if (!target || (!fromProtocolLink && target.startsWith("//")) || target.startsWith("?")) return;

  const hash = target.indexOf("#");
  let pathname = hash === -1 ? target : target.slice(0, hash);
  const suffix = pathname.match(/:(\d+)(?::(\d+))?$/);
  if (suffix) pathname = pathname.slice(0, suffix.index);
  if (!pathname || pathname.includes("\0")) return;

  // A drive letter and file: are the only schemes this command accepts.
  if (/^[a-z][a-z\d+.-]*:/i.test(pathname) && !/^(?:file:\/|[a-z]:[\\/])/i.test(pathname)) return;

  const anchor = hash === -1 ? null : /^L?(\d+)(?:[:,](\d+))?(?:-L?\d+)?$/i.exec(target.slice(hash + 1));
  const position = anchor || suffix;
  const line = Number(position?.[1]);
  const column = Number(position?.[2] ?? 1);
  if (Number.isSafeInteger(line) && line > 0 && Number.isSafeInteger(column) && column > 0) {
    return { pathname, line, column };
  }
  return { pathname };
}

/**
 * Open a file clicked in the chat with the built-in editor opener. Absolute
 * paths and file URIs need no workspace; relative paths use the first folder.
 * VS Code application links only use the editor opener for workspace files;
 * other targets keep their original external URL handling.
 * @param {unknown} target - The href from the Markdown link.
 * @returns {Promise<void>}
 */
async function openFileLink(target) {
  if (typeof target !== "string") return;
  const protocol = /^vscode(?:-insiders)?:\/\/file\//i.exec(target);
  const pathTarget = protocol ? target.slice(protocol[0].length - 1).replace(/^([^?#]*)\?[^#]*/, "$1") : target;
  const parsed = parseFileLink(pathTarget, !!protocol);
  if (!parsed) return;

  try {
    let uri;
    if (/^file:\//i.test(parsed.pathname)) {
      const fileUri = vscode.Uri.parse("file:" + parsed.pathname.slice(5), true);
      uri = fileUri.with({ query: "", fragment: "" });
    } else {
      // Decode exactly once, after parsing coordinates, so %23 and %3A can be
      // used in names. Keep literal percent signs in unescaped paths usable.
      let pathname = parsed.pathname;
      try { pathname = decodeURIComponent(pathname); } catch { /* leave the path as written */ }
      if (path.sep === "\\" && /^\/[a-z]:\//i.test(pathname)) pathname = pathname.slice(1);
      if (path.isAbsolute(pathname)) {
        uri = vscode.Uri.file(path.normalize(pathname));
      } else {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!root) {
          void vscode.window.showWarningMessage("Open a workspace folder to follow relative file links.");
          return;
        }
        uri = vscode.Uri.joinPath(root, path.sep === "\\" ? pathname.replace(/\\/g, "/") : pathname);
      }
    }

    if (uri.path.includes("\0")) throw new Error("Invalid file path");

    // Don't probe out-of-workspace protocol targets. Hand those and folder
    // links back to the application URL handler, which owns its own prompt.
    const stat = !protocol || vscode.workspace.getWorkspaceFolder(uri)
      ? await vscode.workspace.fs.stat(uri)
      : undefined;
    if (protocol && (!stat || (stat.type & vscode.FileType.Directory))) {
      if (!await vscode.env.openExternal(vscode.Uri.parse(target, true))) throw new Error("Could not open URL");
      return;
    }
    if (!stat || !(stat.type & vscode.FileType.File)) throw new Error("Not a file");

    const options = parsed.line === undefined || parsed.column === undefined ? undefined : {
      selection: new vscode.Range(parsed.line - 1, parsed.column - 1, parsed.line - 1, parsed.column - 1),
    };
    await vscode.commands.executeCommand("vscode.open", uri, options);
  } catch {
    void vscode.window.showWarningMessage("Could not open the linked file.");
  }
}

module.exports = { OPEN_FILE_LINK, openFileLink };

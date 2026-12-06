const { randomUUID } = require("node:crypto");
const vscode = require("vscode");

const SCHEME = "cce-mcp-diagnostics";
const OPEN = "Open Diagnostics";

/**
 * Own a lazy, read-only VS Code content provider for one Settings panel. The
 * provider only holds text while VS Code loads it; an open editor is a snapshot.
 */
function createMcpDiagnosticsEditor() {
  /** @type {Map<string, string>} */
  const contents = new Map();
  /** @type {vscode.Disposable | undefined} */
  let registration;
  let disposed = false;

  return {
    /**
     * Show a snapshot only after native confirmation and only while it is current.
     * @param {() => string | undefined} currentText
     */
    async open(currentText) {
      if (disposed || !currentText()) return;
      const choice = await vscode.window.showWarningMessage(
        "Full MCP diagnostics may contain credentials and other sensitive data.",
        { modal: true, detail: "Only open these diagnostics if you can view them privately. Review the contents before sharing them." },
        OPEN
      );
      if (disposed || choice !== OPEN) return;
      const text = currentText();
      if (!text) return;

      registration ??= vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
        provideTextDocumentContent: uri => contents.get(uri.toString()) ?? "",
      });
      const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${randomUUID()}/MCP Diagnostics.txt` });
      const key = uri.toString();
      contents.set(key, text);
      try {
        const document = await vscode.workspace.openTextDocument(uri);
        if (!disposed && currentText() === text) {
          await vscode.window.showTextDocument(document, { preview: true });
        }
      } finally {
        contents.delete(key);
      }
    },

    /** Unregister the provider and drop any pending text on panel disposal. */
    dispose() {
      disposed = true;
      contents.clear();
      registration?.dispose();
    },
  };
}

module.exports = { createMcpDiagnosticsEditor, MCP_DIAGNOSTICS_SCHEME: SCHEME };

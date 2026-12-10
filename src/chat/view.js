const vscode = require("vscode");
const { renderChatHtml } = require("./html");
const { OPEN_FILE_LINK } = require("./file-links");
const { PANEL_VIEW_TYPE } = require("./panel-state");
const { createChatGroup } = require("./group");
const log = require("../config/log").get();

/** @type {vscode.WebviewOptions} */
const CHAT_WEBVIEW_OPTIONS = { enableScripts: true, enableCommandUris: [OPEN_FILE_LINK] };

/** @typedef {import("./group").ChatGroup} ChatGroup */
/** @typedef {import("./group").ChatController} ChatController */

/**
 * @typedef {Object} SidebarViewHost
 * @property {vscode.WebviewViewProvider} provider
 * @property {() => vscode.WebviewView | null} current
 */

/**
 * Bind the default chat group to the sidebar. Its membership survives disposal
 * and is replayed when a new sidebar document asks for the group.
 *
 * @param {vscode.ExtensionContext} context
 * @param {() => ChatGroup} getGroup
 * @returns {SidebarViewHost}
 */
function createSidebarViewHost(context, getGroup) {
  /** @type {{ view: vscode.WebviewView, unbind: () => void } | null} */
  let current = null;

  /** @type {vscode.WebviewViewProvider} */
  const provider = {
    resolveWebviewView(view) {
      log.appendLine("resolveWebviewView called");
      const html = renderChatHtml(context.extensionPath);
      const group = getGroup();
      view.webview.options = CHAT_WEBVIEW_OPTIONS;
      current?.unbind();
      const binding = { view, unbind: group.bind(view.webview, "sidebar") };
      current = binding;
      view.onDidDispose(() => {
        if (current !== binding) return;
        current = null;
        binding.unbind();
      });
      view.webview.html = html;
    },
  };

  return { provider, current: () => current?.view ?? null };
}

/**
 * @typedef {Object} EditorChatHost
 * @property {vscode.WebviewPanel} panel
 * @property {(title: string) => void} setTitle
 * @property {() => void} reveal
 */

/**
 * Host a chat group in a new or restored editor panel. Unbind first when the
 * panel closes, then let the manager tear down the root and its agents.
 *
 * @param {vscode.ExtensionContext} context
 * @param {vscode.WebviewPanel} panel
 * @param {ChatController} controller - The group's root controller.
 * @param {ChatGroup} group
 * @param {(chatId: string) => void | Promise<void>} onClosed
 * @returns {EditorChatHost}
 */
function attachEditorChatPanel(context, panel, controller, group, onClosed) {
  const html = renderChatHtml(context.extensionPath);
  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "resources", "icon.png");
  panel.webview.options = CHAT_WEBVIEW_OPTIONS;
  const unbind = group.bind(panel.webview, "editor");

  let closed = false;
  panel.onDidDispose(() => {
    if (closed) return;
    closed = true;
    unbind();
    void onClosed(controller.id);
  });
  panel.webview.html = html;

  return {
    panel,
    setTitle(title) {
      panel.title = "CCE: " + title;
    },
    reveal() {
      panel.reveal(vscode.ViewColumn.Beside);
    },
  };
}

/**
 * Create an editor panel beside the active editor for the whole chat group.
 *
 * @param {vscode.ExtensionContext} context
 * @param {ChatController} controller - The group's root controller.
 * @param {ChatGroup} group
 * @param {(chatId: string) => void | Promise<void>} onClosed
 * @returns {EditorChatHost}
 */
function createEditorChatPanel(context, controller, group, onClosed) {
  const panel = vscode.window.createWebviewPanel(
    PANEL_VIEW_TYPE,
    "CCE: " + controller.getTitle(),
    vscode.ViewColumn.Beside,
    { ...CHAT_WEBVIEW_OPTIONS, retainContextWhenHidden: true }
  );
  return attachEditorChatPanel(context, panel, controller, group, onClosed);
}

module.exports = { createChatGroup, createSidebarViewHost, createEditorChatPanel, attachEditorChatPanel };

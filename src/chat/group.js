/** @typedef {import("vscode").Webview} Webview */
/** @typedef {ReturnType<typeof import("./controller").createChatController>} ChatController */
/** @typedef {Record<string, any>} Message */

/**
 * @typedef {Object} ChatTab
 * @property {string} chatId
 * @property {string} label
 * @property {string} [task]
 * @property {string} [status]
 */

/**
 * @typedef {Object} Member
 * @property {ChatController} controller
 * @property {ChatTab} tab
 * @property {() => void | Promise<void>} [onClose]
 */

/**
 * @typedef {Object} Binding
 * @property {Webview} webview
 * @property {boolean} editor
 * @property {number} document - Zero until the first requestChatGroup.
 * @property {string | null | undefined} persistedSessionId - Undefined until first persisted.
 * @property {import("vscode").Disposable} [listener]
 */

/**
 * @typedef {Object} ChatGroup
 * @property {(controller: ChatController, label: string, task: string | undefined, onClose: () => void | Promise<void>) => boolean} addChat
 * @property {(chatId: string) => void} removeChat
 * @property {(chatId: string, status: string) => void} setAgentStatus
 * @property {(chatId: string) => void} selectChat
 * @property {(webview: Webview, host: "sidebar" | "editor") => () => void} bind
 */

/**
 * Multiplex a root chat and its agents over one webview. Membership survives a
 * sidebar unbind; the manager, not the transport, owns controller lifetimes.
 *
 * @param {ChatController} rootController
 * @returns {ChatGroup}
 */
function createChatGroup(rootController) {
  const rootChatId = rootController.id;
  /** @type {Map<string, Member>} */
  const members = new Map();
  members.set(rootChatId, { controller: rootController, tab: { chatId: rootChatId, label: "Main chat" } });

  /** @type {Binding | null} */
  let binding = null;
  /** @type {string | null} */
  let pendingSelection = null;
  let closed = false;

  /** @param {Binding} current */
  function postRoster(current) {
    void current.webview.postMessage({
      type: "chatTabs",
      rootChatId,
      tabs: Array.from(members.values(), ({ tab }) => tab),
    });
  }

  /**
   * Only the root editor session is restored by VS Code's panel serializer.
   * @param {Binding} current
   * @param {boolean} [force]
   */
  function persistPanelState(current, force = false) {
    if (!current.editor) return;
    const sessionId = rootController.getSessionId() || null;
    if (!force && sessionId === current.persistedSessionId) return;
    current.persistedSessionId = sessionId;
    void current.webview.postMessage({ type: "persistPanelState", sessionId });
  }

  /**
   * @param {Binding} current
   * @param {Member} member
   */
  function attach(current, member) {
    const { chatId } = member.tab;
    member.controller.attach((msg) => {
      if (binding !== current || !current.document || members.get(chatId) !== member) return;
      void current.webview.postMessage({ ...msg, chatId });
      if (chatId === rootChatId && (msg.type === "sessionSwitched" || msg.type === "sessionsLoaded")) {
        persistPanelState(current);
      }
    });
  }

  /**
   * Build the clipboard reply adapter for this member in this particular
   * document, not merely for the webview object (which VS Code can reuse).
   * @param {Binding} current
   * @param {Member} member
   * @param {Message} msg
   */
  function deliver(current, member, msg) {
    const { chatId } = member.tab;
    const document = current.document;
    /** @type {Pick<Webview, "postMessage">} */
    const replyTarget = {
      async postMessage(reply) {
        if (binding !== current || current.document !== document || members.get(chatId) !== member) {
          return false;
        }
        return current.webview.postMessage({ ...reply, chatId });
      },
    };
    member.controller.handleMessage(msg, replyTarget);
  }

  /**
   * @param {Binding} current
   * @param {Message | null | undefined} msg
   */
  function receive(current, msg) {
    if (binding !== current || !msg || typeof msg.type !== "string") return;
    if (msg.type === "requestChatGroup") {
      current.document++;
      // Set up all tabs before any replay, including for a reinitialized document.
      postRoster(current);
      persistPanelState(current, true);
      for (const member of members.values()) deliver(current, member, { type: "requestState" });
      if (pendingSelection !== null) {
        const chatId = pendingSelection;
        pendingSelection = null;
        selectChat(chatId);
      }
      return;
    }

    if (!current.document) return;
    const member = members.get(msg.chatId);
    if (!member) return;
    if (msg.type === "closeChatTab") {
      if (member.onClose) void member.onClose();
      return;
    }
    if (msg.type === "requestState" && msg.chatId === rootChatId) persistPanelState(current, true);
    deliver(current, member, msg);
  }

  /** @param {Binding} current */
  function unbind(current) {
    binding = null;
    current.listener?.dispose();
    for (const { controller } of members.values()) controller.detach();
  }

  /**
   * Attach this group to a webview, initially suppressing posts until its first
   * requestChatGroup. Returns a guarded unbind callback: disposing a sidebar
   * keeps the group alive, while closing an editor permanently closes it.
   * @param {Webview} webview
   * @param {"sidebar" | "editor"} host
   * @returns {() => void}
   */
  function bind(webview, host) {
    if (closed) throw new Error("Cannot bind a closed chat group");
    if (binding) unbind(binding);
    /** @type {Binding} */
    const current = { webview, editor: host === "editor", document: 0, persistedSessionId: undefined };
    binding = current;
    current.listener = webview.onDidReceiveMessage((msg) => receive(current, msg));
    for (const member of members.values()) attach(current, member);
    return () => {
      if (binding !== current) return;
      closed = current.editor;
      unbind(current);
      if (closed) {
        members.clear();
        pendingSelection = null;
      }
    };
  }

  /**
   * Register an agent, even while the sidebar is unbound.
   * @param {ChatController} controller
   * @param {string} label
   * @param {string | undefined} task
   * @param {() => void | Promise<void>} onClose
   * @returns {boolean} False if this id is already registered or the group is closed.
   */
  function addChat(controller, label, task, onClose) {
    const chatId = controller.id;
    if (closed || members.has(chatId)) return false;
    /** @type {ChatTab} */
    const tab = { chatId, label, status: "running" };
    if (task !== undefined) tab.task = task;
    const member = { controller, tab, onClose };
    members.set(chatId, member);
    if (binding) {
      // The UI must know about this member before attach replays its state.
      if (binding.document) postRoster(binding);
      attach(binding, member);
    }
    return true;
  }

  /** Remove an agent from the transport without closing its controller. @param {string} chatId */
  function removeChat(chatId) {
    const member = members.get(chatId);
    if (!member || chatId === rootChatId) return;
    members.delete(chatId);
    if (pendingSelection === chatId) pendingSelection = null;
    if (binding) {
      member.controller.detach();
      if (binding.document) postRoster(binding);
    }
  }

  /**
   * Update the status shown in the roster for a registered agent.
   * @param {string} chatId
   * @param {string} status
   */
  function setAgentStatus(chatId, status) {
    const member = members.get(chatId);
    if (!member || chatId === rootChatId || member.tab.status === status) return;
    member.tab = { ...member.tab, status };
    if (binding && binding.document) postRoster(binding);
  }

  /** Select a registered chat now, or remember the latest request until ready. @param {string} chatId */
  function selectChat(chatId) {
    if (!members.has(chatId)) return;
    if (binding && binding.document) {
      void binding.webview.postMessage({ type: "selectChat", chatId });
    } else {
      pendingSelection = chatId;
    }
  }

  return { addChat, removeChat, setAgentStatus, selectChat, bind };
}

module.exports = { createChatGroup };

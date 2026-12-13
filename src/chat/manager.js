const vscode = require("vscode");
const Settings = require("../config/Settings");
const ModelConfigPanel = require("../config/ModelConfigPanel");
const log = require("../config/log").get();
const { createChatController } = require("./controller");
const { createActivityRegistry } = require("./activity");
const { createOwnership } = require("./ownership");
const { createChatGroup, createSidebarViewHost, createEditorChatPanel, attachEditorChatPanel } = require("./view");
const { withoutEmptySessions } = require("../config/sessionStore");
const { PANEL_VIEW_TYPE, decodePanelState } = require("./panel-state");
const { normalizeTasks, formatAgentReport } = require("./agent-run");

/**
 * Owns every open chat and the rules that keep them from fighting.
 *
 * The sidebar and each editor root own a group of chats in one webview. The
 * sidebar group is created lazily and outlives the view; editor groups are
 * created by `openChatTab` or restoration. Exactly one chat may own a session
 * at a time: reopening it reveals that chat's pane in its group.
 */

/** @type {string} */
const SIDEBAR_CHAT_ID = "sidebar";

/**
 * @typedef {ReturnType<typeof createChatController>} ChatController
 */

/**
 * @typedef {import("./agent-run").AgentRunOptions & { parentChatId: string, parentSessionId?: string }} VisibleAgentOptions
 */

/**
 * @typedef {Object} OpenChat
 * @property {ChatController} controller
 * @property {ReturnType<typeof createChatGroup>} group
 * @property {string} rootChatId
 * @property {ReturnType<typeof createEditorChatPanel> | null} panelHost - Only editor roots have a host.
 * @property {string} [parentChatId] - Immediate owner, even after the agent run settles.
 * @property {(options?: { closeTab?: boolean, reason?: string }) => void} [cancelAgent]
 */

/**
 * @param {vscode.ExtensionContext} context
 */
function createChatManager(context) {
  /** @type {Map<string, OpenChat>} */
  const chats = new Map();
  /** @type {Set<Promise<void>>} */
  const pendingCloses = new Set();
  const ownership = createOwnership();
  const activity = createActivityRegistry(() => vscode.workspace?.workspaceFolders?.[0]?.uri.fsPath);
  // Reservations belong to jobs, not tabs: a closed chat may still have work
  // unwinding, and it must occupy its slot until that work actually settles.
  let agentJobCount = 0;

  /** @type {OpenChat | null} */
  let sidebarRoot = null;
  let nextChatNumber = 1;
  let disposed = false;
  /** @type {(() => void) | null} */
  let unregisterSettingsListener = null;
  /** @type {(() => void) | null} */
  let unregisterSessionsListener = null;

  // ── broadcasting ──

  /** Push the model list to every open chat (settings changed). */
  function broadcastModels() {
    for (const { controller } of chats.values()) controller.postModels();
  }

  /** Push the session list to every open chat (a session was added/renamed). */
  function broadcastSessions() {
    for (const { controller } of chats.values()) controller.postSessions();
  }

  // The settings panel is a singleton shared by every chat. Register the
  // broadcast once, while the manager is built, so a model that is added,
  // edited, reordered or deleted in Settings reaches every open chat —
  // including chats opened after the panel was already showing.
  unregisterSettingsListener = ModelConfigPanel.addListener(broadcastModels);
  // Settings and chat deletions use the same cascade notification path.
  unregisterSessionsListener = ModelConfigPanel.addSessionListener(handleSessionsDeleted);

  /**
   * @param {string} chatId
   * @param {string} title
   */
  function setChatTitle(chatId, title) {
    const chat = chats.get(chatId);
    if (!chat || !chat.panelHost) return;
    chat.panelHost.setTitle(title || "Chat");
  }

  /**
   * Apply a committed deletion cascade from chat history, Settings or expiry.
   * @param {readonly string[]} sessionIds
   * @returns {void}
   */
  function handleSessionsDeleted(sessionIds) {
    if (sessionIds.length === 0) return;
    const deletedIds = new Set(sessionIds);
    // Children were registered after their parents. Clear them first: stopping
    // a parent can synchronously close its agents and try to save their chats.
    for (const { controller, cancelAgent } of Array.from(chats.values()).reverse()) {
      if (controller.forgetSessions(deletedIds)) {
        cancelAgent?.({ closeTab: false, reason: "its session or parent session was deleted" });
      }
    }
    broadcastSessions();
  }

  // ── chat construction ──

  /** Count live agent jobs, including reserved slots whose tabs are still being created. */
  function getRunningAgentCount() {
    return agentJobCount;
  }

  /** Notify active parent controllers when global agent capacity changes. */
  function refreshAgentCapacity() {
    for (const { controller } of chats.values()) {
      if (typeof controller.onAgentCapacityChanged === "function") controller.onAgentCapacityChanged();
    }
  }

  /**
   * @param {string} parentChatId
   */
  function cancelAgentsForParent(parentChatId) {
    for (const agent of chats.values()) {
      if (agent.parentChatId === parentChatId && agent.cancelAgent) {
        agent.cancelAgent({ reason: "its parent request was stopped" });
      }
    }
  }

  /**
   * Spawn visible agent chats, reserving the available slots synchronously so
   * concurrent parent requests cannot exceed the configured global maximum.
   *
   * Every task is reported individually: a child that failed, was stopped, or
   * never started says so, instead of arriving as an empty answer. Capacity is
   * a hard limit — the tasks that do not fit are reported as not started rather
   * than queued, so the parent model never waits on work nobody is running.
   *
   * @param {VisibleAgentOptions} options
   * @returns {Promise<string>}
   */
  async function runVisibleAgents(options) {
    const parentChat = chats.get(options.parentChatId);
    if (disposed || !parentChat) return "Error: parent chat is no longer open.";
    // A malformed `tasks` argument must not throw inside the tool loop: the
    // model would get a protocol error instead of something it can correct.
    const tasks = normalizeTasks(options.tasks);
    if (tasks.length === 0) {
      return "No agents spawned: the `tasks` argument must be a non-empty array of prompt strings.";
    }
    if (options.signal && options.signal.aborted) {
      return formatAgentReport(
        tasks.map((_, index) => ({ index, outcome: "skipped", reason: "the parent request was cancelled" }))
      );
    }

    const capacity = Settings.getMaxSimultaneousAgents();
    const available = Math.max(0, capacity - getRunningAgentCount());
    if (available === 0) {
      return "No agents spawned: all " + capacity + " simultaneous-agent slot" + (capacity === 1 ? " is" : "s are") +
        " in use, so none of the " + tasks.length + " task(s) started. " +
        "Tell the user agent capacity is full — they can stop an agent or raise the limit in settings — " +
        "or do this work yourself with the normal tools.";
    }
    const accepted = tasks.slice(0, available);
    // Capture once for the whole batch. A retained tab can switch sessions; its
    // agents belong to the history that spawned them, not its later selection.
    const parentSessionId = options.parentSessionId ?? parentChat.controller.getSessionId() ?? undefined;

    // Reserve before setup to close the race between simultaneous agent calls.
    agentJobCount += accepted.length;

    /** @type {Array<Promise<import("./agent-run").AgentTaskReport>>} */
    const jobs = accepted.map(async (task, index) => {
      try {
        refreshAgentCapacity();
        return await spawnVisibleAgent({ ...options, parentSessionId }, task, index);
      } finally {
        // Neither cancellation nor closing a tab settles the job. Keep its
        // reservation until setup/run/cleanup has actually returned or thrown.
        agentJobCount--;
        refreshAgentCapacity();
      }
    });
    // Settle independently: one child whose construction throws must not erase
    // the results of its siblings, and a rejection must not skip the ones still
    // running.
    const settled = await Promise.allSettled(jobs);

    /** @type {Array<import("./agent-run").AgentTaskReport>} */
    const reports = settled.map((result, index) => {
      if (result.status === "fulfilled") return result.value;
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      log.appendLine("Agent " + (index + 1) + ": run crashed: " + reason);
      return { index, outcome: "error", reason };
    });
    for (let index = accepted.length; index < tasks.length; index++) {
      reports.push({
        index,
        outcome: "skipped",
        reason: "the simultaneous-agent limit (" + capacity + ") was reached",
      });
    }

    return formatAgentReport(reports);
  }

  /**
   * Run one child in the parent's group. It has its own transcript and tool
   * approvals, but no separate VS Code panel.
   *
   * @param {VisibleAgentOptions} options
   * @param {string} task
   * @param {number} index
   * @returns {Promise<import("./agent-run").AgentTaskReport>}
   */
  async function spawnVisibleAgent(options, task, index) {
    const parent = chats.get(options.parentChatId);
    if (disposed || !parent) {
      return { index, outcome: "skipped", reason: "its parent chat closed" };
    }
    if (options.signal && options.signal.aborted) {
      return { index, outcome: "skipped", reason: "the parent request was cancelled" };
    }

    const agentId = newChatId();
    let agentChat;
    try {
      agentChat = createController(agentId, {
        isAgent: true,
        parentSessionId: options.parentSessionId,
        modelId: options.modelConfig.id,
        reasoningEffort: options.reasoningEffort,
      });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      return { index, outcome: "error", reason: "the agent chat could not be created: " + reason };
    }
    if (chats.get(options.parentChatId) !== parent) {
      agentChat.dispose();
      ownership.releaseAll(agentId);
      return { index, outcome: "skipped", reason: "its parent chat closed" };
    }

    const agentAbortController = new AbortController();
    const abortFromParent = () => agentAbortController.abort();
    let stoppedBy = "";

    /** @type {NonNullable<OpenChat["cancelAgent"]>} */
    const cancelAgent = ({ closeTab = true, reason = "the user stopped it" } = {}) => {
      if (closeTab) {
        // Remove the subtree before abort callbacks can re-enter the manager.
        // This also lets a parent Stop close a tab kept by an earlier local Stop.
        void closeChat(agentId, reason);
        return;
      }
      // The parent's signal can abort this signal before its owned-agent
      // callback runs. Signal propagation alone does not clean up approvals.
      if (stoppedBy) return;
      stoppedBy = reason;
      agentAbortController.abort();
      // A retained agent tab's Stop follows the same rules as a normal chat.
      // closeChat separately stops all jobs when the tab is actually closed.
      void agentChat.abortAll({ preserveBackground: true });
    };
    /** @type {OpenChat} */
    const entry = {
      controller: agentChat,
      group: parent.group,
      rootChatId: parent.rootChatId,
      parentChatId: options.parentChatId,
      panelHost: null,
      cancelAgent,
    };
    const label = "Agent " + (index + 1);
    let confirmingClose = false;
    async function requestTabClose() {
      if (confirmingClose || chats.get(agentId) !== entry) return;
      // Check on the host: the pane can be hidden or its busy badge stale.
      // Retained agent tabs can also have a regular chat request in flight.
      if (entry.cancelAgent || agentChat.isBusy()) {
        confirmingClose = true;
        try {
          const choice = await vscode.window.showWarningMessage(
            label + " is still working. Stop it and close its tab?",
            { modal: true },
            "Stop and Close"
          );
          if (choice !== "Stop and Close") return;
        } catch (e) {
          log.appendLine("Chat " + agentId + ": could not confirm tab close: " + (e instanceof Error ? e.message : String(e)));
          return;
        } finally {
          confirmingClose = false;
        }
      }
      // The tab may have closed itself or its parent may have closed meanwhile.
      if (chats.get(agentId) === entry) await closeChat(agentId);
    }
    chats.set(agentId, entry);
    let unregister = () => {};
    let taskStarted = false;
    /** @type {import("./agent-run").AgentTaskReport} */
    let report;
    try {
      if (options.signal) {
        if (options.signal.aborted) abortFromParent();
        else options.signal.addEventListener("abort", abortFromParent, { once: true });
      }
      if (typeof parent.controller.registerOwnedAgent === "function") {
        unregister = parent.controller.registerOwnedAgent({
          cancel: () => cancelAgent({ reason: "its parent request was stopped" }),
        });
      }
      if (agentAbortController.signal.aborted || chats.get(agentId) !== entry) {
        return { index, outcome: "skipped", reason: "the run was cancelled before its tab opened" };
      }

      try {
        if (!entry.group.addChat(agentChat, label, task, requestTabClose)) {
          return { index, outcome: "skipped", reason: "its chat group is no longer open" };
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        return { index, outcome: "skipped", reason: "its tab could not be opened: " + reason };
      }
      if (agentAbortController.signal.aborted || chats.get(agentId) !== entry) {
        return { index, outcome: "skipped", reason: "the run was cancelled before its task started" };
      }

      taskStarted = true;
      const outcome = await agentChat.runAgentTask({ task, signal: agentAbortController.signal });
      if (agentAbortController.signal.aborted || outcome.aborted) {
        report = { index, outcome: "stopped", reason: stoppedBy || "the user stopped it", text: outcome.text };
      } else if (outcome.stopReason === "budget") {
        report = { index, outcome: "budget", reason: "it reached the context budget", text: outcome.text };
      } else if (!outcome.ok) {
        report = { index, outcome: "error", reason: outcome.error || "the run failed", text: outcome.text };
      } else {
        report = { index, outcome: "ok", text: extractFinalAgentResponse(agentChat, outcome.text) };
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      report = agentAbortController.signal.aborted
        ? { index, outcome: "stopped", reason: stoppedBy || "the user stopped it" }
        : { index, outcome: "error", reason: message };
    } finally {
      // The retained tab is an ordinary chat now, but keeps its parent and group.
      entry.cancelAgent = undefined;
      try {
        if (options.signal) options.signal.removeEventListener("abort", abortFromParent);
        unregister();
      } finally {
        if (!taskStarted) await closeChat(agentId, undefined, false);
      }
    }

    if (chats.get(agentId) === entry) {
      entry.group.setAgentStatus(agentId, report.outcome);
      // Failed, budget-limited and locally stopped runs keep their transcripts.
      if (report.outcome === "ok" && Settings.getAutoCloseAgents()) void closeChat(agentId);
    }
    return report;
  }

  /**
   * Prefer the child transcript's final assistant message over the streamed
   * text: a provider that does not stream only produces the answer there.
   * @param {ChatController} agentChat
   * @param {string} fallback
   * @returns {string}
   */
  function extractFinalAgentResponse(agentChat, fallback) {
    const answer = agentChat.getLastAssistantResponse && agentChat.getLastAssistantResponse();
    return answer || fallback || "";
  }

  /**
   * @param {string} chatId
   * @param {Omit<import("./controller").ChatControllerOptions, "id" | "hooks">} options
   * @returns {ChatController}
   */
  function createController(chatId, options) {
    return createChatController({
      ...options,
      id: chatId,
      hooks: {
        canTakeSession: (sessionId) => ownership.canTake(sessionId, chatId),
        onSessionTaken: (sessionId) => {
          ownership.take(sessionId, chatId);
          // Every other chat's session list marks sessions that are already
          // open somewhere, so refresh them.
          broadcastSessions();
        },
        onSessionReleased: (sessionId) => {
          ownership.release(sessionId, chatId);
          broadcastSessions();
        },
        onSessionUnavailable: (sessionId) => {
          const owner = ownership.ownerOf(sessionId);
          if (owner) revealChat(owner);
        },
        isSessionBusy: (sessionId) => {
          const owner = ownership.ownerOf(sessionId);
          return owner !== null && owner !== chatId;
        },
        onSessionsChanged: broadcastSessions,
        onSessionsDeleted: handleSessionsDeleted,
        onTitleChanged: (title) => setChatTitle(chatId, title),
        onMessage: (msg) => handleUnhandledMessage(chatId, msg),
        activity,
        runAgent: (agentOptions) => runVisibleAgents({ ...agentOptions, parentChatId: chatId }),
        abortOwnedAgents: () => cancelAgentsForParent(chatId),
        // An agent tab stopping itself must cancel the run the manager owns.
        // Looked up lazily: the chat is registered after controller creation.
        onSelfStop: options.isAgent === true
          ? () => {
              const self = chats.get(chatId);
              if (self && self.cancelAgent) self.cancelAgent({ closeTab: false });
            }
          : undefined,
        getAgentCapacity: () => ({
          maximum: Settings.getMaxSimultaneousAgents(),
          available: Math.max(0, Settings.getMaxSimultaneousAgents() - getRunningAgentCount()),
        }),
      },
    });
  }

  /**
   * Register the root and create its view-independent group.
   * @param {string} chatId
   * @param {Parameters<typeof createController>[1]} options
   * @returns {OpenChat}
   */
  function createRootChat(chatId, options) {
    const controller = createController(chatId, options);
    const root = { controller, group: createChatGroup(controller), rootChatId: chatId, panelHost: null };
    chats.set(chatId, root);
    refreshAgentCapacity();
    return root;
  }

  /**
   * Messages a chat does not own: the settings panel and the "new tab" button.
   * @param {string} chatId
   * @param {Record<string, any>} msg
   */
  function handleUnhandledMessage(chatId, msg) {
    switch (msg.type) {
      case "configureModels": {
        try {
          // Model changes are broadcast to every chat through the listener
          // registered above.
          ModelConfigPanel.createOrShow(context);
        } catch (err) {
          vscode.window.showErrorMessage("CCE: " + (err instanceof Error ? err.message : String(err)));
        }
        break;
      }
      case "openChatTab":
        void openChatTab(msg.sessionId);
        break;
      default:
        log.appendLine("Chat " + chatId + ": unhandled message type " + msg.type);
        break;
    }
  }

  // ── sidebar ──

  /**
   * The sidebar chat, created on first use and reused afterwards.
   * @returns {ChatController}
   */
  function getSidebarChat() {
    return getSidebarRoot().controller;
  }

  function getSidebarRoot() {
    if (!sidebarRoot) {
      sidebarRoot = createRootChat(SIDEBAR_CHAT_ID, { restoreCurrent: true, persistCurrent: true });
    }
    return sidebarRoot;
  }

  /**
   * Register the sidebar view provider. Must be called once during activate().
   * @returns {vscode.WebviewViewProvider}
   */
  function registerSidebar() {
    return createSidebarViewHost(context, () => getSidebarRoot().group).provider;
  }

  // ── editor tabs ──

  /**
   * Allocate a chat id that no open chat is using.
   *
   * Restored tabs come back before a user can open new ones, but ids must
   * never collide: the map entry would be overwritten and the first
   * controller would be orphaned while still owning its session.
   *
   * @returns {string}
   */
  function newChatId() {
    let chatId = "tab-" + nextChatNumber++;
    while (chats.has(chatId)) chatId = "tab-" + nextChatNumber++;
    return chatId;
  }

  /**
   * Whether a session can be reopened in a restored tab: it must still exist
   * and must not already be shown by another chat.
   *
   * @param {string | null} sessionId
   * @returns {string | null} The session to open, or null for a fresh chat.
   */
  function restorableSessionId(sessionId) {
    if (!sessionId) return null;
    // Another chat already shows it (two tabs restored for one session, or a
    // stale state): falling back to a fresh chat keeps the tab, and the
    // conversation, in the chat that really owns it.
    if (ownership.ownerOf(sessionId)) return null;
    const exists = withoutEmptySessions(Settings.getSessions()).some((s) => s.id === sessionId);
    return exists ? sessionId : null;
  }

  /**
   * Recreate a chat in a panel VS Code restored after a window reload.
   *
   * The webview persisted the id of the session it was showing; the session
   * itself lives in the workspace store, so the conversation comes back as it
   * was last saved. A tab whose session has since been deleted, or that is now
   * owned by another chat, comes back as a fresh chat rather than vanishing.
   *
   * @param {vscode.WebviewPanel} panel
   * @param {any} state - Whatever the webview passed to `setState`.
   * @returns {Promise<void>}
   */
  async function restoreChatPanel(panel, state) {
    if (disposed) {
      panel.dispose();
      return;
    }
    const { sessionId } = decodePanelState(state);
    const chatId = newChatId();
    const root = createRootChat(chatId, { sessionId: restorableSessionId(sessionId) || undefined });
    // Only the root session is restored; agent membership is not serialized.
    root.panelHost = attachEditorChatPanel(context, panel, root.controller, root.group, closeChat);
    setChatTitle(chatId, root.controller.getTitle());
  }

  /**
   * Register the serializer that brings editor-tab chats back after a window
   * reload. Must be called once during activate(); the extension is activated
   * for restoration through the `onWebviewPanel` activation event.
   *
   * @returns {vscode.Disposable}
   */
  function registerPanelSerializer() {
    return vscode.window.registerWebviewPanelSerializer(PANEL_VIEW_TYPE, {
      deserializeWebviewPanel(panel, state) {
        return restoreChatPanel(panel, state);
      },
    });
  }

  /**
   * Open a chat in an editor tab. Reveals the existing tab when the requested
   * session is already open somewhere instead of creating a second view of the
   * same conversation.
   *
   * @param {string} [sessionId] - Open an existing session; omit for a fresh chat.
   * @returns {Promise<void>}
   */
  async function openChatTab(sessionId) {
    if (disposed) return;
    if (sessionId) {
      const owner = ownership.ownerOf(sessionId);
      if (owner) {
        revealChat(owner);
        return;
      }
      const exists = withoutEmptySessions(Settings.getSessions()).some((s) => s.id === sessionId);
      if (!exists) {
        vscode.window.showWarningMessage("CCE: That session no longer exists.");
        return;
      }
    }

    const chatId = newChatId();
    // Build the chat without a session, then open the requested one through the
    // controller so the panel shows it immediately and a session that vanished
    // between the check above and here cannot leave a half-initialised tab.
    const root = createRootChat(chatId, {});
    const { controller, group } = root;
    const host = createEditorChatPanel(context, controller, group, closeChat);
    root.panelHost = host;
    // The panel follows only the root's title; agents keep their roster labels.
    setChatTitle(chatId, controller.getTitle());
    if (sessionId && !controller.openSession(sessionId)) {
      void vscode.window.showWarningMessage("CCE: That session is no longer available.");
      // Closing the panel runs the normal teardown (abort, save, release).
      host.panel.dispose();
    }
  }

  /**
   * Reveal the view that owns a chat.
   * @param {string} chatId
   */
  function revealChat(chatId) {
    const chat = chats.get(chatId);
    if (!chat) return;
    const root = chats.get(chat.rootChatId);
    if (!root) return;
    // Selection can wait for the group's next webview handshake, including
    // when focusing the sidebar is what creates that webview.
    chat.group.selectChat(chatId);
    if (root.panelHost) root.panelHost.reveal();
    else if (chat.rootChatId === SIDEBAR_CHAT_ID) void vscode.commands.executeCommand("cce.chatView.focus");
  }

  /**
   * Close a pane and all its descendants, not the other members of its group.
   * @param {string} chatId
   * @param {string} [reason]
   * @param {boolean} [save]
   * @returns {Promise<void>}
   */
  function closeChat(chatId, reason = "the user closed its tab", save = true) {
    const chat = chats.get(chatId);
    if (!chat) return Promise.resolve();

    // Register the promise before detach or cancellation can re-enter shutdown.
    // Start teardown synchronously so the tab stops accepting work immediately.
    /** @type {(completion: Promise<void>) => void} */
    let finish = () => {};
    /** @type {Promise<void>} */
    const completion = new Promise((resolve) => { finish = resolve; });
    const closing = completion.finally(() => { pendingCloses.delete(closing); });
    pendingCloses.add(closing);
    finish(closeSubtree(chatId, chat, reason, save));
    return closing;
  }

  /**
   * @param {string} chatId
   * @param {OpenChat} chat
   * @param {string} reason
   * @param {boolean} save
   * @returns {Promise<void>}
   */
  async function closeSubtree(chatId, chat, reason, save) {
    const subtree = new Map([[chatId, chat]]);
    // Parents are inserted before their children, even for a retained agent
    // that spawns a new run after its own task has settled.
    for (const [id, member] of chats) {
      if (member.parentChatId && subtree.has(member.parentChatId)) subtree.set(id, member);
    }

    // Remove the whole subtree synchronously before posting the roster,
    // invoking cancellation callbacks, or awaiting saves. Reentrant closes
    // are no-ops and none of these chats can start work while closing.
    for (const id of subtree.keys()) chats.delete(id);
    for (const [id, member] of subtree) {
      if (member.parentChatId) member.group.removeChat(id);
      else member.controller.detach();
    }

    await Promise.all(Array.from(subtree, async ([id, member]) => {
      /** @type {Promise<void> | undefined} */
      let cleanup;
      try {
        if (member.cancelAgent) member.cancelAgent({ closeTab: false, reason: id === chatId ? reason : "its parent chat closed" });
        cleanup = member.controller.abortAll();
        if (save) await member.controller.saveSession();
      } catch (e) {
        log.appendLine("Chat " + id + ": close failed: " + (e instanceof Error ? e.message : String(e)));
      } finally {
        try {
          member.controller.dispose();
        } catch (e) {
          log.appendLine("Chat " + id + ": dispose failed: " + (e instanceof Error ? e.message : String(e)));
        } finally {
          // Keep the session reserved through its last save, then release all
          // ownership even if disposal itself fails.
          ownership.releaseAll(id);
          broadcastSessions();
        }
      }
      // The pane is already disposed; shutdown still waits for its process cleanup.
      await cleanup;
    }));
  }

  /**
   * Stop accepting new work and close every group. Do not dispose the root
   * editor panels here: VS Code can restore them after a window reload.
   * @param {boolean} save
   */
  function closeAllChats(save) {
    disposed = true;
    if (unregisterSettingsListener) {
      unregisterSettingsListener();
      unregisterSettingsListener = null;
    }
    if (unregisterSessionsListener) {
      unregisterSessionsListener();
      unregisterSessionsListener = null;
    }
    for (const [chatId, chat] of chats) {
      if (chat.rootChatId === chatId) void closeChat(chatId, "the extension shut down", save);
    }
    // Includes closes whose chats were already removed, including during re-entry.
    return Promise.all(pendingCloses);
  }

  /** Save open chats and wait for all pending closes on deactivate. */
  async function shutdown() {
    await closeAllChats(true);
  }

  /** Abort everything without waiting (dispose paths that cannot be async). */
  function dispose() {
    void closeAllChats(false);
  }

  return {
    registerSidebar,
    registerPanelSerializer,
    getSidebarChat,
    openChatTab,
    broadcastModels,
    broadcastSessions,
    handleSessionsDeleted,
    runVisibleAgents,
    getAgentCapacity: () => ({
      maximum: Settings.getMaxSimultaneousAgents(),
      available: Math.max(0, Settings.getMaxSimultaneousAgents() - getRunningAgentCount()),
    }),
    shutdown,
    dispose,
  };
}

module.exports = { createChatManager, SIDEBAR_CHAT_ID };

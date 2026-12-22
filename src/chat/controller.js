const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const { randomUUID } = require("crypto");
const Settings = require("../config/Settings");
const sessionStore = require("../config/sessionStore");
const log = require("../config/log").get();
const { getProvider } = require("../providers/registry");
const { getEnabledDefinitions } = require("../tools/definitions");
const { executeToolCall } = require("../tools/executor");
const { isBackgroundJobTool } = require("../tools/approval");
const { createBackgroundJobs } = require("../tools/background-jobs");
const { describeShellBrief } = require("../tools/shellInfo");
const { fetchMcpTools, callMcpTool } = require("../mcp/client");
const { planCompaction } = require("../context/compact");
const { formatTokenCount, estimateTextTokens, estimateMessageTokens } = require("../context/estimate");
const { computeBudget, pruneRounds, truncateToolResult, countToolCalls } = require("../context/guard");
const {
  normalizeRounds,
  alignBoundary,
  trimRounds,
  closeDanglingRounds,
  shiftBoundary,
  toDisplayTranscript,
  hasTextContent,
  ABORTED_TOOL_RESULT,
} = require("../context/history");
const { applyEdit, lastUserMessageIndex } = require("../conversation/edit");
const { createApprovalGate } = require("./approvals");
const { isAbortError, withAbort } = require("./abort");
const { handleCopyText: copyText } = require("./clipboard");
const { resolveModelId, getModelReasoning, resolveEffort } = require("./model-choice");
const { createTokenMeter } = require("./throughput");

/**
 * @typedef {import("../context/estimate").ConversationMessage} ConversationMessage
 */

/**
 * @typedef {Object} ChatActivityRegistry
 * @property {(chatId: string, title: string, toolName: string, args: Record<string, any>) => void} start
 * @property {(chatId: string) => void} end
 * @property {(chatId: string, title: string) => () => void} [trackBackground]
 * @property {(chatId: string, toolName: string, args: Record<string, any>) => Array<string>} warningsFor
 */

/**
 * @typedef {Object} ChatControllerHooks
 * @property {(sessionId: string) => boolean} canTakeSession - false when another chat owns it.
 * @property {(sessionId: string) => void} onSessionTaken - register ownership.
 * @property {(sessionId: string) => void} onSessionReleased - release ownership.
 * @property {(sessionId: string) => void} [onSessionUnavailable] - the session is shown by
 *   another chat; the host reveals that chat.
 * @property {(sessionId: string) => boolean} [isSessionBusy] - whether another chat
 *   currently shows this session (the dropdown marks it).
 * @property {() => void} onSessionsChanged - broadcast the session list to every chat.
 * @property {(sessionIds: string[]) => void} onSessionsDeleted - a chat deleted these saved sessions.
 * @property {(title: string) => void} onTitleChanged - update the tab/view title.
 * @property {(msg: Record<string, any>) => void} onMessage - host message not handled here (e.g. configureModels).
 * @property {ChatActivityRegistry} activity - in-flight tool registry shared by all chats.
 * @property {() => { available: number, maximum: number }} [getAgentCapacity]
 * @property {(options: import("./agent-run").AgentRunOptions & { parentChatId: string, parentSessionId: string }) => Promise<string>} [runAgent]
 * @property {() => void} [abortOwnedAgents] - Cancel agents spawned by this chat.
 * @property {() => void} [onSelfStop] - This chat is itself an agent: the user
 *   pressed its own Stop button. Called only from the webview's
 *   `cancelMessage`, never from `abortAll`, so teardown paths cannot recurse.
 */

/**
 * @typedef {Object} ChatControllerOptions
 * @property {string} id - Stable chat id (sidebar chat or panel id).
 * @property {string} [sessionId] - Session to open; omit for a fresh chat.
 * @property {string} [parentSessionId] - Saved parent of a newly spawned agent chat.
 * @property {boolean} [restoreCurrent] - Sidebar only: restore the persisted current session.
 * @property {boolean} [persistCurrent] - Sidebar only: mirror session changes into the
 *   persisted "current session" pointer so a reload restores it.
 * @property {boolean} [isAgent] - This chat starts as a sub-agent run in its own tab.
 *   Agent mode is run-scoped: `runAgentTask` sets it and clears it when the run
 *   ends, so a tab the user keeps becomes an ordinary chat.
 * @property {string} [modelId] - Model the chat starts with.
 * @property {string} [reasoningEffort] - Reasoning effort the chat starts with.
 * @property {ChatControllerHooks} hooks
 */

/**
 * One chat: its conversation, its session, its model, its approvals and its
 * request lifecycle. Contains no webview knowledge — messages are pushed
 * through the sink installed by `attach`, which the view replaces whenever the
 * webview is recreated. That is what lets several chats share one extension
 * host without sharing state.
 *
 * @param {ChatControllerOptions} options
 */
function createChatController(options) {
  const { id: chatId, hooks } = options;
  const activity = hooks.activity;
  // Agent mode is *run-scoped*, not a permanent property of the chat: an agent
  // tab that the user keeps (and types into) is an ordinary chat afterwards, so
  // it must get the `agent` tool back and stop forwarding its own Stop to a run
  // that already ended.
  let agentRun = options.isAgent === true;
  const initialModelId = options.modelId;
  /** @type {Set<{ cancel: () => void }>} */
  const ownedAgents = new Set();

  /** @type {((msg: Record<string, any>) => void) | null} */
  let sink = null;
  /** @type {Array<ConversationMessage>} */
  let conversation = [];
  /** @type {AbortController | null} */
  let abortController = null;
  /** @typedef {{id: string, persisted: boolean, deleted?: boolean}} SessionIdentity */
  // Queued saves share this identity even after the chat switches sessions.
  /** @type {SessionIdentity | null} */
  let currentSession = null;
  let parentSessionId = options.parentSessionId;
  /** @type {string} */
  let activeModel = "";
  /** @type {string | undefined} Only explicit chat selections are stored. */
  let reasoningOverride;
  /** @type {string | null} */
  let summary = null;
  let summaryTurns = 0;
  // Transcript retention budget, in tokens — the last `computeBudget` value the
  // chat computed for a request. Tool rounds are persisted now, so a session
  // save is the point where storage grows: it trims old rounds to this budget.
  // 0 means "no turn has run yet", where there is nothing to trim anyway.
  let sessionBudget = 0;
  // Index into conversation of the first message NOT covered by the rolling
  // summary. Compaction is non-destructive: the transcript keeps every
  // message (the UI renders it all); only the model's view starts after this
  // index.
  let summaryCoversUpTo = 0;
  /** @type {string} */
  let title = "Chat";
  /** @type {boolean} */
  let disposed = false;
  // What the current turn produced, kept so a turn that is stopped or fails can
  // report its partial output instead of only its error. `turnStopReason` is
  // "budget" when the loop guard stopped it gracefully (not a failure).
  let turnStreamText = "";
  /** @type {"budget" | null} */
  let turnStopReason = null;
  // Only the sidebar chat mirrors its session into the persisted
  // "current session" pointer — editor tabs must not clobber what the sidebar
  // will restore on reload.
  const persistCurrentPointer = options.persistCurrent === true;

  const approvals = createApprovalGate({
    post: (msg) => post(msg),
    isVisible: () => sink !== null,
    getWarnings: (toolName, args) => activity.warningsFor(chatId, toolName, args),
  });

  // The card is the durable completion report. Only the request to wake is
  // ephemeral; reopening a session never resumes work by itself.
  /** @type {Set<string>} */
  const backgroundWakes = new Set();
  /** @type {Set<string>} */
  const quietJobIds = new Set();
  /** @type {Set<string>} Jobs stopped because their turn was edited away. */
  const discardedJobIds = new Set();
  let wakeScheduled = false;
  let backgroundCleanup = Promise.resolve();
  /** @typedef {NonNullable<ConversationMessage['backgroundJobCards']>[number]} BackgroundJobCard */
  /** @type {Map<string, BackgroundJobCard>} */
  const liveJobCards = new Map();
  /** @type {BackgroundJobCard[]} Cards from the open tool round, not yet in the transcript. */
  let pendingJobCards = [];
  let jobCardsDirty = false;
  /** @type {(() => void) | undefined} Only set while a managed turn is waiting for its jobs. */
  let checkAgentJobs;
  const agentWaitText = "Waiting for background commands…";
  const backgroundJobs = createBackgroundJobs({
    onChange(jobs) {
      for (const job of jobs) {
        const card = liveJobCards.get(job.id);
        if (card) card.job = job;
      }
      for (const id of discardedJobIds) {
        if (!jobs.some((job) => job.id === id)) discardedJobIds.delete(id);
      }
      post({ type: "backgroundJobsChanged", jobs: jobs.filter((job) => !discardedJobIds.has(job.id)) });
    },
    onComplete(job) {
      const card = liveJobCards.get(job.id);
      liveJobCards.delete(job.id);
      const quiet = quietJobIds.delete(job.id);
      if (!card) return; // this session or the turn that owned the job was discarded
      card.job = job;
      checkAgentJobs?.();
      if (abortController) {
        jobCardsDirty = true;
        if (currentSession) {
          // Checkpoint the completion without adding placeholders to an open
          // round in the live transcript. The normal save will replace it.
          const snapshot = copyTranscript(conversation);
          closeDanglingRounds(snapshot);
          if (pendingJobCards.length) snapshot.push({ role: "background_job_cards", backgroundJobCards: pendingJobCards });
          void writeSessionSnapshot(currentSession, snapshot);
        }
      } else {
        void saveSession();
      }
      if (!quiet) backgroundWakes.add(job.id);
      scheduleBackgroundWake();
    },
  });

  const visibleBackgroundJobs = {
    start: backgroundJobs.start,
    list: () => backgroundJobs.list().filter((job) => !discardedJobIds.has(job.id)),
    stop: (/** @type {string} */ id) => !discardedJobIds.has(id) && backgroundJobs.stop(id),
    reset: backgroundJobs.reset,
  };

  function scheduleBackgroundWake() {
    if (disposed || abortController || agentRun || wakeScheduled || !backgroundWakes.size) return;
    wakeScheduled = true;
    queueMicrotask(() => {
      wakeScheduled = false;
      if (disposed || abortController || agentRun || !backgroundWakes.size) return;
      void handleSendMessage("background-" + randomUUID(), "", undefined, undefined, undefined, true);
    });
  }

  /** @param {BackgroundJobCard['job']} job */
  function jobIsActive(job) {
    return job.status === "running" || job.status === "stopping";
  }

  /**
   * A completion report is an ordinary transcript user message (it carries a
   * `synthetic` marker for the host, never sent to the model) written once at
   * its point in history. Later turns replay it in place like any other user
   * message; it is never re-derived or re-appended at the end. The model sees
   * it as a plain user turn — that is what lets a wake turn continue the
   * user's earlier instruction.
   * @param {BackgroundJobCard['job']} job
   * @returns {ConversationMessage}
   */
  function completionNotice(job) {
    const details = {
      job_id: job.id,
      status: job.status,
      exit_code: job.exitCode,
      elapsed_seconds: Number(job.elapsedSeconds.toFixed(3)),
      timeout_seconds: job.timeoutSeconds,
      output_log_path: job.logPath,
      output_log_incomplete: !!job.logIncomplete || job.status === "interrupted",
      output_log_note: job.logPath
        ? `${job.logIncomplete || job.status === "interrupted" ? "Partial stdout and stderr" : "Full stdout and stderr"} saved to the temporary log (24 hours after completion).`
        : "Output log unavailable.",
    };
    return {
      role: "user",
      content: "CCE background command completion:\n" + JSON.stringify(details),
      synthetic: true,
      jobId: job.id,
    };
  }

  /** @param {ConversationMessage | undefined | null} message */
  function isCompletionNotice(message) {
    return Boolean(message && message.role === "user" && message.synthetic === true && typeof message.jobId === "string");
  }

  /**
   * Completed job cards in `transcript` whose report has not been written yet,
   * in card order.
   * @param {ConversationMessage[]} transcript
   * @param {ReadonlySet<string>} [only]
   * @returns {BackgroundJobCard[]}
   */
  function unreportedCompletions(transcript, only) {
    /** @type {Set<string>} */
    const delivered = new Set();
    for (const message of transcript) {
      if (isCompletionNotice(message)) delivered.add(/** @type {string} */ (message.jobId));
    }
    /** @type {BackgroundJobCard[]} */
    const cards = [];
    for (const message of transcript) {
      for (const card of message.backgroundJobCards || []) {
        const job = card?.job;
        if (!job?.id || jobIsActive(job) || delivered.has(job.id)) continue;
        if (only && !only.has(job.id)) continue;
        delivered.add(job.id);
        cards.push(card);
      }
    }
    return cards;
  }

  /**
   * Write pending completion reports into `transcript` at a request or turn
   * boundary and return the model-facing copies for an open request. Presence
   * of a synthetic notice in the transcript is the delivery record: writing
   * it is the only delivery, and a save/restore can neither lose nor repeat it.
   * When `announce` is set, the live webview is told to render each report as
   * a normal user bubble (it never went through the composer).
   * @param {ConversationMessage[]} transcript
   * @param {{ at?: number, only?: ReadonlySet<string>, agentJobs?: Map<string, BackgroundJobCard>, announce?: string }} [options]
   * @returns {Array<import("../providers/openai").ChatMessage>}
   */
  function recordCompletions(transcript, { at = transcript.length, only, agentJobs, announce } = {}) {
    const cards = unreportedCompletions(transcript, only);
    if (cards.length === 0) return [];
    const notices = cards.map((card) => completionNotice(card.job));
    transcript.splice(at, 0, ...notices);
    jobCardsDirty = true;
    for (const card of cards) {
      backgroundWakes.delete(card.job.id);
      agentJobs?.delete(card.job.id);
    }
    if (announce && transcript === conversation && !disposed) {
      for (const notice of notices) {
        post({ type: "userMessage", messageId: announce, text: notice.content, synthetic: true });
      }
    }
    return notices.map((notice) => /** @type {import("../providers/openai").ChatMessage} */ ({ role: "user", content: notice.content }));
  }

  /**
   * Wait at a response boundary, keeping the active request and its Stop signal.
   * @param {Map<string, BackgroundJobCard>} jobs
   * @param {AbortSignal | undefined} signal
   */
  async function waitForAgentJobs(jobs, signal) {
    const active = () => [...jobs.values()].some(({ job }) => jobIsActive(job));
    if (!active()) return;
    signal?.throwIfAborted();
    await new Promise((resolve, reject) => {
      const clear = () => {
        checkAgentJobs = undefined;
        signal?.removeEventListener("abort", cancel);
      };
      const cancel = () => { clear(); reject(signal?.reason); };
      checkAgentJobs = () => {
        if (!active()) { clear(); resolve(undefined); }
      };
      signal?.addEventListener("abort", cancel, { once: true });
      post({ type: "toolStatus", text: agentWaitText });
    });
  }

  /** @param {ConversationMessage[]} kept */
  function discardEditedJobs(kept) {
    const keptCards = new Set(kept.flatMap((message) => message.backgroundJobCards || []));
    const keptTurns = new Set(kept.filter((message) => message.role === "user" && !message.synthetic).map((message) => message.turnId));
    const registered = new Set(backgroundJobs.list().map((job) => job.id));
    for (const message of conversation) {
      for (const card of message.backgroundJobCards || []) {
        if (card.turnId ? keptTurns.has(card.turnId) : keptCards.has(card)) continue;
        const id = card.job.id;
        backgroundWakes.delete(id);
        quietJobIds.delete(id);
        liveJobCards.delete(id);
        if (registered.has(id)) {
          discardedJobIds.add(id);
          backgroundJobs.stop(id);
        }
      }
    }
  }

  function flushJobCards() {
    if (pendingJobCards.length === 0) return;
    // Finish the whole tool batch first, so the display entry cannot split a
    // tool call from its results in the saved transcript.
    closeDanglingRounds(conversation);
    conversation.push({ role: "background_job_cards", backgroundJobCards: pendingJobCards });
    pendingJobCards = [];
  }

  function resetBackgroundJobs() {
    backgroundWakes.clear();
    quietJobIds.clear();
    discardedJobIds.clear();
    for (const card of liveJobCards.values()) {
      card.job = { ...card.job, status: "interrupted" };
    }
    liveJobCards.clear();
    flushJobCards();
    jobCardsDirty = false;
    backgroundCleanup = Promise.all([backgroundCleanup, backgroundJobs.reset()]).then(() => {});
    return backgroundCleanup;
  }

  // ── transport ──

  /**
   * Deliver a message to this chat's webview. Silently drops messages when no
   * view is attached (the view re-sends full state on attach).
   * @param {Record<string, any>} msg
   */
  function post(msg) {
    if (!sink) return;
    try {
      sink(msg);
    } catch (e) {
      log.appendLine("Chat " + chatId + ": post failed: " + (e instanceof Error ? e.message : String(e)));
    }
  }

  /**
   * Tell the webview whether a request is in flight, so the composer shows Stop
   * instead of Send. The webview cannot infer this: a run started by the host
   * (an agent tab) never passes through the UI's own send path.
   * @param {boolean} busy
   * @returns {void}
   */
  function postBusy(busy) {
    post({ type: "busyChanged", busy });
  }

  /**
   * Deliver the transcript and inline background command snapshots to the view.
   * @returns {void}
   */
  function postHistory() {
    const messages = toDisplayTranscript(conversation);
    for (const card of pendingJobCards) messages.push({ role: "background_job", ...card });
    // A saved snapshot may say Running after an unclean restart. Only a live
    // registry entry can re-enable the running accent and Stop job button.
    const jobs = visibleBackgroundJobs.list();
    post({ type: "historyRestored", messages, jobs });
  }

  /**
   * Install (or replace) the message sink and replay the current state so a
   * freshly created webview shows the conversation.
   * @param {(msg: Record<string, any>) => void} nextSink
   */
  function attach(nextSink) {
    sink = nextSink;
    postModels();
    postSessions();
    if (currentSession) {
      post({ type: "sessionSwitched", sessionId: currentSession.id });
    }
    if (conversation.length > 0) {
      postHistory();
    }
    if (hooks.getAgentCapacity) post({ type: "agentCapacityChanged", capacity: hooks.getAgentCapacity() });
    post({ type: "backgroundJobsChanged", jobs: visibleBackgroundJobs.list() });
    // A recreated webview (tab moved, sidebar re-resolved) must not offer Send
    // while this chat is still working.
    replayBusy();
  }

  function replayBusy() {
    postBusy(abortController !== null);
    if (checkAgentJobs) post({ type: "toolStatus", text: agentWaitText });
  }

  /**
   * Drop the sink. Call before the webview is disposed so no post lands on a
   * dead webview; the controller itself stays alive (it is disposable).
   */
  function detach() {
    sink = null;
  }

  // ── models & effort ──

  /** @param {import('../config/Settings').ModelConfig | undefined} [model] */
  function reasoningFor(model = Settings.getModels().find((m) => m.id === activeModel)) {
    return getModelReasoning(model, Settings.getReasoningDefaults());
  }

  function postModels() {
    const models = Settings.getModels();
    // Keep the current pick if it still exists, even if the session write is
    // still in flight. When settings remove a model, pick a valid replacement.
    activeModel = resolveModelId(models, activeModel, Settings.getDefaultModel());
    const reasoning = reasoningFor(models.find((m) => m.id === activeModel));
    const { effort, override } = resolveEffort(reasoning, reasoningOverride);
    if (reasoningOverride && !override) {
      reasoningOverride = undefined;
      void persistSessionFields({ reasoningEffort: undefined });
    }
    log.appendLine("Chat " + chatId + ": posting modelsLoaded: " + models.length + " models");
    post({
      type: "modelsLoaded",
      models: models.map((m) => ({ id: m.id, name: m.name })),
      activeModel,
      reasoning,
      reasoningEffort: effort,
      reasoningOverride: override,
    });
  }

  /** Restore the session's model and explicit reasoning choice, if any. */
  function refreshModelChoiceFromSession() {
    const session = findSession(currentSession?.id);
    activeModel = resolveModelId(Settings.getModels(), session?.modelId, Settings.getDefaultModel());
    reasoningOverride = session?.reasoningEffort;
  }

  /** @param {string} modelId */
  function setModel(modelId) {
    const model = Settings.getModels().find((m) => m.id === modelId);
    if (!model) {
      postModels();
      return;
    }
    activeModel = modelId;
    reasoningOverride = resolveEffort(reasoningFor(model), reasoningOverride).override || undefined;
    // The last model picked anywhere becomes the default for new chats.
    void Settings.setDefaultModel(modelId);
    void persistSessionFields({ modelId, reasoningEffort: reasoningOverride });
    postModels();
  }

  /**
   * @param {string} effort - Empty means use the default, not the literal value "off".
   * @param {string} [modelId] - Model the dropdown belonged to when it was changed.
   */
  function setReasoningEffort(effort, modelId) {
    const reasoning = reasoningFor();
    if ((modelId && modelId !== activeModel) || !reasoning || (effort !== "" && !reasoning.levels.includes(effort))) {
      postModels();
      return;
    }
    reasoningOverride = effort || undefined;
    void persistSessionFields({ reasoningEffort: reasoningOverride });
    postModels();
  }

  // ── sessions ──

  /**
   * Mirror the active session into the persisted "current session" pointer.
   * Only the sidebar chat does this (see `persistCurrentPointer`).
   * @param {string} sessionId
   */
  function setCurrentPointer(sessionId) {
    if (!persistCurrentPointer) return;
    void Settings.setCurrentSessionId(sessionId);
  }

  /**
   * @param {string | null} [sessionId]
   * @returns {import("../config/Settings").Session | undefined}
   */
  function findSession(sessionId) {
    if (!sessionId) return undefined;
    return Settings.getSessions().find((s) => s && s.id === sessionId);
  }

  /**
   * Detach the transcript entries and job cards that the chat can update in place.
   * @param {ConversationMessage[]} messages
   * @returns {ConversationMessage[]}
   */
  function copyTranscript(messages) {
    return messages.map((message) => message?.backgroundJobCards
      ? { ...message, backgroundJobCards: message.backgroundJobCards.map((card) => ({ ...card })) }
      : { ...message });
  }

  /**
   * Load a saved session's transcript and metadata without modifying storage.
   * @param {import("../config/Settings").Session} session
   */
  function loadIntoMemory(session) {
    currentSession = { id: session.id, persisted: true };
    parentSessionId = session.parentSessionId;
    conversation = copyTranscript(session.messages || []);
    ensureMessageIds();
    summary = session.summary || null;
    summaryTurns = session.summaryTurns || 0;
    summaryCoversUpTo = session.summaryCoversUpTo || 0;
    sessionBudget = 0;
    title = session.title || "Chat";
    refreshModelChoiceFromSession();
    hooks.onSessionTaken(session.id);
    hooks.onTitleChanged(title);
  }

  /**
   * Restore whatever session the workspace was last on (sidebar default).
   */
  function restoreCurrentSession() {
    const sessionId = Settings.getCurrentSessionId() || null;
    if (!sessionId) {
      refreshModelChoiceFromSession();
      return;
    }
    // Another chat may already be showing it (e.g. an editor tab opened during
    // a reload); start fresh rather than stealing the conversation.
    if (!hooks.canTakeSession(sessionId)) {
      refreshModelChoiceFromSession();
      return;
    }
    const session = findSession(sessionId);
    if (!session) {
      setCurrentPointer("");
      refreshModelChoiceFromSession();
      return;
    }
    loadIntoMemory(session);
  }

  /**
   * Open a specific session (editor tab created for an existing session).
   * @param {string} sessionId
   * @returns {boolean} false when the session does not exist or is taken.
   */
  function openSession(sessionId) {
    if (!hooks.canTakeSession(sessionId)) return false;
    const session = findSession(sessionId);
    if (!session) return false;
    if (sessionId !== currentSession?.id) switchToSession(session);
    else postSessions();
    return true;
  }

  /**
   * Assign stable ids to any user messages that lack one (sessions created
   * before message ids existed), so the edit feature can reference them.
   * Mutates the conversation in place; ids are persisted on the next save.
   */
  function ensureMessageIds() {
    conversation.forEach((m, i) => {
      if (m.role === "user" && !m.synthetic && !m.id) {
        m.id = "msg-" + Date.now() + "-" + i;
      }
    });
  }

  /** @returns {SessionIdentity} The current saved or newly allocated session identity. */
  function ensureSession() {
    if (!currentSession) {
      const id = sessionStore.newSessionId();
      currentSession = { id, persisted: false };
      setCurrentPointer(id);
      hooks.onSessionTaken(id);
    }
    return currentSession;
  }

  /**
   * Write a sub-set of the current session's fields without touching messages.
   * Used for the per-chat model and reasoning effort.
   * @param {Record<string, any>} fields
   * @returns {Promise<void>}
   */
  async function persistSessionFields(fields) {
    if (disposed) return;
    const session = currentSession;
    if (!session) return;
    try {
      await Settings.mutateSessions((sessions) => {
        if (session.deleted) return;
        const existing = sessions.find((s) => s && s.id === session.id);
        if (!existing) return; // not yet saved, or already deleted
        Object.assign(existing, fields);
      });
    } catch (e) {
      log.appendLine("Chat " + chatId + ": saving session fields failed: " + (e instanceof Error ? e.message : String(e)));
    }
  }

  /**
   * Enforce transcript retention before a save: tool rounds are capped by
   * token budget only, oldest first, always keeping the newest round. A marker
   * message records where the removed rounds used to be, and the summary
   * boundary is shifted so it still points at the same message.
   * @returns {void}
   */
  function applyRetention() {
    // A batch a Stop cut short leaves calls without results; record them
    // first, so the round about to be stored is pairable in both providers.
    // This must run even when retention itself is off.
    const filled = closeDanglingRounds(conversation);
    if (filled > 0) {
      log.appendLine("Chat " + chatId + ": recorded " + filled + " interrupted tool call result(s)");
    }

    // The budget comes from the turn that just ran: saves happen on Stop, tab
    // close and shutdown too, and re-reading settings there would both cost a
    // round trip and change behaviour for a chat that never sent anything.
    if (!(sessionBudget > 0)) return;
    const result = trimRounds(conversation, sessionBudget);
    if (result.droppedRounds === 0) return;
    summaryCoversUpTo = shiftBoundary(summaryCoversUpTo, result.removed, result.markerAtOld, result.markerAt);
    log.appendLine(
      "Chat " + chatId + ": trimmed " + result.droppedRounds + " tool round(s) from the transcript (~" +
      formatTokenCount(result.freedTokens) + " tokens) to fit the " + formatTokenCount(sessionBudget) + "-token budget"
    );
    // Tell the user now, not only on the next history restore: the marker sits
    // in the transcript, and the notice line shows where the rounds were.
    const marker = conversation[result.markerAt];
    if (marker && typeof marker.content === "string") {
      post({ type: "compactionNotice", text: marker.content });
    }
  }

  /** Persist the live transcript after closing dangling rounds and applying retention. */
  async function saveSession() {
    if (disposed || conversation.length === 0) return;
    jobCardsDirty = false;
    applyRetention();
    await writeSessionSnapshot(ensureSession(), conversation);
  }

  /**
   * Save a detached snapshot through the serialized session mutation queue.
   * @param {SessionIdentity} session
   * @param {ConversationMessage[]} messages
   * @returns {Promise<boolean>} Whether a snapshot was stored.
   */
  async function writeSessionSnapshot(session, messages) {
    if (disposed || messages.length === 0) return false;
    const now = new Date().toISOString();
    const nextTitle = sessionStore.titleFromConversation(messages);
    const fields = {
      messages: copyTranscript(messages),
      summary: summary || undefined,
      summaryTurns: summaryTurns || 0,
      summaryCoversUpTo: Math.min(summaryCoversUpTo, messages.length),
      updatedAt: now,
      modelId: activeModel || undefined,
      reasoningEffort: reasoningOverride,
      ...(parentSessionId ? { parentSessionId } : {}),
    };

    try {
      const stored = await Settings.mutateSessions((sessions) => {
        if (session.deleted) return;
        const existing = sessions.find((s) => s && s.id === session.id);
        // Check against the latest data, not when the save was queued. A save
        // can run after a delete but before its notification reaches this chat.
        if (!existing && session.persisted) return;
        const kept = sessionStore.withoutEmptySessions(sessions);
        if (!existing && fields.parentSessionId && !kept.some((s) => s.id === fields.parentSessionId)) return;

        const index = kept.findIndex((s) => s.id === session.id);
        const written = {
          ...existing,
          ...fields,
          id: session.id,
          createdAt: existing?.createdAt || now,
          title: existing?.title && !existing.title.startsWith("Chat ") ? existing.title : nextTitle,
        };
        if (index < 0) kept.push(written);
        else kept[index] = written;
        sessions.length = 0;
        sessions.push(...kept);
      });
      const written = stored.find((s) => s && s.id === session.id);
      if (!written || session.deleted) return false;
      session.persisted = true;
      if (currentSession === session && !disposed && written.title !== title) {
        title = written.title;
        hooks.onTitleChanged(title);
      }
      hooks.onSessionsChanged();
      return true;
    } catch (e) {
      log.appendLine("Chat " + chatId + ": save session failed: " + (e instanceof Error ? e.message : String(e)));
      return false;
    }
  }

  function postSessions() {
    const sessions = sessionStore.withoutEmptySessions(Settings.getSessions());
    // Sessions another chat is showing right now: the dropdown marks them, so
    // "open in a tab" is not a surprise (it reveals that chat instead).
    const currentSessionId = currentSession?.id || "";
    const busySessionIds = hooks.isSessionBusy
      ? sessions.map((s) => s.id).filter((id) => id !== currentSessionId && hooks.isSessionBusy(id))
      : [];
    post({
      type: "sessionsLoaded",
      sessions: sessionStore.buildSessionTree(sessions),
      currentSessionId,
      busySessionIds,
    });
  }

  function newSession() {
    // Pending approvals and jobs belong to the old session.
    approvals.rejectAll("Session changed");
    approvals.resetSession();
    handleCancel();
    void resetBackgroundJobs();
    void saveSession();
    clearSession();
    postSessionState();
  }

  /** Reset history fields and release the old identity before posting state. */
  function clearSession() {
    const session = currentSession;
    currentSession = null;
    parentSessionId = undefined;
    conversation = [];
    summary = null;
    summaryTurns = 0;
    summaryCoversUpTo = 0;
    sessionBudget = 0;
    title = "Chat";
    setCurrentPointer("");
    if (session) hooks.onSessionReleased(session.id);
    hooks.onTitleChanged(title);
    refreshModelChoiceFromSession();
  }

  /** Replay session-specific UI after a switch or reset. */
  function postSessionState() {
    postModels();
    post({ type: "sessionSwitched", sessionId: currentSession?.id || "" });
    postHistory();
    postSessions();
  }

  /**
   * @param {string} sessionId
   */
  function switchSession(sessionId) {
    if (sessionId === currentSession?.id) {
      postSessions();
      return;
    }
    if (!hooks.canTakeSession(sessionId)) {
      post({ type: "error", messageId: "", error: "That session is open in another CCE chat. Switch to it there instead." });
      postSessions();
      // Take the user to the chat that already shows it, so the refusal is not
      // a dead end.
      if (hooks.onSessionUnavailable) hooks.onSessionUnavailable(sessionId);
      return;
    }
    const session = findSession(sessionId);
    if (!session) {
      postSessions();
      return;
    }
    switchToSession(session);
  }

  /** @param {import("../config/Settings").Session} session */
  function switchToSession(session) {
    approvals.rejectAll("Session switched");
    approvals.resetSession();
    handleCancel();
    void resetBackgroundJobs();
    void saveSession();
    releaseSession();
    setCurrentPointer(session.id);
    loadIntoMemory(session);
    postSessionState();
  }

  /** Release ownership of the current session (another chat may open it). */
  function releaseSession() {
    if (currentSession) hooks.onSessionReleased(currentSession.id);
  }

  /**
   * Drop a deleted session, including an unsaved agent linked to a deleted parent.
   * @param {ReadonlySet<string>} deletedIds
   * @returns {boolean} Whether this chat dropped its session.
   */
  function forgetSessions(deletedIds) {
    const session = currentSession;
    if (!(session && deletedIds.has(session.id)) && !(parentSessionId && deletedIds.has(parentSessionId))) return false;

    // Cancellation can synchronously trigger other chat teardown and saves.
    // Drop this transcript (including unflushed job cards) before any of it.
    if (session) session.deleted = true;
    pendingJobCards = [];
    jobCardsDirty = false;
    turnStreamText = "";
    clearSession();
    approvals.rejectAll("Session deleted");
    approvals.resetSession();
    handleCancel();
    void resetBackgroundJobs();
    postSessionState();
    return true;
  }

  /**
   * Delete a history branch in the chat's active storage scope.
   * @param {string} sessionId
   * @returns {Promise<void>}
   */
  async function deleteSession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return;
    try {
      const deletedIds = await Settings.deleteSession(sessionId);
      hooks.onSessionsDeleted(deletedIds);
      // The menu may have been stale and nothing was removed.
      if (deletedIds.length === 0) postSessions();
    } catch (e) {
      log.appendLine("Chat " + chatId + ": delete session failed: " + (e instanceof Error ? e.message : String(e)));
      postError("", "Could not delete the session.");
    }
  }

  // ── messaging ──

  /**
   * @param {string} messageId
   * @param {string} error
   */
  function postError(messageId, error) {
    post({ type: "error", messageId, error });
  }

  /**
   * Handle a request to start editing a message. Only the most recent user
   * message is editable; anything else is rejected. The webview populates its
   * composer from the returned content — the host is the source of truth, so
   * stale webview state (e.g. after compaction) cannot edit a message the
   * host no longer has.
   * @param {string} messageId
   */
  function handleEditMessage(messageId) {
    if (!messageId) return;
    if (abortController) {
      post({ type: "editRejected", id: messageId, reason: "Wait for the current response to finish before editing." });
      return;
    }
    const idx = lastUserMessageIndex(conversation);
    if (idx < 0 || conversation[idx].id !== messageId) {
      post({ type: "editRejected", id: messageId, reason: "Only the most recent message can be edited." });
      return;
    }
    const msg = conversation[idx];
    post({ type: "editAccepted", id: messageId, content: msg.content || "", images: msg.images || [] });
  }

  /**
   * Run one turn of this conversation.
   *
   * Resolves to an outcome rather than throwing, because a caller that owns
   * something outside this chat (the manager, for a sub-agent run) needs to know
   * *why* the turn ended. Before this, every failure was posted to the webview
   * and forgotten, so a crashed agent run was reported to its parent as a
   * successful empty answer.
   *
   * @param {string} messageId
   * @param {string} text
   * @param {Array<{ id: string, name: string, dataUrl: string, size: number, warning: boolean }>} [images]
   * @param {string} [editingId] - when set, this is an edit confirm: replace
   *   the most recent user message with text/images and regenerate from there
   * @param {AbortSignal} [externalSignal] - the host's own signal (an agent run
   *   owned by the manager); aborting it cancels this request too
   * @param {boolean} [backgroundTurn] - a host-started completion follow-up
   * @param {boolean} [webviewSubmission] - acknowledge a composer submission by ID
   * @returns {Promise<import("./agent-run").TurnOutcome>}
   */
  async function handleSendMessage(messageId, text, images, editingId, externalSignal, backgroundTurn = false, webviewSubmission = false) {
    let accepted = false;
    function accept() {
      accepted = true;
      if (webviewSubmission) post({ type: "sendAccepted", messageId });
    }
    /**
     * @param {string} message
     * @param {boolean} [turnRejected] - Preserve the running turn's UI on overlap.
     */
    const fail = (message, turnRejected = false) => {
      if (webviewSubmission && !accepted) post({ type: "sendRejected", messageId, reason: message });
      else if (turnRejected) post({ type: "error", messageId, error: message, turnRejected });
      else postError(messageId, message);
      return /** @type {import("./agent-run").TurnOutcome} */ ({ ok: false, aborted: false, error: message, text: "" });
    };

    if (disposed) return fail("This chat is closed.");
    if (abortController) return fail("Wait for the current response to finish before sending or editing.", true);

    // Claim the turn synchronously, before key retrieval, MCP discovery or any
    // other await. Stop and a second send must see the same in-flight request.
    const requestController = new AbortController();
    const signal = requestController.signal;
    abortController = requestController;
    turnStreamText = "";
    turnStopReason = null;
    // External cancellation must release approval waits, not just abort fetch.
    const abortExternal = () => handleCancel();
    // If setup fails (e.g. the last model was removed), don't retry this same
    // automatic turn forever. Keep the notices available for a manual turn.
    const wakeIds = backgroundTurn ? new Set(backgroundWakes) : undefined;

    try {
      if (externalSignal) {
        if (externalSignal.aborted) abortExternal();
        else externalSignal.addEventListener("abort", abortExternal, { once: true });
      }
      postBusy(true);
      signal.throwIfAborted();

      const models = Settings.getModels();
      const modelConfig = models.find((m) => m.id === activeModel) || models[0];
      if (!modelConfig) return fail("No model configured. Click the settings gear to add one.");
      activeModel = modelConfig.id;
      // Use the same model and effort throughout this turn, even if the user
      // changes the dropdown or settings while the response is in flight.
      const { effort } = resolveEffort(reasoningFor(modelConfig), reasoningOverride);

      const apiKey = (await Settings.getApiKey(modelConfig.id)) || "";
      signal.throwIfAborted();
      const provider = getProvider(modelConfig.provider);
      if (!provider) return fail("Unknown provider: " + modelConfig.provider);
      const turnId = randomUUID();
      if (wakeIds) {
        // A completion is an ordinary host-started turn: the report is a plain
        // user message in history, and the turn runs the normal loop with this
        // chat's history, tools, compaction and approvals — so it can read the
        // log or continue whatever the user asked when launching the job.
        const notices = recordCompletions(conversation, { only: wakeIds, announce: messageId });
        if (notices.length === 0) {
          post({ type: "responseComplete", messageId });
          return { ok: true, aborted: false, error: null, text: turnStreamText };
        }
        post({ type: "backgroundTurnStarted", messageId });
        ensureSession();
      } else if (editingId) {
        // Edit confirm: replace the most recent user message in place and drop
        // everything after it (the old reply and any tool activity). The edit
        // is persisted before the request runs, so an aborted regeneration
        // still keeps the truncation. Pending approvals belonged to the turn
        // being discarded, so they are rejected.
        const result = applyEdit(conversation, editingId, text, images || []);
        if (!result.ok) return fail("Can't edit message: " + result.reason);
        approvals.rejectAll("Message edited");
        discardEditedJobs(result.conversation);
        conversation = result.conversation;
        // A report written since the kept prefix belongs before the new message.
        recordCompletions(conversation, { at: conversation.length - 1 });
        conversation[conversation.length - 1].turnId = turnId;
        // Editing truncates the conversation; the summary must not reach past
        // the new end. (The summary may now describe messages that were edited
        // away — mildly stale, but harmless and keeps the compaction benefit.)
        summaryCoversUpTo = Math.min(summaryCoversUpTo, conversation.length);
        ensureSession();
        accept();
        const edited = conversation;
        await saveSession();
        // The edit is already committed even if Stop arrived during saving.
        if (conversation === edited) postHistory();
        signal.throwIfAborted();
      } else {
        // Reports that finished since the last turn join history in order,
        // before the new user message, and are replayed from there by every
        // later request.
        recordCompletions(conversation, { announce: messageId });
        conversation.push({ role: "user", content: text, images: images || [], id: messageId, turnId });
        // The host starts this turn, so the webview hasn't rendered its prompt.
        if (agentRun && messageId === "agent-progress") {
          post({ type: "userMessage", messageId, text });
        }
        ensureSession();
        accept();
      }

      // Gather enabled tools. The manager's capacity callback includes all live
      // agents across every chat, so the model sees current global capacity.
      const toolSettings = { ...Settings.getToolSettings() };
      if (agentRun) toolSettings.agent = false;
      let tools = getEnabledDefinitions(toolSettings, hooks.getAgentCapacity ? hooks.getAgentCapacity() : undefined);

      // Fetch MCP tools (both HTTP and stdio). The signal cancels in-flight
      // discovery; the race keeps a non-abort-aware discovery from wedging
      // Stop until its own timeout.
      try {
        const mcpTools = await withAbort(fetchMcpTools((server, message) => {
          log.appendLine(`MCP fetch FAILED [${server.id}]: ${message}`);
        }, signal), signal);
        tools = tools.concat(mcpTools);
      } catch (e) {
        // Cancellation must unwind the turn, never look like a discovery failure.
        if (signal.aborted) throw e;
        log.appendLine("MCP discovery failed before listing servers.");
      }
      signal.throwIfAborted();

      // Build system prompt with context flags and AGENTS.md
      let systemPrompt = Settings.getSystemPrompt() || "";

      // Inject AGENTS.md content if enabled
      if (Settings.getUseAgentsMd()) {
        try {
          const workspaceFolders = vscode.workspace.workspaceFolders;
          if (workspaceFolders && workspaceFolders.length > 0) {
            const agentsPath = path.join(workspaceFolders[0].uri.fsPath, Settings.getAgentsMdPath());
            if (fs.existsSync(agentsPath)) {
              const agentsContent = fs.readFileSync(agentsPath, "utf-8");
              systemPrompt = "<!-- AGENTS.md / Project Instructions -->\n" + agentsContent + "\n\n" + systemPrompt;
            }
          }
        } catch (e) {
          log.appendLine("Failed to read AGENTS.md: " + (e instanceof Error ? e.message : String(e)));
        }
      }

      // Inject context flags
      const contextFlags = Settings.getContextFlags();
      const contextParts = [];
      const now = new Date();
      if (contextFlags.includeDate !== false) {
        contextParts.push("Current date: " + now.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" }));
      }
      if (contextFlags.includeOS !== false) {
        contextParts.push("Platform/OS: " + process.platform);
        // Shell used by the run_command tool (child_process.exec), not the user's terminal
        contextParts.push(describeShellBrief());
        const workspaceRoot = vscode.workspace?.workspaceFolders?.[0]?.uri.fsPath;
        // Keep a folder name containing line breaks on one context line.
        contextParts.push(workspaceRoot
          ? "Tool base directory: " + workspaceRoot.replace(/\r/g, "\\r").replace(/\n/g, "\\n")
          : "Tool base directory: No workspace folder open — use absolute paths.");
      }
      if (contextFlags.includeRegion !== false) {
        contextParts.push("Locale: " + (Intl.DateTimeFormat().resolvedOptions().locale || "unknown") + ", Timezone: " + (Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown"));
      }
      if (contextParts.length > 0) {
        systemPrompt = "<!-- Context -->\n" + contextParts.join("\n") + "\n\n" + systemPrompt;
      }

      // Tools may require user approval before executing
      if (tools.length > 0) {
        systemPrompt +=
          "\n\nImportant: Some tool calls require user approval. If a tool call is denied or returns an approval error, " +
          "do not retry the same tool call. Adapt your answer based on the information you already have.";
      }

      // Auto-compaction: fold older turns into a rolling summary when the
      // estimated request size passes the configured threshold. Non-destructive:
      // the summary covers the leading `summaryCoversUpTo` messages and the
      // transcript itself is never trimmed, so only the un-summarized tail is
      // considered here — already-summarized turns are never folded twice.
      const compaction = Settings.getCompaction();
      // The loop guard derives its per-request budget from the same threshold:
      // threshold minus a proportional output/reasoning reserve (OpenCode's
      // formula), so a request is never sent when it would overflow.
      const budget = computeBudget(compaction.threshold);
      // Stash it for the save path: retention trims the persisted transcript to
      // the same budget without re-reading settings on every save.
      sessionBudget = budget;
      if (compaction.mode !== "off") {
        // The model's view starts at a round boundary: a summary index that
        // landed inside a tool round would leave an unpaired result.
        const viewStart = alignBoundary(conversation, summaryCoversUpTo);
        const plan = planCompaction({
          systemPrompt,
          messages: conversation.slice(viewStart),
          threshold: compaction.threshold,
          keepTurns: compaction.keepTurns,
          summary,
        });
        if (plan.shouldCompact) {
          log.appendLine(
            "Compaction: estimate " + plan.estimate + " > threshold " + compaction.threshold +
            ", folding " + plan.old.length + " messages"
          );
          let proceed = true;
          if (compaction.mode === "ask" && !agentRun) {
            // Stop must not wait for the user to answer the prompt.
            const choice = await withAbort(vscode.window.showWarningMessage(
              "Conversation is ~" + formatTokenCount(plan.estimate) +
              " tokens — over your " + formatTokenCount(compaction.threshold) +
              " compaction threshold. Compact older messages into a summary?",
              { modal: false },
              "Compact",
              "Send anyway"
            ), signal);
            signal.throwIfAborted();
            proceed = choice === "Compact";
          } else if (compaction.mode === "ask") {
            // An agent tab is unattended: asking would hang the run (and the
            // parent's `agent` tool) on a notification nobody is watching. Compact
            // like "auto" — the tab's own Stop still cancels the run.
            log.appendLine("Compaction: agent run, compacting without asking");
          }
          if (proceed) {
            signal.throwIfAborted();
            await compact(plan, modelConfig, apiKey, provider);
            signal.throwIfAborted();
          }
        }
      }

      const messages = convertToChatMessages(systemPrompt);
      log.appendLine("Chat " + chatId + ": sending " + tools.length + " total tools to model");

      // Hold cards by reference for the whole managed run, independently of
      // transcript retention or eviction from the recent-job registry.
      const agentJobs = agentRun && messageId === "agent-progress" ? new Map() : undefined;
      await chatLoop(messageId, messages, modelConfig, apiKey, provider, tools, effort, budget, turnId, agentJobs);
      signal.throwIfAborted();
      if (turnStopReason === "budget") {
        // A graceful guard stop is not a failure: the chat has a partial answer
        // and told the user why. The run that owns this turn is told the same.
        return { ok: false, aborted: false, error: null, text: turnStreamText, stopReason: "budget" };
      }
      return { ok: true, aborted: false, error: null, text: turnStreamText };
    } catch (err) {
      if (signal.aborted || isAbortError(err)) {
        if (webviewSubmission && !accepted) fail("Send cancelled before the message was accepted.");
        post({ type: "responseComplete", messageId });
        return { ok: false, aborted: true, error: null, text: turnStreamText };
      }
      const message = err instanceof Error ? err.message : String(err);
      return fail(message);
    } finally {
      for (const id of wakeIds || []) backgroundWakes.delete(id);
      flushJobCards();
      // A job can finish during a queued save. Flush that newer snapshot too.
      while (jobCardsDirty && !disposed) await saveSession();
      abortController = null;
      if (externalSignal) externalSignal.removeEventListener("abort", abortExternal);
      postBusy(false);
      scheduleBackgroundWake();
    }
  }

  /**
   * Run a rolling-summary compaction: ask the model to fold the old turns
   * into a summary, then advance the model-view boundary past them. The
   * summarization request only contains the previous summary plus the old
   * turns, so it is always small. Never blocks the send — on any failure the
   * conversation is left untouched and the request proceeds as-is.
   * @param {import("../context/compact").CompactionPlan} plan
   * @param {import("../config/Settings").ModelConfig} modelConfig
   * @param {string} apiKey
   * @param {import("../providers/registry").Provider} provider
   * @returns {Promise<void>}
   */
  async function compact(plan, modelConfig, apiKey, provider) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    const signal = abortController ? abortController.signal : undefined;
    const transcript = conversation;
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onAbort);
    }
    // A stuck summarization must never block the send forever.
    const timer = setTimeout(() => controller.abort(), 60000);

    post({ type: "toolStatus", text: "Compacting conversation\u2026" });

    try {
      controller.signal.throwIfAborted();
      const result = await provider.chat(
        /** @type {Array<import("../providers/openai").ChatMessage>} */ (plan.compactRequest),
        modelConfig.modelId,
        modelConfig.endpoint,
        apiKey,
        () => {}, // no streaming for the summary call
        controller.signal,
        undefined, // no tools — just summarize
        undefined, // no thinking callback
        "off", // no generated reasoning; explicit per-model parameters still apply
        modelConfig.requestParameters
      );
      controller.signal.throwIfAborted();
      if (!result.text || !result.text.trim()) {
        log.appendLine("Compaction: model returned an empty summary");
        return;
      }
      const prevSummary = summary; // capture before overwriting
      summary = result.text.trim();
      const oldUserTurns = plan.old.filter((m) => m.role === "user").length;
      summaryTurns += oldUserTurns;
      // Non-destructive: keep the full transcript (the UI renders it all);
      // only the model's view advances past the folded turns. The boundary is
      // measured from the round-aligned view start the plan was built from,
      // not from the raw index, or a boundary that had to snap back would
      // double-count the messages between the two.
      const viewStart = alignBoundary(conversation, summaryCoversUpTo);
      summaryCoversUpTo = Math.min(viewStart + plan.old.length, conversation.length);
      await saveSession();
      if (transcript !== conversation) return;
      // True token reduction: previous summary + folded turns − new summary.
      const tokensSaved =
        estimateTextTokens(prevSummary || "") +
        plan.old.reduce((acc, m) => acc + estimateMessageTokens(m), 0) -
        estimateTextTokens(summary);
      log.appendLine("Compaction: summary now covers " + summaryTurns + " turns (messages 0.." + summaryCoversUpTo + " of " + conversation.length + " summarized for the model)");
      post({
        type: "compactionNotice",
        text:
          "Compacted " + plan.old.length + " older message" + (plan.old.length > 1 ? "s" : "") +
          " into a summary (~" + formatTokenCount(Math.max(0, tokensSaved)) +
          " tokens saved). The model now sees a summary of the older part — your full transcript remains visible below.",
      });
    } catch (e) {
      if (!isAbortError(e)) {
        log.appendLine("Compaction failed: " + (e instanceof Error ? e.message : String(e)));
        post({
          type: "compactionNotice",
          text: "Compaction failed \u2014 sending without compacting. (" + (e instanceof Error ? e.message : String(e)) + ")",
        });
      }
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Record a tool result in the transcript. Tool rounds are persisted (unlike
   * before) so the next turn's model still has what its tools returned.
   *
   * The transcript stores exactly the string the request carried, never a
   * reduced copy: the next turn must see what this turn's model saw. Its only
   * bound is retention (`trimRounds`), which drops whole rounds by token budget
   * and leaves a marker.
   *
   * Idempotent per call id: if the transcript already carries a placeholder
   * for this call (a save that ran while the batch was still in flight), the
   * real result replaces it instead of being appended as a second answer.
   * @param {ConversationMessage[]} transcript
   * @param {string} toolCallId
   * @param {unknown} content - the request-facing result string
   * @returns {void}
   */
  function recordToolResult(transcript, toolCallId, content) {
    const text = content == null ? "" : String(content);
    const existing = transcript.find((m) => m.role === "tool" && m.tool_call_id === toolCallId);
    if (existing) {
      existing.content = text;
      return;
    }
    transcript.push({ role: "tool", tool_call_id: toolCallId, content: text });
  }

  /**
   * @param {string} messageId
   * @param {Array<import("../providers/openai").ChatMessage>} messages
   * @param {import("../config/Settings").ModelConfig} modelConfig
   * @param {string} apiKey
   * @param {import("../providers/registry").Provider} provider
   * @param {Array<import("../tools/definitions").ToolDefinition>} tools
   * @param {string} reasoningEffort - Effective effort at the start of the turn.
   * @param {number} budget - per-request token budget from the loop guard
   * @param {string} [turnId] - the turn's id (present on every real turn)
   * @param {Map<string, BackgroundJobCard>} [agentJobs] - undelivered jobs in a managed agent run
   * @returns {Promise<void>}
   */
  async function chatLoop(messageId, messages, modelConfig, apiKey, provider, tools, reasoningEffort, budget, turnId, agentJobs) {
    const signal = abortController ? abortController.signal : undefined;
    const transcript = conversation;
    // Cancellation must unwind to an aborted TurnOutcome, never a normal return.
    signal?.throwIfAborted();

    // Delivered mid-turn at a request boundary (never inside an open round):
    // the report enters history and the in-flight request together, and stays
    // in history for every later round and turn.
    if (turnId) messages.push(...recordCompletions(transcript, { agentJobs, announce: messageId }));
    // Loop guard: before EVERY model call (first send and each re-send),
    // estimate the request and prune old tool rounds to fit the budget. If
    // even that cannot fit, stop gracefully — a doomed request is never sent.
    if (typeof budget === "number" && budget > 0) {
      const guard = pruneRounds(messages, budget);
      if (guard.droppedRounds > 0) {
        log.appendLine("Loop guard: pruned " + guard.droppedRounds + " tool round(s) (~" + formatTokenCount(guard.freedTokens) + " tokens) to fit budget " + formatTokenCount(budget));
      }
      if (guard.overBudget) {
        const rounds = messages.filter((m) => m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0).length;
        const toolCounts = countToolCalls(messages);
        const toolList = Object.keys(toolCounts).length
          ? Object.entries(toolCounts).map(([n, c]) => n + " ×" + c).join(", ")
          : "none";
        const text =
          "Context budget reached — I stopped before sending a request that would have exceeded it.\n\n" +
          "Estimated request size: ~" + formatTokenCount(guard.estimate) + " tokens (budget: " + formatTokenCount(budget) + " tokens).\n" +
          "Tool rounds executed: " + rounds + (toolList !== "none" ? " (" + toolList + ")" : "") + ".\n\n" +
          "The results gathered so far are shown above. To continue, raise the compaction trigger threshold in settings, or split the request into smaller steps.";
        conversation.push({ role: "assistant", content: text });
        await saveSession();
        if (transcript !== conversation) return;
        turnStopReason = "budget";
        turnStreamText = turnStreamText ? turnStreamText + "\n\n" + text : text;
        post({ type: "partialResponse", messageId, text });
        post({ type: "responseComplete", messageId });
        post({
          type: "contextStopped",
          text:
            "Context budget reached — stopped after " + rounds + " tool round" + (rounds === 1 ? "" : "s") +
            " rather than sending an oversized request (~" + formatTokenCount(guard.estimate) +
            " tokens vs " + formatTokenCount(budget) + " budget). Raise the compaction trigger threshold to allow larger requests.",
        });
        return;
      }
    }
    let requestTools = tools;
    if (hooks.getAgentCapacity && tools.some((tool) => tool.function.name === "agent")) {
      const currentAgentTool = getEnabledDefinitions({ ...Settings.getToolSettings(), agent: true }, hooks.getAgentCapacity())
        .find((tool) => tool.function.name === "agent");
      if (currentAgentTool) {
        requestTools = tools.map((tool) => tool.function.name === "agent" ? currentAgentTool : tool);
      }
    }
    signal?.throwIfAborted();
    // Estimated token production rate for this request. Live updates are
    // throttled by the meter; the last measurement is kept in the webview
    // after the turn settles (finish, Stop or error).
    const rateMeter = createTokenMeter();
    let streamed = false;
    /**
     * @param {boolean} active - true while the request is still streaming.
     * @returns {void}
     */
    const postRate = (active) => {
      if (transcript !== conversation || disposed) return;
      const sample = active ? rateMeter.liveSample() : rateMeter.final();
      if (!sample) return;
      post({ type: "tokenRate", messageId, active, ...sample });
    };
    let result;
    try {
      result = await provider.chat(
        messages, modelConfig.modelId, modelConfig.endpoint, apiKey,
        (chunk) => {
          if (transcript !== conversation) return;
          streamed = true;
          turnStreamText += chunk;
          post({ type: "partialResponse", messageId, text: chunk });
          rateMeter.add(chunk);
          postRate(true);
        },
        signal,
        requestTools.length > 0 ? requestTools : undefined,
        (thinking) => {
          if (transcript !== conversation) return;
          streamed = true;
          post({ type: "thinkingDelta", messageId, text: thinking });
          rateMeter.add(thinking);
          postRate(true);
        },
        reasoningEffort,
        modelConfig.requestParameters
      );
    } catch (err) {
      // A Stop or a mid-stream failure keeps the rate measured so far.
      postRate(false);
      throw err;
    }
    // A provider that does not stream produces its text only in the result;
    // count it so the request still gets a number (over the whole request).
    if (!streamed) {
      if (result.text) rateMeter.add(result.text);
      if (result.thinking) rateMeter.add(result.thinking);
    }
    rateMeter.addToolCalls(result.toolCalls);
    postRate(false);

    signal?.throwIfAborted();
    if (turnId && result.toolCalls && result.toolCalls.length > 0) {
      // The round is recorded in BOTH arrays: `messages` is this turn's
      // request (re-sent on the next round), `conversation` is the transcript
      // (re-sent on the next turn). Persisting the transcript is what makes
      // tool results survive a new user message. The text the model produced
      // alongside its calls rides on the carrier, so the preamble the user saw
      // streamed is not silently dropped from the history the model replays.
      // The transcript gets its own copy: the guard prunes `messages` in place,
      // and the two arrays must never share a mutable message.
      const carrier = {
        role: "assistant",
        content: result.text && result.text.trim() ? result.text : null,
        tool_calls: result.toolCalls,
      };
      const roundStart = conversation.length;
      messages.push(carrier);
      conversation.push({ role: "assistant", content: carrier.content, tool_calls: result.toolCalls });
      for (const tc of result.toolCalls) {
        signal?.throwIfAborted();
        let toolResult, toolArgs;
        let backgroundJobId;
        try {
          toolArgs = JSON.parse(tc.function.arguments || "{}");
        } catch (e) {
          toolResult = "Error: invalid tool arguments: " + (e instanceof Error ? e.message : String(e));
          toolArgs = {};
        }

        // Check the live setting too: a model can emit an unadvertised tool name
        // or make a call after Run Command is disabled during a streaming turn.
        const commandTool = tc.function.name === "run_command" || isBackgroundJobTool(tc.function.name);
        const commandDisabled = () => commandTool && Settings.getToolSettings().run_command === false;
        const decision = commandDisabled()
          ? { decision: "deny", reason: "Run Command is disabled" }
          : await approvals.request(tc.function.name, toolArgs);
        signal?.throwIfAborted();
        if (commandDisabled()) {
          toolResult = "Error: Run Command is disabled. Do not retry this tool call.";
        } else if (decision.decision !== "allow") {
          toolResult =
            "Error: user denied approval for tool `" + tc.function.name + "`" +
            (decision.reason ? " (" + decision.reason + ")" : "") +
            ". Do not retry this tool call — adapt your answer without it.";
        } else {
          // Render the tool box up-front with args and a "Running …" line,
          // then finalize it in place once the tool returns. The command is
          // already visible in the box's args body, so the running line only
          // shows the tool name.
          const runningText = "Running " + tc.function.name;
          post({
            type: "toolStart",
            messageId,
            toolId: tc.id,
            toolName: tc.function.name,
            args: JSON.stringify(toolArgs, null, 2),
            runningText,
          });
          // Announce the in-flight tool so other chats can warn about a
          // conflict in their own approval cards.
          activity.start(chatId, title, tc.function.name, toolArgs);
          try {
            signal?.throwIfAborted();
            // Route MCP tools to the MCP client
            if (tc.function.name.startsWith("mcp__")) {
              const parts = tc.function.name.split("__");
              const serverId = parts[1];
              const toolName = parts.slice(2).join("__");
              // The signal lets Stop interrupt an in-flight MCP call instead of
              // waiting out the server's own timeout.
              toolResult = await callMcpTool(serverId, toolName, toolArgs, signal);
            } else if (tc.function.name === "agent") {
              // The manager reserves available slots atomically before creating
              // visible child chats, and reports each child's outcome back.
              // Approving the `agent` call is not a blanket grant: every child
              // asks for its own tool calls in its own tab, exactly like a chat
              // the user started (and an explicit `deny` policy still wins).
              if (hooks.runAgent && !agentRun) {
                const parent = ensureSession();
                if (!parent.persisted) {
                  // The child can finish before its parent's first turn does.
                  // Checkpoint only the prefix before this open round: running
                  // live retention here would close unanswered calls early.
                  await writeSessionSnapshot(parent, transcript.slice(0, roundStart));
                  signal?.throwIfAborted();
                }
                if (!parent.persisted || parent.deleted || !findSession(parent.id)) {
                  throw new Error("The parent chat session could not be saved.");
                }
                toolResult = await hooks.runAgent({
                  parentChatId: chatId,
                  parentSessionId: parent.id,
                  tasks: toolArgs.tasks || [],
                  modelConfig,
                  reasoningEffort,
                  signal,
                });
              } else if (agentRun) {
                toolResult = "Error: agents cannot recursively spawn sub-agents.";
              } else {
                toolResult = "Error: sub-agents are not available in this chat.";
              }
            } else {
              toolResult = await executeToolCall(
                tc.function.name,
                toolArgs,
                signal,
                (scanned, total) => {
                  post({
                    type: "toolDelta",
                    messageId,
                    toolId: tc.id,
                    runningText: runningText + " — scanned " + scanned + "/" + total + " files",
                  });
                },
                {
                  backgroundJobs: visibleBackgroundJobs,
                  trackBackground: () => activity.trackBackground?.(chatId, title) || (() => {}),
                  onBackgroundStarted(job) {
                    backgroundJobId = job.id;
                    const args = JSON.stringify(toolArgs, null, 2);
                    const card = { job, args, turnId };
                    liveJobCards.set(job.id, card);
                    agentJobs?.set(job.id, card);
                    pendingJobCards.push(card);
                    jobCardsDirty = true;
                  },
                }
              );
            }
            // MCP and some built-ins cannot interrupt in-flight work. Even if
            // they finish normally, cancellation must stop the rest of the batch.
            signal?.throwIfAborted();
          } catch (e) {
            // Aborts must propagate: the request was cancelled, so stop the
            // loop entirely instead of reporting "Error: Aborted" and recursing
            // with a dead signal (which would zombie on past the cancel).
            if (signal?.aborted || isAbortError(e)) {
              // Finalize the open tool box so it doesn't sit on "Running …"
              // forever after the user cancels mid-tool.
              if (transcript === conversation && !disposed) {
                post({
                  type: "toolCall",
                  messageId,
                  toolId: tc.id,
                  toolName: tc.function.name,
                  args: JSON.stringify(toolArgs, null, 2),
                  result: "Aborted by user",
                  backgroundJobId,
                });
                // The interrupted result belongs to this transcript, not to a
                // new session that may have opened while the tool unwound.
                recordToolResult(transcript, tc.id, ABORTED_TOOL_RESULT);
              }
              throw e;
            }
            toolResult = "Error: " + (e instanceof Error ? e.message : String(e));
          } finally {
            activity.end(chatId);
          }
        }

        // Show tool details in chat
        post({
          type: "toolCall",
          messageId,
          toolId: tc.id,
          toolName: tc.function.name,
          args: JSON.stringify(toolArgs, null, 2),
          result: String(toolResult).slice(0, 2000),
          backgroundJobId,
        });

        // read_file already caps its line count; a character cutoff would
        // silently discard requested lines (or cut a long line in half).
        const content = tc.function.name === "read_file" ? String(toolResult) : truncateToolResult(toolResult);
        messages.push({ role: "tool", tool_call_id: tc.id, content });
        // The transcript stores the SAME string, not a reduced copy: the next
        // turn's model must see exactly what this turn's model saw. Retention
        // (`trimRounds`) is the only bound, and it drops whole rounds.
        recordToolResult(conversation, tc.id, content);
      }
      flushJobCards();
      await chatLoop(messageId, messages, modelConfig, apiKey, provider, tools, reasoningEffort, budget, turnId, agentJobs);
      return;
    }

    const waitingForAgentJobs = !!agentJobs?.size;
    // Automatic notices and interim agent replies are visible in history, but
    // aren't final answers from the agent or new instructions for later turns.
    if ((turnId && !waitingForAgentJobs) || result.text) {
      conversation.push({ role: turnId && !waitingForAgentJobs ? "assistant" : "background_followup", content: result.text });
      await saveSession();
    }
    if (transcript !== conversation) return;
    signal?.throwIfAborted();

    log.appendLine("Response: text=" + (result.text ? result.text.length + " chars" : "empty") + ", thinking=" + (result.thinking ? result.thinking.length + " chars" : "none"));

    // If the model only produced thinking/reasoning but no text,
    // send the thinking content as the visible response
    if (!result.text && result.thinking) {
      log.appendLine("Fallback: sending thinking as response");
      post({ type: "partialResponse", messageId, text: result.thinking });
    }
    // A provider that does not stream gives us the answer only here; keep it so
    // the turn's outcome can report what was actually produced.
    if (result.text) turnStreamText = result.text;
    else if (result.thinking) turnStreamText = result.thinking;

    if (waitingForAgentJobs) {
      if (result.text) messages.push({ role: "assistant", content: result.text });
      post({ type: "responseComplete", messageId, keepBusy: true });
      await waitForAgentJobs(agentJobs, signal);
      signal?.throwIfAborted();
      post({ type: "toolStatus", text: "Thinking" });
      await chatLoop(messageId, messages, modelConfig, apiKey, provider, tools, reasoningEffort, budget, turnId, agentJobs);
      return;
    }

    post({ type: "responseComplete", messageId });
  }

  // ── image attachment ──

  async function handleAttachImage() {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      filters: { Images: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] },
      title: "Attach Images",
    });
    if (!uris || uris.length === 0) return;

    const result = await validateAndEncodeImages(uris);
    if (result.images.length > 0) {
      post({ type: "imagesAttached", images: result.images });
    }
    if (result.errors.length > 0) {
      post({ type: "imagesAttachedError", errors: result.errors });
    }
  }

  /**
   * @param {Array<vscode.Uri>} uris
   */
  async function validateAndEncodeImages(uris) {
    const images = [];
    const errors = [];
    const MAX_SOFT = 5 * 1024 * 1024; // 5MB
    const MAX_HARD = 20 * 1024 * 1024; // 20MB

    for (const uri of uris) {
      try {
        const stat = await fs.promises.stat(uri.fsPath);
        if (stat.size > MAX_HARD) {
          errors.push({ name: path.basename(uri.fsPath), error: "File exceeds 20MB limit (" + (stat.size / 1024 / 1024).toFixed(1) + "MB)" });
          continue;
        }
        const ext = path.extname(uri.fsPath).toLowerCase().replace(".", "");
        /** @type {Record<string, string>} */
        const mimeTypes = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" };
        const mime = mimeTypes[ext] || "image/png";
        const buffer = await fs.promises.readFile(uri.fsPath);
        const dataUrl = "data:" + mime + ";base64," + buffer.toString("base64");
        images.push({
          id: "img-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
          name: path.basename(uri.fsPath),
          dataUrl,
          size: stat.size,
          warning: stat.size > MAX_SOFT,
        });
      } catch (e) {
        errors.push({ name: path.basename(uri.fsPath), error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { images, errors };
  }

  /**
   * Convert the in-memory conversation plus system prompt into
   * OpenAI-style chat messages (including image content parts).
   *
   * Tool rounds are persisted with the transcript, so they ride along here:
   * `tool_calls`/`tool_call_id` are carried through, and the result is
   * normalized so every call has exactly one answer (a turn stopped mid-batch
   * still yields a valid request — both providers reject unpaired halves).
   * @param {string} systemPrompt
   * @returns {Array<import("../providers/openai").ChatMessage>}
   */
  function convertToChatMessages(systemPrompt) {
    const messages = [];
    if (systemPrompt.trim()) {
      messages.push({ role: "system", content: systemPrompt.trim() });
    }
    // The rolling summary of compacted older turns rides along as a second
    // system message. Both providers accept it: Anthropic joins all system
    // messages into its top-level `system` field, OpenAI passes them through.
    // Only the un-summarized tail of the transcript is sent (the summary
    // stands in for everything before `summaryCoversUpTo`).
    if (summary && summaryCoversUpTo > 0) {
      messages.push({
        role: "system",
        content: "Summary of earlier messages (older turns were compacted to save context — the model sees this summary of the older part; the full transcript remains visible in the chat):\n" + summary,
      });
    }
    // Snap the boundary to a round edge: starting the view inside a tool round
    // would send a `tool` result whose call was summarized away.
    const boundary = alignBoundary(conversation, summaryCoversUpTo);
    for (let i = boundary; i < conversation.length; i++) {
      const m = conversation[i];
      // Old sessions may contain raw command output as a completion message.
      // Never replay it; durable job cards supply metadata separately.
      if (m.role === "background_job_cards" || m.role === "background_completion" || m.role === "background_followup") continue;
      if (m.role === "tool") {
        messages.push({ role: "tool", tool_call_id: m.tool_call_id, content: typeof m.content === "string" ? m.content : "" });
        continue;
      }
      if (m.tool_calls && m.tool_calls.length > 0) {
        // An assistant message that called tools: keep the calls, and the text
        // it produced alongside them (the same text the user saw streamed).
        /** @type {import("../providers/openai").ChatMessage} */
        const carrier = {
          role: "assistant",
          content: typeof m.content === "string" && m.content.trim() ? m.content : null,
          tool_calls: m.tool_calls,
        };
        messages.push(carrier);
        continue;
      }
      if (m.images && m.images.length > 0) {
        /** @type {Array<import("../providers/openai").ContentPart>} */
        const content = [
          { type: "text", text: typeof m.content === "string" ? m.content : "" },
          ...m.images.map((img) => /** @type {import("../providers/openai").ContentPart} */ ({ type: "image_url", image_url: { url: img.dataUrl } })),
        ];
        messages.push({ role: m.role, content });
      } else {
        messages.push({ role: m.role, content: m.content });
      }
    }
    return /** @type {Array<import("../providers/openai").ChatMessage>} */ (normalizeRounds(messages));
  }

  function handleCancel() {
    if (abortController) {
      // Deliberately NOT nulled here: the request is still unwinding. Keeping
      // the (now aborted) controller means any loop recursion re-captures an
      // aborted signal and stops, instead of continuing with `undefined` and
      // zombie-ing on after the cancel. handleSendMessage's finally nulls it.
      abortController.abort();
    }
    // Any tool calls waiting on approval belong to the cancelled request
    approvals.rejectAll("Request cancelled");
    for (const agent of ownedAgents) agent.cancel();
    for (const job of backgroundJobs.list()) {
      if (job.status === "running" || job.status === "stopping") quietJobIds.add(job.id);
    }
    backgroundWakes.clear();
    activity.end(chatId);
  }

  // ── clipboard ──

  /**
   * Validate a webview copy request and acknowledge only after VS Code writes
   * the clipboard. Never echo clipboard text or raw platform errors to the UI.
   * @param {{ requestId?: unknown, text?: unknown }} msg
   * @param {Pick<vscode.Webview, "postMessage">} webview The originating webview's reply target.
   * @returns {Promise<void>}
   */
  function handleCopyText(msg, webview) {
    // VS Code returns Thenables; the clipboard helper takes Promises.
    return copyText(
      msg,
      { postMessage: (reply) => Promise.resolve(webview.postMessage(reply)) },
      (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
      log
    );
  }

  // ── message routing ──

  /**
   * Route one message from this chat's webview. Anything the chat itself does
   * not own (`configureModels`, the add-tab button) is forwarded to the
   * manager through `hooks.onMessage`.
   *
   * @param {Record<string, any>} msg
   * @param {Pick<vscode.Webview, "postMessage">} [webview] - only needed by `copyText`.
   * @returns {void}
   */
  function handleMessage(msg, webview) {
    log.appendLine("Chat " + chatId + " received: " + msg.type);
    switch (msg.type) {
      case "setModel":
        setModel(msg.modelId);
        break;
      case "requestModels":
        postModels();
        break;
      case "requestState":
        // Sent once by the webview when its script is ready. The eager replay
        // in `attach` can race the document load (posts before the webview is
        // listening are dropped), so the view asks for everything again here.
        postModels();
        postSessions();
        if (currentSession) {
          post({ type: "sessionSwitched", sessionId: currentSession.id });
        }
        postHistory();
        approvals.replayPending();
        if (hooks.getAgentCapacity) post({ type: "agentCapacityChanged", capacity: hooks.getAgentCapacity() });
        post({ type: "backgroundJobsChanged", jobs: visibleBackgroundJobs.list() });
        replayBusy();
        break;
      case "sendMessage":
        void handleSendMessage(msg.messageId, msg.text, msg.images, msg.editingId, undefined, false, true);
        break;
      case "editMessage":
        handleEditMessage(msg.id);
        break;
      case "stopBackgroundJob":
        if (typeof msg.jobId === "string") backgroundJobs.stop(msg.jobId);
        break;
      case "cancelMessage":
        // An agent tab's Stop must reach the run that started it: only the
        // manager holds that signal, and without telling it the run would end
        // "successfully" with a truncated answer. `agentRun` is false once the
        // run ended (the tab may then be an ordinary chat).
        if (agentRun && hooks.onSelfStop) hooks.onSelfStop();
        handleCancel();
        break;
      case "attachImage":
        void handleAttachImage();
        break;
      case "copyText":
        // Reply to the originating webview, even if the view is recreated
        // while the clipboard operation is in flight.
        if (webview) void handleCopyText(msg, webview);
        break;
      case "newSession":
        newSession();
        break;
      case "switchSession":
        switchSession(msg.sessionId);
        break;
      case "deleteSession":
        void deleteSession(msg.sessionId);
        break;
      case "setReasoningEffort":
        setReasoningEffort(msg.effort, msg.modelId);
        break;
      case "requestSessions":
        postSessions();
        break;
      case "approvalResponse":
        approvals.handleResponse(msg);
        break;
      default:
        hooks.onMessage(msg);
        break;
    }
  }

  // ── lifecycle ──

  /**
   * Abort in-flight work, deny approvals, and normally stop this chat's jobs. Does not persist.
   * @param {{preserveBackground?: boolean}} [options] - An agent's local Stop leaves shell jobs running.
   * @returns {Promise<void>} Resolves after outstanding background process cleanup.
   */
  function abortAll({ preserveBackground = false } = {}) {
    handleCancel();
    const cleanup = preserveBackground ? backgroundCleanup : resetBackgroundJobs();
    if (hooks.abortOwnedAgents) hooks.abortOwnedAgents();
    approvals.dispose();
    return cleanup;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    abortAll();
    activity.end(chatId);
    // Drop ownership so the session can be reopened in another chat after this
    // one goes away (a closed tab must not leave the session locked).
    releaseSession();
    sink = null;
  }

  // ── initial state ──

  const initialSession = findSession(options.sessionId);
  if (initialSession) {
    loadIntoMemory(initialSession);
  } else if (options.restoreCurrent) {
    restoreCurrentSession();
  } else {
    activeModel = resolveModelId(Settings.getModels(), initialModelId, Settings.getDefaultModel());
    if (activeModel && activeModel === initialModelId) reasoningOverride = options.reasoningEffort;
  }

  return {
    id: chatId,
    attach,
    detach,
    dispose,
    abortAll,
    handleMessage,
    openSession,
    forgetSessions,
    saveSession,
    postModels,
    postSessions,
    getTitle: () => title,
    getSessionId: () => currentSession?.id ?? null,
    getModelId: () => activeModel,
    getReasoningEffort: () => resolveEffort(reasoningFor(), reasoningOverride).effort,
    getLastAssistantResponse: () => {
      // Tool rounds are persisted, so an assistant message with only
      // `tool_calls` (no text) can now be the newest one. A parent model must
      // get the last *answer*, never an empty string from a call carrier.
      const lastAssistant = [...conversation]
        .reverse()
        .find((message) => message.role === "assistant" && hasTextContent(message));
      return lastAssistant && typeof lastAssistant.content === "string" ? lastAssistant.content : "";
    },
    isBusy: () => abortController !== null,
    registerOwnedAgent: (agent) => {
      ownedAgents.add(agent);
      return () => ownedAgents.delete(agent);
    },
    onAgentCapacityChanged: () => {
      const capacity = hooks.getAgentCapacity ? hooks.getAgentCapacity() : null;
      if (sink && capacity) post({ type: "agentCapacityChanged", capacity });
    },
    /**
     * Run one task in this tab and report how it ended. The manager owns
     * capacity, the tab and cancellation; this only runs the turn.
     * @param {{ task: string, signal?: AbortSignal }} options
     * @returns {Promise<import("./agent-run").TurnOutcome>}
     */
    runAgentTask: async (options) => {
      // A rejected run must not change the active turn's mode (or clear it in
      // finally), otherwise an agent could regain its own sub-agent tool.
      if (abortController || disposed) {
        return handleSendMessage("agent-progress", String(options.task), [], undefined, options.signal);
      }
      agentRun = true;
      try {
        return await handleSendMessage("agent-progress", String(options.task), [], undefined, options.signal);
      } finally {
        // The run itself is over either way; the tab lives on as a normal chat.
        agentRun = false;
        scheduleBackgroundWake();
      }
    },
  };
}

/**
 * Thin wrapper kept so the controller module has a single MCP entry point.
 * @param {string} serverId
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @returns {Promise<string>}
 */
module.exports = { createChatController };

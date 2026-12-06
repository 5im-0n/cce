const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const Settings = require("./Settings");
const { parseReasoningConfig } = require("./reasoning");
const { parseRequestParameters } = require("../providers/request-parameters");
const processManager = require("../mcp/processManager");
const mcpClient = require("../mcp/client");
const { createMcpDiagnosticsEditor } = require("./mcp-diagnostics-editor");
const log = require("./log").get;

/** @typedef {import('./Settings').McpServer} McpServer */
/**
 * @typedef {Partial<Omit<McpServer, 'id' | 'headers'>> & {
 *   transport?: 'http' | 'stdio', headers?: Record<string, string | null>, clearHeaders?: boolean
 * }} McpServerEdit
 */
/**
 * @typedef {{ phase: 'loading' | 'ready' | 'error' | 'disabled' | 'idle',
 *   tools?: { name: string, description: string }[], message?: string,
 *   http?: { request: string, response: string }, hasDetails?: boolean }} McpDiscovery
 */
/** @typedef {{ diagnostics?: string }} McpAttempt */
/**
 * @typedef {{ panel: vscode.WebviewPanel, disposed: boolean, attempts: Map<string, McpAttempt>,
 *   changes: Map<string, symbol>, editor: ReturnType<typeof createMcpDiagnosticsEditor> }} McpPanelState
 */
/** @typedef {{ dataChanged?: boolean, server?: McpServer, stopped?: boolean }} McpChangeResult */

/** @param {McpServer} server */
function mcpServerForWebview(server) {
  const { id, name, enabled, command, args, url, headers } = server;
  if (command) return { id, name, enabled, transport: "stdio", command, args };

  let urlOrigin;
  try {
    const parsed = url && new URL(url);
    if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) urlOrigin = parsed.origin;
  } catch {
    // Never use the original URL as a display fallback.
  }
  return { id, name, enabled, transport: "http", hasUrl: !!url, urlOrigin, headerNames: Object.keys(headers ?? {}) };
}

/**
 * Apply write-only HTTP edits. Omitted/blank fields preserve the existing URL
 * and header values only when the transport stays HTTP.
 * @param {string} id
 * @param {McpServerEdit} edit
 * @param {McpServer} [previous]
 * @returns {McpServer | undefined}
 */
function editedMcpServer(id, edit, previous) {
  const transport = edit.transport ?? (edit.command ? "stdio" : edit.url?.trim() || !previous?.command ? "http" : "stdio");
  const name = edit.name?.trim() ?? previous?.name;
  if (!name) return;
  /** @type {McpServer} */
  const next = { id, name };
  const enabled = edit.enabled ?? previous?.enabled;
  if (typeof enabled === "boolean") next.enabled = enabled;

  if (transport === "stdio") {
    const existingStdio = previous?.command ? previous : undefined;
    const command = edit.command?.trim() ?? existingStdio?.command;
    if (!command) return;
    next.command = command;
    next.args = edit.args ?? existingStdio?.args ?? [];
  } else if (transport === "http") {
    const existingHttp = previous?.command ? undefined : previous;
    const url = edit.url?.trim() || existingHttp?.url;
    if (!url) return;
    next.url = url;
    /** @type {Map<string, [string, string]>} */
    const headers = new Map(Object.entries(edit.clearHeaders ? {} : existingHttp?.headers ?? {})
      .map(([key, value]) => [key.toLowerCase(), [key, value]]));
    for (const [key, value] of Object.entries(edit.headers ?? {})) {
      if (value === null) headers.delete(key.toLowerCase());
      else if (typeof value === "string" && value.trim()) headers.set(key.toLowerCase(), [key, value]);
    }
    if (headers.size) next.headers = Object.fromEntries(headers.values());
  } else {
    return;
  }
  return next;
}

/**
 * Manages the CCE Settings webview panel — tabbed UI with
 * "Models", "Context", "Tools", and "MCP" tabs.
 * Opens as a modal-like editor tab.
 *
 * Several chats can be open at once, so model/approval changes are broadcast
 * to every listener instead of notifying a single callback.
 */
class ModelConfigPanel {
  /** @type {vscode.WebviewPanel | null} */
  static _panel = null;

  /** @type {Set<() => void>} */
  static _listeners = new Set();

  static _modelChanges = Promise.resolve();

  // Persisting one MCP server writes the whole list. Serialize the writes, not discovery.
  static _mcpChanges = Promise.resolve();

  /**
   * Register a callback invoked after models or global reasoning defaults change.
   * Listeners are kept across panel open/close, so they must be safe to call at any time.
   * Re-registering the same function is a no-op.
   * @param {() => void} listener
   * @returns {() => void} Unregister function.
   */
  static addListener(listener) {
    ModelConfigPanel._listeners.add(listener);
    return () => ModelConfigPanel._listeners.delete(listener);
  }

  /** @param {() => void} listener */
  static removeListener(listener) {
    ModelConfigPanel._listeners.delete(listener);
  }

  /** @type {Set<(sessionId: string) => void>} */
  static _sessionListeners = new Set();

  /**
   * Register a callback invoked after a session is deleted or expired from the
   * settings panel, so open chats can drop it before their next save
   * resurrects it.
   * @param {(sessionId: string) => void} listener
   * @returns {() => void} Unregister function.
   */
  static addSessionListener(listener) {
    ModelConfigPanel._sessionListeners.add(listener);
    return () => ModelConfigPanel._sessionListeners.delete(listener);
  }

  /**
   * @param {string} sessionId
   */
  static _notifySessionDeleted(sessionId) {
    for (const listener of Array.from(ModelConfigPanel._sessionListeners)) {
      try {
        listener(sessionId);
      } catch (e) {
        log().appendLine("Session listener failed: " + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  /** Notify every registered chat that models or reasoning defaults changed. */
  static _notifyChanged() {
    for (const listener of Array.from(ModelConfigPanel._listeners)) {
      try {
        listener();
      } catch (e) {
        log().appendLine("Model change listener failed: " + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  /**
   * Create the panel if not already open, or reveal it.
   * @param {vscode.ExtensionContext} context
   * @param {(() => void)} [onChanged] - optional extra listener for this caller
   */
  static createOrShow(context, onChanged) {
    const column = vscode.ViewColumn.Active;

    if (onChanged) ModelConfigPanel.addListener(onChanged);

    log().appendLine("createOrShow called, existing panel: " + !!ModelConfigPanel._panel);

    if (ModelConfigPanel._panel) {
      log().appendLine("Revealing existing panel");
      ModelConfigPanel._panel.reveal(column);
      return;
    }

    log().appendLine("Creating new panel");

    const panel = vscode.window.createWebviewPanel(
      "cceSettings",
      "CCE Settings",
      column,
      { enableScripts: true, retainContextWhenHidden: true }
    );

    ModelConfigPanel._panel = panel;
    /** @type {McpPanelState} */
    const mcp = {
      panel, disposed: false, attempts: new Map(), changes: new Map(), editor: createMcpDiagnosticsEditor(),
    };

    // Set the CCE icon on the tab
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "resources", "icon.png");

    panel.webview.html = fs.readFileSync(path.join(context.extensionPath, "webview-ui", "settings.html"), "utf-8");

    panel.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case "addModel":
          await ModelConfigPanel._queueModelChange(() => ModelConfigPanel._addModel(msg.config));
          break;
        case "updateModel":
          await ModelConfigPanel._queueModelChange(() => ModelConfigPanel._updateModel(msg.configId, msg.config));
          break;
        case "cloneModel":
          await ModelConfigPanel._queueModelChange(() => ModelConfigPanel._cloneModel(msg.configId));
          break;
        case "deleteModel":
          await ModelConfigPanel._queueModelChange(() => ModelConfigPanel._deleteModel(msg.configId));
          break;
        case "moveModel":
          await ModelConfigPanel._queueModelChange(() => ModelConfigPanel._moveModel(msg.configId, msg.direction));
          break;
        case "saveReasoningDefaults":
          await ModelConfigPanel._queueModelChange(() => ModelConfigPanel._saveReasoningDefaults(msg.reasoning, panel));
          break;
        case "saveSystemPrompt":
          await Settings.setSystemPrompt(msg.prompt);
          break;
        case "setToolEnabled":
          await Settings.setToolEnabled(msg.toolName, msg.enabled);
          break;
        case "setToolApprovalMode":
          await Settings.setToolApprovalMode(msg.toolName, msg.mode);
          break;
        case "setMaxSimultaneousAgents":
          await Settings.setMaxSimultaneousAgents(msg.value);
          break;
        case "setAutoCloseAgents":
          await Settings.setAutoCloseAgents(msg.enabled);
          break;
        case "setContextFlag":
          await Settings.setContextFlag(msg.flag, msg.enabled);
          break;
        case "setUseAgentsMd":
          await Settings.setUseAgentsMd(msg.enabled);
          break;
        case "setAgentsMdPath":
          await Settings.setAgentsMdPath(msg.path);
          break;
        case "addMcpServer":
          await ModelConfigPanel._changeMcp(mcp, ModelConfigPanel._uuid(), id => ModelConfigPanel._addMcp(id, msg.server));
          break;
        case "updateMcpServer":
          await ModelConfigPanel._changeMcp(mcp, msg.serverId, id => ModelConfigPanel._updateMcp(id, msg.server));
          break;
        case "deleteMcpServer":
          await ModelConfigPanel._changeMcp(mcp, msg.serverId, ModelConfigPanel._deleteMcp);
          break;
        case "setMcpEnabled":
          await ModelConfigPanel._changeMcp(mcp, msg.serverId, id => ModelConfigPanel._setMcpEnabled(id, msg.enabled));
          break;
        case "setMcpApprovalMode":
          await Settings.setMcpApprovalMode(msg.serverId, msg.mode);
          break;
        case "startMcpServer":
          await ModelConfigPanel._changeMcp(mcp, msg.serverId, ModelConfigPanel._startMcpServer);
          break;
        case "stopMcpServer":
          await ModelConfigPanel._changeMcp(mcp, msg.serverId, ModelConfigPanel._stopMcpServer);
          break;
        case "refreshMcpTools":
          await ModelConfigPanel._refreshMcpTools(mcp, msg.serverId);
          break;
        case "openMcpDiagnostics":
          await ModelConfigPanel._openMcpDiagnostics(mcp, msg.serverId);
          break;
        case "deleteSession":
          await ModelConfigPanel._deleteSession(msg.sessionId, msg.scope);
          break;
        case "setSessionsMaxAge":
          await Settings.setSessionsMaxAge(msg.maxAgeDays);
          break;
        case "setCompaction":
          await Settings.setCompaction(msg.config);
          break;
        case "deleteExpiredSessions":
          await ModelConfigPanel._deleteExpiredSessions();
          break;
        case "requestData":
          ModelConfigPanel._postData();
          break;
        case "requestMcpStatus":
          ModelConfigPanel._postMcpStatus();
          break;
      }
    });

    panel.onDidDispose(() => {
      mcp.disposed = true;
      mcp.attempts.clear();
      mcp.changes.clear();
      mcp.editor.dispose();
      if (ModelConfigPanel._panel === panel) ModelConfigPanel._panel = null;
    });
  }

  // ── private ──────────────────────────────────────────────

  /**
   * Serialize changes to models and reasoning defaults so asynchronous writes
   * can't overwrite another change or broadcast updates out of order.
   * @param {() => Promise<void>} change
   */
  static _queueModelChange(change) {
    const pending = ModelConfigPanel._modelChanges.then(change);
    ModelConfigPanel._modelChanges = pending.catch(() => {});
    return pending;
  }

  /**
   * Save the global defaults and acknowledge the result without refreshing the model form.
   * @param {unknown} config
   * @param {vscode.WebviewPanel} panel - The panel that requested the save.
   */
  static async _saveReasoningDefaults(config, panel) {
    let error;
    try {
      await Settings.setReasoningDefaults(config);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    if (ModelConfigPanel._panel === panel) {
      panel.webview.postMessage({
        type: "reasoningDefaultsSaved",
        reasoningDefaults: Settings.getReasoningDefaults(),
        ...(error === undefined ? {} : { error }),
      });
    }
    if (error === undefined) ModelConfigPanel._notifyChanged();
  }

  /**
   * Send settings using the existing protocol, optionally acknowledging a model save.
   * @param {{ saved?: boolean, error?: string }} [modelSave]
   * @param {vscode.WebviewPanel | null} [panel]
   */
  static _postData(modelSave, panel = ModelConfigPanel._panel) {
    if (!panel || ModelConfigPanel._panel !== panel) return;
    panel.webview.postMessage({
      type: "dataLoaded",
      modelSave,
      models: Settings.getModels(),
      reasoningDefaults: Settings.getReasoningDefaults(),
      systemPrompt: Settings.getSystemPrompt(),
      toolSettings: Settings.getToolSettings(),
      toolApprovalModes: Settings.getToolApprovalModes(),
      maxSimultaneousAgents: Settings.getMaxSimultaneousAgents(),
      autoCloseAgents: Settings.getAutoCloseAgents(),
      mcpApprovalModes: Settings.getMcpApprovalModes(),
      contextFlags: Settings.getContextFlags(),
      useAgentsMd: Settings.getUseAgentsMd(),
      agentsMdPath: Settings.getAgentsMdPath(),
      mcpServers: Settings.getMcpServers().map(mcpServerForWebview),
      sessions: Settings.getAllSessions(),
      sessionsMaxAge: Settings.getSessionsMaxAge(),
      compaction: Settings.getCompaction(),
    });
    // Also send process status
    ModelConfigPanel._postMcpStatus();
  }

  static _postMcpStatus() {
    if (!ModelConfigPanel._panel) return;
    const running = processManager.getRunningIds();
    /** @type {Record<string, { running: boolean }>} */
    const statuses = {};
    for (const id of running) {
      statuses[id] = { running: true };
    }
    const servers = Settings.getMcpServers();
    for (const s of servers) {
      if (!statuses[s.id]) {
        statuses[s.id] = { running: processManager.isRunning(s.id) };
      }
    }
    ModelConfigPanel._panel.webview.postMessage({
      type: "mcpStatus",
      statuses,
    });
  }

  /**
   * @param {Omit<import('./Settings').ModelConfig, 'id' | 'reasoning'> & { apiKey?: string, reasoning?: import('./reasoning').ReasoningConfig | null }} config
   */
  static async _addModel(config) {
    try {
      const requestParameters = parseRequestParameters(config.requestParameters);
      const models = Settings.getModels();
      const { apiKey, reasoning, ...model } = config; // API keys stay in secret storage.
      /** @type {import('./Settings').ModelConfig} */
      const newModel = { ...model, id: ModelConfigPanel._uuid(), requestParameters };
      if (reasoning !== undefined && reasoning !== null) newModel.reasoning = parseReasoningConfig(reasoning);
      if (apiKey) await Settings.setApiKey(newModel.id, apiKey);
      models.push(newModel);
      await Settings.setModels(models);
      if (models.length === 1) await Settings.setDefaultModel(newModel.id);
      ModelConfigPanel._postData({ saved: true });
      ModelConfigPanel._notifyChanged();
    } catch (err) {
      ModelConfigPanel._postData({ error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * @param {string} configId
   * @param {Partial<Omit<import('./Settings').ModelConfig, 'reasoning'>> & { apiKey?: string, reasoning?: import('./reasoning').ReasoningConfig | null }} config
   */
  static async _updateModel(configId, config) {
    try {
      // Validate before changing the stored model or its API key.
      const requestParameters = config.requestParameters === undefined
        ? undefined : parseRequestParameters(config.requestParameters);
      const models = Settings.getModels();
      const idx = models.findIndex((m) => m.id === configId);
      if (idx === -1) throw new Error("Model no longer exists. Reload settings and try again.");
      const next = { ...models[idx] };
      if (config.name !== undefined) next.name = config.name;
      if (config.provider !== undefined) next.provider = config.provider;
      if (config.modelId !== undefined) next.modelId = config.modelId;
      if (config.endpoint !== undefined) next.endpoint = config.endpoint;
      if (requestParameters !== undefined) next.requestParameters = requestParameters;
      if (config.reasoning === null) delete next.reasoning;
      else if (config.reasoning !== undefined) next.reasoning = parseReasoningConfig(config.reasoning);
      if (config.apiKey) await Settings.setApiKey(configId, config.apiKey);
      models[idx] = next;
      await Settings.setModels(models);
      ModelConfigPanel._postData({ saved: true });
      ModelConfigPanel._notifyChanged();
    } catch (err) {
      ModelConfigPanel._postData({ error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** @param {string} configId */
  static async _cloneModel(configId) {
    const models = Settings.getModels();
    const index = models.findIndex((model) => model.id === configId);
    if (index === -1) {
      vscode.window.showErrorMessage("CCE: Cannot clone a model that no longer exists.");
      return;
    }

    const source = models[index];
    const id = ModelConfigPanel._uuid();
    const names = new Set(models.map((model) => model.name));
    let name = `${source.name} (copy)`;
    for (let n = 2; names.has(name); n++) {
      name = `${source.name} (copy ${n})`;
    }

    let copiedKey = false;
    try {
      /** @type {import('./Settings').ModelConfig} */
      const clone = { id, name, provider: source.provider, modelId: source.modelId, endpoint: source.endpoint };
      if (source.requestParameters !== undefined) {
        clone.requestParameters = parseRequestParameters(source.requestParameters);
      }
      if (source.reasoning !== undefined) {
        clone.reasoning = parseReasoningConfig(source.reasoning);
      }
      const apiKey = await Settings.getApiKey(configId);
      if (apiKey) {
        await Settings.setApiKey(id, apiKey);
        copiedKey = true;
      }
      const next = [...models];
      next.splice(index + 1, 0, clone);
      await Settings.setModels(next);
    } catch {
      if (copiedKey) {
        try {
          await Settings.setApiKey(id, "");
        } catch {
          log().appendLine("Could not remove the API key for an unsaved model clone.");
        }
      }
      vscode.window.showErrorMessage("CCE: Could not clone the model.");
      return;
    }

    // Refresh only the model list so cloning never resets an open editor.
    ModelConfigPanel._panel?.webview.postMessage({ type: "modelsChanged", models: Settings.getModels() });
    ModelConfigPanel._notifyChanged();
  }

  /** @param {string} configId */
  static async _deleteModel(configId) {
    let models = Settings.getModels();
    models = models.filter((m) => m.id !== configId);
    await Settings.setModels(models);
    await Settings.setApiKey(configId, "");
    if (Settings.getDefaultModel() === configId) {
      await Settings.setDefaultModel(models.length > 0 ? models[0].id : "");
    }
    ModelConfigPanel._postData();
    ModelConfigPanel._notifyChanged();
  }

  /**
   * Reorder a model in the list. Order is the source of truth for the
   * settings list and the chat dropdown, so both follow automatically.
   * @param {string} configId
   * @param {"up" | "down"} direction
   */
  static async _moveModel(configId, direction) {
    const models = Settings.getModels();
    const idx = models.findIndex((m) => m.id === configId);
    if (idx === -1) return;
    const target = direction === "up" ? idx - 1 : idx + 1;
    if (target < 0 || target >= models.length) return;
    const [moved] = models.splice(idx, 1);
    models.splice(target, 0, moved);
    await Settings.setModels(models);
    ModelConfigPanel._postData();
    ModelConfigPanel._notifyChanged();
  }

  /** @param {McpPanelState} mcp @param {string} serverId @param {McpDiscovery} discovery */
  static _postMcpDiscovery(mcp, serverId, discovery) {
    if (!mcp.disposed) mcp.panel.webview.postMessage({ type: "mcpDiscovery", serverId, discovery });
  }

  /** @param {McpPanelState} mcp @param {string} [serverId] */
  static async _refreshMcpTools(mcp, serverId) {
    if (mcp.disposed || (serverId !== undefined && typeof serverId !== "string")) return;
    const servers = Settings.getMcpServers().filter(server => serverId === undefined || server.id === serverId);
    await Promise.all(servers.map(server => ModelConfigPanel._discoverMcp(mcp, server)));
  }

  /** @param {McpServer} server */
  static _stdioDiagnostics(server) {
    if (!server.command) return;
    const text = processManager.getDiagnostics?.(server.id);
    return typeof text === "string" && text.trim() ? text : undefined;
  }

  /** @param {McpPanelState} mcp @param {McpServer} server */
  static async _discoverMcp(mcp, server) {
    const { id } = server;
    if (mcp.disposed || mcp.changes.has(id)) return;
    /** @type {McpAttempt} */
    const attempt = {};
    mcp.attempts.set(id, attempt);
    const post = (/** @type {McpDiscovery} */ discovery) => ModelConfigPanel._postMcpDiscovery(mcp, id, discovery);
    const isCurrent = () => !mcp.disposed && mcp.attempts.get(id) === attempt;
    if (server.enabled === false) {
      post({ phase: "disabled" });
      return;
    }
    // A refresh does not start a stopped process. Start/enable does so explicitly.
    if (server.command && !processManager.isRunning(id)) {
      post({ phase: "idle", message: "Local process is not running.", hasDetails: !!ModelConfigPanel._stdioDiagnostics(server) });
      return;
    }
    post({ phase: "loading" });
    /** @type {McpDiscovery} */
    let discovery;
    try {
      const tools = await mcpClient.discoverMcpTools(server, { captureDiagnostics: true });
      if (!isCurrent()) return;
      discovery = {
        phase: "ready",
        tools: tools.map(tool => ({ name: tool.name, description: tool.description ?? "" })),
      };
    } catch (error) {
      if (!isCurrent()) return;
      // Only the client's explicitly safe fields may leave the extension host.
      const err = /** @type {{ userMessage?: string, httpPreview?: { request: string, response: string }, diagnostics?: string } | undefined} */ (error);
      const { userMessage, httpPreview, diagnostics } = err ?? {};
      if (typeof diagnostics === "string" && diagnostics.trim()) attempt.diagnostics = diagnostics;
      discovery = { phase: "error", message: typeof userMessage === "string" && userMessage ? userMessage : "Could not discover MCP tools." };
      if (typeof httpPreview?.request === "string" && typeof httpPreview.response === "string") {
        discovery.http = { request: httpPreview.request, response: httpPreview.response };
      }
    }
    discovery.hasDetails = !!(attempt.diagnostics || ModelConfigPanel._stdioDiagnostics(server));
    post(discovery);
  }

  /** @param {McpPanelState} mcp @param {string} serverId */
  static async _openMcpDiagnostics(mcp, serverId) {
    const attempt = mcp.attempts.get(serverId);
    const server = Settings.getMcpServers().find(s => s.id === serverId);
    if (!attempt || !server || server.enabled === false) return;
    try {
      await mcp.editor.open(() => {
        if (mcp.disposed || mcp.attempts.get(serverId) !== attempt) return;
        const stdio = ModelConfigPanel._stdioDiagnostics(server);
        return [attempt.diagnostics, stdio && `Stdio logs\n\n${stdio}`].filter(Boolean).join("\n\n") || undefined;
      });
    } catch {
      if (!mcp.disposed) vscode.window.showErrorMessage("CCE: Could not open MCP diagnostics.");
    }
  }

  /**
   * Invalidate this server as soon as a change is received, even if a settings
   * write is pending. Never include discovery in the serialized mutation queue.
   * @param {McpPanelState} mcp
   * @param {string} serverId
   * @param {(id: string) => Promise<McpChangeResult | undefined>} change
   */
  static async _changeMcp(mcp, serverId, change) {
    if (mcp.disposed || typeof serverId !== "string") return;
    const token = Symbol();
    mcp.changes.set(serverId, token);
    mcp.attempts.delete(serverId);
    const pending = ModelConfigPanel._mcpChanges.then(() => change(serverId));
    ModelConfigPanel._mcpChanges = pending.then(() => {}, () => {});
    /** @type {McpChangeResult | undefined} */
    let result;
    try {
      result = await pending;
    } catch {
      if (mcp.disposed) return;
      vscode.window.showErrorMessage("CCE: Could not change the MCP server.");
      ModelConfigPanel._postData(undefined, mcp.panel);
    }
    if (mcp.disposed) return;
    if (result?.dataChanged) ModelConfigPanel._postData(undefined, mcp.panel);
    else if (result) ModelConfigPanel._postMcpStatus();
    if (mcp.changes.get(serverId) !== token) return;
    mcp.changes.delete(serverId);
    const server = result?.server;
    if (server && !result?.stopped) {
      await ModelConfigPanel._discoverMcp(mcp, server);
    } else if (server || !result) {
      if (server) mcp.attempts.set(serverId, {});
      ModelConfigPanel._postMcpDiscovery(mcp, serverId, {
        phase: server?.enabled === false ? "disabled" : "idle",
        ...(result?.stopped ? { message: "Local process is not running." } : {}),
        hasDetails: !!(server && server.enabled !== false && ModelConfigPanel._stdioDiagnostics(server)),
      });
    }
  }

  /** @param {string} serverId */
  static async _deleteMcp(serverId) {
    const servers = Settings.getMcpServers();
    if (!servers.some(s => s.id === serverId)) return;
    await Settings.setMcpServers(servers.filter(s => s.id !== serverId));
    processManager.stop(serverId);
    processManager.clearDiagnostics?.(serverId);
    await Settings.clearMcpApprovalMode(serverId);
    return { dataChanged: true };
  }

  /** @param {string} serverId @param {McpServerEdit} edit */
  static async _addMcp(serverId, edit) {
    const server = editedMcpServer(serverId, edit);
    if (!server) throw new Error("Invalid MCP server configuration");
    await Settings.setMcpServers([...Settings.getMcpServers(), server]);
    if (server.command && server.enabled !== false) processManager.start(server);
    return { dataChanged: true, server };
  }

  /** @param {string} serverId @param {McpServerEdit} edit */
  static async _updateMcp(serverId, edit) {
    const servers = Settings.getMcpServers();
    const previous = servers.find(s => s.id === serverId);
    if (!previous) return;
    const server = editedMcpServer(serverId, edit, previous);
    if (!server) throw new Error("Invalid MCP server configuration");
    await Settings.setMcpServers(servers.map(s => s.id === serverId ? server : s));
    if (previous.command) processManager.stop(serverId);
    if (server.command && server.enabled !== false) processManager.start(server);
    return { dataChanged: true, server };
  }

  /** @param {string} serverId @param {boolean} enabled */
  static async _setMcpEnabled(serverId, enabled) {
    const servers = Settings.getMcpServers();
    const previous = servers.find(s => s.id === serverId);
    if (!previous || typeof enabled !== "boolean") return;
    const server = { ...previous, enabled };
    await Settings.setMcpServers(servers.map(s => s.id === serverId ? server : s));
    if (server.command) {
      if (enabled) processManager.start(server);
      else processManager.stop(serverId);
    }
    return { dataChanged: true, server };
  }

  /** @param {string} serverId */
  static async _startMcpServer(serverId) {
    const server = Settings.getMcpServers().find(s => s.id === serverId);
    if (!server) return;
    if (!server.command || server.enabled === false) throw new Error("MCP server is not an enabled stdio server");
    processManager.start(server);
    return { server };
  }

  /** @param {string} serverId */
  static async _stopMcpServer(serverId) {
    const server = Settings.getMcpServers().find(s => s.id === serverId);
    if (!server) return;
    processManager.stop(serverId);
    return { server, stopped: true };
  }

  /** @param {string} sessionId @param {"global"|"workspace"} scope */
  static async _deleteSession(sessionId, scope) {
    await Settings.deleteSession(sessionId, scope);
    ModelConfigPanel._notifySessionDeleted(sessionId);
    ModelConfigPanel._postData();
  }

  static async _deleteExpiredSessions() {
    // Collect the ids that disappear so open chats can drop them; a chat that
    // keeps a deleted session in memory would write it back on its next save.
    const before = new Set(Settings.getAllSessions().map((s) => s.id));
    await Settings.deleteExpiredSessions();
    const after = new Set(Settings.getAllSessions().map((s) => s.id));
    for (const id of before) {
      if (!after.has(id)) ModelConfigPanel._notifySessionDeleted(id);
    }
    ModelConfigPanel._postData();
  }

  static _uuid() {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }
}

module.exports = ModelConfigPanel;

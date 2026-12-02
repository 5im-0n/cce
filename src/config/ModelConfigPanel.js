const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const Settings = require("./Settings");
const { parseReasoningConfig } = require("./reasoning");
const { parseRequestParameters } = require("../providers/request-parameters");
const processManager = require("../mcp/processManager");
const log = require("./log").get;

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
          await ModelConfigPanel._addMcp(msg.server);
          break;
        case "updateMcpServer":
          await ModelConfigPanel._updateMcp(msg.serverId, msg.server);
          break;
        case "deleteMcpServer":
          await ModelConfigPanel._deleteMcp(msg.serverId);
          break;
        case "setMcpEnabled":
          await ModelConfigPanel._setMcpEnabled(msg.serverId, msg.enabled);
          break;
        case "setMcpApprovalMode":
          await Settings.setMcpApprovalMode(msg.serverId, msg.mode);
          break;
        case "startMcpServer":
          await ModelConfigPanel._startMcpServer(msg.serverId);
          break;
        case "stopMcpServer":
          await ModelConfigPanel._stopMcpServer(msg.serverId);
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
      ModelConfigPanel._panel = null;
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
   */
  static _postData(modelSave) {
    if (!ModelConfigPanel._panel) return;
    ModelConfigPanel._panel.webview.postMessage({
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
      mcpServers: Settings.getMcpServers(),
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

  /**
   * @param {string} serverId
   */
  static async _deleteMcp(serverId) {
    // Stop the process if running
    processManager.stop(serverId);
    let servers = Settings.getMcpServers();
    servers = servers.filter((s) => s.id !== serverId);
    await Settings.setMcpServers(servers);
    // Drop any approval mode stored for the removed server
    await Settings.clearMcpApprovalMode(serverId);
    ModelConfigPanel._postData();
  }

  /**
   * @param {import('./Settings').McpServer} server
   */
  static async _addMcp(server) {
    const servers = Settings.getMcpServers();
    const newServer = { ...server, id: ModelConfigPanel._uuid() };
    servers.push(newServer);
    await Settings.setMcpServers(servers);
    // Auto-start if it's a stdio server and enabled
    if (server.command && server.enabled !== false) {
      processManager.start(newServer);
    }
    ModelConfigPanel._postData();
  }

  /**
   * @param {string} serverId
   * @param {import('./Settings').McpServer} server
   */
  static async _updateMcp(serverId, server) {
    // Stop existing process if running
    processManager.stop(serverId);
    const servers = Settings.getMcpServers();
    const idx = servers.findIndex((s) => s.id === serverId);
    if (idx === -1) return;
    servers[idx] = { ...servers[idx], ...server };
    await Settings.setMcpServers(servers);
    // Auto-restart if it's a stdio server and enabled
    if (server.command && servers[idx].enabled !== false) {
      processManager.start(servers[idx]);
    }
    ModelConfigPanel._postData();
  }

  /**
   * @param {string} serverId
   * @param {boolean} enabled
   */
  static async _setMcpEnabled(serverId, enabled) {
    const servers = Settings.getMcpServers();
    const idx = servers.findIndex((s) => s.id === serverId);
    if (idx === -1) return;
    servers[idx].enabled = enabled;
    await Settings.setMcpServers(servers);

    if (servers[idx].command) {
      if (enabled) {
        processManager.start(servers[idx]);
      } else {
        processManager.stop(serverId);
      }
    }
    ModelConfigPanel._postData();
  }

  /**
   * @param {string} serverId
   */
  static async _startMcpServer(serverId) {
    const servers = Settings.getMcpServers();
    const server = servers.find((s) => s.id === serverId);
    if (!server) return;
    if (!server.command) {
      vscode.window.showErrorMessage("CCE: Cannot start — this server has no command configured.");
      return;
    }
    processManager.start(server);
    ModelConfigPanel._postMcpStatus();
  }

  /**
   * @param {string} serverId
   */
  static async _stopMcpServer(serverId) {
    processManager.stop(serverId);
    ModelConfigPanel._postMcpStatus();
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

const { spawn } = require("child_process");
const { stripVTControlCharacters } = require("node:util");
const { abortReason } = require("../chat/abort");
const log = require("../config/log").get();

/** @typedef {{ resolve: (value: any) => void, reject: (error: Error) => void, timer: NodeJS.Timeout, cleanup: () => void }} PendingRequest */
/** @typedef {{ process: import("child_process").ChildProcess, generation: symbol, pending: Map<string, PendingRequest>, buffer: string, stdinFailed: boolean, killTimer?: NodeJS.Timeout }} ProcessEntry */
/** @typedef {{ generation: symbol, status: string, stderr: string, truncated: boolean, error?: string }} Diagnostics */

/** @type {Map<string, ProcessEntry>} */
const processes = new Map();
/** @type {Map<string, Diagnostics>} */
const diagnostics = new Map();

const REQUEST_TIMEOUT = 30_000;
const STDERR_LIMIT = 16_384;
const ERROR_LIMIT = 1_024;

/** @param {string} serverId @param {symbol} generation */
function currentDiagnostics(serverId, generation) {
  const record = diagnostics.get(serverId);
  return record?.generation === generation ? record : undefined;
}

/** @param {string} serverId @param {symbol} generation @param {string} status */
function setStatus(serverId, generation, status) {
  const record = currentDiagnostics(serverId, generation);
  if (record) record.status = status;
}

/** @param {string} serverId @param {symbol} generation @param {string} message @param {unknown} error */
function recordError(serverId, generation, message, error) {
  // Node errors may contain the command line. Keep their details host-side only.
  log.appendLine(`MCP: ${message} for "${serverId}"`);
  const record = currentDiagnostics(serverId, generation);
  if (record) {
    const detail = error instanceof Error ? error.message : String(error);
    record.error = `${message}: ${Buffer.from(detail.slice(0, ERROR_LIMIT)).toString()}`;
  }
}

/** @param {ProcessEntry} entry @param {Error} error */
function rejectPending(entry, error) {
  for (const pending of entry.pending.values()) {
    clearTimeout(pending.timer);
    pending.cleanup();
    pending.reject(error);
  }
  entry.pending.clear();
}

/** @param {string} serverId @param {ProcessEntry} entry @param {unknown} error */
function failStdin(serverId, entry, error) {
  // A failed pipe write can invoke both its callback and the stream's error handler.
  if (processes.get(serverId) !== entry || entry.stdinFailed) return;
  entry.stdinFailed = true;
  recordError(serverId, entry.generation, "stdin write failed", error);
  rejectPending(entry, new Error(`MCP server "${serverId}" stdin write failed`));
}

/**
 * Quote one argument so the shell hands it to the server unchanged.
 * Windows follows the CommandLineToArgvW rules (cmd.exe does no escaping of
 * its own); POSIX uses plain single quotes.
 * @param {string} arg
 * @param {boolean} windows
 * @returns {string}
 */
function quoteArgument(arg, windows) {
  if (!windows) return `'${arg.replace(/'/g, `'\\''`)}'`;
  if (arg === "") return '""';
  if (!/[\s"&|<>^()%!,;=]/.test(arg)) return arg;
  // A backslash before a quote would escape it, and backslashes before the
  // closing quote would escape the quote we add, so both are doubled.
  const body = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${body}"`;
}

/**
 * Build one shell command line from a command and its arguments.
 * `spawn` with `shell: true` concatenates an args array without escaping and
 * trips Node's DEP0190 warning, so the line is composed here and passed as a
 * single string.
 * @param {string} command
 * @param {string[]} args
 * @returns {string}
 */
function formatCommandLine(command, args) {
  const windows = process.platform === "win32";
  const parts = [command, ...args].map((part) => quoteArgument(String(part), windows));
  return parts.join(" ");
}

/**
 * Start a stdio MCP server process. A new attempt replaces the previous diagnostics.
 * @param {{ id: string, command?: string, args?: string[] }} server
 * @returns {number|undefined} - pid, or undefined if already running or unable to start.
 */
function start(server) {
  const serverId = server.id;
  if (processes.has(serverId)) {
    log.appendLine(`MCP process already running for "${serverId}"`);
    return undefined;
  }

  const generation = Symbol();
  diagnostics.set(serverId, { generation, status: "Starting", stderr: "", truncated: false });
  if (!server.command) {
    const status = "Start failed: no command configured";
    setStatus(serverId, generation, status);
    log.appendLine(`MCP: ${status} for "${serverId}"`);
    return undefined;
  }

  log.appendLine(`MCP: starting process for "${serverId}"`);
  /** @type {import("child_process").ChildProcess} */
  let proc;
  try {
    proc = spawn(formatCommandLine(server.command, server.args || []), {
      stdio: ["pipe", "pipe", "pipe"],
      shell: true,
      env: { ...process.env },
    });
  } catch (error) {
    setStatus(serverId, generation, "Start failed");
    recordError(serverId, generation, "spawn failed", error);
    return undefined;
  }

  /** @type {ProcessEntry} */
  const entry = {
    process: proc,
    generation,
    pending: new Map(),
    buffer: "",
    stdinFailed: false,
  };
  processes.set(serverId, entry);

  proc.stdout?.on("data", (data) => {
    if (processes.get(serverId) !== entry) return;
    entry.buffer += data.toString();
    let newlineIdx;
    while ((newlineIdx = entry.buffer.indexOf("\n")) !== -1) {
      const line = entry.buffer.slice(0, newlineIdx).trim();
      entry.buffer = entry.buffer.slice(newlineIdx + 1);
      if (!line) continue;
      let response;
      try {
        response = JSON.parse(line);
      } catch {
        log.appendLine(`MCP: failed to parse response for "${serverId}"`);
        continue;
      }
      const pending = entry.pending.get(response?.id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      pending.cleanup();
      entry.pending.delete(response.id);
      if (response.error) {
        // Callers can log request failures; don't propagate arbitrary server output.
        const code = response.error.code;
        const suffix = Number.isInteger(code) ? ` (code ${code})` : "";
        recordError(serverId, generation, "JSON-RPC error" + suffix, JSON.stringify(response.error));
        pending.reject(new Error(`MCP server "${serverId}" returned a JSON-RPC error${suffix}`));
      } else {
        pending.resolve(response.result || {});
      }
    }
  });

  proc.stderr?.setEncoding("utf8").on("data", (data) => {
    // Stderr can arrive after exit (or stop), but only belongs to this attempt.
    const record = currentDiagnostics(serverId, generation);
    if (!record) return;
    const text = record.stderr + data;
    if (text.length > STDERR_LIMIT) {
      // Copy the tail rather than retaining a slice backed by a large chunk.
      record.stderr = Buffer.from(text.slice(-STDERR_LIMIT)).toString();
      record.truncated = true;
    } else {
      record.stderr = text;
    }
  });

  proc.stdin?.on("error", (error) => failStdin(serverId, entry, error));

  proc.on("error", (error) => {
    if (proc.pid === undefined) {
      setStatus(serverId, generation, "Start failed");
      recordError(serverId, generation, "spawn failed", error);
      if (processes.get(serverId) === entry) processes.delete(serverId);
      clearTimeout(entry.killTimer);
      rejectPending(entry, new Error(`MCP server "${serverId}" failed to start`));
    } else {
      recordError(serverId, generation, "process error", error);
    }
  });

  proc.once("exit", (code, signal) => {
    const status = `Exited (code=${code}, signal=${signal})`;
    setStatus(serverId, generation, status);
    log.appendLine(`MCP: process "${serverId}" ${status.toLowerCase()}`);
    if (processes.get(serverId) === entry) processes.delete(serverId);
    clearTimeout(entry.killTimer);
    entry.buffer = "";
    rejectPending(entry, new Error(`Process exited with code ${code}`));
  });

  if (proc.pid !== undefined) {
    setStatus(serverId, generation, `Started (pid ${proc.pid})`);
    log.appendLine(`MCP: process started for "${serverId}" (pid ${proc.pid})`);
  }
  return proc.pid;
}

/** @param {string} serverId @param {ProcessEntry} entry @param {NodeJS.Signals} signal */
function signalProcess(serverId, entry, signal) {
  setStatus(serverId, entry.generation, `Stopping (${signal} requested)`);
  log.appendLine(`MCP: sending ${signal} to process "${serverId}"`);
  try {
    entry.process.kill(signal);
  } catch (error) {
    recordError(serverId, entry.generation, `failed to send ${signal}`, error);
  }
}

/**
 * Stop a stdio MCP server process without clearing its diagnostics.
 * @param {string} serverId
 */
function stop(serverId) {
  const entry = processes.get(serverId);
  if (!entry) return;

  // A restart can register a replacement before this child emits exit.
  processes.delete(serverId);
  entry.buffer = "";
  rejectPending(entry, new Error(`MCP server "${serverId}" was stopped`));
  entry.killTimer = setTimeout(() => {
    if (entry.process.exitCode === null && entry.process.signalCode === null) {
      signalProcess(serverId, entry, "SIGKILL");
    }
  }, 3000);
  entry.killTimer.unref?.();
  signalProcess(serverId, entry, "SIGTERM");
}

/** Stop all running stdio MCP processes. */
function stopAll() {
  for (const serverId of processes.keys()) {
    stop(serverId);
  }
}

/**
 * Send a JSON-RPC request to a running stdio MCP process.
 *
 * An aborted `signal` rejects this request at once and forgets it, so a late
 * reply is ignored. The shared server process is left alive for other chats.
 * @param {string} serverId
 * @param {string} method
 * @param {object} params
 * @param {AbortSignal} [signal] - caller cancellation (Stop)
 * @returns {Promise<any>} - JSON-RPC result payload (shape depends on the method)
 */
function sendRequest(serverId, method, params, signal) {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  const entry = processes.get(serverId);
  if (!entry) {
    return Promise.reject(new Error(`MCP server "${serverId}" is not running`));
  }
  if (entry.stdinFailed) {
    return Promise.reject(new Error(`MCP server "${serverId}" stdin write failed`));
  }

  return new Promise((resolve, reject) => {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const request = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    const onAbort = () => {
      if (entry.pending.get(id) !== pending) return;
      entry.pending.delete(id);
      clearTimeout(pending.timer);
      pending.cleanup();
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      if (entry.pending.get(id) !== pending) return;
      entry.pending.delete(id);
      pending.cleanup();
      reject(new Error(`MCP request timeout for "${method}" on "${serverId}"`));
    }, REQUEST_TIMEOUT);
    const pending = { resolve, reject, timer, cleanup: () => signal?.removeEventListener("abort", onAbort) };
    entry.pending.set(id, pending);
    signal?.addEventListener("abort", onAbort, { once: true });

    const stdin = entry.process.stdin;
    if (!stdin?.writable) {
      failStdin(serverId, entry, new Error("stdin is not writable"));
      return;
    }
    try {
      stdin.write(request, (error) => {
        if (error) failStdin(serverId, entry, error);
      });
    } catch (error) {
      failStdin(serverId, entry, error);
    }
  });
}

/**
 * Get plain-text diagnostics for a native read-only editor. May contain secrets;
 * do not log this string or send it to the webview.
 * @param {string} serverId
 * @returns {string} - diagnostics for the latest attempt, or an empty string.
 */
function getDiagnostics(serverId) {
  const record = diagnostics.get(serverId);
  if (!record) return "";
  const lines = [record.status];
  if (record.error) lines.push(`Error: ${record.error}`);
  if (record.stderr) {
    lines.push("", record.truncated ? "Recent stderr (truncated):" : "Recent stderr:", record.stderr);
  }
  return stripVTControlCharacters(lines.join("\n"))
    .replace(/\r\n?/g, "\n")
    .replace(/\p{Cc}/gu, (char) => char === "\n" || char === "\t" ? char : "\uFFFD");
}

/**
 * Delete a server's captured diagnostics. Late events cannot recreate the record.
 * @param {string} serverId
 */
function clearDiagnostics(serverId) {
  diagnostics.delete(serverId);
}

/**
 * Check if a stdio server process is running.
 * @param {string} serverId
 * @returns {boolean}
 */
function isRunning(serverId) {
  const entry = processes.get(serverId);
  return !!entry && entry.process.killed === false;
}

/**
 * Get IDs of all running stdio servers.
 * @returns {string[]}
 */
function getRunningIds() {
  return Array.from(processes.keys()).filter(isRunning);
}

module.exports = { start, stop, stopAll, sendRequest, isRunning, getRunningIds, getDiagnostics, clearDiagnostics };

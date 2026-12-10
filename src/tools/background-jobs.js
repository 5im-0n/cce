const cp = require("child_process");
const { randomUUID } = require("crypto");
const path = require("path");
const { performance } = require("perf_hooks");
const { StringDecoder } = require("string_decoder");
const { createCommandLog } = require("./command-log");

/** @typedef {import("./command-log").CommandLogInfo} CommandLogInfo */

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_ACTIVE_JOBS = 4;
const MAX_RETAINED_JOBS = 20;
const TAIL_CHARS = 4000;
const FOREGROUND_CHARS = 4001; // one extra character lets the formatter detect truncation
const OUTPUT_UPDATE_MS = 250;
const STDIO_DRAIN_MS = 400;
const TASKKILL_TIMEOUT_MS = 2000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** @typedef {"timed_out"|"cancelled"} StopReason */
/** @typedef {"exited"|"failed"|StopReason} FinalStatus */
/** @typedef {{ text: string, truncated: boolean }} CapturedOutput */
/** @typedef {{ status: FinalStatus, exitCode: number|null, elapsedSeconds: number,
 * stdout: CapturedOutput, stderr: CapturedOutput } & CommandLogInfo} CommandResult */
/** @typedef {{ id: string, command: string, status: "running"|"stopping"|FinalStatus,
 * exitCode: number|null, elapsedSeconds: number, timeoutSeconds: number,
 * stdoutTail: string, stderrTail: string, stdoutTruncated: boolean, stderrTruncated: boolean } & Partial<CommandLogInfo>} BackgroundJob */

/**
 * Collect a bounded head or tail of a UTF-8 decoded stream. The child is still
 * drained after reaching the limit, without retaining the rest in memory.
 * @param {boolean} tail
 */
function captureOutput(tail) {
  const limit = tail ? TAIL_CHARS : FOREGROUND_CHARS;
  let text = "";
  let truncated = false;
  return {
    /** @param {string} chunk */
    append(chunk) {
      if (text.length + chunk.length <= limit) {
        text += chunk;
        return;
      }
      truncated = true;
      if (tail) {
        text = chunk.length >= limit ? chunk.slice(-limit) : text.slice(chunk.length - limit) + chunk;
        // The tail may start halfway through a UTF-16 surrogate pair.
        if (/^[\uDC00-\uDFFF]/.test(text)) text = text.slice(1);
      } else {
        text += chunk.slice(0, limit - text.length);
      }
    },
    markTruncated() { truncated = true; },
    snapshot() { return { text, truncated }; },
  };
}

/**
 * Force-kill the shell and its descendants. On POSIX the shell owns a process
 * group, so the signal still reaches its group if the shell already exited.
 * On Windows taskkill needs the shell PID while it is still alive.
 * @param {import("child_process").ChildProcess} child
 * @returns {Promise<void>}
 */
async function killProcessTree(child) {
  const pid = child.pid;
  if (pid === undefined) return;
  const killShell = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill("SIGKILL"); } catch { /* shell already gone */ }
  };
  if (process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch { killShell(); }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    try {
      // Use the system binary, not a workspace executable with the same name.
      const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
      const killer = cp.spawn(taskkill, ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true, stdio: "ignore",
      });
      let finished = false;
      /** @param {boolean} success */
      const finish = (success) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (!success) killShell();
        resolve(undefined);
      };
      const timer = setTimeout(() => {
        try { killer.kill(); } catch { /* taskkill already gone */ }
        killer.unref();
        finish(false);
      }, TASKKILL_TIMEOUT_MS);
      killer.once("error", () => finish(false));
      killer.once("exit", (code) => finish(code === 0));
    } catch {
      killShell();
      resolve(undefined);
    }
  });
}

/**
 * Start a shell using Node's default exec shell (ComSpec or /bin/sh). The
 * caller owns cancellation; nothing implicitly ties this process to a turn.
 * @param {{command: string, cwd: string, timeoutSeconds: number, captureTail?: boolean,
 * onStopping?: () => void, onOutput?: () => void}} options
 */
function startShellCommand({ command, cwd, timeoutSeconds, captureTail = false, onStopping, onOutput }) {
  const startedAt = performance.now();
  const elapsed = () => (performance.now() - startedAt) / 1000;
  const stdout = captureOutput(captureTail);
  const stderr = captureOutput(captureTail);
  const log = createCommandLog();
  let logBackpressure = false;
  /** @type {import("child_process").ChildProcess|null} */
  let child = null;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let deadlineTimer;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let drainTimer;
  /** @type {StopReason|undefined} */
  let stopReason;
  /** @type {number|null} */
  let exitCode = null;
  let settled = false;
  let closed = false;
  let killing = false;
  /** @type {(result: CommandResult) => void} */
  let resolveDone;
  /** @type {Promise<CommandResult>} */
  const done = new Promise((resolve) => { resolveDone = resolve; });

  /** @param {boolean} [cutOffPipes] */
  function settle(cutOffPipes = false) {
    if (settled) return;
    settled = true;
    clearTimeout(deadlineTimer);
    clearTimeout(drainTimer);
    if (cutOffPipes && child) {
      if (child.stdout && !child.stdout.readableEnded) stdout.markTruncated();
      if (child.stderr && !child.stderr.readableEnded) stderr.markTruncated();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }
    const result = {
      status: stopReason ?? (exitCode === null ? "failed" : "exited"),
      exitCode,
      elapsedSeconds: elapsed(),
      stdout: stdout.snapshot(),
      stderr: stderr.snapshot(),
    };
    void log.finish(cutOffPipes).then((info) => resolveDone({ ...result, ...info }));
  }

  function waitForOutput() {
    if (killing || settled) return;
    if (closed) settle();
    else if (!drainTimer) {
      // `exit` is about the shell, while `close` can be held open indefinitely
      // by grandchildren that inherited its stdout/stderr.
      drainTimer = setTimeout(() => settle(true), STDIO_DRAIN_MS);
    }
  }

  /** @param {StopReason} reason */
  function stop(reason) {
    if (settled || stopReason || !child) return false;
    stopReason = reason;
    killing = true;
    clearTimeout(deadlineTimer);
    clearTimeout(drainTimer);
    drainTimer = undefined;
    void killProcessTree(child).finally(() => {
      killing = false;
      waitForOutput();
    });
    onStopping?.();
    return true;
  }

  function armDeadline() {
    const secondsLeft = timeoutSeconds - elapsed();
    if (secondsLeft <= 0) stop("timed_out");
    // Node treats delays above its timer range as 1 ms instead of waiting.
    else deadlineTimer = setTimeout(armDeadline, Math.min(MAX_TIMER_MS, Math.ceil(secondsLeft * 1000)));
  }

  /** @param {unknown} error */
  function reportError(error) {
    if (stopReason || settled) return;
    const message = error instanceof Error ? error.message : String(error);
    stderr.append(`${stderr.snapshot().text ? "\n" : ""}Command failed: ${message}`);
  }

  try {
    child = cp.spawn(command, {
      cwd, shell: true, detached: process.platform !== "win32", windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    reportError(error);
    settle();
  }
  if (child) {
    const pipes = [child.stdout, child.stderr];
    log.onDrain(() => {
      if (!logBackpressure || settled) return;
      logBackpressure = false;
      for (const pipe of pipes) pipe?.resume();
    });
    pipes.forEach((pipe, index) => {
      if (!pipe) return;
      const capture = index === 0 ? stdout : stderr;
      const decoder = new StringDecoder("utf8");
      pipe.on("data", (chunk) => {
        capture.append(decoder.write(chunk));
        if (!log.write(chunk)) {
          logBackpressure = true;
          for (const stream of pipes) stream?.pause();
        }
        onOutput?.();
      });
      pipe.on("end", () => capture.append(decoder.end()));
    });
    child.on("error", (error) => {
      reportError(error);
      if (child?.pid === undefined) {
        clearTimeout(deadlineTimer);
        waitForOutput();
      }
    });
    child.once("exit", (code, signal) => {
      exitCode = code;
      clearTimeout(deadlineTimer);
      if (signal && !stopReason) reportError(`terminated by ${signal}`);
      waitForOutput();
    });
    child.once("close", () => {
      closed = true;
      waitForOutput();
    });
    if (child.pid !== undefined && timeoutSeconds > 0) armDeadline();
  }
  return { started: child?.pid !== undefined, stop, done, elapsed, stdout, stderr, logInfo: log.info };
}

/**
 * Create a per-chat registry of live and recently completed shell commands.
 * `onChange` receives lifecycle changes and coalesced live output updates.
 * Reset forgets all jobs immediately, including those whose process cleanup
 * is still in flight.
 * @param {{onChange?: (jobs: BackgroundJob[]) => void,
 * onComplete?: (job: BackgroundJob) => void}} [options]
 */
function createBackgroundJobs({ onChange, onComplete } = {}) {
  /** @typedef {{ id: string, command: string, timeoutSeconds: number,
   * process: ReturnType<typeof startShellCommand>, stopping: boolean, result?: CommandResult }} Entry */
  /** @type {Map<string, Entry>} */
  const jobs = new Map();
  let activeJobs = 0;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let outputTimer;

  /** @param {Entry} job @returns {BackgroundJob} */
  function snapshot(job) {
    const result = job.result;
    const stdout = result?.stdout ?? job.process.stdout.snapshot();
    const stderr = result?.stderr ?? job.process.stderr.snapshot();
    return {
      id: job.id, command: job.command,
      status: result?.status ?? (job.stopping ? "stopping" : "running"),
      exitCode: result?.exitCode ?? null,
      elapsedSeconds: result?.elapsedSeconds ?? job.process.elapsed(),
      timeoutSeconds: job.timeoutSeconds,
      stdoutTail: stdout.text, stderrTail: stderr.text,
      stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated,
      ...(result ? { logPath: result.logPath, logIncomplete: result.logIncomplete } : job.process.logInfo()),
    };
  }

  /** @returns {BackgroundJob[]} */
  function list() {
    return Array.from(jobs.values(), snapshot);
  }

  function notifyChange() {
    clearTimeout(outputTimer);
    outputTimer = undefined;
    try { onChange?.(list()); } catch { /* observers cannot interrupt process cleanup */ }
  }

  /** @param {string} id */
  function scheduleOutputUpdate(id) {
    if (onChange && jobs.has(id) && !outputTimer) {
      outputTimer = setTimeout(notifyChange, OUTPUT_UPDATE_MS);
    }
  }

  /**
   * Accept a validated command, evicting the oldest completed entry if needed.
   * @param {{command: string, cwd: string, timeoutSeconds: number}} options
   * @param {() => () => void} [trackBackground]
   * @returns {{job: BackgroundJob}|{error: string}}
   */
  function start({ command, cwd, timeoutSeconds }, trackBackground) {
    if (activeJobs >= MAX_ACTIVE_JOBS) {
      return { error: `Background job limit reached (${MAX_ACTIVE_JOBS} active jobs).` };
    }
    if (jobs.size >= MAX_RETAINED_JOBS) {
      for (const [id, job] of jobs) {
        if (!job.result) continue;
        jobs.delete(id);
        break;
      }
    }

    const id = randomUUID();
    let stopping = false;
    const running = startShellCommand({
      command, cwd, timeoutSeconds, captureTail: true,
      onOutput: () => scheduleOutputUpdate(id),
      onStopping: () => {
        stopping = true;
        const current = jobs.get(id);
        if (current) {
          current.stopping = true;
          notifyChange();
        }
      },
    });
    /** @type {Entry} */
    const job = { id, command, timeoutSeconds, process: running, stopping };
    jobs.set(id, job);
    activeJobs++;
    /** @type {(() => void)|undefined} */
    let cleanup;
    void running.done.then((result) => {
      job.result = result;
      activeJobs--;
      try { cleanup?.(); } catch { /* tracking is independent of job completion */ }
      if (jobs.get(id) !== job) return;
      notifyChange();
      if (jobs.get(id) === job) {
        try { onComplete?.(snapshot(job)); } catch { /* completion observers are best-effort */ }
      }
    });
    if (running.started) {
      try { cleanup = trackBackground?.(); } catch { /* tracking is best-effort */ }
    }
    if (jobs.get(id) === job) notifyChange();
    return { job: snapshot(job) };
  }

  /** @param {string} id @returns {boolean} whether a stop was requested */
  function stop(id) {
    return jobs.get(id)?.process.stop("cancelled") ?? false;
  }

  /** Forget all jobs immediately; resolves after the process cleanup attempts finish. */
  async function reset() {
    const entries = Array.from(jobs.values());
    jobs.clear();
    for (const job of entries) job.process.stop("cancelled");
    if (entries.length) notifyChange();
    await Promise.all(entries.map((job) => job.process.done));
  }

  return { list, stop, reset, start };
}

module.exports = { createBackgroundJobs, DEFAULT_TIMEOUT_SECONDS, startShellCommand };

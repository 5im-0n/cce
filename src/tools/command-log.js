const fs = require("fs");
const os = require("os");
const path = require("path");

const LOG_PREFIX = "cce-command-log-";
const RETENTION_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const LOG_DIR_PATTERN = /^cce-command-log-(\d+)-[a-zA-Z0-9]{6}$/;

/** @param {string} filePath @returns {boolean} Whether the path names a managed command log. */
function isCommandLogPath(filePath) {
  const dir = path.dirname(filePath);
  const parent = path.dirname(dir);
  const root = path.resolve(os.tmpdir());
  const sameRoot = process.platform === "win32" ? parent.toLowerCase() === root.toLowerCase() : parent === root;
  return sameRoot && LOG_DIR_PATTERN.test(path.basename(dir)) && path.basename(filePath) === "output.log";
}

/** @typedef {{ logPath?: string, logIncomplete: boolean }} CommandLogInfo */

/**
 * Capture raw stdout and stderr bytes in one private temporary file, in the
 * order the host receives them. Callers pause input while the writer drains.
 * Logging failure never prevents a command from running or returning a preview.
 * @param {string} [root] - Host temporary directory.
 */
function createCommandLog(root = os.tmpdir()) {
  /** @type {string|undefined} */
  let dir;
  /** @type {string|undefined} */
  let logPath;
  /** @type {fs.WriteStream|undefined} */
  let writer;
  let failed = false;
  /** @type {() => void} */
  let resume = () => {};
  /** @type {Promise<void>} */
  let closed = Promise.resolve();
  try {
    dir = fs.mkdtempSync(path.join(root, `${LOG_PREFIX}${process.pid}-`));
    logPath = path.join(dir, "output.log");
    const fd = fs.openSync(logPath, "wx", 0o600);
    writer = fs.createWriteStream(logPath, { fd });
    closed = new Promise((resolve) => writer.once("close", resolve));
    writer.on("error", () => { failed = true; resume(); });
    writer.on("drain", () => resume());
  } catch {
    failed = true;
    logPath = undefined;
  }

  return {
    /** @param {() => void} callback */
    onDrain(callback) { resume = callback; },
    /** @param {Buffer} chunk @returns {boolean} whether input can keep flowing */
    write(chunk) { return failed || !writer || writer.write(chunk); },
    /** @returns {CommandLogInfo} */
    info() { return { logPath, logIncomplete: failed }; },
    /** @param {boolean} incomplete - Some inherited output pipes were cut off. */
    async finish(incomplete) {
      if (writer && !writer.destroyed) writer.end();
      await closed;
      if (dir) {
        // A separate marker sets the retention clock at command completion,
        // including commands that have been silent for more than a day.
        await fs.promises.writeFile(path.join(dir, "finished"), "", { flag: "wx", mode: 0o600 }).catch(() => {});
      }
      return { logPath, logIncomplete: failed || incomplete };
    },
  };
}

/** @param {number} pid */
function isHostAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

/**
 * Sweep finished logs from all extension hosts. Also reclaim stale logs from
 * crashed hosts, but never remove another running host's unfinished log.
 * @param {string} [root]
 * @param {number} [now]
 * @returns {Promise<void>}
 */
async function pruneCommandLogs(root = os.tmpdir(), now = Date.now()) {
  const entries = await fs.promises.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const match = LOG_DIR_PATTERN.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    try {
      const finished = await fs.promises.lstat(path.join(dir, "finished")).catch((error) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (finished && !finished.isFile()) continue;
      if (!finished && isHostAlive(Number(match[1]))) continue;
      const stat = finished || await fs.promises.lstat(path.join(dir, "output.log")).catch((error) => {
        if (error.code === "ENOENT") return fs.promises.lstat(dir);
        throw error;
      });
      if (stat.mtimeMs > now - RETENTION_MS) continue;
      // A recognizable name in a shared temp directory is not permission to
      // recursively delete any other contents.
      for (const name of ["output.log", "finished"]) {
        await fs.promises.unlink(path.join(dir, name)).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      await fs.promises.rmdir(dir);
    } catch {
      // Temp files can race a different window's cleanup, or be locked.
    }
  }
}

/** @returns {{ dispose: () => void }} VS Code disposable for the cleanup timer. */
function startCommandLogCleanup() {
  const sweep = () => { void pruneCommandLogs().catch(() => {}); };
  sweep();
  const timer = setInterval(sweep, CLEANUP_INTERVAL_MS);
  timer.unref();
  return { dispose: () => clearInterval(timer) };
}

module.exports = { createCommandLog, isCommandLogPath, pruneCommandLogs, startCommandLogCleanup, RETENTION_MS };

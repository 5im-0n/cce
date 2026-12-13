const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const { MCP_DIAGNOSTICS_SCHEME } = require("../config/mcp-diagnostics-editor");
const { DEFAULT_TIMEOUT_SECONDS, startShellCommand } = require("./background-jobs");
const { isCommandLogPath } = require("./command-log");
const { resolveToolPath } = require("./paths");

/** @typedef {ReturnType<typeof import("./background-jobs").createBackgroundJobs>} BackgroundJobs */
/** @typedef {{backgroundJobs: BackgroundJobs, trackBackground?: () => () => void,
 * onBackgroundStarted?: (job: import("./background-jobs").BackgroundJob) => void}} ExecutorOptions */

/**
 * Execute a tool call and return its result as a string.
 *
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {AbortSignal} [signal] - cancellation signal from the chat request;
 *   checked before dispatch and forwarded to tools that support in-flight
 *   cancellation (search_code, run_command)
 * @param {(scanned: number, total: number) => void} [onProgress] - live
 *   progress callback for long-running tools (search_code); the caller posts
 *   it to the webview as toolStatus
 * @param {ExecutorOptions} [options] - chat-owned background jobs and optional activity tracker
 * @returns {Promise<string>}
 */
async function executeToolCall(toolName, args, signal, onProgress, options) {
  signal?.throwIfAborted();
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  switch (toolName) {
    case "read_file":
    case "write_file":
    case "edit_file":
    case "delete_files": {
      const fullPath = resolveToolPath(workspaceRoot, args.path);
      if (!fullPath) return pathError(workspaceRoot);
      if (toolName === "read_file") {
        return readFile(fullPath, args.path, args.offset, args.limit, signal, args.byte_offset);
      }
      if (toolName === "write_file") return writeFile(fullPath, args.path, args.content);
      if (toolName === "edit_file") return editFile(fullPath, args.path, args.oldText, args.newText);
      return deleteFiles(fullPath, args.path, args.recursive);
    }

    case "get_selection":
      return getSelection();

    case "search_code":
      return searchCode(workspaceRoot, args.path, args.pattern, args.include, args.exclude, signal, onProgress);

    case "list_files":
      return listFiles(workspaceRoot, args.path);

    case "get_diagnostics":
      return getDiagnostics(workspaceRoot, args.path);

    case "run_command":
      return runCommand(workspaceRoot, args, signal, options);

    case "background_job_status":
      return backgroundJobStatus(args.job_id, options?.backgroundJobs);

    case "stop_background_job":
      return stopBackgroundJob(args.job_id, options?.backgroundJobs);

    default:
      return `Unknown tool: ${toolName}`;
  }
}

// ── tool implementations ───────────────────────────────────

/** @param {string | undefined} workspaceRoot @param {string} [argument] */
function pathError(workspaceRoot, argument = "path") {
  return workspaceRoot
    ? `Error: ${argument} must be an absolute or workspace-relative path.`
    : `Error: ${argument} must be an absolute path when no workspace folder is open.`;
}

const LOG_PAGE_BYTES = 32 * 1024;

/**
 * Read a bounded page of a live or finished command log. A byte continuation
 * also works for a single giant line. Never read beyond the size at dispatch.
 * @param {string} filePath
 * @param {number} size
 * @param {number} start - Zero-based starting line if there is no byte offset.
 * @param {number} limit
 * @param {AbortSignal} [signal]
 * @param {number} [byteOffset]
 * @returns {Promise<string>}
 */
async function readCommandLog(filePath, size, start, limit, signal, byteOffset) {
  if (byteOffset !== undefined && (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || start > 0)) {
    return "Error: byte_offset must be a non-negative integer; use it instead of offset.";
  }
  const file = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(LOG_PAGE_BYTES);
    let pos = byteOffset ?? 0;
    let skipped = 0;
    while (byteOffset === undefined && skipped < start && pos < size) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - pos), pos);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      let end = -1;
      while (skipped < start && (end = chunk.indexOf(10, end + 1)) !== -1) skipped++;
      pos += skipped === start ? end + 1 : bytesRead;
    }
    if (pos >= size || (byteOffset === undefined && skipped < start)) return `File: ${filePath}\n(no output in requested range)`;
    signal?.throwIfAborted();
    const pageSize = Math.min(buffer.length, size - pos);
    let bytesRead = 0;
    while (bytesRead < pageSize) {
      signal?.throwIfAborted();
      const read = await file.read(buffer, bytesRead, pageSize - bytesRead, pos + bytesRead);
      if (!read.bytesRead) break;
      bytesRead += read.bytesRead;
    }
    const chunk = buffer.subarray(0, bytesRead);
    let end = -1;
    for (let line = 0; line < limit; line++) {
      end = chunk.indexOf(10, end + 1);
      if (end === -1) break;
    }
    let length = end === -1 ? chunk.length : end + 1;
    if (length === buffer.length && pos + length < size) {
      // Cut before a UTF-8 character split across the page boundary.
      let lead = length - 1;
      while (lead > length - 4 && (chunk[lead] & 0xc0) === 0x80) lead--;
      const byte = chunk[lead];
      const width = byte >= 0xf0 && byte <= 0xf4 ? 4 : byte >= 0xe0 && byte < 0xf0 ? 3 : byte >= 0xc2 && byte < 0xe0 ? 2 : 1;
      if (length - lead < width) length = lead;
    }
    const next = pos + length;
    const footer = next < size && length > 0
      ? `\n[More captured output: call read_file with byte_offset: ${next} to continue.]` : "";
    const data = chunk.toString("utf8", 0, length);
    return `File: ${filePath} (bytes ${pos}–${next}, end exclusive)\n${data}${footer}`;
  } finally {
    await file.close();
  }
}

/**
 * Explain what a partial read left out, as one trailing line. A model that
 * skims the head of a long result otherwise assumes it saw the whole file: the
 * header already says "showing lines 1-500", but the last thing in the result
 * is what it is sure to read.
 * @param {number} readStart - index of the first returned line (0-based)
 * @param {number} readEnd - index just past the last returned line
 * @param {number} totalLines
 * @returns {string} empty when the whole file was returned
 */
function describeUnreadRange(readStart, readEnd, totalLines) {
  if (readStart <= 0 && readEnd >= totalLines) return "";
  /** @type {string[]} */
  const unread = [];
  if (readStart > 0) unread.push(`1-${readStart}`);
  if (readEnd < totalLines) unread.push(`${readEnd + 1}-${totalLines}`);
  const ranges = unread.length === 2 ? `${unread[0]} and ${unread[1]}` : unread[0];
  return (
    `[End of returned range: lines ${readStart + 1}-${readEnd} of ${totalLines}. ` +
    `Lines ${ranges} were NOT read and are NOT part of this result — ` +
    `call read_file with offset to read them.]`
  );
}

/**
 * Read a numbered range without truncating individual lines.
 * @param {string} fullPath
 * @param {string} filePath
 * @param {number} [offset] - 1-based line number to start from (default 1)
 * @param {number} [limit] - Lines to read (default 500, maximum 2000)
 * @param {AbortSignal} [signal]
 * @param {number} [byteOffset] - Zero-based continuation for managed command logs only.
 * @returns {Promise<string>}
 */
async function readFile(fullPath, filePath, offset, limit, signal, byteOffset) {
  if (!fs.existsSync(fullPath)) {
    return `Error: file not found: ${filePath}`;
  }
  const stat = fs.statSync(fullPath);
  if (stat.isDirectory()) {
    return `Error: path is a directory: ${filePath}`;
  }
  const start = typeof offset === "number" && Number.isFinite(offset) && offset > 0
    ? Math.max(1, Math.floor(offset)) - 1 : 0;
  const lineLimit = typeof limit === "number" && Number.isFinite(limit) && limit > 0
    ? Math.min(2000, Math.max(1, Math.floor(limit))) : 500;
  if (isCommandLogPath(fullPath) && stat.isFile()) {
    return readCommandLog(fullPath, stat.size, start, lineLimit, signal, byteOffset);
  }
  if (byteOffset !== undefined) return "Error: byte_offset is only supported for temporary command logs.";
  const lines = fs.readFileSync(fullPath, "utf-8").split("\n");
  return formatFileRange(filePath, start, lines.length, lines.slice(start, start + lineLimit));
}

/** @param {string} filePath @param {number} start @param {number} totalLines @param {string[]} slice */
function formatFileRange(filePath, start, totalLines, slice) {
  const end = start + slice.length;
  // Number the lines
  const numbered = slice.map((l, i) => `${start + i + 1}: ${l}`).join("\n");

  let result = `File: ${filePath} (${totalLines} lines total`;
  if (slice.length === 0) {
    result += ", no lines in requested range";
  } else if (totalLines > slice.length) {
    result += `, showing lines ${start + 1}-${end}`;
  }
  result += `)\n${numbered}`;
  // A partial read says so at the END as well: the model reads the tail of a
  // long result even when it skips the header, and a file listing it never saw
  // must not be mistaken for the whole file.
  if (slice.length > 0) {
    const footer = describeUnreadRange(start, end, totalLines);
    if (footer) result += "\n" + footer;
  }
  // The line limit above is authoritative; don't cut requested lines or
  // individual long lines with the generic line/character limiter.
  return result;
}

/**
 * Create a new file or completely overwrite an existing file.
 * @param {string} fullPath
 * @param {string} filePath
 * @param {string} [content]
 */
function writeFile(fullPath, filePath, content) {

  // Create parent dirs if needed
  const dir = path.dirname(fullPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const isExisting = fs.existsSync(fullPath);

  fs.writeFileSync(fullPath, content || "", "utf-8");

  const newStat = fs.statSync(fullPath);
  const action = isExisting ? "Overwrote" : "Created";
  return `${action} ${filePath} (${newStat.size} bytes)`;
}

/**
 * Make a targeted edit by finding an exact text match and replacing it.
 * oldText must match exactly and be unique in the file.
 * @param {string} fullPath
 * @param {string} filePath
 * @param {string} oldText
 * @param {string} newText
 */
function editFile(fullPath, filePath, oldText, newText) {

  if (!fs.existsSync(fullPath)) {
    return `Error: file not found: ${filePath}`;
  }

  const existing = fs.readFileSync(fullPath, "utf-8");

  // Count occurrences of oldText
  let count = 0;
  let idx = existing.indexOf(oldText);
  let lastIdx = -1;
  while (idx !== -1) {
    count++;
    lastIdx = idx;
    idx = existing.indexOf(oldText, idx + 1);
  }

  if (count === 0) {
    // Try to help: show what's near the expected location
    const snippet = oldText.slice(0, 40).replace(/\n/g, "\\n");
    return `Error: oldText not found in ${filePath}. Could not match: "${snippet}..."`;
  }

  if (count > 1) {
    // Show context around the first match to help the model make it unique
    const lineNum = existing.slice(0, lastIdx).split("\n").length;
    return `Error: oldText matches ${count} locations in ${filePath}. Include more surrounding context to make it unique. Last match near line ${lineNum}.`;
  }

  const replaced = existing.replace(oldText, newText);
  fs.writeFileSync(fullPath, replaced, "utf-8");

  const oldLen = oldText.length;
  const newLen = newText.length;
  const diff = newLen - oldLen;
  const diffStr = diff >= 0 ? `+${diff}` : `${diff}`;
  return `Edited ${filePath}: replaced ${oldLen} chars with ${newLen} chars (${diffStr}).`;
}

/**
 * Delete a file or directory (recursively).
 * @param {string} fullPath
 * @param {string} filePath
 * @param {boolean} [recursive] - Allow deleting non-empty directories
 */
function deleteFiles(fullPath, filePath, recursive) {

  if (!fs.existsSync(fullPath)) {
    return `Error: not found: ${filePath}`;
  }

  const stat = fs.statSync(fullPath);
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(fullPath);
    if (entries.length > 0 && !recursive) {
      return `Error: directory is not empty (${entries.length} entries). Set recursive: true to delete anyway.`;
    }
    fs.rmSync(fullPath, { recursive: true, force: true });
    return `Deleted directory: ${filePath}`;
  }

  fs.unlinkSync(fullPath);
  return `Deleted file: ${filePath}`;
}

/**
 * Get the current selection in the active editor.
 */
function getSelection() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return "No active editor.";

  const doc = editor.document;
  if (doc.uri?.scheme === MCP_DIAGNOSTICS_SCHEME) return "MCP diagnostic documents cannot be shared with the model.";
  const sel = editor.selection;

  if (sel.isEmpty) {
    return `No selection. Cursor is at line ${sel.start.line + 1}, column ${sel.start.character + 1} in "${doc.fileName}".`;
  }

  const text = doc.getText(sel);
  return `File: ${doc.fileName}\nLines: ${sel.start.line + 1}-${sel.end.line + 1}\n\`\`\`\n${limitText(text, 4000)}\n\`\`\``;
}

/**
 * Search open workspace folders or an explicit directory for a literal pattern.
 *
 * Glob semantics are VSCode's (see the tool definition for the contract).
 * Enumeration is left to findFiles; the scan budget applies to content reads.
 *
 * Two honest limits bound worst-case cost:
 * - Collection stops early at MAX_MATCHES: a broad pattern (e.g. ":") returns
 *   quickly instead of building a huge result array, and the result then
 *   reports "N+ matches" so the model knows more exist and narrows the search.
 * - The scan stops after MAX_FILES_SCANNED files; the result then says
 *   "first N of M files scanned" so an early "No matches found." is never
 *   presented as definitive.
 *
 * Cancellable: the caller's AbortSignal is forwarded to findFiles (via a
 * CancellationTokenSource) and checked before each file read. Throws an
 * AbortError (name === "AbortError") on cancellation so the chat loop stops
 * the whole request instead of continuing with a dead signal.
 *
 * Progress: onProgress is invoked every PROGRESS_INTERVAL scanned files with
 * (scanned, total) so the caller can show live status in the webview.
 *
 * @param {string | undefined} root - First workspace folder, if open.
 * @param {unknown} dirPath - Optional absolute or workspace-relative search directory.
 * @param {string} pattern
 * @param {string} [include] - comma-separated globs of files to search
 * @param {string} [exclude] - comma-separated globs of files to skip
 * @param {AbortSignal} [signal] - cancellation signal from the chat request
 * @param {(scanned: number, total: number) => void} [onProgress] - live
 *   progress updates (scanned files, total files from findFiles)
 * @returns {Promise<string>}
 */
async function searchCode(root, dirPath, pattern, include, exclude, signal, onProgress) {
  if (typeof pattern !== "string" || !pattern.trim()) {
    return "Error: pattern is required.";
  }

  const directory = dirPath === undefined ? undefined : resolveToolPath(root, dirPath);
  if (!directory && (dirPath !== undefined || !root)) return pathError(root);
  if (directory) {
    const stat = await fs.promises.stat(directory).catch(() => undefined);
    signal?.throwIfAborted();
    if (!stat?.isDirectory()) return `Error: not an accessible directory: ${directory}`;
  }

  const {
    buildIncludeGlob,
    buildExcludeGlob,
    findMatchesInLines,
    formatMatchLines,
    looksBinary,
    MAX_MATCHES,
    MAX_FILES_SCANNED,
    PROGRESS_INTERVAL,
  } = require("./search");
  const includeGlob = buildIncludeGlob(include);
  const scope = directory ? new vscode.RelativePattern(vscode.Uri.file(directory), includeGlob) : includeGlob;
  const excludeGlob = buildExcludeGlob(exclude);

  if (signal && signal.aborted) throw abortError();

  // Forward the caller's signal to findFiles so an abort stops the walk.
  const cts = new vscode.CancellationTokenSource();
  const onAbort = () => cts.cancel();
  if (signal) signal.addEventListener("abort", onAbort, { once: true });

  let files;
  try {
    files = await vscode.workspace.findFiles(scope, excludeGlob, undefined, cts.token);
  } catch {
    if (signal?.aborted || cts.token.isCancellationRequested) throw abortError();
    return `Error: invalid search glob (include: '${include ?? ""}', exclude: '${exclude ?? ""}'). Use VSCode glob syntax with '/' separators.`;
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    cts.dispose();
  }
  if (signal?.aborted) throw abortError();
  if (files.length === 0) return "No files found to search.";

  const results = [];
  let filesSearched = 0;
  let capped = false; // stopped early at MAX_MATCHES matches
  let budgetExceeded = false; // stopped early at MAX_FILES_SCANNED files
  for (const file of files) {
    if (signal && signal.aborted) throw abortError();
    if (filesSearched >= MAX_FILES_SCANNED) {
      // Honest under-count: unscanned files may still match, so the result
      // reports "first N of M files" instead of a false "No matches found."
      budgetExceeded = true;
      break;
    }
    filesSearched++;
    if (onProgress && filesSearched % PROGRESS_INTERVAL === 0) {
      onProgress(filesSearched, files.length);
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(file);
      if (looksBinary(bytes)) continue; // skip binary files
      const lines = Buffer.from(bytes).toString().split("\n");
      const need = MAX_MATCHES - results.length;
      const fileMatches = findMatchesInLines(lines, pattern, need);
      const resultPath = directory ? file.fsPath : vscode.workspace.asRelativePath(file);
      for (const m of fileMatches) {
        results.push(`${resultPath}:${m.line}: ${m.text.trim()}`);
      }
      if (fileMatches.length >= need) {
        // At least MAX_MATCHES exist; stop scanning further files.
        capped = true;
        break;
      }
    } catch { /* skip unreadable files */ }
  }
  if (signal?.aborted) throw abortError();

  if (results.length === 0) {
    if (budgetExceeded) {
      return `No matches found in the first ${filesSearched} of ${files.length} files scanned (more remain — narrow with include/exclude).`;
    }
    return "No matches found.";
  }
  return formatMatchLines(results, MAX_MATCHES, 500, { capped, filesSearched, budgetExceeded, totalFiles: files.length });
}

/**
 * Create an AbortError for cancellation propagation. The chat loop matches on
 * `name === "AbortError"` (deliberately without `instanceof Error`, since
 * fetch's abort DOMException also carries this name).
 * @returns {Error}
 */
function abortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/**
 * List files in a directory.
 * @param {string | undefined} root
 * @param {string} [dirPath] - Absolute or workspace-relative directory; defaults to root.
 */
async function listFiles(root, dirPath) {
  const target = dirPath === undefined || dirPath === "" ? root : resolveToolPath(root, dirPath);
  if (!target) return pathError(root);

  if (!fs.existsSync(target)) {
    return `Error: directory not found: ${dirPath || "."}`;
  }

  const entries = await vscode.workspace.fs.readDirectory(
    vscode.Uri.file(target)
  );
  const result = entries
    .sort((a, b) => {
      // directories first
      if (a[1] === 2 && b[1] !== 2) return -1;
      if (a[1] !== 2 && b[1] === 2) return 1;
      return a[0].localeCompare(b[0]);
    })
    .map(([name, type]) => {
      const prefix = type === 2 ? "[dir]  " : "[file] ";
      return prefix + name;
    })
    .join("\n");

  return result || "(empty directory)";
}

/**
 * Get diagnostics (problems) from VSCode.
 * @param {string | undefined} root
 * @param {string} [filePath] - Restrict to a single file; omit for all files
 */
function getDiagnostics(root, filePath) {
  if (filePath !== undefined && filePath !== "") {
    const fullPath = resolveToolPath(root, filePath);
    if (!fullPath) return pathError(root);
    const diags = vscode.languages.getDiagnostics(vscode.Uri.file(fullPath));
    return formatDiagnostics(filePath, diags);
  }

  // All files
  const all = vscode.languages.getDiagnostics();
  let out = "";
  for (const [uri, diags] of all) {
    if (diags.length === 0) continue;
    const relPath = vscode.workspace.asRelativePath(uri);
    out += formatDiagnostics(relPath, diags) + "\n";
  }
  return out || "No diagnostics found.";
}

/**
 * @param {string} filePath
 * @param {Array<vscode.Diagnostic>} diags
 */
function formatDiagnostics(filePath, diags) {
  if (diags.length === 0) return `${filePath}: No issues.`;

  const severityLabel = [
    "",
    "ERROR",
    "WARN",
    "INFO",
    "HINT",
  ];

  return diags
    .map((d) => {
      const sev = severityLabel[d.severity] || "?";
      const pos = `L${d.range.start.line + 1}:${d.range.start.character + 1}`;
      return `${filePath}:${pos} [${sev}] ${d.message}`;
    })
    .join("\n");
}

/**
 * Execute a shell command, or hand it off to the chat's background registry.
 * @param {string | undefined} root
 * @param {{command?: unknown, cwd?: unknown, timeout?: unknown, background?: unknown}} args
 * @param {AbortSignal} [signal]
 * @param {ExecutorOptions} [options]
 * @returns {Promise<string>}
 */
async function runCommand(root, { command, cwd, timeout, background }, signal, options) {
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
    return "Error: command must be a non-empty shell command.";
  }
  const workingDirectory = cwd === undefined ? root : resolveToolPath(root, cwd);
  if (!workingDirectory) return pathError(root, "cwd");
  if (background !== undefined && typeof background !== "boolean") {
    return "Error: background must be a boolean.";
  }
  const timeoutSeconds = timeout === undefined ? DEFAULT_TIMEOUT_SECONDS : timeout;
  if (typeof timeoutSeconds !== "number" || !Number.isFinite(timeoutSeconds) || timeoutSeconds < 0) {
    return "Error: timeout must be a finite, non-negative number of seconds (0 disables it).";
  }
  const commandOptions = { command, cwd: workingDirectory, timeoutSeconds };
  signal?.throwIfAborted();
  if (background) {
    if (!options?.backgroundJobs) return "Error: background jobs are not available in this chat.";
    const started = options.backgroundJobs.start(commandOptions, options.trackBackground);
    if ("error" in started) return `Error: ${started.error}`;
    // Do not subscribe to the turn's signal once the job has been accepted.
    options.onBackgroundStarted?.(started.job);
    return JSON.stringify(started.job);
  }

  const running = startShellCommand(commandOptions);
  /** @type {() => void} */
  let onAbort = () => {};
  try {
    const { status, exitCode, stdout, stderr, logPath, logIncomplete } = await (signal ? Promise.race([
      running.done,
      new Promise((_, reject) => {
        onAbort = () => {
          running.stop("cancelled");
          reject(abortError());
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]) : running.done);
    let output = [stdout.text, stderr.text].filter(Boolean).join("\n");
    const truncated = stdout.truncated || stderr.truncated || output.length > 4000;
    if (!output && exitCode !== null && exitCode !== 0) output = `Command failed with exit code ${exitCode}.`;
    const sections = [];
    if (status === "timed_out") sections.push(`Command timed out after ${timeoutSeconds} seconds.`);
    if (truncated) sections.push("Output preview truncated.");
    if (truncated || logIncomplete) {
      if (logPath) {
        sections.push(`${logIncomplete ? "Partial output (log incomplete)" : "Full stdout and stderr"}: ${logPath}`);
        sections.push("Use read_file to read the temporary log (retained for 24 hours); continue with the reported byte_offset.");
      } else {
        sections.push("Output log unavailable.");
      }
    }
    if (output || sections.length === 0) sections.push(limitText(output, 4000) || "(no output)");
    return sections.join("\n");
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** @param {unknown} id @param {BackgroundJobs} [jobs] @returns {string} */
function backgroundJobStatus(id, jobs) {
  if (id !== undefined && (typeof id !== "string" || !id.trim())) return "Error: job_id must be a non-empty string.";
  if (!jobs) return "Error: background jobs are not available in this chat.";
  if (id === undefined) {
    // Keep the list compact so the model can see all the IDs. Inspect an
    // individual job to retrieve its full command and both output tails.
    return JSON.stringify(jobs.list().map(({ id, command, status, exitCode, elapsedSeconds, timeoutSeconds }) => ({
      id, command: limitText(command, 120), status, exitCode, elapsedSeconds, timeoutSeconds,
    })));
  }
  const job = jobs.list().find((job) => job.id === id);
  return job ? JSON.stringify(job) : "Error: background job not found.";
}

/** @param {unknown} id @param {BackgroundJobs} [jobs] @returns {string} */
function stopBackgroundJob(id, jobs) {
  if (typeof id !== "string" || !id.trim()) return "Error: job_id must be a non-empty string.";
  if (!jobs) return "Error: background jobs are not available in this chat.";
  if (!jobs.stop(id)) return "Error: background job not found or no longer running.";
  return `Stopping background job ${id}.`;
}

// ── helpers ────────────────────────────────────────────────

/**
 * Truncate text to a maximum length.
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function limitText(text, maxLen) {
  if (text.length > maxLen) {
    return text.slice(0, maxLen) + "\n... (truncated)";
  }
  return text;
}

module.exports = { executeToolCall };

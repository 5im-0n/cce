const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { performance } = require("node:perf_hooks");
const { setTimeout: sleep } = require("node:timers/promises");
const { createBackgroundJobs } = require("../src/tools/background-jobs");

/** @param {string} root */
function loadExecutor(root) {
  const executorPath = require.resolve("../src/tools/executor");
  const cached = require.cache[executorPath];
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return { workspace: { workspaceFolders: [{ uri: { fsPath: root } }] } };
    return originalLoad(request, parent, isMain);
  };
  delete require.cache[executorPath];
  try {
    return require(executorPath).executeToolCall;
  } finally {
    Module._load = originalLoad;
    if (cached) require.cache[executorPath] = cached;
    else delete require.cache[executorPath];
  }
}

/** @param {() => any} read @param {string} message */
async function until(read, message) {
  const deadline = performance.now() + 5000;
  while (true) {
    const value = read();
    if (value) return value;
    assert.ok(performance.now() < deadline, message);
    await sleep(20);
  }
}

/** @param {import("node:test").TestContext} t */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cce-background-jobs-"));
  const logRoot = fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  t.mock.method(os, "tmpdir", () => logRoot);
  const execute = loadExecutor(root);
  const changes = [];
  const complete = [];
  const tracking = { starts: 0, cleanups: 0 };
  const jobs = createBackgroundJobs({
    onChange: (snapshots) => changes.push(snapshots),
    onComplete: (snapshot) => complete.push(snapshot),
  });
  const options = {
    backgroundJobs: jobs,
    trackBackground() {
      tracking.starts++;
      return () => { tracking.cleanups++; };
    },
  };
  t.after(async () => {
    jobs.reset();
    fs.writeFileSync(path.join(root, "release"), "");
    try {
      await until(() => tracking.starts === tracking.cleanups, "background tracker did not clean up");
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  /** @param {string} source @param {string} [name] */
  function script(source, name = "worker.cjs") {
    fs.writeFileSync(path.join(root, name), source);
    const node = process.platform === "win32" ? `"${process.execPath}"` : `'${process.execPath.replace(/'/g, "'\\''")}'`;
    return `${node} ${path.basename(name)}`;
  }

  /** @param {string} tool @param {object} args @param {AbortSignal} [signal] */
  const call = (tool, args, signal) => execute(tool, args, signal, undefined, options);
  /** @param {string} command @param {object} [args] @param {AbortSignal} [signal] */
  const start = async (command, args, signal) => JSON.parse(await call("run_command", { command, background: true, ...args }, signal));
  /** @param {string} id */
  const completed = (id) => until(() => complete.find((job) => job.id === id), "job did not complete");
  return { root, execute, call, start, script, jobs, changes, complete, completed, tracking };
}

// Fixture processes have a failsafe so a failing assertion cannot leave them
// running forever. The release file also lets a test end a process normally.
const waitForRelease = `
  const fs = require('node:fs');
  const timer = setInterval(() => {
    if (fs.existsSync('release')) clearInterval(timer);
  }, 25);
  setTimeout(() => process.exit(), 8000).unref();
`;

test("background launch uses the requested cwd and survives turn abort", async (t) => {
  const { root, call, script, start, completed, tracking, changes } = fixture(t);
  fs.mkdirSync(path.join(root, "nested"));
  script(waitForRelease, "wait.cjs");
  const command = script(`console.log(process.cwd()); console.error('stderr'); require('../wait.cjs');`, "nested/worker.cjs");
  const controller = new AbortController();
  const job = await start(command, { cwd: "nested" }, controller.signal);
  controller.abort();
  assert.equal(job.status, "running");
  assert.equal(job.timeoutSeconds, 120);
  assert.deepEqual(tracking, { starts: 1, cleanups: 0 });
  const [summary] = JSON.parse(await call("background_job_status", {}));
  assert.equal(summary.id, job.id);
  assert.equal(summary.status, "running");
  const live = await until(() => {
    const [snapshot] = changes.at(-1);
    return snapshot.stdoutTail && snapshot.stderrTail ? snapshot : undefined;
  }, "missing live output update");
  assert.equal(live.stdoutTail.trim(), fs.realpathSync(path.join(root, "nested")));
  assert.equal(live.stderrTail, "stderr\n");
  assert.equal(live.exitCode, null);
  fs.writeFileSync(path.join(root, "nested", "release"), "");
  const final = await completed(job.id);
  assert.equal(final.status, "exited");
  assert.equal(final.exitCode, 0);
  assert.ok(final.elapsedSeconds >= live.elapsedSeconds);
  assert.deepEqual(JSON.parse(await call("background_job_status", { job_id: job.id })), final);
  assert.deepEqual(tracking, { starts: 1, cleanups: 1 });
  assert.equal(changes[0][0].status, "running");
  assert.equal(changes.at(-1)[0].status, "exited");
});

test("background tails stay bounded independently and nonzero exits retain their code", async (t) => {
  const { script, start, completed, jobs, complete } = fixture(t);
  const command = script(`
    process.exitCode = 7;
    process.stdout.write('a'.repeat(1048576) + 'stdout end');
    process.stderr.write('b'.repeat(1048576) + 'stderr end');
  `);
  const { id } = await start(command, { timeout: 0 });
  const final = await completed(id);
  assert.equal(final.status, "exited");
  assert.equal(final.exitCode, 7);
  assert.equal(final.timeoutSeconds, 0);
  assert.equal(final.stdoutTruncated, true);
  assert.equal(final.stderrTruncated, true);
  assert.ok(final.stdoutTail.length <= 4000 && final.stdoutTail.endsWith("stdout end"));
  assert.ok(final.stderrTail.length <= 4000 && final.stderrTail.endsWith("stderr end"));
  assert.equal(final.logIncomplete, false);
  const logged = fs.readFileSync(final.logPath, "utf8");
  assert.equal(logged.length, 2 * 1048576 + "stdout endstderr end".length);
  assert.equal((logged.match(/a/g) || []).length, 1048576);
  assert.equal((logged.match(/b/g) || []).length, 1048576);
  assert.match(logged, /stdout end/);
  assert.match(logged, /stderr end/);
  jobs.list()[0].status = "running";
  assert.equal(jobs.list()[0].status, "exited");
  assert.equal(jobs.stop(id), false);
  assert.equal(complete.length, 1);
});

test("stop kills descendants, with one stopping transition and one cleanup", async (t) => {
  const { root, call, script, start, jobs, completed, tracking, changes, complete } = fixture(t);
  script(`
    const fs = require('node:fs');
    let sequence = 0;
    const timer = setInterval(() => {
      if (fs.existsSync('release')) return clearInterval(timer);
      fs.writeFileSync('heartbeat', String(++sequence));
    }, 25);
    setTimeout(() => process.exit(), 8000).unref();
  `, "descendant.cjs");
  const command = script(`
    const child = require('node:child_process').spawn(process.execPath, ['descendant.cjs'], { stdio: 'inherit' });
    ${waitForRelease}
  `);
  const { id } = await start(command, { timeout: 0 });
  const heartbeat = path.join(root, "heartbeat");
  const readHeartbeat = () => fs.existsSync(heartbeat) && fs.readFileSync(heartbeat, "utf8");
  await until(() => Number(readHeartbeat()) >= 2, "descendant never started writing");
  assert.match(await call("stop_background_job", { job_id: id }), /Stopping background job/);
  assert.equal(jobs.list()[0].status, "stopping");
  assert.equal(jobs.stop(id), false);
  assert.equal((await completed(id)).status, "cancelled");
  const last = readHeartbeat();
  await sleep(200);
  assert.equal(readHeartbeat(), last, "descendant is still writing after cancellation");
  assert.deepEqual(changes.map(([snapshot]) => snapshot.status), ["running", "stopping", "cancelled"]);
  assert.equal(complete.length, 1);
  assert.deepEqual(tracking, { starts: 1, cleanups: 1 });
});

test("reset forgets jobs immediately, stops them and still cleans up tracking", async (t) => {
  const { call, script, start, jobs, complete, completed, tracking, changes } = fixture(t);
  const old = await start(script(waitForRelease), { timeout: 0 });
  jobs.reset();
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(changes.at(-1), []);
  assert.equal(jobs.stop(old.id), false);
  assert.match(await call("background_job_status", { job_id: old.id }), /not found/);
  const next = await start(script("console.log('new job');", "new.cjs"));
  assert.notEqual(next.id, old.id);
  assert.equal((await completed(next.id)).stdoutTail.trim(), "new job");
  await until(() => tracking.cleanups === 2, "reset job never cleaned up");
  assert.deepEqual(complete.map((job) => job.id), [next.id]);
});

test("short timeouts settle in both modes and foreground cancellation rejects with AbortError", async (t) => {
  const { call, script, start, completed, tracking } = fixture(t);
  const command = script(waitForRelease);
  const job = await start(command, { timeout: 0.1 });
  assert.equal((await completed(job.id)).status, "timed_out");
  assert.match(await call("run_command", { command, timeout: 0.1 }), /timed out after 0\.1 seconds/);
  const controller = new AbortController();
  const running = call("run_command", { command, timeout: 0 }, controller.signal);
  controller.abort();
  await assert.rejects(running, { name: "AbortError" });
  assert.deepEqual(tracking, { starts: 1, cleanups: 1 });
});

test("foreground preserves combined string output, no-output and truncation conventions", async (t) => {
  const { call, script } = fixture(t);
  const command = script("console.log('out'); console.error('err');");
  assert.equal(await call("run_command", { command }), "out\n\nerr\n");
  assert.equal(await call("run_command", { command: script("", "empty.cjs"), timeout: 0 }), "(no output)");
  const output = await call("run_command", { command: script("process.stdout.write('a'.repeat(1048576));", "large.cjs") });
  assert.match(output, /^Output preview truncated\.\nFull stdout and stderr: /);
  const logPath = /^Full stdout and stderr: (.+)$/m.exec(output)[1];
  t.after(() => fs.rmSync(path.dirname(logPath), { recursive: true, force: true }));
  assert.equal(fs.readFileSync(logPath, "utf8"), "a".repeat(1048576));
  assert.ok(output.endsWith("a".repeat(4000) + "\n... (truncated)"));
  const page = await call("read_file", { path: logPath, limit: 1 });
  assert.match(page, /byte_offset: 32768/);
  assert.ok(page.length < 34000);
  const last = await call("read_file", { path: logPath, byte_offset: 1048573 });
  assert.ok(last.endsWith("\naaa"));
  assert.doesNotMatch(last, /More captured output/);
});

test("log paging honors line offsets and continues without splitting a UTF-8 character", async (t) => {
  const { call, script } = fixture(t);
  const command = script(`process.stdout.write('first\\n' + 'a'.repeat(32767) + '\\u{1F642}last\\n');`);
  const output = await call("run_command", { command });
  const logPath = /^Full stdout and stderr: (.+)$/m.exec(output)[1];
  const first = await call("read_file", { path: logPath, limit: 1 });
  assert.match(first, /\nfirst\n\n\[More captured output: call read_file with byte_offset: 6 /);
  const second = await call("read_file", { path: logPath, offset: 2, limit: 1 });
  assert.match(second, /byte_offset: 32773 /);
  assert.doesNotMatch(second, /\uFFFD/);
  const last = await call("read_file", { path: logPath, byte_offset: 32773 });
  assert.ok(last.endsWith("\n🙂last\n"));
});

test("an exited shell does not wait indefinitely for a descendant's inherited pipes", async (t) => {
  const { root, call, script } = fixture(t);
  script(`require('node:fs').writeFileSync('descendant-ready', ''); ${waitForRelease}`, "descendant.cjs");
  const command = script(`
    require('node:child_process').spawn(process.execPath, ['descendant.cjs'], { stdio: 'inherit' }).unref();
    const timer = setInterval(() => {
      if (!require('node:fs').existsSync('descendant-ready')) return;
      clearInterval(timer);
      console.log('parent done');
    }, 20);
    setTimeout(() => process.exit(1), 5000).unref();
  `);
  const before = performance.now();
  const result = await call("run_command", { command, timeout: 0 });
  fs.writeFileSync(path.join(root, "release"), "");
  assert.match(result, /parent done/);
  // Windows sometimes closes the pipes with the shell even though a
  // grandchild is alive. POSIX inherits the descriptors into the grandchild.
  if (process.platform !== "win32") assert.match(result, /output incomplete/);
  assert.ok(performance.now() - before < 4000, "inherited pipes delayed command completion");
});

test("invalid or unavailable starts do not track; spawn failures settle as failed", async (t) => {
  const { call, execute, script, start, completed, jobs, tracking } = fixture(t);
  const command = script("console.log('unexpected');");
  for (const timeout of [null, -1, Infinity, NaN, "1"]) {
    assert.match(await call("run_command", { command, timeout, background: true }), /Error: timeout/);
  }
  assert.match(await call("run_command", { command: " ", background: true }), /Error: command/);
  assert.match(await call("run_command", { command, background: "true" }), /Error: background/);
  assert.match(await execute("run_command", { command, background: true }), /not available/);
  assert.match(await call("stop_background_job", {}), /Error: job_id/);
  assert.match(await call("background_job_status", { job_id: 3 }), /Error: job_id/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(call("run_command", { command, background: true }, controller.signal), { name: "AbortError" });
  assert.deepEqual(jobs.list(), []);
  const { id } = await start(command, { cwd: "missing" });
  const final = await completed(id);
  assert.equal(final.status, "failed");
  assert.equal(final.exitCode, null);
  assert.match(final.stderrTail, /Command failed/);
  assert.deepEqual(tracking, { starts: 0, cleanups: 0 });
});

test("job controls cannot list, inspect, or stop another chat's job", async (t) => {
  const { execute, start, script, jobs } = fixture(t);
  const { id } = await start(script(waitForRelease), { timeout: 0 });
  const otherChat = { backgroundJobs: createBackgroundJobs() };
  assert.deepEqual(JSON.parse(await execute("background_job_status", {}, undefined, undefined, otherChat)), []);
  assert.match(await execute("background_job_status", { job_id: id }, undefined, undefined, otherChat), /not found/);
  assert.match(await execute("stop_background_job", { job_id: id }, undefined, undefined, otherChat), /not found/);
  assert.equal(jobs.list()[0].status, "running");
});

test("capacity rejects additional active jobs and evicts only completed history", async (t) => {
  const { call, script, start, completed, jobs, tracking } = fixture(t);
  const wait = script(waitForRelease);
  const first = await start(wait, { timeout: 0 });
  const active = [first];
  for (let i = 0; i < 3; i++) active.push(await start(wait, { timeout: 0 }));
  assert.match(await call("run_command", { command: wait, background: true, timeout: 0 }), /job limit reached/);
  assert.equal(tracking.starts, 4);
  for (const job of active.slice(1)) jobs.stop(job.id);
  await Promise.all(active.slice(1).map((job) => completed(job.id)));
  const quick = script("", "quick.cjs");
  let latest;
  for (let i = 0; i < 21; i++) {
    const { id } = await start(quick);
    latest = await completed(id);
  }
  const retained = jobs.list();
  assert.equal(retained.length, 20);
  assert.equal(retained[0].id, first.id);
  assert.equal(retained[0].status, "running");
  assert.equal(retained.at(-1).id, latest.id);
  assert.ok(!retained.some((job) => job.id === active[1].id));
});

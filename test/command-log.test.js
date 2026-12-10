const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createCommandLog, pruneCommandLogs, RETENTION_MS } = require("../src/tools/command-log");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cce-command-log-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("finished logs expire by completion time, and live logs survive cleanup", async (t) => {
  const root = fixture(t);
  const live = createCommandLog(root);
  const old = createCommandLog(root);
  const recent = createCommandLog(root);
  const bytes = Buffer.from([0, 0xef, 0xff, 0xa2, 10]);
  live.write(bytes);
  old.write(bytes);
  recent.write(bytes);
  const oldLog = await old.finish(false);
  const recentLog = await recent.finish(false);
  assert.deepEqual(fs.readFileSync(recentLog.logPath), bytes);
  const now = Date.now();
  const expiry = new Date(now - RETENTION_MS - 1000);
  fs.utimesSync(path.join(path.dirname(oldLog.logPath), "finished"), expiry, expiry);
  fs.utimesSync(recentLog.logPath, expiry, expiry);
  const livePath = live.info().logPath;
  fs.utimesSync(livePath, expiry, expiry);
  try {
    await pruneCommandLogs(root, now);
    assert.equal(fs.existsSync(oldLog.logPath), false);
    assert.equal(fs.existsSync(recentLog.logPath), true);
    assert.equal(fs.existsSync(livePath), true);
  } finally {
    await live.finish(false);
  }
});

test("an unavailable log reports failure and accepts output without blocking", async (t) => {
  const log = createCommandLog(path.join(fixture(t), "missing"));
  assert.equal(log.write(Buffer.from("still running")), true);
  assert.deepEqual(await log.finish(false), { logPath: undefined, logIncomplete: true });
});

test("an asynchronous disk write failure releases backpressure and marks the log incomplete", async (t) => {
  const root = fixture(t);
  const write = t.mock.method(fs, "write", (_fd, _buffer, _offset, _length, _position, callback) => {
    queueMicrotask(() => callback(Object.assign(new Error("disk full"), { code: "ENOSPC" })));
  });
  const log = createCommandLog(root);
  let resumed = false;
  log.onDrain(() => { resumed = true; });
  try {
    assert.equal(log.write(Buffer.alloc(65536)), false);
    const result = await log.finish(false);
    assert.equal(result.logIncomplete, true);
    assert.ok(result.logPath);
    assert.equal(resumed, true);
  } finally {
    write.mock.restore();
  }
});

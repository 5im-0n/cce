const test = require("node:test");
const assert = require("node:assert/strict");
const { isAbortError, createAbortError, abortReason, withAbort } = require("../src/chat/abort");

test("isAbortError recognizes Error and DOMException aborts only", () => {
  assert.equal(isAbortError(createAbortError()), true);
  assert.equal(isAbortError(new DOMException("Aborted", "AbortError")), true);
  assert.equal(isAbortError(new Error("boom")), false);
  assert.equal(isAbortError(null), false);
  assert.equal(isAbortError("AbortError"), false);
});

test("abortReason falls back to an AbortError when the signal has no reason", () => {
  const controller = new AbortController();
  controller.abort();
  assert.equal(abortReason(controller.signal), controller.signal.reason);
  assert.equal(isAbortError(abortReason({ aborted: true })), true);
});

test("withAbort passes through when the signal never aborts", async () => {
  const controller = new AbortController();
  assert.equal(await withAbort(Promise.resolve("done"), controller.signal), "done");
  assert.equal(await withAbort("plain", controller.signal), "plain");
  assert.equal(await withAbort(Promise.resolve("no signal"), undefined), "no signal");
});

test("withAbort rejects at once on abort and discards the late result", async () => {
  const controller = new AbortController();
  let settle;
  const pending = new Promise((resolve) => { settle = resolve; });
  const raced = withAbort(pending, controller.signal);
  controller.abort();
  await assert.rejects(raced, { name: "AbortError" });
  settle("late");
  await new Promise((resolve) => setImmediate(resolve));
});

test("withAbort rejects for an already-aborted signal and silences the abandoned promise", async () => {
  const controller = new AbortController();
  controller.abort();
  let fail;
  const pending = new Promise((_, reject) => { fail = reject; });
  await assert.rejects(withAbort(pending, controller.signal), { name: "AbortError" });
  fail(new Error("late failure"));
  await new Promise((resolve) => setImmediate(resolve));
});

test("withAbort keeps the promise's own rejection and keeps its abort listener removable", async () => {
  const controller = new AbortController();
  await assert.rejects(withAbort(Promise.reject(new Error("boom")), controller.signal), /boom/);
  controller.abort();
});

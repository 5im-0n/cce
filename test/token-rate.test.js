const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");

const { createTokenMeter } = require("../src/chat/throughput");

// ── the meter itself ──

/** A meter driven by a fake clock: tick advances time by milliseconds. */
function meterAt(now, extra = {}) {
  let clock = 0;
  const meter = createTokenMeter({ now: () => clock, ...extra });
  return {
    meter,
    tick(ms) { clock += ms; },
  };
}

test("the meter reports nothing before a token has been produced", () => {
  const { meter, tick } = meterAt();
  tick(500);
  assert.equal(meter.liveSample(), null);
  assert.equal(meter.final(), null);
  meter.add("");
  assert.equal(meter.final(), null, "an empty chunk is not a token");
});

test("the rate is measured between the first and the last token", () => {
  let clock = 1000;
  const meter = createTokenMeter({ now: () => clock, reportIntervalMs: 250 });
  clock += 800; // time-to-first-token is not part of generation speed
  meter.add("a".repeat(40)); // 10 tokens, first token at 1800
  clock += 500;
  meter.add("a".repeat(40)); // 10 more tokens, last token at 2300

  const final = meter.final();
  assert.deepEqual(final, { tokens: 20, durationMs: 500, tokensPerSecond: 40 });
});

test("live samples are throttled and wait for a reporting interval", () => {
  const { meter, tick } = meterAt();
  meter.add("a".repeat(40)); // 10 tokens at t=0
  tick(100);
  meter.add("a".repeat(40));
  assert.equal(meter.liveSample(), null, "too young to show a live rate");

  tick(150); // t=250
  meter.add("a".repeat(40)); // 30 tokens
  const first = meter.liveSample();
  assert.equal(first.tokens, 30);
  assert.equal(first.durationMs, 250);
  assert.equal(first.tokensPerSecond, 120, "30 tokens over 0.25s");
  assert.equal(meter.liveSample(), null, "the same moment is not reported twice");

  tick(100);
  meter.add("a".repeat(40));
  assert.equal(meter.liveSample(), null, "less than an interval since the last live sample");

  tick(150); // t=500
  meter.add("a".repeat(40)); // 50 tokens
  const second = meter.liveSample();
  assert.equal(second.tokens, 50);
  assert.equal(second.durationMs, 500, "the current rate is the average since the first token");
  assert.equal(second.tokensPerSecond, 100);
});

test("a request too short to time produces a final sample only when it has a duration", () => {
  const sync = meterAt();
  sync.meter.add("a".repeat(40)); // first and last token at the request start
  assert.equal(sync.meter.final(), null, "an instantaneous request has no measurable rate");

  const single = meterAt();
  single.tick(400);
  single.meter.add("a".repeat(40)); // one chunk after 400ms: the request time is the interval
  assert.deepEqual(single.meter.final(), { tokens: 10, durationMs: 400, tokensPerSecond: 25 });

  const short = meterAt();
  short.meter.add("a".repeat(40));
  short.tick(100); // under the live reporting interval
  short.meter.add("a".repeat(40));
  assert.equal(short.meter.liveSample(), null);
  assert.deepEqual(short.meter.final(), { tokens: 20, durationMs: 100, tokensPerSecond: 200 });
});

test("tool-call payloads count toward the request's tokens", () => {
  const { meter, tick } = meterAt();
  meter.add("a".repeat(40)); // 10 streamed tokens at t=0
  tick(200);
  meter.addToolCalls([{ function: { arguments: '{"a":1}' } }]); // ceil(7/4) + 4 = 6 tokens
  const final = meter.final();
  assert.equal(final.tokens, 16);
  assert.equal(final.durationMs, 200);
  assert.equal(final.tokensPerSecond, 80);
});

// ── the controller wiring ──

const ROOT = path.resolve(__dirname, "..");
const file = (rel) => path.join(ROOT, rel);
const MODEL = { id: "m-one", name: "One", provider: "openai", modelId: "one", endpoint: "https://example.com" };

/** @type {Record<string, any>} resolved-path → module stub */
let stubs = {};
const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
  if (request === "vscode") return stubs.vscode || {};
  if (parent && parent.filename) {
    let resolved;
    try {
      resolved = Module._resolveFilename(request, parent, isMain);
    } catch {
      resolved = null;
    }
    if (resolved && stubs[resolved]) return stubs[resolved];
  }
  return originalLoad(request, parent, isMain);
};

test.after(() => {
  Module._load = originalLoad;
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Let the controller's awaited chain (keys, MCP discovery, save) run. */
async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Drive the real controller with stubbed storage and a controllable provider.
 * Unlike the busy tests this keeps the real token estimator, because the
 * throughput meter is what is under test here.
 * @param {Object} [options]
 * @param {import("../src/providers/registry").Provider["chat"]} options.chat
 */
function setup(options = {}) {
  const sessions = [];
  const provider = { chat: options.chat };
  stubs = {
    vscode: {
      workspace: { workspaceFolders: undefined },
      env: { clipboard: { writeText: async () => {} } },
      window: { showWarningMessage: async () => "Send anyway" },
    },
    [file("src/config/Settings.js")]: {
      getModels: () => [MODEL],
      getDefaultModel: () => MODEL.id,
      getReasoningDefaults: () => ({ levels: ["medium"], defaultEffort: "medium" }),
      setDefaultModel: () => {},
      getApiKey: async () => "key",
      getSystemPrompt: () => "",
      getUseAgentsMd: () => false,
      getContextFlags: () => ({ includeDate: false, includeOS: false, includeRegion: false }),
      getToolSettings: () => ({}),
      getCompaction: () => ({ mode: "off", threshold: 300000, keepTurns: 10 }),
      getSessions: () => sessions,
      getCurrentSessionId: () => "",
      setCurrentSessionId: () => {},
      mutateSessions: async (fn) => {
        fn(sessions);
        return sessions;
      },
      getToolApprovalModes: () => ({}),
      getMcpApprovalModes: () => ({}),
      getMcpServers: () => [],
    },
    [file("src/config/log.js")]: { get: () => ({ appendLine() {} }) },
    [file("src/providers/registry.js")]: { getProvider: () => provider },
    [file("src/tools/definitions.js")]: { getEnabledDefinitions: () => [] },
    [file("src/tools/executor.js")]: { executeToolCall: async () => "" },
    [file("src/tools/shellInfo.js")]: { describeShellBrief: () => "" },
    [file("src/mcp/client.js")]: { fetchMcpTools: async () => [], callMcpTool: async () => "" },
    [file("src/context/compact.js")]: { planCompaction: () => ({ shouldCompact: false }) },
    [file("src/context/guard.js")]: {
      computeBudget: () => 0,
      pruneRounds: () => ({ droppedRounds: 0, overBudget: false, estimate: 0, freedTokens: 0 }),
      truncateToolResult: (text) => text,
      countToolCalls: () => ({}),
    },
    [file("src/chat/approvals.js")]: {
      createApprovalGate: () => ({
        request: async () => ({ decision: "allow", mode: "auto" }),
        replayPending: () => {},
        handleResponse: () => {},
        rejectAll: () => {},
        resetSession: () => {},
        dispose: () => {},
      }),
    },
  };

  const controllerPath = file("src/chat/controller.js");
  delete require.cache[controllerPath];
  const { createChatController } = require(controllerPath);
  const controller = createChatController({
    id: "tab-1",
    hooks: {
      canTakeSession: () => true,
      onSessionTaken: () => {},
      onSessionReleased: () => {},
      onSessionsChanged: () => {},
      onSessionsDeleted: () => {},
      onTitleChanged: () => {},
      onMessage: () => {},
      activity: { start: () => {}, end: () => {}, warningsFor: () => [] },
    },
  });
  const posted = [];
  controller.attach((msg) => posted.push(msg));
  return { controller, posted };
}

/** Poll until the predicate holds (real timers make exact waits racy). */
async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the expected state");
    await delay(10);
  }
}

/** A rate message must be consistent with its own measurement. */
function assertConsistentRate(msg) {
  assert.ok(msg.tokens > 0, "a reported rate has tokens");
  assert.ok(msg.durationMs > 0, "a reported rate has a measured duration");
  assert.ok(Number.isFinite(msg.tokensPerSecond) && msg.tokensPerSecond > 0);
  const expected = msg.tokens / (msg.durationMs / 1000);
  assert.ok(Math.abs(msg.tokensPerSecond - expected) < 0.11, "rate = tokens / duration, rounded to one decimal");
}

test("a streamed turn posts live rates and a final one that includes tool calls", async (t) => {
  let round = 0;
  const { controller, posted } = setup({
    chat: async (messages, modelId, endpoint, apiKey, onChunk) => {
      round++;
      if (round === 1) {
        onChunk("a".repeat(40)); // 10 tokens
        await delay(300);
        onChunk("a".repeat(40)); // +10 tokens, a live sample is now due
        await delay(30);
        return { text: "a".repeat(80), toolCalls: [{ id: "c1", function: { name: "read_file", arguments: '{"a":1}' } }] };
      }
      await delay(20);
      onChunk("b".repeat(80));
      return { text: "b".repeat(80) };
    },
  });
  t.after(() => controller.dispose());

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "hi" });
  await waitFor(() => posted.some((m) => m.type === "tokenRate" && m.active === true));
  const live = posted.filter((m) => m.type === "tokenRate" && m.active === true);
  assert.ok(live.length >= 1, "a live rate is posted while the model streams");
  assert.equal(live[0].messageId, "m1");
  live.forEach(assertConsistentRate);
  assert.equal(live[0].tokens, 20);

  await waitFor(() => posted.filter((m) => m.type === "tokenRate" && m.active === false).length >= 2);
  await settle();
  const rates = posted.filter((m) => m.type === "tokenRate");
  const finals = rates.filter((m) => m.active === false);
  assert.equal(finals[0].tokens, 10 + 10 + 6, "streamed tokens plus the tool-call payload");
  assertConsistentRate(finals[0]);
  // The second round (after the tool result) measures its own request.
  assert.equal(finals[1].tokens, 20);
  assertConsistentRate(finals[1]);
});

test("Stop keeps the rate measured before the response unwound", async (t) => {
  let chunks = 0;
  const { controller, posted } = setup({
    chat: async (messages, modelId, endpoint, apiKey, onChunk, signal) => {
      onChunk("a".repeat(40));
      chunks++;
      await delay(60);
      onChunk("a".repeat(40));
      chunks++;
      await new Promise((resolve, reject) => {
        const abort = () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
      return { text: "" };
    },
  });
  t.after(() => controller.dispose());

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "hi" });
  await waitFor(() => chunks === 2);
  controller.handleMessage({ type: "cancelMessage" });
  await settle();

  const final = posted.filter((m) => m.type === "tokenRate" && m.active === false).at(-1);
  assert.ok(final, "a stopped request still reports what it produced");
  assert.equal(final.tokens, 20);
  assertConsistentRate(final);
});

test("a request that produced nothing posts no rate and keeps the previous one", async (t) => {
  let call = 0;
  const { controller, posted } = setup({
    chat: async () => {
      call++;
      return { text: "" };
    },
  });
  t.after(() => controller.dispose());

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "hi" });
  await settle();
  assert.deepEqual(posted.filter((m) => m.type === "tokenRate"), [], "nothing measured, nothing shown");
  assert.equal(call, 1);
});

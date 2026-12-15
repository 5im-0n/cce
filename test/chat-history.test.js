const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");

/**
 * Tool rounds are part of the transcript now.
 *
 * Before this, the tool loop was stateful only inside one turn: a new user
 * message rebuilt the request from user/assistant text alone, so the model had
 * to re-read every file it had already read. These tests drive the real
 * controller and pin both halves of the contract:
 *   - the next turn's request carries the previous turn's tool calls/results;
 *   - the webview history still shows only the user/assistant transcript.
 */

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

/** Let the controller's awaited chain (keys, MCP discovery, save) run. */
async function settle(rounds = 12) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * @param {Object} options
 * @param {(messages: Array<any>, call: number) => any} options.chat
 * @param {string} [options.toolResult]
 * @param {typeof import("../src/tools/executor").executeToolCall} [options.executeToolCall]
 * @param {typeof import("../src/tools/background-jobs").createBackgroundJobs} [options.createBackgroundJobs]
 * @param {"allow" | "deny"} [options.decision]
 * @param {number} [options.threshold] - compaction threshold (also the retention budget)
 * @param {Array<any>} [options.toolDefinitions] - tool definitions offered to the model
 */
function setup(options) {
  const sessions = [];
  const provider = { chat: async (messages, _model, _endpoint, _key, _partial, _signal, tools) => {
    provider.toolSets.push(tools);
    return options.chat(messages, provider.calls++);
  } };
  provider.toolSets = [];
  provider.calls = 0;

  stubs = {
    vscode: {
      workspace: { workspaceFolders: undefined },
      env: { clipboard: { writeText: async () => {} } },
      window: { showWarningMessage: async () => "Compact" },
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
      getCompaction: () => ({ mode: "off", threshold: options.threshold || 300000, keepTurns: 10 }),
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
    [file("src/tools/definitions.js")]: { getEnabledDefinitions: () => options.toolDefinitions || [] },
    [file("src/tools/executor.js")]: {
      executeToolCall: options.executeToolCall || (async () => options.toolResult || "tool output"),
    },
    [file("src/tools/background-jobs.js")]: options.createBackgroundJobs && { createBackgroundJobs: options.createBackgroundJobs },
    [file("src/tools/shellInfo.js")]:  { describeShellBrief: () => "" },
    [file("src/mcp/client.js")]: { fetchMcpTools: async () => [], callMcpTool: async () => "" },
    [file("src/context/compact.js")]: { planCompaction: () => ({ shouldCompact: false }) },
    [file("src/chat/approvals.js")]: {
      createApprovalGate: () => ({
        request: async () => ({ decision: options.decision || "allow", mode: "auto" }),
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
      activity: { start: () => {}, end: () => {}, warnfor: () => [], warningsFor: () => [] },
    },
  });

  const posted = [];
  controller.attach((msg) => posted.push(msg));
  return { controller, posted, provider, sessions };
}

/** A provider result that asks for one tool call. */
function toolCall(id, name) {
  return { text: "", toolCalls: [{ id, type: "function", function: { name, arguments: JSON.stringify({ path: "src/a.js" }) } }] };
}

test("the next turn's request carries the previous turn's tool round", async () => {
  const requests = [];
  const { controller } = setup({
    chat: (messages, call) => {
      requests.push(JSON.parse(JSON.stringify(messages)));
      if (call === 0) return toolCall("call-1", "read_file");
      if (call === 1) return { text: "The file says hi." };
      return { text: "You already asked." };
    },
    toolResult: "line one\nline two",
  });

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "read src/a.js" });
  await settle();
  assert.equal(requests.length, 2, "one tool round then the answer");

  // The tool round is in the transcript: the delta is a second user message.
  controller.handleMessage({ type: "sendMessage", messageId: "m2", text: "what did it say?" });
  await settle();
  assert.equal(requests.length, 3);

  const second = requests[2];
  const carrier = second.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
  assert.ok(carrier, "turn 1's tool call is replayed to the model");
  assert.equal(carrier.tool_calls[0].id, "call-1");
  assert.equal(carrier.tool_calls[0].function.name, "read_file");

  const result = second.find((m) => m.role === "tool");
  assert.ok(result, "turn 1's tool result is replayed to the model");
  assert.equal(result.tool_call_id, "call-1");
  assert.equal(result.content, "line one\nline two");

  // Order matters: user, call, result, assistant answer, user.
  assert.deepEqual(second.map((m) => m.role), ["user", "assistant", "tool", "assistant", "user"]);
  assert.equal(second[3].content, "The file says hi.");
  assert.equal(second[4].content, "what did it say?");
});

test("the webview history stays user/assistant only", async () => {
  const { controller, posted } = setup({
    chat: (messages, call) => (call === 0 ? toolCall("call-1", "read_file") : { text: "done" }),
  });

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "read it" });
  await settle();
  controller.handleMessage({ type: "requestState" });

  const history = posted.filter((m) => m.type === "historyRestored").at(-1).messages;
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant"]);
  assert.ok(history.every((m) => !m.tool_calls && m.role !== "tool"), "no tool messages reach the webview");
  assert.equal(history[1].content, "done");
});

test("a denied tool call is recorded, so the model does not retry it blindly", async () => {
  const requests = [];
  const { controller } = setup({
    decision: "deny",
    chat: (messages, call) => {
      requests.push(JSON.parse(JSON.stringify(messages)));
      if (call === 0) return toolCall("call-1", "run_command");
      if (call === 1) return { text: "I cannot run that." };
      return { text: "still cannot" };
    },
  });

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "run it" });
  await settle();
  controller.handleMessage({ type: "sendMessage", messageId: "m2", text: "try again" });
  await settle();

  const replayed = requests.at(-1).find((m) => m.role === "tool");
  assert.ok(replayed, "the denial is part of the transcript");
  assert.match(replayed.content, /user denied approval/);
});

test("an aborted tool batch is closed, so the next turn's request stays valid", async () => {
  // The first call resolves, the second waits on the signal so Stop unwinds
  // the turn mid-batch. A turn stopped like this is not saved by the abort
  // path itself — the next send is what persists it, and it must not leave a
  // call without a result (both providers reject the unpaired half).
  let markSecondStarted;
  const secondStarted = new Promise((resolve) => { markSecondStarted = resolve; });
  let calls = 0;
  const requests = [];
  const { controller, sessions } = setup({
    chat: (messages, call) => {
      requests.push(JSON.parse(JSON.stringify(messages)));
      if (call === 0) {
        return {
          text: "",
          toolCalls: [
            { id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "read_file", arguments: "{}" } },
          ],
        };
      }
      return { text: "second answer" };
    },
    executeToolCall: async (name, args, signal) => {
      calls++;
      if (calls === 1) return "first result";
      markSecondStarted();
      await new Promise((_resolve, reject) => {
        const fail = () => {
          const error = new Error("Aborted");
          error.name = "AbortError";
          reject(error);
        };
        if (signal && signal.aborted) fail();
        else if (signal) signal.addEventListener("abort", fail, { once: true });
      });
      return "never";
    },
  });

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "read both" });
  await secondStarted;
  controller.handleMessage({ type: "cancelMessage" });
  await settle();
  assert.equal(controller.isBusy(), false, "the stopped turn released the chat");

  controller.handleMessage({ type: "sendMessage", messageId: "m2", text: "what happened?" });
  await settle();

  const stored = sessions[0] && sessions[0].messages;
  assert.ok(stored, "the transcript was saved by the next send");
  const ids = stored.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
  assert.deepEqual(ids, ["c1", "c2"], "both calls have a recorded result");

  // And the request the model receives is pairable: call, then two results.
  const replayed = requests.at(-1);
  assert.deepEqual(replayed.map((m) => m.role), ["user", "assistant", "tool", "tool", "user"]);
});

test("a long tool result is stored whole, exactly as the request carried it", async () => {
  // The transcript used to keep a 4 000-char copy, so the next turn's model
  // reasoned about a file it had only partly seen. It now stores the request
  // string verbatim: what this turn saw is what the next turn sees.
  const longResult = "x".repeat(40000);
  const requests = [];
  const { controller, sessions } = setup({
    chat: (messages, call) => {
      requests.push(JSON.parse(JSON.stringify(messages)));
      return call === 0 ? toolCall("call-1", "read_file") : { text: "done" };
    },
    toolResult: longResult,
  });

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "read it" });
  await settle();

  const inTurn = requests[1].find((m) => m.role === "tool");
  const stored = sessions[0].messages.find((m) => m.role === "tool");
  assert.equal(inTurn.content, longResult, "read_file is not character-capped in the request");
  assert.equal(stored.content, inTurn.content, "the stored copy is byte-identical to the request copy");
  assert.doesNotMatch(stored.content, /truncated/);
});

test("a capped tool result is stored with the same cap the request used", async () => {
  // Non-read_file tools still hit the 25 000-char request guard. The transcript
  // must store that same string, not a second, different reduction — otherwise
  // turn 2 sees a result turn 1 never saw.
  const longResult = "y".repeat(60000);
  const requests = [];
  const { controller, sessions } = setup({
    chat: (messages, call) => {
      requests.push(JSON.parse(JSON.stringify(messages)));
      return call === 0 ? toolCall("call-1", "search_code") : { text: "done" };
    },
    toolResult: longResult,
  });

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "search" });
  await settle();

  const inTurn = requests[1].find((m) => m.role === "tool");
  const stored = sessions[0].messages.find((m) => m.role === "tool");
  assert.ok(inTurn.content.length < longResult.length, "the request cap still applies");
  assert.match(inTurn.content, /truncated/);
  assert.equal(stored.content, inTurn.content, "the stored copy carries the request's own cap, verbatim");
});

test("the last assistant answer is not an empty tool-call carrier", async () => {
  // A run stopped right after a tool round leaves a carrier as the newest
  // assistant message; the parent model must still get the real answer.
  const { controller } = setup({
    chat: (messages, call) => (call === 0 ? toolCall("call-1", "read_file") : { text: "the answer" }),
  });

  controller.handleMessage({ type: "sendMessage", messageId: "m1", text: "read it" });
  await settle();

  assert.equal(controller.getLastAssistantResponse(), "the answer");
});

test("retention trims old rounds, merges its markers and keeps requests pairable", async () => {
  // Budget: 8000 - 4096 reserve = 3904 tokens. Each stored round is a
  // 4000-char result (~1000 tokens), so a few turns of rounds cannot all fit
  // and the oldest are dropped.
  const requests = [];
  const issued = [];
  const { controller, posted, sessions } = setup({
    threshold: 8000,
    chat: (messages, n) => {
      requests.push(JSON.parse(JSON.stringify(messages)));
      const id = "call-" + n;
      issued.push(id);
      return toolCall(id, "read_file");
    },
    toolResult: "z".repeat(4000),
  });

  for (let turn = 0; turn < 5; turn++) {
    controller.handleMessage({ type: "sendMessage", messageId: "m" + turn, text: "turn " + turn });
    await settle();
  }

  const stored = sessions[0].messages;
  const rounds = stored.filter((m) => m.role === "assistant" && m.tool_calls);
  assert.ok(rounds.length < issued.length, "older rounds were dropped to stay within the budget");
  assert.ok(rounds.length >= 1, "the newest round is kept");

  assert.equal(stored.filter((m) => m.notice === true).length, 1, "repeated trims merge into a single marker");

  // The user was told on the spot, not only on the next reload.
  assert.ok(
    posted.some((m) => m.type === "compactionNotice" && /removed from the transcript/.test(m.text)),
    "a notice is posted when rounds are trimmed"
  );

  // And the requests stay pairable: no orphan tool result ever reaches a
  // provider. (Both providers reject an unpaired half.) Every call also keeps
  // its one result.
  for (const request of requests) {
    const results = request.filter((m) => m.role === "tool");
    for (const tool of results) {
      const carrier = request.find(
        (m) => m.role === "assistant" && (m.tool_calls || []).some((tc) => tc.id === tool.tool_call_id)
      );
      assert.ok(carrier, "tool result " + tool.tool_call_id + " has its call");
    }
    for (const carrier of request.filter((m) => m.role === "assistant" && m.tool_calls)) {
      for (const tc of carrier.tool_calls) {
        assert.ok(
          results.some((r) => r.tool_call_id === tc.id),
          "call " + tc.id + " has its result"
        );
      }
    }
  }
});

test("a restored history shows a trimmed-rounds marker as a notice line", async () => {
  // A trimmed transcript still explains itself on reload: the marker is part
  // of the display transcript, as a notice line rather than a message.
  const { controller, posted } = setup({
    threshold: 8000,
    chat: (messages, n) => (n % 2 === 0 ? toolCall("call-" + n, "read_file") : { text: "answer " + n }),
    toolResult: "z".repeat(4000),
  });

  for (let turn = 0; turn < 6; turn++) {
    controller.handleMessage({ type: "sendMessage", messageId: "m" + turn, text: "turn " + turn });
    await settle();
  }
  controller.handleMessage({ type: "requestState" });

  const history = posted.filter((m) => m.type === "historyRestored").at(-1).messages;
  const notices = history.filter((m) => m.notice === true);
  assert.equal(notices.length, 1, "the marker survives the trip to the webview");
  assert.match(notices[0].content, /removed from the transcript/);
  assert.ok(
    history.every((m) => m.role !== "system" || m.notice === true),
    "only notice markers may be system messages in the UI history"
  );
  assert.equal(history.filter((m) => m.role === "user").length, 6, "the user's own turns all remain");
});

/** Exercise the real turn loop with deterministic job completion timing. */
function backgroundFixture(chat, decision = "allow", threshold = 300000, read = async () => "read result") {
  const requests = [];
  const jobs = new Map();
  const stopped = [];
  const executed = [];
  /** @type {Parameters<typeof import('../src/tools/background-jobs').createBackgroundJobs>[0]} */
  let callbacks;
  let nextId = 0;
  const state = setup({
    decision: /** @type {"allow"|"deny"} */ (decision),
    threshold,
    toolDefinitions: [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: {} } }],
    chat: (messages, n) => {
      requests.push(structuredClone(messages));
      return chat(n);
    },
    createBackgroundJobs: (options) => {
      callbacks = options;
      return {
        list: () => Array.from(jobs.values()),
        async reset() { jobs.clear(); callbacks?.onChange?.([]); },
        stop: (id) => {
          stopped.push(id);
          const job = jobs.get(id);
          if (!job || job.status !== "running") return false;
          jobs.set(id, { ...job, status: "stopping" });
          callbacks?.onChange?.(Array.from(jobs.values()));
          return true;
        },
        start: ({ command, timeoutSeconds }) => {
          const job = {
            id: `job-${++nextId}`, command, status: /** @type {const} */ ("running"),
            exitCode: null, elapsedSeconds: 0, timeoutSeconds,
            stdoutTail: "", stderrTail: "", stdoutTruncated: false, stderrTruncated: false,
          };
          jobs.set(job.id, job);
          return { job };
        },
      };
    },
    executeToolCall: async (name, args, _signal, _progress, options) => {
      executed.push(name);
      if (name !== "run_command") return read();
      const started = options.backgroundJobs.start({ command: args.command, timeoutSeconds: 120, cwd: "" });
      if ("error" in started) return started.error;
      callbacks?.onChange?.(options.backgroundJobs.list());
      options.onBackgroundStarted?.(started.job);
      return JSON.stringify(started.job);
    },
  });
  return {
    ...state, requests, stopped, executed,
    send: () => state.controller.handleMessage({ type: "sendMessage", messageId: "main", text: "Run the tests" }),
    finish(id = "job-1") {
      const running = jobs.get(id);
      if (!running) return;
      const job = { ...running, status: "exited", exitCode: 1, elapsedSeconds: 2, stdoutTail: "test output", stderrTail: "test failed",
        logPath: "/tmp/output.log", logIncomplete: false };
      jobs.set(id, job);
      callbacks?.onChange?.(Array.from(jobs.values()));
      callbacks?.onComplete?.(job);
    },
  };
}

function launch(id = "start") {
  return { text: "", toolCalls: [{ id, type: "function", function: { name: "run_command", arguments: '{"command":"npm test","background":true}' } }] };
}

function completionMessages(messages) {
  return messages.filter((m) => m.role === "user" && m.content.startsWith("CCE background command completion"));
}

test("a managed agent stays busy until its background jobs finish and reports the result to its caller", async () => {
  const f = backgroundFixture((n) => [
    launch("first"),
    launch("second"),
    { text: "The tests have started." },
    { text: "Both test commands exited with code 1." },
  ][n]);
  let done = false;
  const run = f.controller.runAgentTask({ task: "Run the tests and report their result" }).then((outcome) => {
    done = true;
    return outcome;
  });
  await settle();
  assert.equal(done, false);
  assert.equal(f.controller.isBusy(), true);
  assert.equal(f.requests.length, 3);
  assert.ok(f.posted.some((m) => m.type === "responseComplete" && m.keepBusy));
  assert.equal(f.posted.filter((m) => m.type === "busyChanged").at(-1)?.busy, true);

  f.finish("job-1");
  await settle();
  assert.equal(done, false, "one completion must not end the managed wait");
  assert.equal(f.requests.length, 3);
  f.finish("job-2");
  const outcome = await run;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.text, "Both test commands exited with code 1.");
  assert.equal(f.controller.getLastAssistantResponse(), outcome.text);
  assert.equal(f.controller.isBusy(), false);
  assert.equal(f.requests.length, 4);
  const finalRequest = f.requests[3];
  assert.ok(finalRequest.some((m) => m.content === "Run the tests and report their result"));
  const reports = completionMessages(finalRequest).map((m) => JSON.parse(m.content.split("\n")[1]));
  assert.deepEqual(reports.map((r) => [r.job_id, r.exit_code, r.output_log_path]), [
    ["job-1", 1, "/tmp/output.log"], ["job-2", 1, "/tmp/output.log"],
  ]);
  assert.ok(!JSON.stringify(reports).includes("test failed"), "command output must stay out of completion metadata");
  assert.ok(!f.posted.some((m) => m.type === "backgroundTurnStarted"), "the result belongs to the original managed turn");
});

test("an agent completion delivered during a tool round does not start an extra model request", async () => {
  let f;
  f = backgroundFixture((n) => {
    if (n === 0) return launch();
    return { text: "Tests failed." };
  });
  const run = f.controller.runAgentTask({ task: "Run the tests" });
  // Finish the job as soon as the launch card is shown, before the next provider request.
  f.controller.attach((m) => {
    if (m.type === "toolCall" && m.backgroundJobId) f.finish(m.backgroundJobId);
  });
  assert.equal((await run).text, "Tests failed.");
  assert.equal(f.requests.length, 2);
  assert.equal(completionMessages(f.requests[1]).length, 1);
});

test("cancelling a managed agent releases its background wait without a later automatic turn", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : { text: "Tests started." });
  const abort = new AbortController();
  const run = f.controller.runAgentTask({ task: "Run the tests", signal: abort.signal });
  await settle();
  assert.equal(f.controller.isBusy(), true);
  abort.abort();
  const outcome = await run;
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.text, "Tests started.");
  assert.equal(f.controller.isBusy(), false);
  f.finish();
  await settle();
  assert.equal(f.requests.length, 2);
  assert.ok(!f.posted.some((m) => m.type === "backgroundTurnStarted"));
});

test("an idle chat wakes on completion without rewriting the launch result or inventing a user turn", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : { text: n === 1 ? "Started" : "Tests failed" });
  f.send();
  await settle();
  assert.equal(f.requests.length, 2);
  assert.equal(f.controller.isBusy(), false);
  f.finish();
  await settle();
  assert.equal(f.requests.length, 3);
  const [notice] = completionMessages(f.requests[2]);
  const result = JSON.parse(notice.content.split("\n")[1]);
  assert.equal(result.job_id, "job-1");
  assert.equal(result.exit_code, 1);
  assert.equal(result.stdout_tail, undefined);
  assert.equal(result.stderr_tail, undefined);
  assert.equal(result.command, undefined);
  assert.equal(result.output_log_path, "/tmp/output.log");
  assert.equal(result.output_log_incomplete, false);
  // The wake turn is an ordinary turn: full history, the completion as a
  // plain user message, and the normal tool set — it can read the log.
  assert.deepEqual(f.requests[2].map((m) => m.role), ["system", "user", "assistant", "tool", "assistant", "user"]);
  assert.equal(f.requests[2][1].content, "Run the tests");
  assert.equal(f.requests[2][5].content, notice.content);
  assert.ok(Array.isArray(f.provider.toolSets[2]) && f.provider.toolSets[2].length > 0, "the wake turn is offered tools");
  assert.equal(f.posted.filter((m) => m.type === "backgroundTurnStarted").length, 1);
  const announced = f.posted.filter((m) => m.type === "userMessage" && m.synthetic);
  assert.equal(announced.length, 1, "the notice is shown in the live pane as a user bubble");
  assert.equal(announced[0].text, notice.content);
  assert.match(announced[0].messageId, /^background-/);
  f.controller.handleMessage({ type: "requestState" });
  const restored = f.posted.filter((m) => m.type === "historyRestored").at(-1).messages;
  assert.deepEqual(restored.filter((m) => m.role === "user").map((m) => [m.content, m.synthetic === true]), [
    ["Run the tests", false],
    [notice.content, true],
  ]);
  assert.ok(!f.sessions[0].messages.some((m) => m.role === "background_completion"));
  const history = f.posted.filter((m) => m.type === "historyRestored").at(-1).messages;
  const [card] = history.filter((m) => m.role === "background_job");
  assert.equal(card.job.id, "job-1");
  assert.equal(card.job.status, "exited");
  assert.equal(card.job.stderrTail, "test failed");
  assert.equal(f.posted.find((m) => m.type === "toolCall").backgroundJobId, card.job.id);
  assert.ok(!f.requests[2].some((m) => m.role === "background_job_cards"));
  assert.equal(f.sessions[0].messages.find((m) => m.role === "background_job_cards").backgroundJobCards[0].job.exitCode, 1);
});

test("a completion while busy joins the next tool round after every tool result", async () => {
  let release;
  const busy = new Promise((resolve) => { release = resolve; });
  const f = backgroundFixture((n) => n === 0 ? launch() : n === 1 ? busy : { text: "Done" });
  f.send();
  await settle();
  f.finish();
  await settle();
  assert.equal(f.requests.length, 2);
  release(toolCall("read", "read_file"));
  await settle();
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.requests[2].slice(-3).map((m) => m.role), ["assistant", "tool", "user"]);
  assert.equal(completionMessages(f.requests[2]).length, 1);
  assert.ok(!f.posted.some((m) => m.type === "backgroundTurnStarted"));
});

test("a completion is saved while a tool round is open without replacing the eventual tool result", async () => {
  let release;
  const pendingRead = new Promise((resolve) => { release = resolve; });
  const f = backgroundFixture((n) => n === 0 ? launch() : n === 1 ? toolCall("read", "read_file") : { text: "Done" }, "allow", 300000, () => pendingRead);
  f.send();
  await settle();
  assert.deepEqual(f.executed, ["run_command", "read_file"]);
  f.finish();
  await settle();
  assert.equal(f.controller.isBusy(), true);
  assert.equal(f.sessions[0].messages.find((m) => m.role === "background_job_cards").backgroundJobCards[0].job.exitCode, 1);
  assert.equal(f.sessions[0].messages.filter((m) => m.tool_call_id === "read").length, 1);
  release("actual file output");
  await settle();
  for (const messages of [f.sessions[0].messages, f.requests[2]]) {
    const results = messages.filter((m) => m.tool_call_id === "read");
    assert.equal(results.length, 1);
    assert.equal(results[0].content, "actual file output");
  }
});

test("completion during the final response waits, then wakes in one batched follow-up", async () => {
  let release;
  const busy = new Promise((resolve) => { release = resolve; });
  const f = backgroundFixture((n) => n === 0 ? launch() : n === 1 ? launch("second") : n === 2 ? busy : { text: "Done" });
  f.send();
  await settle();
  f.finish();
  f.finish("job-2");
  await settle();
  assert.equal(f.requests.length, 3);
  release({ text: "Started both" });
  await settle();
  assert.equal(f.requests.length, 4);
  assert.equal(completionMessages(f.requests[3]).length, 2);
  assert.equal(f.posted.filter((m) => m.type === "backgroundTurnStarted").length, 1);
});

test("chat Stop suppresses a wake but the job can finish and its result reaches the next user turn", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : { text: "Answer" });
  f.send();
  await settle();
  f.controller.handleMessage({ type: "cancelMessage" });
  f.finish();
  await settle();
  assert.equal(f.requests.length, 2);
  assert.equal(f.posted.filter((m) => m.type === "backgroundJobsChanged").at(-1).jobs[0].status, "exited");
  assert.equal(f.sessions[0].messages.find((m) => m.role === "background_job_cards").backgroundJobCards[0].job.status, "exited");
  f.controller.handleMessage({ type: "sendMessage", messageId: "next", text: "How did it go?" });
  await settle();
  assert.equal(completionMessages(f.requests[2]).length, 1);
  assert.ok(!f.posted.some((m) => m.type === "backgroundTurnStarted"));
});

test("reset on session change or disposal discards a queued wake and removes jobs", async () => {
  for (const action of ["newSession", "dispose"]) {
    const f = backgroundFixture((n) => n === 0 ? launch() : { text: "Started" });
    f.send();
    await settle();
    f.finish(); // queues a wake, but it cannot run against a different session
    if (action === "dispose") f.controller.dispose();
    else f.controller.handleMessage({ type: action });
    await settle();
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.posted.filter((m) => m.type === "backgroundJobsChanged").at(-1).jobs, []);
  }
});

test("a completion wake turn is an ordinary turn: it can call tools and its reply becomes history", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : n === 2 ? toolCall("r1", "read_file")
    : n === 3 ? { text: "The log shows test output." } : { text: "Started" });
  f.send();
  await settle();
  f.finish();
  await settle();
  assert.equal(f.requests.length, 4);
  assert.ok(Array.isArray(f.provider.toolSets[2]) && f.provider.toolSets[2].length > 0, "tools are offered");
  assert.deepEqual(f.executed, ["run_command", "read_file"], "the wake turn can read the log");
  assert.equal(f.requests[3].find((m) => m.role === "tool" && m.tool_call_id === "r1").content, "read result");
  f.controller.handleMessage({ type: "sendMessage", messageId: "next", text: "How did it go?" });
  await settle();
  assert.equal(completionMessages(f.requests[4]).length, 1);
  const replayed = f.requests[4].filter((m) => m.role === "assistant" && typeof m.content === "string").map((m) => m.content);
  assert.deepEqual(replayed, ["Started", "The log shows test output."], "the wake reply is replayed as history");
  assert.equal(f.sessions[0].messages.filter((m) => m.role === "background_followup").length, 0);
});

test("a webview send racing an automatic wake is rejected by submission ID", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : { text: "Done" });
  f.send();
  await settle();
  assert.deepEqual(f.posted.find((m) => m.type === "sendAccepted"), { type: "sendAccepted", messageId: "main" });
  f.finish();
  await Promise.resolve(); // the wake claims the turn before its provider call
  f.controller.handleMessage({ type: "sendMessage", messageId: "racing", text: "unsent" });
  await settle();
  assert.match(f.posted.find((m) => m.type === "sendRejected" && m.messageId === "racing").reason, /Wait for the current response/);
  assert.ok(!f.sessions[0].messages.some((m) => m.id === "racing"));
  assert.equal(f.requests.length, 3);
});

test("completed jobs survive switching back without restoring a wake or legacy raw output", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : { text: "Done" });
  f.send();
  await settle();
  f.controller.handleMessage({ type: "cancelMessage" });
  f.finish();
  const sessionId = f.sessions[0].id;
  f.controller.handleMessage({ type: "newSession" });
  await settle();
  f.sessions[0].messages.push({ role: "background_completion", content: "legacy raw output" });
  f.controller.handleMessage({ type: "switchSession", sessionId });
  await settle();
  assert.equal(f.requests.length, 2);
  f.controller.handleMessage({ type: "sendMessage", messageId: "next", text: "How did it go?" });
  await settle();
  const [notice] = completionMessages(f.requests[2]);
  assert.match(notice.content, /\/tmp\/output\.log/);
  assert.ok(!JSON.stringify(f.requests[2]).includes("legacy raw output"));
  assert.ok(!f.posted.some((m) => m.type === "backgroundTurnStarted"));
});

test("editing a user turn stops only its jobs and suppresses their completions", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : n === 2 ? launch("latest") : { text: "Done" });
  f.send();
  await settle();
  f.controller.handleMessage({ type: "sendMessage", messageId: "second", text: "Start another" });
  await settle();
  const turn = f.sessions[0].messages.find((m) => m.id === "second");
  const cards = f.sessions[0].messages.flatMap((m) => m.backgroundJobCards || []);
  assert.ok(turn.turnId);
  assert.equal(cards[1].turnId, turn.turnId);
  assert.notEqual(cards[0].turnId, turn.turnId);
  f.controller.handleMessage({ type: "sendMessage", messageId: "revision", editingId: "second", text: "Never mind" });
  await settle();
  assert.deepEqual(f.stopped, ["job-2"]);
  const history = f.posted.filter((m) => m.type === "historyRestored").at(-1);
  assert.deepEqual(history.jobs.map((job) => job.id), ["job-1"]);
  assert.deepEqual(history.messages.filter((m) => m.role === "background_job").map((m) => m.job.id), ["job-1"]);
  assert.notEqual(f.sessions[0].messages.find((m) => m.id === "second").turnId, turn.turnId);
  f.finish("job-2");
  await settle();
  assert.ok(!f.posted.some((m) => m.type === "backgroundTurnStarted"));
  f.finish("job-1");
  await settle();
  assert.match(completionMessages(f.requests.at(-1))[0].content, /job-1/);
});

test("a completion report is ordinary history for the budget guard", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : { text: "Done" }, "allow", 4260);
  f.send();
  await settle();
  f.controller.handleMessage({ type: "cancelMessage" });
  f.finish();
  f.controller.handleMessage({ type: "sendMessage", messageId: "next", text: "x".repeat(380) });
  await settle();
  // The report is a normal user message now: the guard sees it and refuses to
  // send a doomed oversized request instead of silently dropping it.
  assert.equal(f.requests.length, 2);
  assert.ok(f.posted.some((m) => m.type === "contextStopped"));
  const stored = f.sessions[0].messages;
  assert.equal(stored.filter((m) => m.synthetic === true).length, 1);
  assert.equal(stored.find((m) => m.role === "background_job_cards").backgroundJobCards[0].job.exitCode, 1);
});

test("a completion notice is written once and stays in place across later turns", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : n === 1 ? { text: "Started" } : { text: "Answer " + n });
  f.send();
  await settle();
  f.finish();
  await settle();
  assert.equal(f.requests.length, 3);
  assert.equal(completionMessages(f.requests[2]).length, 1, "the wake turn is the first request carrying the report");

  f.controller.handleMessage({ type: "sendMessage", messageId: "follow-up-1", text: "follow-up one" });
  await settle();
  f.controller.handleMessage({ type: "sendMessage", messageId: "follow-up-2", text: "follow-up two" });
  await settle();

  const latest = f.requests.at(-1);
  assert.equal(completionMessages(latest).length, 1, "later turns replay the report as history, never re-append it");
  const contents = latest.map((m) => m.content);
  const reportAt = contents.findIndex((c) => typeof c === "string" && c.startsWith("CCE background command completion"));
  assert.ok(reportAt > 0, "the report keeps its point in history");
  assert.ok(reportAt < contents.indexOf("follow-up one"), "the report precedes everything said after it");
  assert.ok(reportAt < contents.indexOf("follow-up two"));
  assert.ok(!f.requests[3].some((m) => m.content === "follow-up two"), "the report is not duplicated");
  assert.equal(f.sessions[0].messages.filter((m) => m.synthetic === true).length, 1);
  assert.equal(f.sessions[0].messages.filter((m) => m.role === "background_followup").length, 0,
    "the wake reply is ordinary assistant history now");
});

test("a completion notice is not repeated across the tool rounds of one turn", async () => {
  let f;
  f = backgroundFixture((n) => n === 0 ? launch() : n === 1 ? (f.finish(), toolCall("r1", "read_file")) : n === 2 ? toolCall("r2", "read_file") : { text: "Done" });
  f.send();
  await settle();
  assert.equal(f.requests.length, 4);
  assert.equal(completionMessages(f.requests[2]).length, 1, "delivered at the first request boundary after the completion");
  assert.equal(completionMessages(f.requests[3]).length, 1, "the next round carries it from history, not as a second copy");
  const third = f.requests[3];
  const reportAt = third.findIndex((m) => typeof m.content === "string" && m.content.startsWith("CCE background command completion"));
  assert.equal(third[reportAt - 1].role, "tool", "the report follows the tool result that preceded it");
  assert.equal(third[reportAt + 1].role, "assistant", "and precedes the next round, never splitting a call from its result");
  assert.equal(f.sessions[0].messages.filter((m) => m.synthetic === true).length, 1);
});

test("reopening a session after a reported completion does not issue the notice again", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : { text: "Done" });
  f.send();
  await settle();
  f.finish();
  await settle();
  assert.equal(f.requests.length, 3);
  const sessionId = f.sessions[0].id;
  f.controller.handleMessage({ type: "newSession" });
  await settle();
  f.controller.handleMessage({ type: "switchSession", sessionId });
  await settle();
  assert.equal(f.requests.length, 3, "reopening does not resume work by itself");
  f.controller.handleMessage({ type: "sendMessage", messageId: "next", text: "How did it go?" });
  await settle();
  assert.equal(completionMessages(f.requests[3]).length, 1);
  assert.equal(f.posted.filter((m) => m.type === "backgroundTurnStarted").length, 1);
  assert.equal(f.sessions[0].messages.filter((m) => m.synthetic === true).length, 1);
});

test("a denied background command creates neither a job nor a completion follow-up", async () => {
  const f = backgroundFixture((n) => n === 0 ? launch() : { text: "Denied" }, "deny");
  f.send();
  await settle();
  f.finish();
  await settle();
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].find((m) => m.role === "tool").content, /denied approval/);
  assert.ok(!f.posted.some((m) => m.type === "backgroundTurnStarted"));
});

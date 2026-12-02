import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { createProvider } from "../src/di/provider.js";
import { runAgent } from "../src/di/agent.js";
import { createWorkspaceTools } from "../src/di/workspace.js";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tool = {
  name: "inspect_route", description: "Inspect a named route without changing it.",
  parameters: { type: "object", properties: { route: { type: "string" } }, required: ["route"], additionalProperties: false },
};
const call = { id: "call_1", name: tool.name, arguments: { route: "/" } };
const chatCall = { id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } };
const fixtures = {
  "chat-completions": [
    { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, reasoning_content: "opaque-provider-state", tool_calls: [chatCall] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Route inspected." } }], usage: { prompt_tokens: 20, completion_tokens: 3 } },
  ],
  responses: [
    { status: "completed", output: [{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-provider-state" }, { type: "function_call", id: "fc_1", call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments), status: "completed" }], usage: { input_tokens: 10, output_tokens: 5 } },
    { status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Route inspected." }] }], usage: { input_tokens: 20, output_tokens: 3 } },
  ],
  anthropic: [
    { role: "assistant", stop_reason: "tool_use", content: [{ type: "thinking", thinking: "opaque-provider-state", signature: "signed-state" }, { type: "tool_use", id: call.id, name: call.name, input: call.arguments }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7 } },
    { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Route inspected." }], usage: { input_tokens: 20, output_tokens: 3 } },
  ],
};

function mockProvider(protocol, replies = fixtures[protocol], config = {}) {
  const requests = [];
  const provider = createProvider({ protocol, model: "chosen-model", baseURL: "https://provider.example/v1", apiKey: "test-secret", ...config }, {
    fetchImpl: async (url, options) => {
      requests.push({ url, ...options, body: JSON.parse(options.body) });
      const reply = replies[requests.length - 1];
      assert.ok(reply, "unexpected extra provider request");
      return reply instanceof Response ? reply : Response.json(reply);
    },
  });
  return { provider, requests };
}

export function registerDiTests(test) {

  test("DI retries transient provider failures without replaying partial output", async () => {
    const reply = { role: "assistant", content: "done", toolCalls: [], usage: {} };
    const run = async ({ failures, error, retries = 2, emitText = false }) => {
      let calls = 0;
      const retried = [];
      const provider = {
        complete: async ({ onText }) => {
          calls++;
          if (calls <= failures) { if (emitText) onText?.("partial"); throw error; }
          return reply;
        },
      };
      const result = await runAgent({
        provider, prompt: "go", tools: [], authorize: () => true,
        maxProviderRetries: retries, onEvent: event => { if (event.type === "retry") retried.push(event.attempt); },
      }).then(() => null, failure => failure);
      return { calls, retried, error: result };
    };

    // A rate limit or dropped socket is retried with the same request.
    const limited = await run({ failures: 1, error: new Error("DI: provider HTTP 429; check endpoint, model, authentication and quota") });
    assert.equal(limited.calls, 2);
    assert.deepEqual(limited.retried, [1]);
    assert.equal(limited.error, null);

    const reset = await run({ failures: 2, error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    assert.equal(reset.calls, 3);
    assert.deepEqual(reset.retried, [1, 2]);

    // Authentication and other real failures surface immediately.
    const rejected = await run({ failures: 1, error: new Error("DI: provider HTTP 401; check endpoint, model, authentication and quota") });
    assert.equal(rejected.calls, 1);
    assert.match(rejected.error.message, /401/);

    // Retries are bounded rather than looping.
    const exhausted = await run({ failures: 9, error: Object.assign(new Error("boom"), { code: "ETIMEDOUT" }) });
    assert.equal(exhausted.calls, 3);
    assert.match(exhausted.error.message, /boom/);

    // Text already streamed to the user is never produced twice.
    const streamed = await run({ failures: 1, error: Object.assign(new Error("late"), { code: "ECONNRESET" }), emitText: true });
    assert.equal(streamed.calls, 1, "a partially streamed turn is not retried");
    assert.deepEqual(streamed.retried, []);
  });

  test("DI bounded correction preserves native tool history and requires fresh approval across protocols", async () => {
    for (const protocol of Object.keys(fixtures)) {
      const invalid = structuredClone(fixtures[protocol][0]);
      const corrected = structuredClone(fixtures[protocol][0]);
      if (protocol === "chat-completions") {
        invalid.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({ route: "private-argument" });
        corrected.choices[0].message.tool_calls[0].id = "corrected";
      } else if (protocol === "responses") {
        invalid.output[1].arguments = JSON.stringify({ route: "private-argument" });
        corrected.output[1].call_id = "corrected";
        corrected.output[1].id = "fc_corrected";
      } else {
        invalid.content[1].input = { route: "private-argument" };
        corrected.content[1].id = "corrected";
      }
      for (const approved of [true, false]) {
        const { provider, requests } = mockProvider(protocol, [invalid, corrected, fixtures[protocol][1]]);
        const approvals = [];
        const events = [];
        let executed = 0;
        const result = await runAgent({ provider, prompt: "inspect", maxValidationRetries: 1,
          tools: [{ ...tool, validate: args => args.route === "/", validationIssue: () => "private-diagnostic", execute: () => { executed++; return "ok"; } }],
          authorize: requested => { approvals.push(requested.id); return approved; }, onEvent: event => events.push(event),
        });
        assert.equal(requests.length, 3);
        assert.equal(result.toolCalls, 2);
        assert.deepEqual(approvals, ["corrected"]);
        assert.equal(executed, approved ? 1 : 0);
        const feedback = result.messages.find(message => message.role === "tool");
        assert.equal(feedback.isError, true);
        assert.match(feedback.content, /No tools in this batch executed/);
        assert.doesNotMatch(feedback.content, /private-/);
        assert.doesNotMatch(JSON.stringify(events), /private-/);
        assert.ok(events.some(event => event.type === "tool-validation" && event.issue === "schema"));
      }
    }
  });

  test("DI correction rejects entire batches and remains bounded by retries, call IDs, budgets and cancellation", async () => {
    let executed = 0;
    let authorized = 0;
    const tools = [{ ...tool, validate: args => args.route === "/", validationIssue: () => "fields", execute: () => executed++ }];
    const options = { prompt: "inspect", tools, maxValidationRetries: 1, authorize: () => { authorized++; return true; } };
    let turns = 0;
    const provider = { complete: async () => ({ role: "assistant", content: "", toolCalls: [
      { ...call, id: `valid-${++turns}` }, { ...call, id: `invalid-${turns}`, arguments: {} },
    ] }) };
    await assert.rejects(runAgent({ ...options, provider }), { code: "DI_TOOL_ARGUMENTS_FIELDS", toolName: tool.name });
    assert.equal(turns, 2);
    assert.equal(executed, 0);
    assert.equal(authorized, 0);
    turns = 0;
    await assert.rejects(runAgent({ ...options, provider, maxToolCalls: 2 }), /tool call limit/);
    assert.equal(executed, 0);
    const repeated = { complete: async () => ({ role: "assistant", content: "", toolCalls: [{ ...call, arguments: {} }] }) };
    await assert.rejects(runAgent({ ...options, provider: repeated }), /repeated tool call ID/);
    await assert.rejects(runAgent({ ...options, provider: repeated, maxToolResultBytes: 1 }), /tool result exceeded/);
    const controller = new AbortController();
    turns = 0;
    await assert.rejects(runAgent({ ...options, provider, signal: controller.signal, onEvent: event => { if (event.type === "tool-validation") controller.abort(); } }), { name: "AbortError" });
    assert.equal(turns, 1);
    assert.equal(executed, 0);
    assert.equal(authorized, 0);
    for (const value of [-1, 1.5, "1", null]) await assert.rejects(runAgent({ ...options, provider, maxValidationRetries: value }), /maxValidationRetries/);
  });

  test("DI workspace validation reports fixed reasons and advertises write limits without exposing arguments", () => {
    const root = mkdtempSync(join(tmpdir(), "niral-di-validation-"));
    try {
      mkdirSync(join(root, "app"));
      const tools = createWorkspaceTools({ root: join(root, "app"), home: join(root, "home") });
      const writer = tools.find(item => item.name === "write_file");
      const valid = { path: "routes/index.niral", content: "<h1>Test</h1>", expectedHash: null };
      const cases = [
        [{}, "fields"],
        [{ ...valid, unexpected: "secret" }, "fields"],
        [{ ...valid, path: "/private/secret.niral" }, "path"],
        [{ ...valid, path: "../secret.niral" }, "path"],
        [{ ...valid, path: ".env" }, "path"],
        [{ ...valid, path: "images/photo.jpg" }, "file_type"],
        [{ ...valid, content: "secret\0" }, "content"],
        [{ ...valid, content: "x".repeat(24577) }, "content_size"],
        [{ ...valid, content: "\u00e9".repeat(12289) }, "content_size"],
        [{ ...valid, expectedHash: "secret" }, "hash"],
      ];
      for (const [args, issue] of cases) {
        assert.equal(writer.validate(args), false);
        assert.equal(writer.validationIssue(args), issue);
      }
      assert.equal(writer.validate({ ...valid, content: "x".repeat(24576) }), true);
      assert.equal(writer.validationIssue(valid), null);
      assert.equal(writer.parameters.properties.content.maxLength, 24576);
      assert.match(writer.parameters.properties.content.description, /24576 bytes/);
      assert.equal(tools.find((tool) => tool.name === "list_files").validate({ path: "." }), true);
      assert.equal(tools.find((tool) => tool.name === "read_file").validationIssue({ path: "." }), "file_type");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("DI streams public text across HTTP protocols and rejects truncated tool streams", async () => {
    const text = "Hello \u00e9";
    const streams = {
      "chat-completions": [
        { choices: [{ index: 0, delta: { role: "assistant", content: "Hello " } }] },
        { choices: [{ index: 0, delta: { content: "\u00e9", reasoning_content: "private reasoning" }, finish_reason: "stop" }] },
        "[DONE]",
      ],
      responses: [
        { type: "response.output_text.delta", delta: "Hello " },
        { type: "response.output_text.delta", delta: "\u00e9" },
        { type: "response.completed", response: { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } },
      ],
      anthropic: [
        { type: "message_start", message: { role: "assistant", content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "\u00e9" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ],
    };
    const streamResponse = events => {
      const bytes = Buffer.from(events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\r\n\r\n`).join(""));
      let offset = 0;
      return new Response(new ReadableStream({ pull(controller) { if (offset === bytes.length) controller.close(); else controller.enqueue(bytes.subarray(offset, ++offset)); } }), { headers: { "content-type": "text/event-stream" } });
    };
    for (const [protocol, events] of Object.entries(streams)) {
      const chunks = [];
      const { provider, requests } = mockProvider(protocol, [streamResponse(events)]);
      const result = await provider.complete({ messages: [], onText: chunk => chunks.push(chunk) });
      assert.equal(requests[0].body.stream, true);
      assert.deepEqual(chunks, ["Hello ", "\u00e9"]);
      assert.equal(result.content, text);
      await assert.rejects(mockProvider(protocol, [streamResponse(events.slice(0, -1))]).provider.complete({ messages: [], onText() {} }), { code: "DI_RESPONSE_INCOMPLETE" });
      const fallback = await mockProvider(protocol, [fixtures[protocol][1]]).provider.complete({ messages: [], onText() {} });
      assert.equal(fallback.content, "Route inspected.");
    }
    const toolStreams = {
      "chat-completions": [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: '{"route":' } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"/"}' } }], reasoning_content: "opaque-state" }, finish_reason: "tool_calls" }] },
        "[DONE]",
      ],
      responses: [
        { type: "response.output_item.added", item: { type: "function_call", name: call.name } },
        { type: "response.function_call_arguments.delta", delta: '{"route":' },
        { type: "response.completed", response: fixtures.responses[0] },
      ],
      anthropic: [
        { type: "message_start", message: { role: "assistant", content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"route":' } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"/"}' } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" } },
        { type: "message_stop" },
      ],
    };
    for (const [protocol, events] of Object.entries(toolStreams)) {
      const activity = [];
      let executed = 0;
      const { provider } = mockProvider(protocol, [streamResponse(events), streamResponse(streams[protocol])]);
      const result = await runAgent({ provider, prompt: "inspect", onEvent: event => activity.push(event), authorize: () => true,
        tools: [{ ...tool, validate: args => args.route === "/", execute: () => { executed++; return "Source read"; } }] });
      assert.equal(executed, 1);
      assert.equal(result.text, text);
      assert.ok(activity.some(event => event.type === "tool-input" && event.name === call.name));
      assert.equal(JSON.stringify(activity).includes("opaque-state"), false);
      await assert.rejects(mockProvider(protocol, [streamResponse(events)], { maxResponseBytes: 32 }).provider.complete({ messages: [], onText() {} }), /byte limit/);
    }
    const partial = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: '{"route":' } }] } }] };
    let executed = false;
    await assert.rejects(runAgent({ provider: mockProvider("chat-completions", [streamResponse([partial])]).provider, prompt: "inspect", onEvent() {}, authorize: () => true, tools: [{ ...tool, validate: () => true, execute: () => { executed = true; } }] }), { code: "DI_RESPONSE_INCOMPLETE" });
    assert.equal(executed, false);
  });

  test("DI emits live text and ordered tool progress without exposing tool results", async () => {
    const events = [];
    let turn = 0;
    const provider = { complete: async ({ onText }) => {
      turn++;
      onText("Inspecting");
      assert.equal(events.at(-1).type, "text-delta");
      return { role: "assistant", content: "Inspecting", toolCalls: turn === 1 ? [call] : [] };
    } };
    await runAgent({ provider, prompt: "inspect", onEvent: event => events.push(event), authorize: () => true,
      tools: [{ ...tool, validate: () => true, execute: () => { assert.equal(events.at(-1).type, "tool-start"); return "private tool output"; } }] });
    assert.deepEqual(events.map(event => event.type), ["turn-start", "text-delta", "assistant", "tool-start", "tool-end", "turn-start", "text-delta", "assistant"]);
    assert.equal(events[4].isError, false);
    assert.equal(JSON.stringify(events).includes("private tool output"), false);
  });

  test("DI output budgets default to room for a multi-file change and accept explicit overrides", async () => {
    const fields = { "chat-completions": "max_completion_tokens", responses: "max_output_tokens", anthropic: "max_tokens" };
    for (const [protocol, field] of Object.entries(fields)) {
      // Every protocol gets the same budget: a coding agent writes whole files,
      // and a provider default of a few thousand tokens truncates mid-change.
      const defaults = mockProvider(protocol);
      await defaults.provider.complete({ messages: [] });
      assert.equal(defaults.requests[0].body[field], 16384);
      const custom = mockProvider(protocol, undefined, { maxOutputTokens: 32768 });
      await custom.provider.complete({ messages: [] });
      assert.equal(custom.requests[0].body[field], 32768);
      for (const value of [null, 0, -1, 1.5, "8192", Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => mockProvider(protocol, undefined, { maxOutputTokens: value }), /maxOutputTokens must be a positive integer/);
      }
    }
  });

  test("DI adapters preserve multiple call IDs and group Claude tool results", async () => {
    for (const protocol of Object.keys(fixtures)) {
      const replies = structuredClone(fixtures[protocol]);
      if (protocol === "chat-completions") replies[0].choices[0].message.tool_calls.push({ ...chatCall, id: "call_2" });
      else if (protocol === "responses") replies[0].output.push({ ...replies[0].output[1], id: "fc_2", call_id: "call_2" });
      else replies[0].content.push({ ...replies[0].content[1], id: "call_2" });
      const { provider, requests } = mockProvider(protocol, replies);
      const approved = [];
      const result = await runAgent({ provider, prompt: "inspect", tools: [{ ...tool, validate: () => true, execute: () => "ok" }], authorize: (requested) => { approved.push(requested.id); return true; } });
      assert.deepEqual(approved, ["call_1", "call_2"]);
      assert.equal(result.toolCalls, 2);
      if (protocol === "anthropic") assert.deepEqual(requests[1].body.messages.at(-1).content.map((block) => block.tool_use_id), approved);
      else if (protocol === "responses") assert.deepEqual(requests[1].body.input.slice(-2).map((item) => item.call_id), approved);
      else assert.deepEqual(requests[1].body.messages.slice(-2).map((item) => item.tool_call_id), approved);
    }
  });

  test("DI adapters expose refusals and reject protocol mismatches", async () => {
    const refusals = {
      "chat-completions": { choices: [{ finish_reason: "stop", message: { role: "assistant", content: null, refusal: "Cannot help." } }] },
      responses: { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "Cannot help." }] }] },
      anthropic: { role: "assistant", stop_reason: "refusal", content: [{ type: "text", text: "Cannot help." }] },
    };
    for (const [protocol, reply] of Object.entries(refusals)) {
      const result = await runAgent({ provider: mockProvider(protocol, [reply]).provider, prompt: "inspect" });
      assert.equal(result.refused, true);
      assert.equal(result.toolCalls, 0);
      assert.equal(result.text, "Cannot help.");
    }
    const first = await mockProvider("responses").provider.complete({ messages: [] });
    await assert.rejects(mockProvider("anthropic").provider.complete({ messages: [first] }), /different provider protocol/);
  });

  test("DI network timeout, cancellation, broken streams and JSON errors are bounded and redacted", async () => {
    const config = { protocol: "chat-completions", baseURL: "https://provider.example/v1", model: "chosen-model", apiKey: "test-secret", timeoutMs: 10 };
    const request = { messages: [{ role: "user", content: "inspect" }] };
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      const timed = createProvider(config, { fetchImpl: async (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })) });
      await assert.rejects(timed.complete(request), /timed out/);
      const aborted = new AbortController();
      const cancelled = createProvider(config, { fetchImpl: async () => { aborted.abort(); throw new Error("test-secret"); } });
      await assert.rejects(cancelled.complete({ ...request, signal: aborted.signal }), { name: "AbortError" });
      const network = createProvider(config, { fetchImpl: async () => { throw new Error("test-secret"); } });
      await assert.rejects(network.complete(request), (error) => /connection failed/.test(error.message) && !error.message.includes("test-secret"));
      const broken = new Response(new ReadableStream({ start(controller) { controller.error(new Error("test-secret")); } }));
      await assert.rejects(mockProvider("chat-completions", [broken]).provider.complete(request), /DI_RESPONSE_/);
      await assert.rejects(mockProvider("chat-completions", [new Response("test-secret")]).provider.complete(request), /DI_RESPONSE_/);
    } finally { clearTimeout(keepAlive); }
  });

  for (const protocol of Object.keys(fixtures)) {
    test(`DI ${protocol}: shared agent validates, approves and executes tools`, async () => {
      const { provider } = mockProvider(protocol);
      const executed = [];
      const result = await runAgent({
        provider, prompt: "Inspect the home route.",
        tools: [{ ...tool, validate: (args) => args.route === "/", execute: (args) => { executed.push(args); return { route: "/" }; } }],
        authorize: (requested) => requested.name === tool.name,
      });
      assert.equal(result.text, "Route inspected.");
      assert.equal(result.turns, 2);
      assert.equal(result.toolCalls, 1);
      assert.deepEqual(executed, [{ route: "/" }]);
      assert.deepEqual(result.usage.map((usage) => usage.inputTokens), [10, 20]);
    });
  }

  test("DI agent defaults to denial and does not expose tool exceptions", async () => {
    let executed = 0;
    const tools = [{ ...tool, validate: () => true, execute: () => { executed++; throw new Error("private-file-content"); } }];
    const denied = await runAgent({ provider: mockProvider("anthropic").provider, prompt: "inspect", tools });
    assert.equal(executed, 0);
    assert.equal(denied.messages[2].isError, true);
    assert.match(denied.messages[2].content, /declined this call/);
    const failed = await runAgent({ provider: mockProvider("anthropic").provider, prompt: "inspect", tools, authorize: () => true });
    assert.equal(executed, 1);
    assert.equal(failed.messages[2].isError, true);
    assert.ok(!JSON.stringify(failed).includes("private-file-content"));
  });

  test("DI agent preflights the entire batch before executing any tool", async () => {
    let executed = 0;
    const tools = [{ ...tool, validate: (args) => args.route === "/", execute: () => executed++ }];
    const options = { prompt: "inspect", tools, authorize: () => true };
    for (const badCall of [{ ...call, id: "call_2", name: "unknown" }, { ...call, id: "call_2", arguments: { route: 12 } }, call]) {
      const provider = { complete: async () => ({ role: "assistant", content: "", toolCalls: [call, badCall] }) };
      await assert.rejects(runAgent({ ...options, provider }), /DI:/);
      assert.equal(executed, 0);
    }
    await assert.rejects(runAgent({ ...options, provider: mockProvider("chat-completions").provider, tools: [{ ...tool, execute: () => executed++ }] }), /validator/);
    await assert.rejects(runAgent({ ...options, provider: mockProvider("chat-completions").provider, tools: [{ ...tools[0], validate: () => "yes" }] }), /invalid tool arguments/);
    assert.equal(executed, 0);
  });

  test("DI agent enforces turn, call, repeated-ID and result limits", async () => {
    let executed = 0;
    const tools = [{ ...tool, validate: () => true, execute: () => { executed++; return "a long tool result"; } }];
    const options = { prompt: "inspect", tools, authorize: () => true };
    await assert.rejects(runAgent({ ...options, provider: mockProvider("chat-completions").provider, maxTurns: 1 }), /turn limit/);
    assert.equal(executed, 0);
    const twoCalls = { complete: async () => ({ role: "assistant", content: "", toolCalls: [call, { ...call, id: "call_2" }] }) };
    await assert.rejects(runAgent({ ...options, provider: twoCalls, maxToolCalls: 1 }), /call limit/);
    assert.equal(executed, 0);
    const repeated = { complete: async () => ({ role: "assistant", content: "", toolCalls: [call] }) };
    await assert.rejects(runAgent({ ...options, provider: repeated }), /repeated tool call/);
    assert.equal(executed, 1);
    await assert.rejects(runAgent({ ...options, provider: mockProvider("chat-completions").provider, maxToolResultBytes: 5 }), /result exceeded/);
    assert.equal(executed, 2);
  });

  test("DI agent cancellation and deadlines stop subsequent execution", async () => {
    let executed = 0;
    const controller = new AbortController();
    const tools = [{ ...tool, validate: () => true, execute: () => executed++ }];
    await assert.rejects(runAgent({ provider: mockProvider("chat-completions").provider, prompt: "inspect", tools, signal: controller.signal, authorize: () => { controller.abort(); return true; } }), { name: "AbortError" });
    assert.equal(executed, 0);
    await assert.rejects(runAgent({ provider: { complete: () => new Promise(() => {}) }, prompt: "inspect", timeoutMs: 10 }), { name: "TimeoutError" });
    await assert.rejects(runAgent({ provider: mockProvider("chat-completions").provider, prompt: "inspect", tools, authorize: () => new Promise(() => {}), timeoutMs: 10 }), { name: "TimeoutError" });
    assert.equal(executed, 0);
  });

  for (const protocol of Object.keys(fixtures)) {
    test(`DI ${protocol}: tool round-trip preserves wire history and usage`, async () => {
      const { provider, requests } = mockProvider(protocol);
      const messages = [{ role: "user", content: "Inspect the home route." }];
      const first = await provider.complete({ system: "Niral DI", messages, tools: [tool] });
      assert.deepEqual(first.toolCalls, [call]);
      assert.equal(first.usage.inputTokens, 10);
      messages.push(first, { role: "tool", callId: call.id, content: "Home route found.", isError: false });
      const final = await provider.complete({ system: "Niral DI", messages, tools: [tool] });
      assert.equal(final.content, "Route inspected.");
      assert.equal(final.usage.outputTokens, 3);
      assert.equal(requests[0].body.model, "chosen-model");
      assert.equal(requests[0].redirect, "error");
      assert.ok(!JSON.stringify(requests[0].body).includes("test-secret"));
      assert.ok(JSON.stringify(requests[1].body).includes("opaque-provider-state"));
      if (protocol === "chat-completions") {
        assert.equal(requests[0].url, "https://provider.example/v1/chat/completions");
        assert.deepEqual(requests[0].body.tools[0].function.parameters, tool.parameters);
        assert.deepEqual(requests[1].body.messages.at(-1), { role: "tool", tool_call_id: call.id, content: "Home route found." });
      } else if (protocol === "responses") {
        assert.equal(requests[0].url, "https://provider.example/v1/responses");
        assert.equal(requests[0].body.store, false);
        assert.deepEqual(requests[0].body.include, ["reasoning.encrypted_content"]);
        assert.deepEqual(requests[1].body.input.at(-1), { type: "function_call_output", call_id: call.id, output: "Home route found." });
      } else {
        assert.equal(requests[0].url, "https://provider.example/v1/messages");
        assert.equal(requests[0].headers["x-api-key"], "test-secret");
        assert.equal(requests[0].headers["anthropic-version"], "2023-06-01");
        assert.deepEqual(requests[1].body.messages.at(-1), { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "Home route found.", is_error: false }] });
      }
    });
  }

  test("DI Azure and custom endpoints: explicit auth, deployment model and API version", async () => {
    for (const protocol of ["chat-completions", "responses"]) {
      const { provider, requests } = mockProvider(protocol, undefined, { baseURL: "https://resource.openai.azure.com/openai/v1/", auth: "api-key", apiVersion: "preview", model: "my-deployment" });
      await provider.complete({ messages: [{ role: "user", content: "hello" }] });
      assert.equal(requests[0].headers["api-key"], "test-secret");
      assert.equal(requests[0].headers.authorization, undefined);
      assert.equal(requests[0].body.model, "my-deployment");
      assert.equal(requests[0].url, `https://resource.openai.azure.com/openai/v1/${protocol === "responses" ? "responses" : "chat/completions"}?api-version=preview`);
    }
    let token = 0;
    const { provider, requests } = mockProvider("chat-completions", undefined, { getCredential: () => `token-${++token}` });
    await provider.complete({ messages: [{ role: "user", content: "hello" }] });
    await provider.complete({ messages: [{ role: "user", content: "hello again" }] });
    assert.equal(requests[0].headers.authorization, "Bearer token-1");
    assert.equal(requests[1].headers.authorization, "Bearer token-2");
    const local = mockProvider("chat-completions", undefined, { baseURL: "http://127.0.0.1:11434/v1", auth: "none" });
    await local.provider.complete({ messages: [{ role: "user", content: "hello" }] });
    assert.equal(local.requests[0].headers.authorization, undefined);
  });

  test("DI adapters reject unsafe configuration, malformed calls and incomplete output", async () => {
    for (const config of [{ baseURL: "http://remote.example/v1" }, { baseURL: "https://user:secret@provider.example/v1" }, { baseURL: "https://provider.example/v1?key=secret" }, { protocol: "unknown" }, { model: "" }, { auth: "unknown" }, { timeoutMs: 0 }]) {
      assert.throws(() => mockProvider("chat-completions", undefined, config), /DI:/);
    }
    const invalid = [
      { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ ...chatCall, function: { name: call.name, arguments: "{" } }] } }] },
      { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [chatCall, chatCall] } }] },
      { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ ...chatCall, function: { name: call.name, arguments: "[]" } }] } }] },
    ];
    for (const reply of invalid) await assert.rejects(mockProvider("chat-completions", [reply]).provider.complete({ messages: [] }), /DI_RESPONSE_/);
    for (const args of [null, [], {}, 42]) {
      const reply = structuredClone(fixtures["chat-completions"][0]);
      reply.choices[0].message.tool_calls[0].function.arguments = args;
      await assert.rejects(mockProvider("chat-completions", [reply]).provider.complete({ messages: [] }), /DI_RESPONSE_/);
    }
    await assert.rejects(mockProvider("responses", [{ ...fixtures.responses[0], status: "incomplete" }]).provider.complete({ messages: [] }), /DI_RESPONSE_/);
    await assert.rejects(mockProvider("chat-completions", [{ choices: [{ finish_reason: "length", message: { role: "assistant", content: "partial", tool_calls: [chatCall] } }] }]).provider.complete({ messages: [] }), /output token limit/);
    await assert.rejects(mockProvider("responses", [{ ...fixtures.responses[0], status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }]).provider.complete({ messages: [] }), /output token limit/);
    await assert.rejects(mockProvider("anthropic", [{ ...fixtures.anthropic[0], stop_reason: "max_tokens" }]).provider.complete({ messages: [] }), /output token limit/);
  });

  test("DI transport bounds payloads and keeps remote errors and credentials private", async () => {
    const request = { messages: [{ role: "user", content: "hello" }] };
    const failed = mockProvider("chat-completions", [new Response("test-secret", { status: 401 })]);
    await assert.rejects(failed.provider.complete(request), (error) => /HTTP 401/.test(error.message) && !error.message.includes("test-secret"));
    const large = mockProvider("chat-completions", undefined, { maxRequestBytes: 5 });
    await assert.rejects(large.provider.complete(request), /request exceeded/);
    assert.equal(large.requests.length, 0);
    await assert.rejects(mockProvider("chat-completions", undefined, { maxResponseBytes: 5 }).provider.complete(request), /response exceeded/);
    const cancelled = mockProvider("chat-completions");
    await assert.rejects(cancelled.provider.complete({ ...request, signal: AbortSignal.abort() }), { name: "AbortError" });
    assert.equal(cancelled.requests.length, 0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const queue = [];
  registerDiTests((name, run) => queue.push({ name, run }));
  for (const { name, run } of queue) {
    await run();
    console.log(`PASS ${name}`);
  }
  console.log(`${queue.length} DI tests passed`);
}

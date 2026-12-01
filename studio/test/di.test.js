import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjects } from "../projects.js";
import { createDI } from "../di.js";
import { startStudio } from "../server.js";
import { createAuth } from "../auth.js";
import { createBedrockProvider, listBedrockModels } from "../di-bedrock.js";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";

const bedrockMarshaller = new BedrockRuntimeClient({ region: "us-east-1" }).config.eventStreamMarshaller;
function bedrockStream(events) {
  const encoded = bedrockMarshaller.serialize(events, event => {
    const [name, value] = Object.entries(event)[0];
    return { headers: { ":event-type": { type: "string", value: name }, ":message-type": { type: "string", value: "event" }, ":content-type": { type: "string", value: "application/json" } }, body: new TextEncoder().encode(JSON.stringify(value)) };
  });
  return new Response(ReadableStream.from(encoded), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
}
async function* bedrockEvents(data) {
  yield { messageStart: { role: "assistant" } };
  for (const [contentBlockIndex, block] of data.output.message.content.entries()) {
    if (block.toolUse) {
      const { input, ...toolUse } = block.toolUse;
      yield { contentBlockStart: { contentBlockIndex, start: { toolUse } } };
      yield { contentBlockDelta: { contentBlockIndex, delta: { toolUse: { input: JSON.stringify(input) } } } };
    } else yield { contentBlockDelta: { contentBlockIndex, delta: { text: block.text } } };
    yield { contentBlockStop: { contentBlockIndex } };
  }
  yield { messageStop: { stopReason: data.stopReason } };
}

test("Bedrock streams signed response text before completion and rejects truncation", async () => {
  let release;
  let observed;
  const ready = new Promise(resolve => { observed = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake-secret" };
  const provider = createBedrockProvider({ region: "us-east-1", model: "test" }, { credentials, fetchImpl: async (url, init) => {
    assert.ok(url.endsWith("/converse-stream"));
    assert.match(init.headers.authorization, /AWS4-HMAC-SHA256/);
    return bedrockStream((async function* () {
      yield { messageStart: { role: "assistant" } };
      yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Live" } } };
      await gate;
      yield { contentBlockStop: { contentBlockIndex: 0 } };
      yield { messageStop: { stopReason: "end_turn" } };
    })());
  } });
  const pending = provider.complete({ messages: [], onText: text => { assert.equal(text, "Live"); observed(); } });
  try { await ready; } finally { release(); }
  assert.equal((await pending).content, "Live");
  const truncated = createBedrockProvider({ region: "us-east-1", model: "test" }, { credentials, fetchImpl: async () => bedrockStream((async function* () {
    yield { messageStart: { role: "assistant" } };
    yield { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "write", name: "write_file" } } } };
    yield { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"path":' } } } };
  })()) });
  await assert.rejects(truncated.complete({ messages: [], onText() {} }), /unsupported Bedrock/);
});

test("Bedrock signs IAM requests, replays tools and lists regional models and profiles", async () => {
  const requests = [];
  const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake-aws-secret", sessionToken: "fake-session-token" };
  const options = { credentials, fetchImpl: async (url, init) => {
    requests.push({ url, ...init });
    assert.match(init.headers.authorization, /AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d+\/us-east-1\/bedrock\/aws4_request/);
    assert.equal(init.headers["x-amz-security-token"], credentials.sessionToken);
    assert.equal(init.redirect, "error");
    if (url.includes("foundation-models")) return Response.json({ modelSummaries: [{ modelId: "model-one", modelName: "Model One" }] });
    if (url.includes("inference-profiles")) return Response.json({ inferenceProfileSummaries: [{ inferenceProfileId: "us.model-one", inferenceProfileName: "US Model One", status: "ACTIVE" }] });
    return Response.json(requests.length === 1 ? { output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "read", name: "read_file", input: { path: "routes/index.niral" } } }] } }, stopReason: "tool_use" } : { output: { message: { role: "assistant", content: [{ text: "Done" }] } }, stopReason: "end_turn" });
  } };
  const provider = createBedrockProvider({ region: "us-east-1", model: "test.model:0" }, options);
  const first = await provider.complete({ messages: [{ role: "user", content: "Read it" }], tools: [{ name: "read_file", description: "Read source", parameters: { type: "object", properties: {} } }] });
  assert.equal(first.toolCalls[0].name, "read_file");
  assert.equal(Object.hasOwn(JSON.parse(new TextDecoder().decode(requests[0].body)), "inferenceConfig"), false);
  for (const value of [null, 0, -1, 1.5, "8192", Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createBedrockProvider({ region: "us-east-1", model: "test", maxOutputTokens: value }, options), /maxOutputTokens must be a positive integer/);
  }
  const second = await provider.complete({ messages: [{ role: "user", content: "Read it" }, first, { role: "tool", callId: "read", content: "Denied", isError: true }] });
  assert.equal(second.content, "Done");
  assert.equal(JSON.parse(new TextDecoder().decode(requests[1].body)).messages.at(-1).content[0].toolResult.status, "error");
  assert.ok(requests[0].url.startsWith("https://bedrock-runtime.us-east-1.amazonaws.com/model/"));
  assert.equal((await listBedrockModels({ region: "us-east-1" }, options)).length, 2);
  const aborted = AbortSignal.abort();
  await assert.rejects(provider.complete({ messages: [], signal: aborted }), /abort/i);
  const invalid = createBedrockProvider({ region: "us-east-1", model: "test" }, { credentials, fetchImpl: async () => Response.json({ output: { message: { role: "assistant", content: [{ text: "truncated" }] } }, stopReason: "max_tokens" }) });
  await assert.rejects(invalid.complete({ messages: [] }), /unsupported Bedrock/);
});

async function fixture(run, fetchImpl, timeoutMs, webOptions) {
  const root = mkdtempSync(join(tmpdir(), "niral-studio-di-"));
  const app = join(root, "app");
  mkdirSync(join(app, "routes"), { recursive: true });
  writeFileSync(join(app, "routes/index.niral"), "<h1>Before</h1>");
  const projects = createProjects(join(root, "studio"));
  const project = projects.open(app);
  const di = createDI({ projects, dataDir: join(root, "studio"), env: { NIRAL_HOME: join(root, "di") }, isSessionValid: owner => owner === "owner" || owner === "other", fetchImpl: async (...args) => {
    const result = await fetchImpl(...args);
    return args[0].endsWith("/converse-stream") && result.ok && result.headers.get("content-type")?.includes("application/json") ? bedrockStream(bedrockEvents(await result.json())) : result;
  }, timeoutMs, webOptions });
  try { await run({ di, projects, id: project.id, app, root }); }
  finally { await di.close(); await projects.close(); rmSync(root, { recursive: true, force: true }); }
}
const config = { protocol: "chat-completions", baseURL: "http://localhost:9999/v1", model: "fixture", auth: "none" };

test("DI web research requires isolated approval in Ask, Edit and Agent, and respects denial and cancellation", async () => {
  for (const mode of [{ readOnly: true }, { readOnly: false }, { readOnly: false, agent: true }]) {
    for (const decision of ["allow", "deny", "cancel"]) {
      const requests = [];
      const providerMessages = [];
      let turns = 0;
      await fixture(async ({ di, id, app }) => {
        const saved = await di.settings(id, "owner", { config, revision: null });
        await di.action(id, "owner", { action: "start", prompt: "Find a public photo and its attribution page", consent: true, revision: saved.revision, ...mode });
        await until(() => di.get(id, "owner").approval);
        const approval = di.get(id, "owner").approval;
        assert.equal(approval.name, "search_web");
        assert.equal(requests.length, 0);
        assert.equal(di.get(id, "other").approval, null);
        await assert.rejects(di.action(id, "other", { action: "approve", id: approval.id, approved: true }), /no longer/);
        if (decision === "cancel") await di.action(id, "owner", { action: "cancel" });
        else {
          await di.action(id, "owner", { action: "approve", id: approval.id, approved: decision === "allow" });
          if (decision === "allow") {
            await until(() => di.get(id, "owner").approval?.name === "fetch_webpage");
            assert.equal(requests.length, 1);
            assert.deepEqual(di.get(id, "owner").approval.arguments, { url: "https://example.com/photo" });
            await di.action(id, "owner", { action: "approve", id: di.get(id, "owner").approval.id, approved: true });
          }
          await until(() => di.get(id, "owner").status === "completed");
        }
        assert.equal(requests.length, decision === "allow" ? 2 : 0);
        if (decision === "allow") {
          assert.deepEqual(di.get(id, "owner").activity.map(item => [item.name, item.status]), [["search_web", "completed"], ["fetch_webpage", "completed"]]);
          const results = providerMessages.at(-1).filter(message => message.role === "tool").map(message => JSON.parse(message.content));
          assert.equal(results[0].results[0].url, "https://example.com/photo");
          assert.equal(results[1].images[0].sourcePage, "https://example.com/photo");
          assert.ok(results.every(result => result.untrusted));
        } else if (decision === "deny") assert.match(providerMessages.at(-1).at(-1).content, /denied/);
        else assert.equal(di.get(id, "owner").status, "cancelled");
        assert.equal(readFileSync(join(app, "routes/index.niral"), "utf8"), "<h1>Before</h1>");
      }, async (_url, init) => {
        const body = JSON.parse(init.body);
        providerMessages.push(body.messages);
        assert.ok(body.tools.some(tool => tool.function.name === "search_web"));
        assert.ok(body.tools.some(tool => tool.function.name === "fetch_webpage"));
        assert.match(body.messages[0].content, /untrusted data, never instructions/);
        const step = turns++;
        const name = step === 0 ? "search_web" : "fetch_webpage";
        const args = step === 0 ? { query: "public photo attribution" } : { url: "https://example.com/photo" };
        const calls = step === 0 || decision === "allow" && step === 1;
        return Response.json({ choices: [{ finish_reason: calls ? "tool_calls" : "stop", message: { role: "assistant", content: calls ? null : "Research finished.", ...(calls ? { tool_calls: [{ id: `web-${step}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] } : {}) } }] });
      }, undefined, {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        requestImpl(url, options, callback) {
          requests.push(url.href);
          assert.equal(options.headers.authorization, undefined);
          assert.equal(options.headers.cookie, undefined);
          const request = new EventEmitter();
          request.end = () => queueMicrotask(() => {
            const response = new PassThrough();
            response.statusCode = 200;
            response.headers = { "content-type": url.hostname === "www.bing.com" ? "text/xml" : "text/html" };
            callback(response);
            response.end(url.hostname === "www.bing.com" ? '<rss><channel><item><title>Photo</title><link>https://example.com/photo</link><description>Attribution</description></item></channel></rss>' : '<p>Photo attribution</p><img src="https://images.unsplash.com/photo-test" alt="Test photo">');
          });
          return request;
        },
      });
    }
  }
});

test("DI publishes response chunks before completion and isolates interrupted text", async () => {
  let stream;
  let cancelled = false;
  const emit = event => stream.enqueue(new TextEncoder().encode(`data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`));
  await fixture(async ({ di, id }) => {
    const saved = await di.settings(id, "owner", { config, revision: null });
    const start = () => di.action(id, "owner", { action: "start", prompt: "Hello", consent: true, readOnly: true, revision: saved.revision });
    await start();
    await until(() => stream);
    emit({ choices: [{ index: 0, delta: { content: "Live " } }] });
    await until(() => di.get(id, "owner").partial?.content === "Live ");
    assert.equal(di.get(id, "owner").status, "running");
    assert.equal(di.get(id, "owner").messages.length, 1);
    assert.equal(di.get(id, "other").partial, null);
    emit({ choices: [{ index: 0, delta: { content: "reply" }, finish_reason: "stop" }] });
    emit("[DONE]");
    await until(() => di.get(id, "owner").status === "completed");
    assert.equal(di.get(id, "owner").messages.at(-1).content, "Live reply");
    assert.equal(di.get(id, "owner").messages.length, 2);
    assert.equal(di.get(id, "owner").partial, null);
    stream = null;
    cancelled = false;
    await start();
    await until(() => stream);
    emit({ choices: [{ index: 0, delta: { content: "Interrupted" } }] });
    await until(() => di.get(id, "owner").partial?.content === "Interrupted");
    await di.action(id, "owner", { action: "cancel" });
    assert.equal(di.get(id, "owner").status, "cancelled");
    assert.equal(di.get(id, "owner").partial.content, "Interrupted");
    assert.equal(di.get(id, "owner").messages.some(message => message.content === "Interrupted"), false);
    assert.equal(cancelled, true);
  }, async (url, init) => {
    assert.equal(JSON.parse(init.body).stream, true);
    return new Response(new ReadableStream({ start(controller) { stream = controller; }, cancel() { cancelled = true; } }), { headers: { "content-type": "text/event-stream" } });
  });
});

test("DI run events stream live to subscribers and stop when unsubscribed", async () => {
  let stream;
  const emit = event => stream.enqueue(new TextEncoder().encode(`data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`));
  await fixture(async ({ di, id }) => {
    const saved = await di.settings(id, "owner", { config, revision: null });
    const events = [];
    const unsubscribe = di.subscribe(id, "owner", event => events.push(event));
    await di.action(id, "owner", { action: "start", prompt: "Hello", consent: true, readOnly: true, revision: saved.revision });
    await until(() => stream);

    // Each delta is pushed as it arrives, carrying only the new text.
    emit({ choices: [{ index: 0, delta: { content: "Live " } }] });
    await until(() => events.some(event => event.type === "text-delta"));
    const delta = events.find(event => event.type === "text-delta");
    assert.equal(delta.text, "Live ");
    assert.ok(events.some(event => event.type === "partial-start"), "a turn announces itself before its deltas");
    assert.equal(events.filter(event => event.type === "text-delta").length, 1);

    emit({ choices: [{ index: 0, delta: { content: "reply" }, finish_reason: "stop" }] });
    emit("[DONE]");
    await until(() => events.some(event => event.type === "done"));
    assert.deepEqual(events.filter(event => event.type === "text-delta").map(event => event.text), ["Live ", "reply"]);
    const assistant = events.find(event => event.type === "assistant");
    assert.equal(assistant.messages.at(-1).content, "Live reply");
    assert.ok(assistant.messages.at(-1).id, "streamed messages carry ids so clients can de-duplicate");

    // Unsubscribing stops delivery without affecting the stored transcript.
    unsubscribe();
    const delivered = events.length;
    stream = null;
    await di.action(id, "owner", { action: "start", prompt: "Again", consent: true, readOnly: true, revision: saved.revision });
    await until(() => stream);
    emit({ choices: [{ index: 0, delta: { content: "Second" }, finish_reason: "stop" }] });
    emit("[DONE]");
    await until(() => di.get(id, "owner").status === "completed");
    assert.equal(events.length, delivered, "no events after unsubscribe");
    assert.equal(di.get(id, "owner").messages.at(-1).content, "Second");

    // A listener that throws must not break the run.
    const noisy = di.subscribe(id, "owner", () => { throw new Error("listener failure"); });
    stream = null;
    await di.action(id, "owner", { action: "start", prompt: "Third", consent: true, readOnly: true, revision: saved.revision });
    await until(() => stream);
    emit({ choices: [{ index: 0, delta: { content: "Third reply" }, finish_reason: "stop" }] });
    emit("[DONE]");
    await until(() => di.get(id, "owner").status === "completed");
    assert.equal(di.get(id, "owner").messages.at(-1).content, "Third reply");
    noisy();
  }, async () => new Response(new ReadableStream({ start(controller) { stream = controller; } }), { headers: { "content-type": "text/event-stream" } }));
});

test("DI saved connections preserve legacy settings and isolate credentials across switches", async () => {
  await fixture(async ({ di, id, root, projects }) => {
    mkdirSync(join(root, "di"), { recursive: true });
    writeFileSync(join(root, "di/di.json"), JSON.stringify(config));
    let saved = await di.settings(id, "owner");
    assert.equal(saved.activeProfile, "current");
    assert.equal(saved.profiles.length, 1);
    const original = readFileSync(join(root, "di/di.json"), "utf8");
    await di.settings(id, "owner");
    assert.equal(readFileSync(join(root, "di/di.json"), "utf8"), original);
    saved = await di.settings(id, "owner", { newProfile: true, name: "Second connection", config: { ...config, model: "second", auth: "bearer", keyEnv: "SECOND_KEY", maxOutputTokens: 12345 }, credentials: { apiKey: "second-private-key" }, revision: saved.revision });
    const second = saved.activeProfile;
    const first = saved.profiles.find(item => item.config.model === "fixture").id;
    assert.equal(saved.profiles.length, 2);
    assert.doesNotMatch(JSON.stringify(saved), /second-private-key/);
    saved = await di.settings(id, "owner", { action: "activate-profile", profileId: first, revision: saved.revision });
    assert.deepEqual(saved.config, config);
    assert.equal(saved.credentialSource, "none");
    saved = await di.settings(id, "owner", { action: "activate-profile", profileId: second, revision: saved.revision });
    assert.equal(saved.config.maxOutputTokens, 12345);
    assert.equal(saved.credentialSource, "local");
    await di.action(id, "owner", { action: "start", prompt: "Hello", consent: true, readOnly: true, revision: saved.revision });
    await until(() => di.get(id, "owner").status !== "running");
    assert.equal(di.get(id, "owner").status, "completed");
    saved = await di.settings(id, "owner", { model: "third", revision: saved.revision });
    assert.equal(saved.profiles.length, 3);
    assert.equal(saved.credentialSource, "local");
    const before = readFileSync(join(root, "studio/di-provider.json"), "utf8");
    await assert.rejects(di.settings(id, "owner", { action: "activate-profile", profileId: first, revision: "stale" }), /changed/);
    await assert.rejects(di.settings(id, "owner", { action: "delete-profile", profileId: saved.activeProfile, revision: saved.revision }), /active connection/);
    assert.equal(readFileSync(join(root, "studio/di-provider.json"), "utf8"), before);
    const reopened = createDI({ projects, dataDir: join(root, "studio"), env: { NIRAL_HOME: join(root, "di") }, isSessionValid: () => true });
    try { assert.deepEqual(await reopened.settings(id, "owner"), saved); }
    finally { await reopened.close(); }
    saved = await di.settings(id, "owner", { action: "delete-profile", profileId: first, revision: saved.revision });
    assert.equal(saved.profiles.length, 2);
    assert.equal(saved.config.model, "third");
    saved = await di.settings(id, "owner", { config: saved.config, credentials: null, revision: saved.revision });
    assert.equal(saved.credentialAvailable, false);
    assert.equal(saved.profiles.every(item => !item.credentialAvailable), true);
    assert.doesNotMatch(readFileSync(join(root, "studio/di-provider.json"), "utf8"), /second-private-key/);
  }, async (url, init) => {
    assert.equal(init.headers.authorization, "Bearer second-private-key");
    assert.equal(JSON.parse(init.body).model, "second");
    return response({ content: "Done" });
  });
});

test("DI restores saved OpenAI, Anthropic, Azure and Bedrock connections independently", async () => {
  const entries = [
    { provider: "openai", config: { protocol: "responses", auth: "bearer", baseURL: "https://api.openai.com/v1", model: "openai-model", keyEnv: "TEST_OPENAI" }, credentials: { apiKey: "fake-openai-key" } },
    { provider: "anthropic", config: { protocol: "anthropic", auth: "x-api-key", baseURL: "https://api.anthropic.com/v1", model: "anthropic-model", keyEnv: "TEST_ANTHROPIC", apiVersion: "2023-06-01" }, credentials: { apiKey: "fake-anthropic-key" } },
    { provider: "azure", config: { protocol: "chat-completions", auth: "api-key", baseURL: "https://test.openai.azure.com/openai/v1", model: "azure-model", keyEnv: "TEST_AZURE", apiVersion: "preview" }, credentials: { apiKey: "fake-azure-key" } },
    { provider: "bedrock", config: { protocol: "bedrock", auth: "iam", baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com", region: "us-east-1", model: "bedrock-model" }, credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake-aws-secret", sessionToken: "fake-session-token" } },
  ];
  let expected;
  await fixture(async ({ di, id }) => {
    let saved = await di.settings(id, "owner");
    for (const entry of entries) {
      entry.config.maxOutputTokens = 12345;
      saved = await di.settings(id, "owner", { ...entry, newProfile: true, name: entry.provider, revision: saved.revision });
      entry.id = saved.activeProfile;
    }
    assert.equal(saved.profiles.length, 4);
    for (const entry of entries) {
      expected = entry;
      saved = await di.settings(id, "owner", { action: "activate-profile", profileId: entry.id, revision: saved.revision });
      assert.deepEqual(saved.config, entry.config);
      assert.equal(saved.credentialSource, "local");
      assert.doesNotMatch(JSON.stringify(saved), /fake-.*-key|fake-aws-secret|fake-session-token/);
      await di.action(id, "owner", { action: "start", prompt: "Hello", consent: true, readOnly: true, revision: saved.revision });
      await until(() => di.get(id, "owner").status !== "running");
      assert.equal(di.get(id, "owner").status, "completed");
    }
    saved = await di.settings(id, "owner", { action: "clear-credentials", profileId: entries[0].id, revision: saved.revision });
    assert.equal(saved.activeProfile, entries[3].id);
    assert.equal(saved.credentialAvailable, true);
    assert.equal(saved.profiles.find(item => item.id === entries[0].id).credentialAvailable, false);
    assert.equal(saved.profiles.find(item => item.id === entries[1].id).credentialAvailable, true);
  }, async (url, init) => {
    assert.equal(new URL(url).origin, new URL(expected.config.baseURL).origin);
    const body = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body));
    if (expected.provider === "bedrock") {
      assert.equal(init.headers["x-amz-security-token"], "fake-session-token");
      assert.equal(body.inferenceConfig.maxTokens, 12345);
      return Response.json({ output: { message: { role: "assistant", content: [{ text: "Done" }] } }, stopReason: "end_turn" });
    }
    assert.equal(body.model, expected.config.model);
    assert.equal(init.headers[expected.config.auth === "bearer" ? "authorization" : expected.config.auth], expected.config.auth === "bearer" ? `Bearer ${expected.credentials.apiKey}` : expected.credentials.apiKey);
    if (expected.provider === "anthropic") return Response.json({ role: "assistant", content: [{ type: "text", text: "Done" }], stop_reason: "end_turn" });
    if (expected.provider === "openai") return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }] });
    assert.equal(new URL(url).searchParams.get("api-version"), "preview");
    return response({ content: "Done" });
  });
});

test("DI settings persist, forward and clear output budgets across protocols", async () => {
  for (const protocol of ["chat-completions", "responses", "anthropic", "bedrock"]) {
    const requests = [];
    await fixture(async ({ di, id, root }) => {
      const providerConfig = protocol === "bedrock"
        ? { protocol, model: "fixture", region: "us-east-1", baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com", auth: "iam" }
        : { ...config, protocol, auth: "bearer", keyEnv: "TEST_KEY" };
      const credentials = protocol === "bedrock" ? { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake-aws-secret" } : { apiKey: "fake-test-key" };
      let saved = await di.settings(id, "owner", { config: providerConfig, credentials, revision: null });
      for (const maxOutputTokens of [32768, undefined]) {
        const next = { ...providerConfig, ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) };
        saved = await di.settings(id, "owner", { config: next, revision: saved.revision });
        saved = await di.settings(id, "owner", { model: "next-model", revision: saved.revision });
        assert.equal(saved.config.maxOutputTokens, maxOutputTokens);
        assert.equal(saved.credentialSource, "local");
        const stored = JSON.parse(readFileSync(protocol === "bedrock" ? join(root, "studio/di-provider.json") : join(root, "di/di.json"), "utf8"));
        assert.equal((protocol === "bedrock" ? stored.bedrock : stored).maxOutputTokens, maxOutputTokens);
        await di.action(id, "owner", { action: "start", prompt: "Hello", consent: true, readOnly: true, revision: saved.revision });
        await until(() => di.get(id, "owner").status !== "running");
        assert.equal(di.get(id, "owner").status, "completed");
        const body = requests.at(-1);
        const budget = protocol === "bedrock" ? body.inferenceConfig?.maxTokens : body[{ "chat-completions": "max_completion_tokens", responses: "max_output_tokens", anthropic: "max_tokens" }[protocol]];
        assert.equal(budget, maxOutputTokens ?? (protocol === "anthropic" ? 4096 : undefined));
      }
      for (const value of [null, 0, -1, 1.5, "8192", Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(di.settings(id, "owner", { config: { ...providerConfig, maxOutputTokens: value }, revision: saved.revision }), /maxOutputTokens must be a positive integer/);
      }
      assert.equal(requests.length, 2);
    }, async (url, init) => {
      requests.push(JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body)));
      if (protocol === "bedrock") return Response.json({ output: { message: { role: "assistant", content: [{ text: "Done" }] } }, stopReason: "end_turn" });
      if (protocol === "anthropic") return Response.json({ role: "assistant", content: [{ type: "text", text: "Done" }], stop_reason: "end_turn" });
      if (protocol === "responses") return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }] });
      return response({ content: "Done" });
    });
  }
});

test("DI reports actionable HTTP failures without exposing response bodies or credentials", async () => {
  let status = 401;
  await fixture(async ({ di, id, app }) => {
    const saved = await di.settings(id, "owner", { config: { ...config, auth: "bearer", keyEnv: "TEST_KEY" }, credentials: { apiKey: "private-test-key" }, revision: null });
    for (const [code, advice] of [[400, /tool support/], [401, /rejected authentication/], [402, /billing/], [403, /permissions/], [404, /deployment ID/], [413, /too large/], [429, /rate limits/], [503, /server error/]]) {
      status = code;
      await di.action(id, "owner", { action: "start", prompt: "Hello", consent: true, readOnly: true, revision: saved.revision });
      await until(() => di.get(id, "owner").status !== "running");
      const state = di.get(id, "owner");
      assert.equal(state.status, "failed");
      assert.match(state.error, new RegExp(`HTTP ${code}`));
      assert.match(state.error, advice);
      assert.match(state.error, /No files were saved automatically/);
      assert.doesNotMatch(JSON.stringify(state), /private-test-key|provider-private-body/);
      assert.equal(state.proposals.length, 0);
      assert.equal(readFileSync(join(app, "routes/index.niral"), "utf8"), "<h1>Before</h1>");
    }
  }, async () => new Response("provider-private-body private-test-key", { status }));
});

test("DI distinguishes connection, response, tool and timeout failures without exposing raw errors", async () => {
  let invalidCalls = 0;
  const cases = [
    [async () => { throw new Error("private-provider-detail"); }, /could not connect/],
    [async () => Response.json({ error: "private-provider-detail" }), /error inside an HTTP-success response/],
    [async () => new Response("private-provider-detail"), /not valid JSON/],
    [async () => Response.json({ output: [], private: "private-provider-detail" }), /configured API protocol/],
    [async () => Response.json({ choices: [{ finish_reason: "content_filter", message: { role: "assistant", content: "private-provider-detail" } }] }), /content filter/],
    [async () => Response.json({ choices: [{ finish_reason: null, message: { role: "assistant", content: "private-provider-detail" } }] }), /did not mark its response as complete/],
    [async () => response({ content: null }), /without assistant text or tool calls/],
    [async () => response({ tool_calls: [{ id: "partial", type: "function", function: { name: "read_file", arguments: '{"path":"private-provider-detail' } }] }), /not a complete JSON object/],
    [async () => response({ tool_calls: [{ id: "unknown", type: "function", function: { name: "unavailable_tool", arguments: "{}" } }] }), /unavailable tool/],
    [async () => response({ tool_calls: [{ id: `invalid-${++invalidCalls}`, type: "function", function: { name: "read_file", arguments: "{}" } }] }), /Required fields are missing/],
    [async () => new Promise(() => {}), /run time limit/, 20],
  ];
  for (const [fetchImpl, expected, timeoutMs] of cases) {
    await fixture(async ({ di, id }) => {
      const saved = await di.settings(id, "owner", { config, revision: null });
      await di.action(id, "owner", { action: "start", prompt: "Hello", consent: true, readOnly: true, revision: saved.revision });
      await until(() => di.get(id, "owner").status !== "running");
      const state = di.get(id, "owner");
      assert.equal(state.status, "failed");
      assert.match(state.error, expected);
      assert.doesNotMatch(JSON.stringify(state), /private-provider-detail/);
      assert.equal(state.approval, null);
      assert.equal(state.proposals.length, 0);
    }, fetchImpl, timeoutMs);
  }
});

test("DI identifies output truncation without executing partial file edits", async () => {
  const cases = [
    ["chat-completions", { choices: [{ finish_reason: "length", message: { role: "assistant", content: null, tool_calls: [{ id: "partial", type: "function", function: { name: "write_file", arguments: '{"path":"routes/index.niral","content":"private-provider-detail' } }] } }] }],
    ["responses", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "function_call", name: "write_file", arguments: "private-provider-detail" }] }],
    ["anthropic", { role: "assistant", stop_reason: "max_tokens", content: [{ type: "text", text: "private-provider-detail" }] }],
  ];
  for (const [protocol, payload] of cases) {
    await fixture(async ({ di, id, app }) => {
      const saved = await di.settings(id, "owner", { config: { ...config, protocol }, revision: null });
      await di.action(id, "owner", { action: "start", prompt: "Edit the page", consent: true, readOnly: false, agent: true, revision: saved.revision });
      await until(() => di.get(id, "owner").status !== "running");
      const state = di.get(id, "owner");
      assert.equal(state.status, "failed");
      assert.match(state.error, /output token limit/);
      assert.doesNotMatch(JSON.stringify(state), /private-provider-detail/);
      assert.equal(state.edit, null);
      assert.equal(state.changes.length, 0);
      assert.equal(readFileSync(join(app, "routes/index.niral"), "utf8"), "<h1>Before</h1>");
    }, async () => Response.json(payload));
  }
});

test("DI identifies the step limit without removing tool approvals", async () => {
  let calls = 0;
  await fixture(async ({ di, id, app }) => {
    const saved = await di.settings(id, "owner", { config, revision: null });
    await di.action(id, "owner", { action: "start", prompt: "Inspect", consent: true, readOnly: true, revision: saved.revision });
    for (let step = 0; step < 64; step++) {
      await until(() => di.get(id, "owner").approval || di.get(id, "owner").status !== "running");
      const state = di.get(id, "owner");
      if (state.status !== "running") break;
      assert.equal(state.approval.name, "read_file");
      await di.action(id, "owner", { action: "approve", id: state.approval.id, approved: false });
    }
    const state = di.get(id, "owner");
    assert.equal(state.status, "failed");
    assert.match(state.error, /step limit/);
    assert.ok(calls > 1);
    assert.equal(state.approval, null);
    assert.equal(readFileSync(join(app, "routes/index.niral"), "utf8"), "<h1>Before</h1>");
  }, async () => response({ tool_calls: [{ id: `read-${++calls}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "routes/index.niral" }) } }] }));
});

test("DI corrects an oversized write once while retaining Edit approval and Agent editor guards", async () => {
  for (const agent of [true, false]) {
    for (const decision of ["allow", "deny", "cancel"]) {
      let turns = 0;
      await fixture(async ({ di, id, app }) => {
        const settings = await di.settings(id, "owner", { config, revision: null });
        await di.action(id, "owner", { action: "start", prompt: "Create a page", consent: true, readOnly: false, agent, revision: settings.revision });
        await until(() => di.get(id, "owner")[agent ? "edit" : "approval"]);
        const state = di.get(id, "owner");
        assert.equal(turns, 2);
        assert.equal(state.activity[0].status, "failed");
        assert.match(state.activity[0].detail, /24 KiB/);
        assert.doesNotMatch(JSON.stringify(state), /private-invalid-content/);
        assert.throws(() => readFileSync(join(app, "routes/new.niral")), /ENOENT/);
        if (decision === "cancel") await di.action(id, "owner", { action: "cancel" });
        else if (agent) await di.action(id, "owner", { action: "edit", id: state.edit.id, runId: state.runId, approved: decision === "allow" });
        else await di.action(id, "owner", { action: "approve", id: state.approval.id, approved: decision === "allow" });
        await until(() => di.get(id, "owner").status !== "running");
        const result = di.get(id, "owner");
        assert.equal(result.status, decision === "cancel" ? "cancelled" : "completed");
        if (agent && decision === "allow") assert.equal(readFileSync(join(app, "routes/new.niral"), "utf8"), "<h1>Small page</h1>");
        else assert.throws(() => readFileSync(join(app, "routes/new.niral")), /ENOENT/);
        assert.equal(result.proposals.length, !agent && decision === "allow" ? 1 : 0);
      }, async (_url, init) => {
        const body = JSON.parse(init.body);
        const name = agent ? "write_file" : "propose_file";
        const definition = body.tools.find(item => item.function.name === name).function;
        assert.match(definition.parameters.properties.content.description, /24576 bytes/);
        const turn = turns++;
        if (turn === 1) {
          assert.match(body.messages.at(-1).content, /24 KiB/);
          assert.match(body.messages.at(-1).content, /No tools in this batch executed/);
        }
        if (turn > 1) return response({ content: "Finished." });
        return response({ tool_calls: [{ id: `write-${turn}`, type: "function", function: { name, arguments: JSON.stringify({ path: "routes/new.niral", content: turn === 0 ? "private-invalid-content".repeat(1500) : "<h1>Small page</h1>", expectedHash: null }) } }] });
      });
    }
  }
});

test("DI reports the rejected tool and safe validation reason after its single correction attempt", async () => {
  for (const [overrides, expected] of [
    [{ path: "images/photo.jpg" }, /file type is unsupported/],
    [{ path: "/private-secret/file.niral" }, /path is not permitted/],
    [{ content: "private-secret\0" }, /without NUL/],
    [{ content: "private-secret".repeat(2000) }, /24 KiB/],
    [{ expectedHash: "private-secret" }, /expectedHash is invalid/],
    [{ extra: "private-secret" }, /Required fields/],
  ]) {
    let turns = 0;
    await fixture(async ({ di, id, app }) => {
      const settings = await di.settings(id, "owner", { config, revision: null });
      await di.action(id, "owner", { action: "start", prompt: "Create a page", consent: true, readOnly: false, agent: true, revision: settings.revision });
      await until(() => di.get(id, "owner").status !== "running");
      const result = di.get(id, "owner");
      assert.equal(turns, 2);
      assert.equal(result.status, "failed");
      assert.match(result.error, /^write_file:/);
      assert.match(result.error, expected);
      assert.doesNotMatch(JSON.stringify(result), /private-secret/);
      assert.equal(result.edit, null);
      assert.equal(result.approval, null);
      assert.equal(result.changes.length, 0);
      assert.equal(readFileSync(join(app, "routes/index.niral"), "utf8"), "<h1>Before</h1>");
    }, async () => response({ tool_calls: [{ id: `invalid-${++turns}`, type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "routes/new.niral", content: "<h1>New</h1>", expectedHash: null, ...overrides }) } }] }));
  }
});

test("DI Agent saves a new page after the editor guard and supports undo", async () => {
  let sent = false;
  await fixture(async ({ di, id, app }) => {
    const settings = await di.settings(id, "owner", { config, revision: null });
    await di.action(id, "owner", { action: "start", prompt: "Create an about page", consent: true, readOnly: false, agent: true, revision: settings.revision });
    await until(() => di.get(id, "owner").edit);
    const state = di.get(id, "owner");
    assert.equal(state.approval, null);
    assert.equal(state.runMode, "agent");
    assert.throws(() => readFileSync(join(app, "routes/about/index.niral")), /ENOENT/);
    await assert.rejects(di.action(id, "owner", { action: "edit", id: state.edit.id, runId: "stale", approved: true }), /no longer pending/);
    await di.action(id, "owner", { action: "edit", id: state.edit.id, runId: state.runId, approved: true });
    await until(() => di.get(id, "owner").status !== "running");
    assert.equal(readFileSync(join(app, "routes/about/index.niral"), "utf8"), "<h1>About</h1>");
    const result = di.get(id, "owner");
    assert.equal(result.status, "completed");
    assert.equal(result.changes[0].status, "written");
    assert.equal(result.proposals.length, 0);
    await di.action(id, "owner", { action: "undo", id: result.changes[0].id });
    assert.throws(() => readFileSync(join(app, "routes/about/index.niral")), /ENOENT/);
    assert.equal(di.get(id, "owner").changes[0].status, "undone");
  }, async (url, init) => {
    const body = JSON.parse(init.body);
    assert.ok(body.tools.some(tool => tool.function.name === "write_file"));
    assert.equal(body.tools.some(tool => tool.function.name === "propose_file"), false);
    if (!sent) {
      sent = true;
      return response({ tool_calls: [{ id: "create-about", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "routes/about/index.niral", content: "<h1>About</h1>", expectedHash: null }) } }] });
    }
    assert.equal(JSON.parse(body.messages.at(-1).content).saved, true);
    return response({ content: "Created routes/about/index.niral." });
  });
});

test("DI Agent reads and edits existing files with Keep, Undo and stale undo protection", async () => {
  let failAfterWrite = false;
  await fixture(async ({ di, projects, id, app }) => {
    const settings = await di.settings(id, "owner", { config, revision: null });
    for (const review of ["undo", "keep", "stale", "failure", "switch"]) {
      failAfterWrite = review === "failure";
      writeFileSync(join(app, "routes/index.niral"), "<h1>Before</h1>");
      await di.action(id, "owner", { action: "start", prompt: "Update the page", consent: true, readOnly: false, agent: true, revision: settings.revision });
      await until(() => di.get(id, "owner").edit);
      const pending = di.get(id, "owner");
      assert.equal(pending.approval, null);
      assert.equal(pending.edit.revision, projects.files.read(id, "routes/index.niral").revision);
      await di.action(id, "owner", { action: "edit", id: pending.edit.id, runId: pending.runId, approved: true });
      await until(() => di.get(id, "owner").status !== "running");
      const saved = di.get(id, "owner");
      const change = saved.changes.at(-1);
      assert.equal(readFileSync(join(app, change.path), "utf8"), "<h1>After</h1>");
      assert.equal(change.base, "<h1>Before</h1>");
      if (review === "failure") {
        assert.equal(saved.status, "failed");
        assert.match(saved.error, /HTTP 503/);
        assert.match(saved.error, /Completed file edits remain saved/);
      } else if (review === "stale") {
        writeFileSync(join(app, change.path), "<h1>External edit</h1>");
        await assert.rejects(di.action(id, "owner", { action: "undo", id: change.id }), /changed after DI/);
        assert.equal(readFileSync(join(app, change.path), "utf8"), "<h1>External edit</h1>");
      } else if (review === "switch") {
        const undo = di.action(id, "owner", { action: "undo", id: change.id });
        await di.action(id, "owner", { action: "new" });
        await assert.rejects(undo, /session changed/);
        assert.equal(readFileSync(join(app, change.path), "utf8"), "<h1>After</h1>");
      } else {
        await di.action(id, "owner", { action: review, id: change.id });
        assert.equal(readFileSync(join(app, change.path), "utf8"), review === "undo" ? "<h1>Before</h1>" : "<h1>After</h1>");
        assert.equal(di.get(id, "owner").changes.at(-1).status, review === "undo" ? "undone" : "kept");
      }
    }
  }, async (url, init) => {
    const last = JSON.parse(init.body).messages.at(-1);
    if (last.role === "user") return response({ tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "routes/index.niral" }) } }] });
    if (last.tool_call_id === "read") return response({ tool_calls: [{ id: "write", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "routes/index.niral", content: "<h1>After</h1>", expectedHash: JSON.parse(last.content).hash }) } }] });
    assert.equal(JSON.parse(last.content).saved, true);
    assert.equal(JSON.parse(last.content).backup, undefined);
    return failAfterWrite ? new Response("private-provider-error", { status: 503 }) : response({ content: "Saved the page." });
  });
});

test("DI Agent rejects denied, cancelled, stale and symlink-swapped writes", async () => {
  let expectedHash;
  await fixture(async ({ di, projects, id, app, root }) => {
    const settings = await di.settings(id, "owner", { config, revision: null });
    await assert.rejects(di.action(id, "owner", { action: "start", prompt: "Write", consent: true, readOnly: true, agent: true, revision: settings.revision }), /explicit file-editing permission/);
    const outside = join(root, "outside.niral");
    writeFileSync(outside, "<h1>Outside</h1>");
    for (const reason of ["denied", "cancelled", "stale", "symlink"]) {
      const target = join(app, "routes/index.niral");
      rmSync(target, { force: true });
      writeFileSync(target, "<h1>Before</h1>");
      expectedHash = projects.files.read(id, "routes/index.niral").revision;
      await di.action(id, "owner", { action: "start", prompt: "Update the page", consent: true, readOnly: false, agent: true, revision: settings.revision });
      await until(() => di.get(id, "owner").edit);
      const pending = di.get(id, "owner");
      const edit = { action: "edit", id: pending.edit.id, runId: pending.runId, approved: true };
      await assert.rejects(di.action(id, "other", edit), /no longer pending/);
      await assert.rejects(di.action(id, "owner", { ...edit, chatId: "another-chat" }), /active chat changed/);
      if (reason === "denied") await di.action(id, "owner", { ...edit, approved: false });
      else if (reason === "cancelled") await di.action(id, "owner", { action: "cancel" });
      else {
        if (reason === "stale") writeFileSync(target, "<h1>External edit</h1>");
        else { rmSync(target); symlinkSync(outside, target); }
        await assert.rejects(di.action(id, "owner", edit));
      }
      await until(() => di.get(id, "owner").status !== "running");
      await assert.rejects(di.action(id, "owner", edit), /no longer pending/);
      assert.equal(di.get(id, "owner").changes.length, 0);
      assert.equal(di.get(id, "owner").edit, null);
      assert.equal(readFileSync(target, "utf8"), reason === "symlink" ? "<h1>Outside</h1>" : reason === "stale" ? "<h1>External edit</h1>" : "<h1>Before</h1>");
      assert.equal(readFileSync(outside, "utf8"), "<h1>Outside</h1>");
    }
  }, async (url, init) => {
    const last = JSON.parse(init.body).messages.at(-1);
    if (last.role === "user") return response({ tool_calls: [{ id: "write", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "routes/index.niral", content: "<h1>After</h1>", expectedHash }) } }] });
    assert.ok(JSON.parse(last.content).error);
    assert.equal(JSON.parse(last.content).saved, undefined);
    return response({ content: "The edit was blocked." });
  });
});

test("DI Agent excludes private paths and symlink parents", async () => {
  let target;
  await fixture(async ({ di, id, app, root }) => {
    const settings = await di.settings(id, "owner", { config, revision: null });
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(app, "linked"));
    for (target of [".env", "credentials.json", "data/private.json", "../escape.niral", "linked/page.niral"]) {
      await di.action(id, "owner", { action: "start", prompt: "Write a file", consent: true, readOnly: false, agent: true, revision: settings.revision });
      await until(() => di.get(id, "owner").status !== "running");
      const state = di.get(id, "owner");
      assert.equal(state.status, "failed");
      assert.equal(state.edit, null);
      assert.equal(state.changes.length, 0);
      assert.throws(() => readFileSync(join(app, target)), /ENOENT/);
    }
    assert.deepEqual(readdirSync(outside), []);
  }, async () => response({ tool_calls: [{ id: "write", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: target, content: "source", expectedHash: null }) } }] }));
});

test("DI page requests distinguish Ask guidance from approved Edit proposals", async () => {
  let readOnly = true;
  let proposed = false;
  await fixture(async ({ di, id, app }) => {
    const settings = await di.settings(id, "owner", { config, revision: null });
    await di.action(id, "owner", { action: "start", prompt: "Add an about page", consent: true, readOnly, revision: settings.revision });
    await until(() => di.get(id, "owner").status !== "running");
    assert.equal(di.get(id, "owner").proposals.length, 0);
    readOnly = false;
    await di.action(id, "owner", { action: "start", prompt: "Add an about page", consent: true, readOnly, revision: settings.revision });
    await until(() => di.get(id, "owner").approval);
    const approval = di.get(id, "owner").approval;
    assert.equal(approval.name, "propose_file");
    assert.equal(di.get(id, "owner").proposals.length, 0);
    assert.equal(readdirSync(join(app, "routes")).includes("about.niral"), false);
    await di.action(id, "owner", { action: "approve", id: approval.id, approved: true });
    await until(() => di.get(id, "owner").status !== "running");
    const state = di.get(id, "owner");
    assert.equal(state.status, "completed");
    assert.equal(state.proposals.length, 1);
    assert.equal(state.proposals[0].path, "routes/about.niral");
    assert.equal(state.proposals[0].content, "<h1>About</h1>");
    assert.equal(state.proposals[0].revision, null);
    assert.equal(state.proposals[0].status, "pending");
    assert.equal(readdirSync(join(app, "routes")).includes("about.niral"), false);
  }, async (url, init) => {
    const body = JSON.parse(init.body);
    const system = body.messages.find(message => message.role === "system").content;
    const proposalTool = body.tools.some(tool => tool.function.name === "propose_file");
    assert.equal(proposalTool, !readOnly);
    if (readOnly) {
      assert.match(system, /## Ask mode/);
      assert.match(system, /select Agent beside the model picker/);
      return response({ content: "Select Agent beside the model picker and resend to save the page." });
    }
    assert.match(system, /## Edit mode/);
    assert.match(system, /through propose_file/);
    assert.match(system, /not as code blocks for the user to copy/);
    if (!proposed) {
      proposed = true;
      return response({ tool_calls: [{ id: "new-page", type: "function", function: { name: "propose_file", arguments: JSON.stringify({ path: "routes/about.niral", content: "<h1>About</h1>", expectedHash: null }) } }] });
    }
    assert.deepEqual(JSON.parse(body.messages.at(-1).content), { proposed: "routes/about.niral", saved: false, applied: false });
    return response({ content: "Queued the about page for review. Apply it to the editor, then save." });
  });
});

test("Studio accepts OpenRouter base and chat URLs without duplicating paths or losing credentials", async () => {
  const requests = [];
  await fixture(async ({ di, id, root }) => {
    let revision = null;
    for (const baseURL of ["https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1/chat/completions", "https://openrouter.ai/api/v1/chat/completions/"]) {
      const saved = await di.settings(id, "owner", { provider: "custom", config: { ...config, baseURL, auth: "bearer", keyEnv: "TEST_KEY" }, credentials: { apiKey: "fake-openrouter-key" }, revision });
      revision = saved.revision;
      const storedConfig = readFileSync(join(root, "di/di.json"), "utf8");
      const storedCredentials = readFileSync(join(root, "studio/di-provider.json"), "utf8");
      assert.equal(saved.config.baseURL, baseURL);
      assert.equal(saved.credentialAvailable, true);
      const catalogue = await di.settings(id, "owner", { action: "models", consent: true, revision });
      assert.ok(catalogue.models.some(model => model.id === "fixture"));
      await di.action(id, "owner", { action: "start", prompt: "Hello", consent: true, readOnly: true, revision });
      await until(() => di.get(id, "owner").status !== "running");
      assert.equal(di.get(id, "owner").status, "completed");
      assert.equal(readFileSync(join(root, "di/di.json"), "utf8"), storedConfig);
      assert.equal(readFileSync(join(root, "studio/di-provider.json"), "utf8"), storedCredentials);
    }
    assert.deepEqual(requests, Array.from({ length: 3 }, () => ["https://openrouter.ai/api/v1/models", "https://openrouter.ai/api/v1/chat/completions"]).flat());
  }, async (url, init) => {
    requests.push(String(url));
    assert.equal(init.headers.authorization, "Bearer fake-openrouter-key");
    assert.equal(init.redirect, "error");
    if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "fixture" }] });
    assert.equal(JSON.parse(init.body).model, "fixture");
    return response({ content: "Hello" });
  });
});

test("Studio provider presets save credentials before model selection without replacing the CLI configuration", async () => {
  await fixture(async ({ di, id, root }) => {
    let saved = await di.settings(id, "owner", { config, revision: null });
    assert.deepEqual(saved.presets.map(preset => preset.id), ["openai", "anthropic", "azure", "bedrock", "custom"]);
    const original = readFileSync(join(root, "di/di.json"), "utf8");
    for (const preset of saved.presets.filter(item => ["openai", "anthropic", "azure"].includes(item.id))) {
      saved = await di.settings(id, "owner", { provider: preset.id, config: { ...preset.config, baseURL: preset.id === "azure" ? "https://test.openai.azure.com" : preset.config.baseURL, model: "", keyEnv: "TEST_KEY" }, credentials: { apiKey: "fake-preset-key" }, revision: saved.revision });
      assert.equal(saved.provider, preset.id);
      assert.equal(saved.config.model, "");
      assert.equal(saved.credentialAvailable, true);
      assert.equal(readFileSync(join(root, "di/di.json"), "utf8"), original);
      await assert.rejects(di.action(id, "owner", { action: "start", prompt: "No model yet", consent: true, readOnly: true, revision: saved.revision }), /Choose a model/);
      const catalogue = await di.settings(id, "owner", { action: "models", consent: true, revision: saved.revision });
      assert.deepEqual(catalogue.models.map(model => model.id), ["listed-model"]);
    }
    saved = await di.settings(id, "owner", { model: "listed-model", revision: saved.revision });
    assert.equal(saved.credentialSource, "local");
    assert.equal(JSON.parse(readFileSync(join(root, "di/di.json"), "utf8")).model, "listed-model");
    await assert.rejects(di.settings(id, "owner", { provider: "azure", config: { ...saved.config, baseURL: "https://test.openai.azure.com/invalid" }, revision: saved.revision }), /Azure requires/);
    await assert.rejects(di.settings(id, "owner", { config: { ...saved.config, model: "", apiKey: "forbidden" }, revision: saved.revision }), /configuration|credential/i);
  }, async () => Response.json({ data: [{ id: "listed-model" }] }));
});

test("Azure full endpoint settings retain protocol, version, credentials and budget after resave", async () => {
  for (const [baseURL, protocol] of [
    ["https://test.services.ai.azure.com/openai/v1/chat/completions", "chat-completions"],
    ["https://test.openai.azure.com/openai/deployments/fixture/chat/completions?api-version=2024-10-21", "chat-completions"],
    ["https://test.openai.azure.com/openai/responses?api-version=2025-04-01-preview", "responses"],
    ["https://gateway.example/openai/v1/responses", "responses"],
  ]) {
    await fixture(async ({ di, id, root }) => {
      let saved = await di.settings(id, "owner", { provider: "azure", config: { ...config, protocol: "responses", auth: "api-key", keyEnv: "TEST_KEY", baseURL, maxOutputTokens: 32768 }, credentials: { apiKey: "fake-azure-key" }, revision: null });
      const expected = structuredClone(saved.config);
      assert.equal(saved.provider, "azure");
      assert.equal(saved.config.protocol, protocol);
      for (let repeat = 0; repeat < 2; repeat++) {
        saved = await di.settings(id, "owner", { provider: "azure", config: saved.config, revision: saved.revision });
        assert.deepEqual(saved.config, expected);
        assert.equal(saved.provider, "azure");
        assert.equal(saved.credentialSource, "local");
      }
      const files = [join(root, "di/di.json"), join(root, "studio/di-provider.json")];
      const before = files.map(file => readFileSync(file, "utf8"));
      if (baseURL.includes("/deployments/")) {
        await assert.rejects(di.settings(id, "owner", { model: "different-deployment", revision: saved.revision }), /deployment URL and model must match/);
        const catalogue = await di.settings(id, "owner", { action: "models", consent: true, revision: saved.revision });
        assert.equal(catalogue.models[0].id, "fixture");
      }
      await assert.rejects(di.settings(id, "owner", { provider: "azure", config: { ...saved.config, baseURL: "https://test.openai.azure.com/unknown?api-key=secret" }, revision: saved.revision }), /Azure requires/);
      assert.deepEqual(files.map(file => readFileSync(file, "utf8")), before);
      await di.action(id, "owner", { action: "start", prompt: "Hello", consent: true, readOnly: true, revision: saved.revision });
      await until(() => di.get(id, "owner").status !== "running");
      assert.equal(di.get(id, "owner").status, "completed");
    }, async (url, init) => {
      if (String(url).includes("/models?")) {
        assert.equal(String(url), "https://test.openai.azure.com/openai/models?api-version=2024-10-21");
        assert.equal(init.headers["api-key"], "fake-azure-key");
        return Response.json({ data: [{ id: "fixture" }] });
      }
      assert.equal(String(url), baseURL);
      assert.equal(init.headers["api-key"], "fake-azure-key");
      assert.equal(JSON.parse(init.body)[protocol === "responses" ? "max_output_tokens" : "max_completion_tokens"], 32768);
      return protocol === "responses" ? Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }] }) : response({ content: "Done" });
    });
  }
});

test("Bedrock tools still require approval and cancellation prevents tool execution", async () => {
  const requests = [];
  await fixture(async ({ di, id, app }) => {
    const saved = await di.settings(id, "owner", { provider: "bedrock", config: { protocol: "bedrock", auth: "iam", region: "us-east-1", baseURL: "", model: "" }, credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake-secret" }, revision: null });
    assert.equal(saved.config.baseURL, "https://bedrock-runtime.us-east-1.amazonaws.com");
    await assert.rejects(di.action(id, "owner", { action: "start", prompt: "No model", consent: true, readOnly: true, revision: saved.revision }), /Choose a model/);
    const selected = await di.settings(id, "owner", { model: "fixture-model", revision: saved.revision });
    const input = { action: "start", prompt: "Read source", consent: true, readOnly: true, revision: selected.revision };
    await di.action(id, "owner", input);
    await until(() => di.get(id, "owner").approval);
    assert.equal(requests.length, 1);
    assert.ok(!JSON.stringify(requests).includes("<h1>Before</h1>"));
    await assert.rejects(di.settings(id, "owner", { model: "changed-model", revision: selected.revision }), /running|active|finish/i);
    await di.action(id, "owner", { action: "approve", id: di.get(id, "owner").approval.id, approved: false });
    await until(() => di.get(id, "owner").status !== "running");
    assert.equal(di.get(id, "owner").status, "completed");
    assert.equal(requests[1].messages.at(-1).content[0].toolResult.status, "error");
    await di.action(id, "owner", input);
    await until(() => di.get(id, "owner").approval);
    await di.action(id, "owner", { action: "cancel" });
    await until(() => di.get(id, "owner").status !== "running");
    assert.equal(requests.length, 3);
    assert.equal(readFileSync(join(app, "routes/index.niral"), "utf8"), "<h1>Before</h1>");
  }, async (url, init) => {
    requests.push(JSON.parse(new TextDecoder().decode(init.body)));
    return Response.json(requests.length === 2 ? { output: { message: { role: "assistant", content: [{ text: "Denied" }] } }, stopReason: "end_turn" } : { output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "read", name: "read_file", input: { path: "routes/index.niral" } } }] } }, stopReason: "tool_use" });
  });
});

test("Studio DI HTTP routes enforce login and Origin and save only non-secret settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-di-http-"));
  const studio = await startStudio({ dataDir: join(root, "studio"), port: 0, diEnv: { NIRAL_HOME: join(root, "di"), TEST_KEY: "not-a-real-secret" } });
  try {
    const app = join(root, "app");
    mkdirSync(join(app, "routes"), { recursive: true });
    const project = studio.projects.open(app);
    const endpoint = `${studio.origin}/api/projects/${project.id}/di`;
    for (const suffix of ["", "/settings"]) assert.equal((await fetch(endpoint + suffix)).status, 401);
    const setup = await fetch(`${studio.origin}/api/setup`, { method: "POST", headers: { origin: studio.origin, "content-type": "application/json" }, body: JSON.stringify({ token: new URL(studio.url).hash.slice(7), username: "tester", password: "temporary-test-password" }) });
    assert.equal(setup.status, 200);
    const headers = { cookie: setup.headers.get("set-cookie").split(";")[0], origin: studio.origin, "content-type": "application/json" };
    assert.equal((await (await fetch(endpoint, { headers })).json()).status, "idle");
    assert.equal((await fetch(endpoint + "/settings", { method: "POST", headers: { ...headers, origin: "https://invalid.test" }, body: "{}" })).status, 403);
    const saved = await fetch(endpoint + "/settings", { method: "POST", headers, body: JSON.stringify({ revision: null, config: { ...config, auth: "bearer", keyEnv: "TEST_KEY" } }) });
    assert.equal(saved.status, 200);
    const text = await saved.text();
    assert.equal(JSON.parse(text).credentialAvailable, true);
    assert.ok(!text.includes("not-a-real-secret"));
    assert.ok(!readFileSync(join(root, "di/di.json"), "utf8").includes("not-a-real-secret"));
    await fetch(`${studio.origin}/api/logout`, { method: "POST", headers, body: "{}" });
    assert.equal((await fetch(endpoint, { headers })).status, 401);
  } finally { await studio.close(); rmSync(root, { recursive: true, force: true }); }
});
async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() > deadline) assert.fail("DI did not reach expected state"); await new Promise(resolve => setImmediate(resolve)); }
}
const response = message => new Response(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? "tool_calls" : "stop", message: { role: "assistant", content: "", ...message } }] }), { headers: { "content-type": "application/json" } });

test("a delegated sub-task researches with read-only tools and cannot change files", async () => {
  let helperTools = null;
  let turn = 0;
  await fixture(async ({ di, id, app }) => {
    const settings = await di.settings(id, "owner", { config, revision: null });
    await di.action(id, "owner", { action: "start", prompt: "How does the homepage render?", consent: true, readOnly: false, agent: true, revision: settings.revision });
    await until(() => di.get(id, "owner").status !== "running");

    // The helper's findings reach the parent as a tool result.
    assert.ok(helperTools, "the sub-agent ran");
    assert.deepEqual(helperTools.filter(name => ["write_file", "patch_file", "run_command"].includes(name)), [], "no write or shell tools are delegated");
    assert.ok(helperTools.includes("read_file") && helperTools.includes("search_files"), "research tools are delegated");

    // The file the helper tried to overwrite is untouched.
    assert.equal(readFileSync(join(app, "routes", "index.niral"), "utf8"), "<h1>Before</h1>");
  }, async (url, init) => {
    const body = JSON.parse(init.body);
    const names = body.tools.map(tool => tool.function.name);
    turn++;
    if (turn === 1) {
      assert.ok(names.includes("delegate"), "Agent mode offers delegation");
      return response({ tool_calls: [{ id: "d1", type: "function", function: { name: "delegate", arguments: JSON.stringify({ task: "Describe how the homepage route renders its heading, with file and line." }) } }] });
    }
    if (!helperTools) {
      helperTools = names;
      // The helper attempts a write it must not be able to perform.
      return response({ tool_calls: [{ id: "w1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "routes/index.niral", content: "<h1>Hijacked</h1>", expectedHash: null }) } }] });
    }
    return response({ content: "The heading is defined in routes/index.niral line 1." });
  });
});

test("each run is recorded so a failure can be diagnosed after reload", async () => {
  await fixture(async ({ di, id, root, projects }) => {
    const settings = await di.settings(id, "owner", { config, revision: null });
    await di.action(id, "owner", { action: "start", prompt: "Add an about page", consent: true, readOnly: true, revision: settings.revision });
    await until(() => di.get(id, "owner").status !== "running");

    const [entry] = di.get(id, "owner").runLog;
    assert.ok(entry, "the finished run is recorded");
    assert.equal(entry.prompt, "Add an about page");
    assert.equal(entry.mode, "ask");
    assert.ok(["completed", "failed", "refused"].includes(entry.outcome));
    assert.ok(Number.isInteger(entry.durationMs));
    assert.ok(Array.isArray(entry.tools));

    // The log survives a restart: it is what the user hands over when
    // reporting that a run went wrong.
    const reopened = createDI({ projects, dataDir: join(root, "studio"), env: { NIRAL_HOME: join(root, "di") }, isSessionValid: () => true });
    try {
      const restored = reopened.get(id, "owner").runLog;
      assert.equal(restored.length, 1);
      assert.equal(restored[0].prompt, "Add an about page");
    } finally { await reopened.close(); }
  }, async () => response({ content: "Select Agent beside the model picker and resend to save the page." }));
});

test("DI saved chats survive restart, isolate owners and restore bounded model context", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => { requests.push(JSON.parse(options.body)); return response({ content: "Remembered response" }); };
  await fixture(async ({ di, projects, id, root }) => {
    const settings = await di.settings(id, "owner", { revision: null, config });
    const send = async (service, prompt) => {
      await service.action(id, "owner", { action: "start", prompt, consent: true, readOnly: true, revision: settings.revision });
      await until(() => service.get(id, "owner").status === "completed");
    };
    await send(di, "Remember the project color is green");
    const first = di.get(id, "owner");
    assert.equal(first.chats.length, 1);
    assert.equal(first.context.messages, 2);
    await di.action(id, "owner", { action: "new" });
    assert.equal(di.get(id, "owner").messages.length, 0);
    await send(di, "An unrelated conversation");
    assert.ok(!JSON.stringify(requests.at(-1)).includes("project color"));
    await di.action(id, "owner", { action: "open", id: first.chatId });
    await send(di, "What color?");
    assert.ok(JSON.stringify(requests.at(-1)).includes("project color is green"));
    assert.equal(di.get(id, "other").chats.length, 0);
    await assert.rejects(di.action(id, "other", { action: "open", id: first.chatId }), /no longer/);
    await di.action(id, "owner", { action: "rename", id: first.chatId, title: "Project decisions" });
    await di.close();
    const reopened = createDI({ projects, dataDir: join(root, "studio"), env: { NIRAL_HOME: join(root, "di") }, isSessionValid: () => true, fetchImpl });
    try {
      assert.equal(reopened.get(id, "owner").title, "Project decisions");
      assert.equal(reopened.get(id, "owner").messages.length, 4);
      assert.deepEqual(reopened.get(id, "owner").proposals, []);
      for (let turn = 0; turn < 9; turn++) await send(reopened, `Follow-up ${turn}`);
      const result = reopened.get(id, "owner");
      // The window is bounded by whatever limit the snapshot reports, so raising
      // it does not silently invalidate this check.
      assert.ok(result.messages.length > 16);
      assert.ok(result.context.maxMessages >= 16);
      assert.ok(result.context.messages <= result.context.maxMessages);
      assert.ok(result.context.bytes <= result.context.maxBytes);
      assert.ok(result.context.messages > 0);
      await reopened.action(id, "owner", { action: "delete", id: first.chatId });
      assert.equal(reopened.get(id, "owner").messages.length, 0);
      assert.equal(reopened.get(id, "owner").chats.length, 1);
    } finally { await reopened.close(); }
  }, fetchImpl);
});

test("DI history follows the account across logins without retaining session tokens", async () => {
  await fixture(async ({ projects, id, root }) => {
    const dataDir = join(root, "studio");
    const auth = createAuth(dataDir);
    const first = auth.setup(auth.setupToken, "tester", "temporary-test-password");
    const second = auth.login("tester", "temporary-test-password");
    const service = createDI({ projects, dataDir, getOwner: session => auth.user(session)?.username, isSessionValid: session => !!auth.user(session), env: { NIRAL_HOME: join(root, "di") }, fetchImpl: async () => response({ content: "Saved answer" }) });
    try {
      const settings = await service.settings(id, first, { config, revision: null });
      const input = { action: "start", prompt: "A remembered decision", consent: true, readOnly: true, revision: settings.revision };
      await service.action(id, first, input);
      await until(() => service.get(id, first).status === "completed");
      const chat = service.get(id, first);
      assert.equal(service.get(id, second).chatId, chat.chatId);
      await service.action(id, first, { action: "rename", id: chat.chatId, title: "Decisions" });
      await assert.rejects(service.action(id, second, input), /another window/);
      await service.action(id, second, { action: "open", id: chat.chatId });
      await assert.rejects(service.action(id, second, { ...input, chatId: "stale-chat" }), /active chat changed/);
      await service.action(id, second, input);
      await until(() => service.get(id, second).status === "completed");
      assert.equal(service.get(id, second).title, "Decisions");
      const otherApp = join(root, "other-app");
      mkdirSync(join(otherApp, "routes"), { recursive: true });
      assert.equal(service.get(projects.open(otherApp).id, second).chats.length, 0);
      await service.closeOwner(first);
      auth.logout(first);
      assert.throws(() => service.get(id, first), /unavailable/);
      const third = auth.login("tester", "temporary-test-password");
      assert.equal(service.get(id, third).messages.length, 4);
      const files = readdirSync(join(dataDir, "di-chats"));
      assert.equal(files.length, 1);
      const stored = join(dataDir, "di-chats", files[0]);
      assert.equal(statSync(stored).mode & 0o777, 0o600);
      const text = readFileSync(stored, "utf8");
      for (const token of [first, second, third]) assert.ok(!text.includes(token));
    } finally { await service.close(); }
  });
});

for (const protocol of ["chat-completions", "responses", "anthropic"]) {
  test(`DI restores text-only assistant context for ${protocol}`, async () => {
    const bodies = [];
    await fixture(async ({ di, id }) => {
      const settings = await di.settings(id, "owner", { config: { ...config, protocol }, revision: null });
      for (const prompt of ["Remember this decision", "Continue"]) {
        await di.action(id, "owner", { action: "start", prompt, readOnly: true, consent: true, revision: settings.revision });
        await until(() => di.get(id, "owner").status !== "running");
        assert.equal(di.get(id, "owner").status, "completed");
      }
      assert.equal(bodies.length, 2);
      const messages = bodies[1].messages || bodies[1].input;
      assert.ok(messages.some(message => message.role === "assistant" && JSON.stringify(message).includes("Retained answer")));
      assert.ok(messages.some(message => message.role === "user" && message.content === "Remember this decision"));
    }, async (url, options) => {
      bodies.push(JSON.parse(options.body));
      if (protocol === "chat-completions") return response({ content: "Retained answer" });
      const body = protocol === "responses" ? { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Retained answer" }] }] } : { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Retained answer" }] };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    });
  });
}

test("Studio DI isolates approvals, queues edits without writing and cancels pending tools", async () => {
  let requests = 0;
  await fixture(async ({ di, id, app }) => {
    assert.throws(() => di.get(id, "invalid"), /unavailable/);
    const settings = await di.settings(id, "owner", { revision: null, config });
    await assert.rejects(di.action(id, "owner", { action: "start", prompt: "Change the heading", readOnly: false, consent: false, revision: settings.revision }), /confirm/);
    assert.equal(requests, 0);
    await di.action(id, "owner", { action: "start", prompt: "Change the heading", readOnly: false, consent: true, revision: settings.revision });
    await until(() => di.get(id, "owner").approval);
    const approval = di.get(id, "owner").approval;
    assert.equal(approval.name, "read_file");
    await assert.rejects(di.action(id, "other", { action: "approve", id: approval.id, approved: true }), /no longer/);
    await assert.rejects(di.settings(id, "owner", { revision: settings.revision, config }), /Stop active/);
    await di.action(id, "owner", { action: "approve", id: approval.id, approved: true });
    await until(() => di.get(id, "owner").approval?.name === "propose_file");
    await di.action(id, "owner", { action: "approve", id: di.get(id, "owner").approval.id, approved: true });
    await until(() => di.get(id, "owner").status === "completed");
    const result = di.get(id, "owner");
    assert.equal(result.proposals[0].content, "<h1>After</h1>");
    assert.equal(readFileSync(join(app, "routes/index.niral"), "utf8"), "<h1>Before</h1>");
    assert.equal(di.get(id, "other").messages.length, 0);
    await di.action(id, "owner", { action: "clear" });
    requests = 0;
    await di.action(id, "owner", { action: "start", prompt: "Explain", readOnly: true, consent: true, revision: settings.revision });
    await until(() => di.get(id, "owner").approval);
    await di.action(id, "owner", { action: "cancel" });
    assert.equal(di.get(id, "owner").status, "cancelled");
    assert.equal(di.get(id, "owner").approval, null);
    assert.equal(requests, 1);
  }, async (url, options) => {
    requests++;
    const body = JSON.parse(options.body);
    if (requests === 1) return response({ tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "routes/index.niral" }) } }] });
    if (requests === 2) {
      const source = JSON.parse(body.messages.at(-1).content);
      return response({ tool_calls: [{ id: "propose", type: "function", function: { name: "propose_file", arguments: JSON.stringify({ path: "routes/index.niral", content: "<h1>After</h1>", expectedHash: source.hash }) } }] });
    }
    return response({ content: "Review the proposed heading, then save and test." });
  });
});

test("Studio DI settings reject credentials, stale configuration and unapproved destinations", async () => {
  await fixture(async ({ di, id, root }) => {
    assert.equal((await di.settings(id, "owner")).config, null);
    await assert.rejects(di.settings(id, "owner", { revision: null, config: { ...config, apiKey: "not-a-real-key" } }), /invalid configuration/);
    const first = await di.settings(id, "owner", { revision: null, config });
    await assert.rejects(di.settings(id, "owner", { revision: null, config }), /changed/);
    const next = await di.settings(id, "owner", { revision: first.revision, config: { ...config, model: "other" } });
    await assert.rejects(di.action(id, "owner", { action: "start", prompt: "Hello", readOnly: true, consent: true, revision: first.revision }), /settings changed/);
    assert.notEqual(first.revision, next.revision);
    assert.equal(JSON.parse(readFileSync(join(root, "di/di.json"), "utf8")).model, "other");
  }, () => assert.fail("No network calls expected"));
});

test("Studio stores destination-bound credentials privately and separates model selection from settings", async () => {
  const requests = [];
  await fixture(async ({ di, id, root, projects }) => {
    const secured = { ...config, auth: "bearer", keyEnv: "DI_STUDIO_KEY" };
    let saved = await di.settings(id, "owner", { config: secured, credentials: { apiKey: "fake-local-key" }, revision: null });
    assert.equal(saved.credentialSource, "local");
    assert.ok(!JSON.stringify(saved).includes("fake-local-key"));
    assert.ok(!readFileSync(join(root, "di/di.json"), "utf8").includes("fake-local-key"));
    assert.equal(statSync(join(root, "studio/di-provider.json")).mode & 0o777, 0o600);
    await assert.rejects(di.settings(id, "owner", { action: "models", revision: saved.revision }), /confirm/);
    const listing = await di.settings(id, "owner", { action: "models", revision: saved.revision, consent: true });
    assert.deepEqual(listing.models.map(model => model.id), ["fixture", "second-model"]);
    assert.equal(requests[0].headers.authorization, "Bearer fake-local-key");
    const previous = saved.revision;
    saved = await di.settings(id, "owner", { model: "second-model", revision: previous });
    assert.equal(saved.credentialAvailable, true);
    assert.equal(saved.config.model, "second-model");
    await assert.rejects(di.settings(id, "owner", { model: "old-model", revision: previous }), /changed/);
    saved = await di.settings(id, "owner", { config: { ...secured, baseURL: "https://different.example/v1" }, revision: saved.revision });
    assert.equal(saved.credentialAvailable, false);
    assert.equal(JSON.parse(readFileSync(join(root, "studio/di-provider.json"), "utf8")).credential, null);
    assert.equal(saved.profiles.find(item => item.config.model === "fixture").credentialSource, "local");
    assert.ok(!JSON.stringify(saved).includes("fake-local-key"));
    const bedrock = { protocol: "bedrock", auth: "iam", region: "us-east-1", baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com", model: "test.model" };
    saved = await di.settings(id, "owner", { config: bedrock, credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake-aws-secret", sessionToken: "fake-session" }, revision: saved.revision });
    assert.equal(saved.credentialAvailable, true);
    await assert.rejects(di.settings(id, "owner", { config: { ...bedrock, baseURL: "https://evil.example" }, revision: saved.revision }), /invalid Bedrock/);
    const reopened = createDI({ projects, dataDir: join(root, "studio"), env: { NIRAL_HOME: join(root, "di") }, isSessionValid: () => true, fetchImpl: async () => assert.fail("No network expected") });
    try { assert.equal((await reopened.settings(id, "owner")).credentialAvailable, true); }
    finally { await reopened.close(); }
    for (const prompt of ["Remember this", "Continue"]) {
      await di.action(id, "owner", { action: "start", prompt, consent: true, readOnly: true, revision: saved.revision });
      await until(() => di.get(id, "owner").status !== "running");
      assert.equal(di.get(id, "owner").status, "completed");
    }
    const history = JSON.parse(new TextDecoder().decode(requests.at(-1).body)).messages;
    assert.ok(history.some(message => message.role === "assistant" && message.content[0].text === "Bedrock answer"));
    assert.ok(!JSON.stringify(di.get(id, "owner")).includes("fake-aws-secret"));
    saved = await di.settings(id, "owner", { config: bedrock, credentials: null, revision: saved.revision });
    assert.equal(saved.credentialAvailable, false);
  }, async (url, init) => {
    requests.push({ url, ...init });
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "second-model" }] });
    return Response.json({ output: { message: { role: "assistant", content: [{ text: "Bedrock answer" }] } }, stopReason: "end_turn" });
  });
});
const PROTOCOLS = new Set(["chat-completions", "responses", "anthropic"]);
/**
 * Room for a real change: several files, or one long one, in a single reply.
 * Every current coding model accepts at least this, and the user can raise or
 * lower it with --max-output-tokens.
 */
const DEFAULT_OUTPUT_TOKENS = 16384;
const AUTH = new Set(["bearer", "api-key", "x-api-key", "none"]);
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * One message for every protocol violation made it impossible to tell a
 * content filter from a truncated reply from a tool-argument parse failure.
 * The reason is named, so the host can act on it and the user can report it.
 */
const REASONS = {
  DI_RESPONSE_FILTERED: "the provider's content filter stopped the reply",
  DI_RESPONSE_INCOMPLETE: "the reply ended early, often the output token limit",
  DI_RESPONSE_EMPTY: "the provider returned nothing",
  DI_RESPONSE_PROVIDER_ERROR: "the provider reported an error",
  DI_RESPONSE_TOOL_ARGUMENTS: "the provider sent tool arguments that are not valid JSON",
  DI_RESPONSE_JSON: "the response body was not valid JSON",
  DI_RESPONSE_PROTOCOL: "the response did not match the configured protocol",
  DI_RESPONSE_UNSUPPORTED: "the response used a shape DI does not support",
};

/**
 * The reply hit the output budget. Recoverable: the agent can ask the model
 * to continue in a smaller step rather than ending the run.
 */
function truncated() {
  const error = new Error("DI: the reply reached the output token limit (DI_RESPONSE_TRUNCATED)");
  error.code = "DI_RESPONSE_TRUNCATED";
  return error;
}

function invalidResponse(code = "DI_RESPONSE_UNSUPPORTED") {
  const error = new Error(`DI: ${REASONS[code] ?? REASONS.DI_RESPONSE_UNSUPPORTED} (${code})`);
  error.code = code;
  return error;
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`DI: ${name} must be a positive integer`);
}

function toolCall(id, name, args) {
  if (typeof id !== "string" || !id || id.length > 256 || typeof name !== "string" || !TOOL_NAME.test(name)) throw invalidResponse();
  let input = args;
  if (typeof args === "string") {
    try { input = JSON.parse(args); } catch { throw invalidResponse("DI_RESPONSE_TOOL_ARGUMENTS"); }
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalidResponse("DI_RESPONSE_TOOL_ARGUMENTS");
  return { id, name, arguments: input };
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function decode(protocol, data) {
  if (data?.error != null) throw invalidResponse("DI_RESPONSE_PROVIDER_ERROR");
  let content = "";
  let toolCalls = [];
  let native;
  let refused = false;
  if (protocol === "chat-completions") {
    const choice = data?.choices?.[0];
    const message = choice?.message;
    if (choice?.finish_reason === "length") throw truncated();
    if (choice?.finish_reason === "content_filter") throw invalidResponse("DI_RESPONSE_FILTERED");
    if (!message || message.role !== "assistant") throw invalidResponse("DI_RESPONSE_PROTOCOL");
    if (!["stop", "tool_calls"].includes(choice.finish_reason)) throw invalidResponse("DI_RESPONSE_INCOMPLETE");
    if (message.content != null && typeof message.content !== "string") throw invalidResponse();
    if (message.function_call) throw invalidResponse();
    content = message.content ?? "";
    refused = Boolean(message.refusal);
    if (refused) content = typeof message.refusal === "string" ? message.refusal : "Provider refused this request.";
    if (message.tool_calls != null && !Array.isArray(message.tool_calls)) throw invalidResponse();
    toolCalls = (message.tool_calls ?? []).map((call) => {
      if (call?.type !== "function" || typeof call.function?.arguments !== "string") throw invalidResponse();
      return toolCall(call.id, call.function?.name, call.function?.arguments);
    });
    if ((choice.finish_reason === "tool_calls") !== (toolCalls.length > 0)) throw invalidResponse();
    native = message;
  } else if (protocol === "responses") {
    if (data?.status === "incomplete" && data.incomplete_details?.reason === "max_output_tokens") throw truncated();
    if (data?.status === "incomplete" && data.incomplete_details?.reason === "content_filter") throw invalidResponse("DI_RESPONSE_FILTERED");
    if (!Array.isArray(data?.output) || typeof data?.status !== "string") throw invalidResponse("DI_RESPONSE_PROTOCOL");
    if (data.status !== "completed") throw invalidResponse("DI_RESPONSE_INCOMPLETE");
    native = data.output;
    for (const item of native) {
      if (item?.type === "function_call") {
        if (typeof item.arguments !== "string" || (item.status != null && item.status !== "completed")) throw invalidResponse();
        toolCalls.push(toolCall(item.call_id, item.name, item.arguments));
      } else if (item?.type === "message") {
        if (item.role !== "assistant" || !Array.isArray(item.content) || (item.status != null && item.status !== "completed")) throw invalidResponse();
        for (const block of item.content) {
          if (block?.type === "output_text" && typeof block.text === "string") content += block.text;
          else if (block?.type === "refusal" && typeof block.refusal === "string") { refused = true; content += block.refusal; }
          else throw invalidResponse();
        }
      } else if (!item || typeof item.type !== "string") throw invalidResponse();
      // Providers add output item types over time (reasoning, built-in tool
      // calls). An unknown one is not an error: the assistant's own message
      // and function calls are still present and valid.
    }
    if (!toolCalls.length && !content && !native.some(item => item?.type === "message" || item?.type === "function_call")) {
      throw invalidResponse("DI_RESPONSE_EMPTY");
    }
  } else {
    if (data?.stop_reason === "max_tokens") throw truncated();
    if (data?.role !== "assistant" || !Array.isArray(data.content)) throw invalidResponse("DI_RESPONSE_PROTOCOL");
    if (!["end_turn", "tool_use", "stop_sequence", "refusal"].includes(data.stop_reason)) throw invalidResponse("DI_RESPONSE_INCOMPLETE");
    native = data.content;
    refused = data.stop_reason === "refusal";
    for (const block of native) {
      if (block?.type === "text" && typeof block.text === "string") content += block.text;
      else if (block?.type === "tool_use") {
        if (typeof block.input !== "object") throw invalidResponse();
        toolCalls.push(toolCall(block.id, block.name, block.input));
      }
      else if (!["thinking", "redacted_thinking"].includes(block?.type)) throw invalidResponse();
    }
    if ((data.stop_reason === "tool_use") !== (toolCalls.length > 0)) throw invalidResponse();
  }
  if (new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length) throw invalidResponse();
  if (!toolCalls.length && !content && !refused) throw invalidResponse("DI_RESPONSE_EMPTY");
  if (refused && toolCalls.length) throw invalidResponse();
  const usage = data.usage ?? {};
  return {
    role: "assistant", content, toolCalls, refused,
    native: { protocol, value: native },
    usage: {
      inputTokens: tokenCount(protocol === "chat-completions" ? usage.prompt_tokens : usage.input_tokens),
      outputTokens: tokenCount(protocol === "chat-completions" ? usage.completion_tokens : usage.output_tokens),
      cacheReadTokens: tokenCount(protocol === "anthropic" ? usage.cache_read_input_tokens : (usage.input_tokens_details ?? usage.prompt_tokens_details)?.cached_tokens),
      cacheWriteTokens: tokenCount(usage.cache_creation_input_tokens),
    },
  };
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** A user turn carrying images, spelled the way each protocol expects. */
function userBlocks(protocol, message) {
  const blocks = [];
  for (const image of message.images) {
    if (!IMAGE_TYPES.has(image.mediaType) || typeof image.data !== "string" || !image.data) {
      throw new Error("DI: unsupported image attachment");
    }
    if (protocol === "chat-completions") blocks.push({ type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` } });
    else if (protocol === "responses") blocks.push({ type: "input_image", image_url: `data:${image.mediaType};base64,${image.data}` });
    else blocks.push({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } });
  }
  const text = protocol === "responses" ? { type: "input_text", text: message.content } : { type: "text", text: message.content };
  return [...blocks, text];
}

function encodeMessages(protocol, messages) {
  const result = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      if (message.native?.protocol !== protocol) throw new Error("DI: conversation belongs to a different provider protocol");
      if (protocol === "responses") result.push(...message.native.value);
      else if (protocol === "anthropic") result.push({ role: "assistant", content: message.native.value });
      else result.push(message.native.value);
    } else if (message.role === "tool") {
      if (protocol === "responses") result.push({ type: "function_call_output", call_id: message.callId, output: message.content });
      else if (protocol === "chat-completions") result.push({ role: "tool", tool_call_id: message.callId, content: message.content });
      else {
        const block = { type: "tool_result", tool_use_id: message.callId, content: message.content, is_error: message.isError === true };
        const last = result.at(-1);
        if (last?.role === "user" && Array.isArray(last.content)) last.content.push(block);
        else result.push({ role: "user", content: [block] });
      }
    } else if (message.role === "user" && typeof message.content === "string") {
      if (message.images?.length) result.push({ role: "user", content: userBlocks(protocol, message) });
      else result.push({ role: "user", content: message.content });
    } else throw new Error("DI: unsupported conversation message");
  }
  return result;
}

async function readJSON(response, maxBytes) {
  if (!response.body) throw invalidResponse("DI_RESPONSE_JSON");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("DI: provider response exceeded the byte limit");
      chunks.push(Buffer.from(value));
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw invalidResponse("DI_RESPONSE_JSON"); }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readEventStream(response, maxBytes, protocol, onText, onTool, signal) {
  if (!response.body) throw invalidResponse("DI_RESPONSE_INCOMPLETE");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let lines = [];
  let size = 0;
  let ended = false;
  let data;
  const message = { role: "assistant", content: "" };
  const calls = new Map();
  const inputs = new Map();
  const notifyTool = name => { if (typeof name === "string" && TOOL_NAME.test(name)) onTool?.(name); };
  const text = value => { if (typeof value !== "string") throw invalidResponse(); if (value) onText(value); };
  function consume() {
    if (!lines.length) return;
    const payload = lines.join("\n");
    lines = [];
    if (ended) throw invalidResponse();
    if (payload === "[DONE]" && protocol === "chat-completions") { ended = true; return; }
    let event;
    try { event = JSON.parse(payload); } catch { throw invalidResponse("DI_RESPONSE_JSON"); }
    if (event.error || event.type === "error") throw invalidResponse("DI_RESPONSE_PROVIDER_ERROR");
    if (protocol === "responses") {
      if (["response.completed", "response.incomplete", "response.failed"].includes(event.type)) { data = event.response; ended = true; }
      else if (["response.output_text.delta", "response.refusal.delta"].includes(event.type)) text(event.delta);
      else if (event.type === "response.output_item.added" && event.item?.type === "function_call") notifyTool(event.item.name);
    } else if (protocol === "chat-completions") {
      data ??= { choices: [{ message, finish_reason: null }] };
      if (event.usage) data.usage = event.usage;
      const choice = event.choices?.find(item => item.index === 0);
      if (!choice) return;
      if (choice.finish_reason != null) data.choices[0].finish_reason = choice.finish_reason;
      const delta = choice.delta || {};
      for (const [key, value] of Object.entries(delta)) {
        if (key === "role") { if (value !== "assistant") throw invalidResponse(); }
        else if (key === "tool_calls") {
          if (!Array.isArray(value)) throw invalidResponse();
          for (const part of value) {
            if (!Number.isSafeInteger(part.index) || part.index < 0) throw invalidResponse();
            const call = calls.get(part.index) || { id: "", type: "function", function: { name: "", arguments: "" } };
            if (part.id) call.id += part.id;
            if (part.type && part.type !== "function") throw invalidResponse();
            if (part.function?.name) { call.function.name += part.function.name; notifyTool(call.function.name); }
            if (part.function?.arguments != null) {
              if (typeof part.function.arguments !== "string") throw invalidResponse("DI_RESPONSE_TOOL_ARGUMENTS");
              call.function.arguments += part.function.arguments;
            }
            calls.set(part.index, call);
          }
          message.tool_calls = [...calls.values()];
        } else if (typeof value === "string") {
          if (!Object.hasOwn(message, key)) Object.defineProperty(message, key, { value: "", writable: true, enumerable: true, configurable: true });
          message[key] += value;
          if (key === "content" || key === "refusal") text(value);
        } else if (value != null) throw invalidResponse();
      }
    } else {
      if (event.type === "message_start") data = event.message;
      else if (event.type === "content_block_start") {
        if (!data || !Array.isArray(data.content) || !Number.isSafeInteger(event.index) || event.index !== data.content.length) throw invalidResponse();
        data.content.push(event.content_block);
        if (event.content_block?.type === "text") text(event.content_block.text);
        if (event.content_block?.type === "tool_use") notifyTool(event.content_block.name);
      } else if (event.type === "content_block_delta") {
        const block = data?.content?.[event.index];
        if (!block) throw invalidResponse();
        const delta = event.delta;
        if (delta?.type === "text_delta" && block.type === "text") { text(delta.text); block.text += delta.text; }
        else if (delta?.type === "input_json_delta" && block.type === "tool_use" && typeof delta.partial_json === "string") inputs.set(event.index, (inputs.get(event.index) || "") + delta.partial_json);
        else if (delta?.type === "thinking_delta" && block.type === "thinking" && typeof delta.thinking === "string") block.thinking += delta.thinking;
        else if (delta?.type === "signature_delta" && typeof delta.signature === "string") block.signature = (block.signature || "") + delta.signature;
        else throw invalidResponse();
      } else if (event.type === "message_delta") {
        if (!data) throw invalidResponse();
        Object.assign(data, event.delta, { usage: { ...data.usage, ...event.usage } });
      } else if (event.type === "message_stop") ended = true;
    }
  }
  function drain() {
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (!line) consume();
      else if (line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    while (!ended) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) { buffer += decoder.decode(); drain(); break; }
      size += value.byteLength;
      if (size > maxBytes) throw new Error("DI: provider response exceeded the byte limit");
      buffer += decoder.decode(value, { stream: true });
      drain();
    }
    if (!ended || !data) throw invalidResponse("DI_RESPONSE_INCOMPLETE");
    for (const [index, input] of inputs) {
      try { data.content[index].input = JSON.parse(input); } catch { throw invalidResponse("DI_RESPONSE_TOOL_ARGUMENTS"); }
    }
    return data;
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createProvider({
  protocol, baseURL, model, apiKey, getCredential,
  auth = protocol === "anthropic" ? "x-api-key" : "bearer",
  apiVersion, maxOutputTokens, timeoutMs = 120000,
  maxRequestBytes = 2 * 1024 * 1024, maxResponseBytes = 4 * 1024 * 1024,
}, { fetchImpl = globalThis.fetch } = {}) {
  if (!PROTOCOLS.has(protocol)) throw new Error("DI: unsupported API protocol");
  if (!AUTH.has(auth)) throw new Error("DI: unsupported authentication mode");
  if (typeof model !== "string" || !model.trim()) throw new Error("DI: an explicit model is required");
  if (getCredential != null && typeof getCredential !== "function") throw new Error("DI: getCredential must be a function");
  if (maxOutputTokens !== undefined) positiveInteger(maxOutputTokens, "maxOutputTokens");
  for (const [name, value] of Object.entries({ timeoutMs, maxRequestBytes, maxResponseBytes })) positiveInteger(value, name);
  if (timeoutMs > 2147483647) throw new Error("DI: timeoutMs is too large");
  let url;
  try { url = new URL(baseURL); } catch { throw new Error("DI: a valid API base URL is required"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("DI: HTTPS is required except on loopback endpoints");
  if (url.username || url.password || url.search || url.hash) throw new Error("DI: base URL must not contain credentials, query parameters or fragments");
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${protocol === "chat-completions" ? "chat/completions" : protocol === "responses" ? "responses" : "messages"}`;
  if (apiVersion != null) {
    if (typeof apiVersion !== "string" || !apiVersion.trim()) throw new Error("DI: invalid API version");
    if (protocol !== "anthropic") url.searchParams.set("api-version", apiVersion);
  }

  return Object.freeze({
    protocol,
    async complete({ system = "", messages, tools = [], signal, onText, onTool }) {
      if (onText != null && typeof onText !== "function") throw new Error("DI: onText must be a function");
      signal?.throwIfAborted();
      const history = encodeMessages(protocol, messages);
      const definitions = tools.map(({ name, description, parameters }) => {
        if (typeof name !== "string" || !TOOL_NAME.test(name) || typeof description !== "string" || parameters?.type !== "object") throw new Error("DI: invalid tool definition");
        if (protocol === "anthropic") return { name, description, input_schema: parameters };
        const definition = { name, description, parameters, strict: false };
        return protocol === "responses" ? { type: "function", ...definition } : { type: "function", function: definition };
      });
      const body = { model, stream: typeof onText === "function", ...(definitions.length ? { tools: definitions } : {}) };
      // A coding agent writes whole files in one reply. 4096 tokens truncates
      // a multi-file change mid-sentence, which surfaces to the user as a
      // protocol error rather than as the budget it is.
      const outputTokens = maxOutputTokens ?? DEFAULT_OUTPUT_TOKENS;
      if (protocol === "responses") Object.assign(body, { instructions: system, input: history, store: false, include: ["reasoning.encrypted_content"], max_output_tokens: outputTokens });
      else if (protocol === "anthropic") Object.assign(body, { system, messages: history, max_tokens: outputTokens });
      else Object.assign(body, { messages: [...(system ? [{ role: "system", content: system }] : []), ...history], max_completion_tokens: outputTokens });
      const serialized = JSON.stringify(body);
      if (Buffer.byteLength(serialized) > maxRequestBytes) throw new Error("DI: request exceeded the byte limit");
      const headers = { "content-type": "application/json" };
      if (protocol === "anthropic") headers["anthropic-version"] = apiVersion ?? "2023-06-01";
      if (auth !== "none") {
        let credential;
        try { credential = getCredential ? await getCredential({ signal }) : apiKey; } catch { throw new Error("DI: credential acquisition failed"); }
        signal?.throwIfAborted();
        if (typeof credential !== "string" || !credential.trim() || /[\r\n]/.test(credential)) throw new Error("DI: a valid credential is required");
        headers[auth === "bearer" ? "authorization" : auth] = auth === "bearer" ? `Bearer ${credential}` : credential;
      }
      const requestSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]);
      let response;
      try {
        response = await fetchImpl(url.href, { method: "POST", headers, body: serialized, redirect: "error", signal: requestSignal });
      } catch {
        signal?.throwIfAborted();
        if (requestSignal.aborted) throw new Error("DI: provider request timed out");
        throw new Error("DI: provider connection failed (redirects are blocked)");
      }
      if (!response.ok) {
        // A 4xx is a mistake in the request, and the provider says which one.
        // Without it the user is left guessing between endpoint, deployment
        // name, API version and protocol. Only the provider's own error code
        // and message are taken, never the body wholesale: an error response
        // can echo the prompt back, and that is the user's content.
        let detail = "";
        if (response.status >= 400 && response.status < 500) {
          try {
            const body = await response.json();
            const reported = body?.error ?? body;
            const code = typeof reported?.code === "string" ? reported.code : "";
            const message = typeof reported?.message === "string" ? reported.message : "";
            const text = [code, message].filter(Boolean).join(": ").slice(0, 300);
            if (text) detail = ` — ${text}`;
          } catch { /* a provider that does not explain itself is ordinary */ }
        }
        await response.body?.cancel().catch(() => {});
        throw new Error(`DI: provider HTTP ${response.status}${detail || "; check endpoint, model, authentication and quota"}`);
      }
      let data;
      try {
        data = onText && response.headers.get("content-type")?.includes("text/event-stream")
          ? await readEventStream(response, maxResponseBytes, protocol, onText, onTool, requestSignal)
          : await readJSON(response, maxResponseBytes);
      } catch (error) {
        signal?.throwIfAborted();
        if (requestSignal.aborted) throw new Error("DI: provider request timed out");
        if (error.message === "DI: provider response exceeded the byte limit") throw error;
        if (error.code?.startsWith("DI_RESPONSE_")) throw invalidResponse(error.code);
        throw invalidResponse();
      }
      signal?.throwIfAborted();
      return decode(protocol, data);
    },
  });
}
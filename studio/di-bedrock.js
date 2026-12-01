import { BedrockRuntimeClient, ConverseCommand, ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime";
import { BedrockClient, ListFoundationModelsCommand, ListInferenceProfilesCommand } from "@aws-sdk/client-bedrock";

export function bedrockEndpoint(region, runtime = true) {
  if (typeof region !== "string" || !/^(us|eu|ap|sa|ca|me|af|il|mx)-(?:gov-)?[a-z]+-\d+$/.test(region)) throw new Error("DI: enter a supported AWS region, such as us-east-1.");
  return `https://bedrock${runtime ? "-runtime" : ""}.${region}.amazonaws.com`;
}

function clientOptions(region, credentials, fetchImpl, runtime) {
  if (!credentials?.accessKeyId || !credentials?.secretAccessKey) throw new Error("DI: AWS access key ID and secret access key are required.");
  return {
    region, credentials, endpoint: bedrockEndpoint(region, runtime), maxAttempts: 1,
    requestHandler: {
      async handle(request, { abortSignal } = {}) {
        const signal = AbortSignal.any([...(abortSignal ? [abortSignal] : []), AbortSignal.timeout(120000)]);
        const url = new URL(`${request.protocol}//${request.hostname}${request.path}`);
        for (const [name, value] of Object.entries(request.query || {})) for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(name, item ?? "");
        let response;
        try { response = await fetchImpl(url.href, { method: request.method, headers: request.headers, body: request.body, redirect: "error", signal }); }
        catch { signal.throwIfAborted(); throw new Error("DI: Bedrock connection failed."); }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`DI: Bedrock HTTP ${response.status}; check IAM permissions, region, model access and credentials.`);
        }
        const reader = response.body?.getReader();
        if (!reader) throw new Error("DI: empty Bedrock response.");
        if (request.path.endsWith("/converse-stream")) {
          const body = (async function* () {
            let size = 0;
            const abort = () => { void reader.cancel().catch(() => {}); };
            signal.addEventListener("abort", abort, { once: true });
            try {
              signal.throwIfAborted();
              while (true) {
                const { done, value } = await reader.read();
                signal.throwIfAborted();
                if (done) break;
                size += value.byteLength;
                if (size > 4 * 1024 * 1024) throw new Error("DI: Bedrock response exceeded the byte limit.");
                yield value;
              }
            } finally { signal.removeEventListener("abort", abort); await reader.cancel().catch(() => {}); reader.releaseLock(); }
          })();
          return { response: { statusCode: response.status, headers: Object.fromEntries(response.headers), body } };
        }
        const chunks = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 4 * 1024 * 1024) throw new Error("DI: Bedrock response exceeded the byte limit.");
            chunks.push(Buffer.from(value));
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        return { response: { statusCode: response.status, headers: Object.fromEntries(response.headers), body: Buffer.concat(chunks) } };
      },
    },
  };
}

export function createBedrockProvider(config, { credentials, fetchImpl = globalThis.fetch }) {
  if (config.maxOutputTokens !== undefined && (!Number.isSafeInteger(config.maxOutputTokens) || config.maxOutputTokens < 1)) throw new Error("DI: maxOutputTokens must be a positive integer");
  const client = new BedrockRuntimeClient(clientOptions(config.region, credentials, fetchImpl, true));
  return {
    protocol: "bedrock",
    async complete({ system = "", messages, tools = [], signal, onText, onTool }) {
      if (onText != null && typeof onText !== "function") throw new Error("DI: onText must be a function");
      signal?.throwIfAborted();
      const history = [];
      for (const message of messages) {
        if (message.role === "assistant") {
          if (message.native?.protocol !== "bedrock") throw new Error("DI: conversation belongs to a different provider protocol.");
          history.push(message.native.value);
        } else if (message.role === "tool") {
          const block = { toolResult: { toolUseId: message.callId, content: [{ text: message.content }], status: message.isError ? "error" : "success" } };
          if (history.at(-1)?.role === "user") history.at(-1).content.push(block);
          else history.push({ role: "user", content: [block] });
        } else if (message.role === "user" && typeof message.content === "string") {
          // Converse takes raw bytes rather than base64 text for images.
          const images = (message.images || []).map(image => {
            const format = { "image/png": "png", "image/jpeg": "jpeg", "image/gif": "gif", "image/webp": "webp" }[image.mediaType];
            if (!format || typeof image.data !== "string" || !image.data) throw new Error("DI: unsupported image attachment");
            return { image: { format, source: { bytes: Buffer.from(image.data, "base64") } } };
          });
          history.push({ role: "user", content: [...images, { text: message.content }] });
        }
        else throw new Error("DI: unsupported conversation message.");
      }
      const input = { modelId: config.model, messages: history, ...(system ? { system: [{ text: system }] } : {}), ...(config.maxOutputTokens !== undefined ? { inferenceConfig: { maxTokens: config.maxOutputTokens } } : {}) };
      if (tools.length) input.toolConfig = { tools: tools.map(({ name, description, parameters }) => ({ toolSpec: { name, description, inputSchema: { json: parameters } } })) };
      if (Buffer.byteLength(JSON.stringify(input)) > 2 * 1024 * 1024) throw new Error("DI: request exceeded the byte limit.");
      const invalid = () => new Error("DI: malformed or unsupported Bedrock response.");
      let data = await client.send(onText ? new ConverseStreamCommand(input) : new ConverseCommand(input), { abortSignal: signal });
      if (onText) {
        const result = { output: { message: { role: null, content: [] } } };
        const blocks = result.output.message.content;
        for await (const event of data.stream) {
          signal?.throwIfAborted();
          if (event.messageStart) result.output.message.role = event.messageStart.role;
          else if (event.contentBlockStart) {
            const { contentBlockIndex: index, start } = event.contentBlockStart;
            if (!Number.isSafeInteger(index) || index !== blocks.length) throw invalid();
            if (start.toolUse) {
              blocks[index] = { toolUse: { ...start.toolUse, input: "" } };
              onTool?.(start.toolUse.name);
            } else blocks[index] = { text: "" };
          } else if (event.contentBlockDelta) {
            const { contentBlockIndex: index, delta } = event.contentBlockDelta;
            if (!Number.isSafeInteger(index) || index < 0 || index > blocks.length) throw invalid();
            if (typeof delta.text === "string") {
              blocks[index] ??= { text: "" };
              if (typeof blocks[index].text !== "string") throw invalid();
              blocks[index].text += delta.text;
              onText(delta.text);
            } else if (typeof delta.toolUse?.input === "string" && blocks[index]?.toolUse) blocks[index].toolUse.input += delta.toolUse.input;
            else if (delta.reasoningContent) {
              blocks[index] ??= { reasoningContent: {} };
              const reasoning = blocks[index].reasoningContent;
              if (!reasoning) throw invalid();
              if (delta.reasoningContent.redactedContent) reasoning.redactedContent = Buffer.concat([reasoning.redactedContent || Buffer.alloc(0), delta.reasoningContent.redactedContent]);
              else {
                reasoning.reasoningText ??= { text: "", signature: "" };
                reasoning.reasoningText.text += delta.reasoningContent.text || "";
                reasoning.reasoningText.signature += delta.reasoningContent.signature || "";
              }
            } else throw invalid();
          } else if (event.messageStop) result.stopReason = event.messageStop.stopReason;
          else if (event.metadata) result.usage = event.metadata.usage;
          else if (!event.contentBlockStop) throw invalid();
        }
        for (const block of blocks) if (block.toolUse) {
          try { block.toolUse.input = JSON.parse(block.toolUse.input); } catch { throw invalid(); }
        }
        data = result;
      }
      signal?.throwIfAborted();
      const native = data.output?.message;
      if (native?.role !== "assistant" || !Array.isArray(native.content) || !["end_turn", "stop_sequence", "tool_use", "guardrail_intervened", "content_filtered"].includes(data.stopReason)) throw invalid();
      let content = "";
      const toolCalls = [];
      for (const block of native.content) {
        if (typeof block.text === "string") content += block.text;
        else if (block.toolUse) {
          const { toolUseId: id, name, input: args } = block.toolUse;
          if (typeof id !== "string" || !id || id.length > 256 || typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !args || typeof args !== "object" || Array.isArray(args)) throw invalid();
          toolCalls.push({ id, name, arguments: args });
        } else if (!block.reasoningContent) throw invalid();
      }
      const refused = ["guardrail_intervened", "content_filtered"].includes(data.stopReason);
      if ((data.stopReason === "tool_use") !== !!toolCalls.length || new Set(toolCalls.map(call => call.id)).size !== toolCalls.length || (refused && toolCalls.length) || (!content && !toolCalls.length && !refused)) throw invalid();
      return { role: "assistant", content: content || (refused ? "Bedrock refused this request." : ""), toolCalls, refused, native: { protocol: "bedrock", value: native }, usage: { inputTokens: data.usage?.inputTokens ?? null, outputTokens: data.usage?.outputTokens ?? null, cacheReadTokens: data.usage?.cacheReadInputTokens ?? null, cacheWriteTokens: data.usage?.cacheWriteInputTokens ?? null } };
    },
  };
}

export async function listBedrockModels(config, { credentials, fetchImpl = globalThis.fetch, signal }) {
  const client = new BedrockClient(clientOptions(config.region, credentials, fetchImpl, false));
  const foundation = await client.send(new ListFoundationModelsCommand({ byOutputModality: "TEXT", byInferenceType: "ON_DEMAND" }), { abortSignal: signal });
  const models = (foundation.modelSummaries || []).filter(model => model.modelLifecycle?.status !== "LEGACY").map(model => ({ id: model.modelId, name: model.modelName || model.modelId }));
  let nextToken;
  for (let page = 0; page < 10; page++) {
    const profiles = await client.send(new ListInferenceProfilesCommand({ nextToken, maxResults: 100 }), { abortSignal: signal });
    models.push(...(profiles.inferenceProfileSummaries || []).filter(profile => profile.status === "ACTIVE").map(profile => ({ id: profile.inferenceProfileArn || profile.inferenceProfileId, name: profile.inferenceProfileName || profile.inferenceProfileId })));
    nextToken = profiles.nextToken;
    if (!nextToken) break;
  }
  return models;
}
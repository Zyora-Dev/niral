const TRANSIENT_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

/** True only for failures where retrying the same request may succeed. */
function isTransient(error) {
  if (error?.name === "AbortError") return false;
  const message = String(error?.message ?? "");
  if (/HTTP (?:408|409|425|429|5\d\d)\b/.test(message)) return true;
  if (/provider request timed out|connection failed/i.test(message)) return true;
  const code = error?.code ?? error?.cause?.code;
  return typeof code === "string" && TRANSIENT_CODES.has(code);
}

function bounded(operation, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const validationAdvice = new Map([
  ["schema", "Arguments do not satisfy the tool schema. Use exactly the declared fields and types."],
  ["fields", "Required fields are missing or extra fields were supplied. Use exactly the fields in the tool schema."],
  ["path", "Use a permitted project-relative path with forward slashes, not an absolute path or URL. Private paths, traversal and symlinks are blocked."],
  ["file_type", "Only the source/text extensions listed in the path schema are supported. Reference image URLs in source instead of reading or writing binary images."],
  ["content", "content must be a UTF-8 text string without NUL characters."],
  ["content_size", "content exceeds the 24576-byte (24 KiB) UTF-8 limit. Split the implementation across smaller source files; do not truncate content."],
  ["hash", "expectedHash must be the exact 64-character lowercase SHA-256 hash returned by read_file, or null only for a new file. Never guess a hash."],
]);

export async function runAgent({
  provider, prompt, system = "", tools = [], authorize = () => false,
  maxTurns = 8, maxToolCalls = 32, maxToolResultBytes = 64 * 1024,
  timeoutMs = 300000, signal, onEvent, maxValidationRetries = 0, maxProviderRetries = 0, images,
}) {
  if (typeof provider?.complete !== "function") throw new Error("DI: a provider is required");
  if (typeof prompt !== "string" || !prompt.trim()) throw new Error("DI: a prompt is required");
  if (images !== undefined && (!Array.isArray(images) || images.length > 4
    || images.some(image => !image || typeof image.mediaType !== "string" || typeof image.data !== "string" || !image.data))) {
    throw new Error("DI: images must be up to four { mediaType, data } attachments");
  }
  if (typeof authorize !== "function") throw new Error("DI: authorize must be a function");
  if (onEvent != null && typeof onEvent !== "function") throw new Error("DI: onEvent must be a function");
  for (const [name, value] of Object.entries({ maxTurns, maxToolCalls, maxToolResultBytes, timeoutMs })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`DI: ${name} must be a positive integer`);
  }
  if (timeoutMs > 2147483647) throw new Error("DI: timeoutMs is too large");
  if (!Number.isSafeInteger(maxValidationRetries) || maxValidationRetries < 0) throw new Error("DI: maxValidationRetries must be a non-negative integer");
  if (!Number.isSafeInteger(maxProviderRetries) || maxProviderRetries < 0) throw new Error("DI: maxProviderRetries must be a non-negative integer");
  const registry = new Map();
  for (const tool of tools) {
    if (typeof tool.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || registry.has(tool.name)
      || typeof tool.description !== "string" || tool.parameters?.type !== "object"
      || typeof tool.validate !== "function" || typeof tool.execute !== "function") {
      throw new Error("DI: each tool needs a unique name, schema, validator and executor");
    }
    registry.set(tool.name, { ...tool, parameters: structuredClone(tool.parameters) });
  }
  const definitions = [...registry.values()].map(({ name, description, parameters }) => ({ name, description, parameters }));
  const controller = new AbortController();
  const cancel = () => controller.abort(new DOMException("DI: run cancelled", "AbortError"));
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("DI: run timed out", "TimeoutError")), timeoutMs);
  const runSignal = controller.signal;
  const messages = [{ role: "user", content: prompt, ...(images?.length ? { images } : {}) }];
  const usage = [];
  const seenCalls = new Set();
  let toolCalls = 0;
  // A truncated reply is retried a bounded number of times, so a model that
  // keeps overrunning cannot loop forever.
  const MAX_TRUNCATIONS = 3;
  let truncations = 0;
  let validationRetries = 0;
  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      onEvent?.({ type: "turn-start", turn });
      let response;
      for (let attempt = 0; ; attempt++) {
        // Streamed text from a failed attempt must not be shown twice, so the
        // callbacks are only attached once a retry can no longer discard output.
        let emitted = false;
        try {
          response = await bounded(() => provider.complete({
            system, messages: structuredClone(messages), tools: structuredClone(definitions), signal: runSignal,
            onText: onEvent ? text => { emitted = true; runSignal.throwIfAborted(); onEvent({ type: "text-delta", turn, text }); } : undefined,
            onTool: onEvent ? name => { emitted = true; runSignal.throwIfAborted(); onEvent({ type: "tool-input", turn, name }); } : undefined,
          }), runSignal);
          break;
        } catch (error) {
          runSignal.throwIfAborted();
          // Only transient, nothing-was-produced failures are retried: a rate
          // limit or a dropped connection. Anything the model actually said,
          // and every client-side rejection, is surfaced unchanged.
          // A reply that hit the output budget is not a failure to report: the
          // model was mid-answer. Tell it so, and let it continue in smaller
          // steps. Ending the run here is what makes a long task look broken.
          if (error?.code === "DI_RESPONSE_TRUNCATED") {
            if (truncations >= MAX_TRUNCATIONS) throw error;
            truncations += 1;
            onEvent?.({ type: "retry", turn, attempt: truncations, reason: "reply reached the output limit; continuing in smaller steps" });
            messages.push({
              role: "user",
              content: "Your previous reply reached the output token limit and was discarded. Continue the task in smaller steps: change one file per reply, and keep explanation to a sentence.",
            });
            continue;
          }
          if (attempt >= maxProviderRetries || emitted || !isTransient(error)) throw error;
          onEvent?.({ type: "retry", turn, attempt: attempt + 1, reason: String(error?.message ?? "").slice(0, 200) });
          const wait = Math.min(8000, 500 * 2 ** attempt);
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, wait);
            runSignal.addEventListener("abort", () => { clearTimeout(timer); reject(runSignal.reason); }, { once: true });
          });
        }
      }
      if (response?.role !== "assistant" || typeof response.content !== "string" || !Array.isArray(response.toolCalls)) throw new Error("DI: invalid agent response");
      onEvent?.({ type: "assistant", turn, text: response.content });
      messages.push(response);
      usage.push(response.usage ?? null);
      if (response.refused && response.toolCalls.length) throw new Error("DI: refusal cannot contain executable tools");
      if (!response.toolCalls.length) return { text: response.content, refused: response.refused === true, turns: turn, toolCalls, usage, messages };
      if (turn === maxTurns) throw new Error("DI: turn limit reached before tool execution");
      if (toolCalls + response.toolCalls.length > maxToolCalls) throw new Error("DI: tool call limit reached");

      const pending = [];
      for (const call of response.toolCalls) {
        if (typeof call?.id !== "string" || !call.id || seenCalls.has(call.id)) throw new Error("DI: invalid or repeated tool call ID");
        const tool = registry.get(call.name);
        if (!tool) throw new Error("DI: unknown tool requested");
        let issue = "schema";
        if (call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)) {
          let valid;
          try { valid = await bounded(() => tool.validate(structuredClone(call.arguments), { signal: runSignal }), runSignal); }
          catch { runSignal.throwIfAborted(); throw new Error("DI: tool argument validation failed"); }
          if (valid === true) issue = null;
          else if (typeof tool.validationIssue === "function") {
            try {
              const reported = await bounded(() => tool.validationIssue(structuredClone(call.arguments), { signal: runSignal }), runSignal);
              if (validationAdvice.has(reported)) issue = reported;
            } catch { runSignal.throwIfAborted(); }
          }
        }
        seenCalls.add(call.id);
        pending.push({ call: structuredClone(call), tool, issue });
      }

      const invalid = pending.find(item => item.issue);
      if (invalid) {
        for (const { call, issue } of pending) {
          if (issue) onEvent?.({ type: "tool-validation", id: call.id, name: call.name, issue, message: validationAdvice.get(issue) });
        }
        runSignal.throwIfAborted();
        if (validationRetries >= maxValidationRetries) throw Object.assign(new Error("DI: invalid tool arguments"), { code: `DI_TOOL_ARGUMENTS_${invalid.issue.toUpperCase()}`, toolName: invalid.call.name });
        validationRetries++;
        for (const { call, issue } of pending) {
          const content = `${issue ? validationAdvice.get(issue) : "Another call in this batch failed validation."} No tools in this batch executed. Correct the arguments and reissue only still-needed calls with new IDs. All validation and approval requirements still apply.`;
          if (Buffer.byteLength(content) > maxToolResultBytes) throw new Error("DI: tool result exceeded the byte limit");
          messages.push({ role: "tool", callId: call.id, content, isError: true });
          toolCalls++;
        }
        continue;
      }

      // Read-only tools in the same batch run together; anything that writes,
      // or needs approval, still runs one at a time and in order.
      const runOne = async ({ call, tool }, slot) => {
        const activity = { id: call.id, name: call.name, path: typeof call.arguments.path === "string" ? call.arguments.path : null };
        onEvent?.({ type: "tool-start", ...activity });
        let approved;
        try { approved = await bounded(() => authorize(structuredClone(call), { signal: runSignal }), runSignal); }
        catch { runSignal.throwIfAborted(); throw new Error("DI: tool authorization failed"); }
        runSignal.throwIfAborted();
        let content;
        let isError = false;
        // A refusal is a decision, not a fault. Hosts render a failure as an
        // alarm, and a guardrail doing its job should not look like a crash.
        let refused = false;
        if (approved !== true) {
          content = "The user declined this call. Nothing was run and nothing changed. This is their decision, not a failure: say what you wanted to do and why, and continue with what you can do without it. Do not apologise and do not retry the same call.";
          isError = true;
          refused = true;
        } else {
          try {
            const output = await bounded(() => tool.execute(structuredClone(call.arguments), { signal: runSignal }), runSignal);
            content = typeof output === "string" ? output : JSON.stringify(output ?? null);
            if (typeof content !== "string") throw new Error("Invalid tool output");
          } catch {
            runSignal.throwIfAborted();
            content = "Tool execution failed; do not assume changes were rolled back.";
            isError = true;
          }
        }
        if (Buffer.byteLength(content) > maxToolResultBytes) throw new Error("DI: tool result exceeded the byte limit");
        toolCalls++;
        slot.push({ role: "tool", callId: call.id, content, isError });
        onEvent?.({ type: "tool-end", ...activity, isError, refused });
      };
      const slots = pending.map(() => []);
      let group = [];
      const drain = async () => {
        if (!group.length) return;
        await Promise.all(group.map(({ item, index }) => runOne(item, slots[index])));
        group = [];
      };
      for (const [index, item] of pending.entries()) {
        if (item.tool.concurrent === true) { group.push({ item, index }); continue; }
        await drain();
        await runOne(item, slots[index]);
      }
      await drain();
      for (const slot of slots) messages.push(...slot);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
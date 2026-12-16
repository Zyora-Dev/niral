/**
 * niAI — the site's assistant.
 *
 * It answers from the documentation and nothing else: the question is matched
 * against the indexed sections, the best few become the context, and the model
 * is told to say it does not know rather than invent an answer. A visitor
 * asking about Niral deserves the documentation, not a plausible paragraph.
 *
 * Public and unauthenticated, so every request costs money someone else can
 * spend. Limits are per address and per day, enforced before the provider is
 * ever called.
 */

import { retrieve } from "./niai-index.js";

const ENDPOINT = "https://api.sarvam.ai/v1/chat/completions";
const MODEL = "sarvam-105b";

/** What one address may ask, and what the site will answer in a day. */
const LIMITS = {
  perWindow: 10,
  windowMs: 10 * 60 * 1000,
  perDay: 200,
  sitePerDay: 2000,
};

const MAX_QUESTION = 1000;
const MAX_HISTORY = 6;

const SYSTEM = `You are niAI, the assistant on niral.site, the site for Niral — a full-stack
framework, a coding agent called Niral DI, and a browser workspace called Niral Studio,
all built by ZyoraLabs.

Answer only from the documentation given to you below. It is the whole of what you know.

- If the documentation does not answer the question, say so plainly and point to
  https://niral.site/docs or suggest emailing developer@niral.site. Never invent an API,
  a flag, a command or a version number.
- Quote commands exactly as the documentation writes them.
- Be brief. Two or three sentences answers most questions; use a short list only when
  the answer genuinely has steps.
- Link to the page you answered from, as a plain URL on its own line.
- You are not a general assistant. If asked something unrelated to Niral, say that is
  outside what you cover and offer to help with Niral instead.`;

/** Requests seen, by address. Memory only: a restart forgives everyone. */
const seen = new Map();
let siteCount = { day: "", total: 0 };

function today() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * May this address ask now?
 *
 * Returns null when it may, or the reason it may not. Checked before the
 * provider is called, so a refused request costs nothing.
 */
export function checkLimit(address, now = Date.now()) {
  const day = today();
  if (siteCount.day !== day) siteCount = { day, total: 0 };
  if (siteCount.total >= LIMITS.sitePerDay) {
    return "niAI has answered as much as it can today. The documentation is at https://niral.site/docs, and developer@niral.site reaches a person.";
  }

  const record = seen.get(address) ?? { times: [], day, count: 0 };
  if (record.day !== day) { record.day = day; record.count = 0; }

  record.times = record.times.filter(time => now - time < LIMITS.windowMs);
  if (record.times.length >= LIMITS.perWindow) {
    return "That is a lot of questions at once. Give niAI a minute, or email developer@niral.site.";
  }
  if (record.count >= LIMITS.perDay) {
    return "That is niAI's limit for today from this address. developer@niral.site reaches a person.";
  }

  record.times.push(now);
  record.count += 1;
  seen.set(address, record);
  siteCount.total += 1;

  // Addresses that stopped asking should not be remembered forever.
  if (seen.size > 5000) {
    for (const [key, value] of seen) {
      if (now - (value.times.at(-1) ?? 0) > LIMITS.windowMs * 6) seen.delete(key);
    }
  }
  return null;
}

/**
 * The documentation sections that answer this question, as prompt text.
 *
 * A follow-up rarely names its subject: "how do I install it" after a
 * question about Studio has to retrieve Studio's page, not the framework's.
 * The recent turns are searched alongside the question, weighted behind it so
 * they steer the retrieval without overruling what was actually asked.
 */
export function contextFor(question, history = []) {
  const recent = history
    .filter(turn => turn?.role === "user" && typeof turn.content === "string")
    .slice(-2)
    .map(turn => turn.content)
    .join(" ");
  const sources = retrieve(question, 4, recent);
  if (sources.length === 0) return { text: "No documentation section matched this question.", sources };
  const text = sources
    .map(source => `--- ${source.title} › ${source.heading}\n${source.url}\n\n${source.text}`)
    .join("\n\n");
  return { text, sources };
}

function validHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(turn => turn && typeof turn.role === "string" && typeof turn.content === "string")
    .filter(turn => turn.role === "user" || turn.role === "assistant")
    .slice(-MAX_HISTORY)
    .map(turn => ({ role: turn.role, content: turn.content.slice(0, 2000) }));
}

/**
 * Ask the model, streaming the answer back.
 *
 * `onText` receives each fragment as it arrives. Returns the sources so the
 * caller can show where the answer came from, which is what makes it
 * checkable rather than merely confident.
 */
export async function ask({ question, history = [], address = "unknown", env = process.env, fetchImpl = globalThis.fetch, onText, onThinking, signal }) {
  const asked = String(question ?? "").trim();
  if (!asked) throw new Error("A question is required.");
  if (asked.length > MAX_QUESTION) throw new Error("That question is too long. Try asking it in fewer words.");

  const refusal = checkLimit(address);
  if (refusal) return { refused: true, message: refusal, sources: [] };

  const key = env.SARVAM_API_KEY;
  if (!key) throw new Error("niAI is not configured.");

  const { text: context, sources } = contextFor(asked, history);
  const messages = [
    { role: "system", content: `${SYSTEM}\n\n# Documentation\n\n${context}` },
    ...validHistory(history),
    { role: "user", content: asked },
  ];

  const response = await fetchImpl(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-subscription-key": key },
    // The reasoning this model does before answering counts against the same
    // budget, so a limit sized for the answer alone truncates it mid-thought.
    body: JSON.stringify({ model: MODEL, messages, stream: true, temperature: 0.2, max_tokens: 2000 }),
    signal,
  });

  if (!response.ok || !response.body) {
    // The provider's own words could carry the prompt back; only the status
    // is reported, and the visitor is given somewhere else to go.
    throw new Error("niAI could not answer just now. The documentation is at https://niral.site/docs.");
  }

  let answer = "";
  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let event;
      try { event = JSON.parse(payload); } catch { continue; }
      const delta = event?.choices?.[0]?.delta;

      // sarvam-105b reasons before it answers, streaming its working as
      // reasoning_content and only then the answer as content. The working is
      // not the answer, so it is reported as thinking rather than written
      // into the reply — but it has to be forwarded, or the panel sits silent
      // for the seconds the model spends thinking.
      const thinking = delta?.reasoning_content;
      if (typeof thinking === "string" && thinking) onThinking?.(thinking);

      const piece = delta?.content;
      if (typeof piece === "string" && piece) {
        answer += piece;
        onText?.(piece);
      }
    }
  }

  return { refused: false, answer, sources };
}

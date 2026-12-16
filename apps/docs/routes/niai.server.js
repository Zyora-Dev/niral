/**
 * niAI's endpoint.
 *
 * Answers stream so the page fills as the model writes, rather than sitting
 * blank and then arriving all at once. Everything that decides whether to
 * answer — the rate limit, the question's length, the key — is settled before
 * the provider is called, so a refused request costs nothing.
 */

import { ask } from "../lib/niai.js";
import { sendContact } from "../lib/contact.js";

const MAX_BODY = 16 * 1024;

/**
 * Who is asking.
 *
 * nginx sits in front and sets X-Forwarded-For; the leftmost entry is the
 * visitor. Behind no proxy there is no header and everyone shares a bucket,
 * which is the safe direction to be wrong in.
 */
function addressOf(request) {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim().slice(0, 64);
  return request.headers.get("cf-connecting-ip")?.slice(0, 64) ?? "unknown";
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Error("That message is too long.");
  try { return JSON.parse(text); } catch { throw new Error("Expected JSON."); }
}

export async function POST({ request }) {
  let body;
  try { body = await readBody(request); }
  catch (error) { return json({ error: error.message }, 400); }

  // Someone offering to contribute, or asking to be contacted, goes to the
  // same mailbox the contact form uses rather than a second system.
  if (body?.intent === "contribute") {
    const name = String(body.name ?? "").trim().slice(0, 120);
    const email = String(body.email ?? "").trim().slice(0, 200);
    const message = String(body.message ?? "").trim().slice(0, 4000);
    if (!name || !email || !message) return json({ error: "Name, email and a message are all needed." }, 400);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "That email address does not look right." }, 400);

    try {
      // The same mailbox and the same record the contact form writes to, so
      // an offer to help does not land somewhere nobody reads.
      const result = await sendContact({
        name,
        email,
        topic: "Partnership",
        message: `${message}\n\n— offered to contribute, via niAI on niral.site`,
      });
      if (!result?.success) return json({ error: result?.error ?? "That did not send. Email developer@niral.site instead." }, 400);
      return json({ ok: true, message: "Thank you. We will write back to you." });
    } catch {
      return json({ error: "That did not send. Email developer@niral.site and we will pick it up there." }, 502);
    }
  }

  const question = String(body?.question ?? "");
  const history = Array.isArray(body?.history) ? body.history : [];
  const address = addressOf(request);

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (event, data) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      try {
        const result = await ask({
          question,
          history,
          address,
          onText: piece => send("text", { text: piece }),
          // The model reasons before answering. Saying so beats a blank panel.
          onThinking: () => send("thinking", {}),
          signal: request.signal,
        });
        if (result.refused) send("refused", { message: result.message });
        else send("done", { sources: result.sources });
      } catch (error) {
        send("error", { message: String(error?.message ?? "niAI could not answer just now.").slice(0, 300) });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "connection": "keep-alive",
    },
  });
}

/**
 * What niAI is allowed to know.
 *
 * The whole documentation is about 27k tokens — small enough that a question
 * can be answered from the few sections that actually mention it, without a
 * vector database, an embedding service or a second thing to keep running.
 * Sections are scored by how well they match the question and the best are
 * sent as context.
 *
 * The index is built once from the pages the site already serves, so it
 * cannot drift from what a reader sees.
 */

import { PAGES, GROUPS } from "./content.js";

/** Words too common to tell one section from another. */
const STOP = new Set([
  "the", "a", "an", "and", "or", "but", "is", "are", "was", "were", "be", "been",
  "to", "of", "in", "on", "at", "for", "with", "by", "from", "as", "it", "its",
  "this", "that", "these", "those", "how", "what", "why", "when", "where", "which",
  "can", "do", "does", "did", "i", "you", "we", "my", "your", "me", "us", "if",
  "there", "then", "than", "so", "not", "no", "yes", "has", "have", "had", "will",
]);

/** The pages that are not in the docs tree but are still answers. */
const TOP_LEVEL = [
  { slug: "", title: "Niral", summary: "A full-stack framework, a coding agent and a browser workspace, written from scratch with zero dependencies." },
  { slug: "di", title: "Niral DI", summary: "Developer Intelligence: an agentic AI coding assistant for the terminal, VS Code and the browser. Runs on the model and key you choose. Install with npm install -g niral-di." },
  { slug: "studio", title: "Niral Studio", summary: "A local browser workspace with an editor, terminals, Git, a live preview and the DI agent built in. Run it with npx niral-studio." },
  { slug: "niralscript", title: "NiralScript", summary: "An independent experimental language with its own zero-dependency compiler. Uses .nrs files; Niral components use .niral." },
  { slug: "contact", title: "Contact", summary: "Get in touch with the ZyoraLabs team about Niral." },
  { slug: "changelog", title: "Changelog", summary: "What changed in each release." },
];

function words(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9.\-_/]+/g, " ")
    .split(/\s+/)
    .filter(word => word.length > 1 && !STOP.has(word));
}

/**
 * Split a page into sections at its headings.
 *
 * A heading is what a reader scans for, so it is also the right unit to
 * retrieve: enough context to answer, little enough that three of them fit
 * in a prompt without crowding out the question.
 */
function sections(slug, title, body) {
  const out = [];
  const lines = String(body ?? "").split("\n");
  let heading = title;
  let buffer = [];

  const flush = () => {
    const text = buffer.join("\n").trim();
    if (text.length > 40) out.push({ slug, title, heading, text: text.slice(0, 2400) });
    buffer = [];
  };

  for (const line of lines) {
    const match = /^(#{2,3})\s+(.+)$/.exec(line);
    if (match) {
      flush();
      heading = match[2].trim();
      continue;
    }
    buffer.push(line);
  }
  flush();
  return out;
}

let cached = null;

/** Every section of the site, built once. */
export function buildIndex() {
  if (cached) return cached;
  const entries = [];

  for (const [slug, page] of Object.entries(PAGES)) {
    for (const section of sections(`docs/${slug}`, page.title, page.body)) entries.push(section);
  }
  for (const page of TOP_LEVEL) {
    entries.push({ slug: page.slug, title: page.title, heading: page.title, text: page.summary });
  }

  for (const entry of entries) {
    entry.terms = new Map();
    for (const word of words(`${entry.title} ${entry.heading} ${entry.text}`)) {
      entry.terms.set(word, (entry.terms.get(word) ?? 0) + 1);
    }
  }

  cached = { entries, groups: GROUPS };
  return cached;
}

/**
 * The sections most likely to answer a question.
 *
 * A term in a heading counts for more than the same term in body text: a
 * section called "Deployment" is a better answer to "how do I deploy" than a
 * paragraph that mentions deployment in passing.
 */
export function retrieve(question, limit = 4, subject = "") {
  const { entries } = buildIndex();
  const asked = words(question);
  if (asked.length === 0) return [];

  // What the conversation is about, as opposed to what this turn asked. A
  // follow-up like "how do I install it" shares its verb with every install
  // page on the site; the subject is the only thing that separates them.
  const about = words(subject).filter(term => !asked.includes(term));

  const scored = entries.map(entry => {
    let score = 0;
    for (const term of asked) {
      const inBody = entry.terms.get(term) ?? 0;
      if (inBody) score += 1 + Math.min(inBody, 4) * 0.25;
      if (entry.heading.toLowerCase().includes(term)) score += 3;
      if (entry.title.toLowerCase().includes(term)) score += 1.5;
    }
    // A section matching several distinct terms beats one matching the same
    // term repeatedly, which is usually a glossary or an index page.
    const distinct = asked.filter(term => entry.terms.has(term)).length;
    score *= 1 + distinct / asked.length;

    // A section about the subject under discussion wins against one that
    // merely shares the question's verb. The subject also scores on its own,
    // so the page being discussed can surface even when this turn's words
    // appear nowhere in it.
    // "how do I install it" names no subject at all, so the conversation is
    // the only thing that can tell Studio's install page from the framework's.
    // The vaguer the question, the more the subject decides.
    const vague = asked.length <= 4;
    let subjectScore = 0;
    for (const term of about) {
      if (entry.title.toLowerCase().includes(term)) { score *= vague ? 4 : 1.9; subjectScore += vague ? 6 : 2.5; }
      else if (entry.heading.toLowerCase().includes(term)) { score *= vague ? 2.5 : 1.4; subjectScore += vague ? 3 : 1.5; }
      else if (entry.terms.has(term)) { score *= 1.2; subjectScore += 0.5; }
    }
    score += subjectScore;
    return { entry, score };
  });

  return scored
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(item => ({
      url: item.entry.slug ? `https://niral.site/${item.entry.slug}` : "https://niral.site/",
      title: item.entry.title,
      heading: item.entry.heading,
      text: item.entry.text,
    }));
}

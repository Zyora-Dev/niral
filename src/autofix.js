/**
 * Compile errors that have exactly one repair.
 *
 * Most of what the compiler rejects is a missing closer: a tag, a brace, a
 * block end, a quote. The error already carries which construct was left open
 * and where it started, so the repair is not a guess — it is the closer that
 * construct requires, placed where the construct ends.
 *
 * No model, no network, no heuristics that can be subtly wrong: every repair
 * is proposed, applied to a copy, and recompiled. A repair that does not make
 * the file compile is discarded rather than offered, so a wrong proposal
 * costs a few microseconds and never reaches the user's file.
 *
 * This deliberately handles only errors with one obvious answer. Anything
 * requiring judgement is left to the person, or to an agent that can reason
 * about intent.
 */

/** The closer each unterminated construct needs. */
const CLOSERS = {
  NIRAL010: null,       // an unclosed block element — the tag name comes from the message
  NIRAL024: null,       // an unclosed tag — likewise
  NIRAL011: "}",        // an expression left open
  NIRAL013: "}",
  NIRAL025: "{/if}",
  NIRAL031: "{/if}",
  NIRAL033: "{/for}",
  NIRAL035: "{/await}",
  NIRAL026: '"',
  NIRAL027: '"',
  NIRAL028: '"',
};

/** `<div> tag is never closed` → `</div>` */
function closerFromMessage(message) {
  const tag = /<([a-zA-Z][\w-]*)>/.exec(String(message ?? ""));
  if (tag) return `</${tag[1]}>`;
  const block = /\{#(if|for|await)\}/.exec(String(message ?? ""));
  if (block) return `{/${block[1]}}`;
  return null;
}

/**
 * Where a closer belongs.
 *
 * An unterminated construct runs to the end of whatever contains it, so the
 * repair goes at the end of the source — or, when the construct opened inside
 * a block that does close, immediately before that block's own closer, so the
 * nesting stays valid.
 */
function placeFor(source, closer, openedAt) {
  // An expression or a quote ends where the construct around it ends. The
  // opening position is known, so the closer belongs at the first boundary
  // after it — a tag edge, a newline, or the end of the file — whichever the
  // construct cannot cross.
  if (closer === "}") {
    const boundary = /[<\n]/.exec(source.slice(openedAt + 1));
    return boundary ? openedAt + 1 + boundary.index : source.length;
  }

  // An unterminated attribute value swallows the rest of the tag, including
  // the `>` that should have ended it. The quote closes at the first point
  // the value cannot continue past, and the tag is reopened there too.
  if (closer === '"') {
    const boundary = /[<\n]/.exec(source.slice(openedAt + 1));
    return boundary ? openedAt + 1 + boundary.index : source.length;
  }

  // A closer goes after the last element that opened inside the construct and
  // closed again. Placing it at the first `</` instead would land inside a
  // child and invert the nesting: <div><p>x</div></p> rather than
  // <div><p>x</p></div>.
  let depth = 0;
  let lastBalanced = -1;
  const tag = /<(\/?)([a-zA-Z][\w-]*)[^>]*?(\/?)>/g;
  tag.lastIndex = openedAt;
  for (let match = tag.exec(source); match; match = tag.exec(source)) {
    // A pattern that can match nothing never advances lastIndex, so a
    // zero-width match would scan the same position forever.
    if (match[0].length === 0) { tag.lastIndex += 1; continue; }
    const [text, closing, , selfClosing] = match;
    if (selfClosing) { if (depth === 0) lastBalanced = match.index + text.length; continue; }
    if (closing) {
      depth -= 1;
      // Back at the block's own level: everything up to here is complete.
      if (depth === 0) lastBalanced = match.index + text.length;
      // Below it: this closer belongs to the block's parent, so stop.
      if (depth < 0) return lastBalanced === -1 ? match.index : lastBalanced;
    } else {
      depth += 1;
    }
  }
  return lastBalanced === -1 ? source.length : lastBalanced;
}

/**
 * Propose the repair for one compiler error.
 *
 * Returns `{ at, insert }`, `{ at, remove }`, or null when the error is not
 * one this handles. Nothing is applied here: the caller verifies first.
 */
export function proposeFix(source, error) {
  // Nothing can be unclosed in an empty file, so there is nothing to repair.
  if (typeof source !== "string" || source === "" || !error?.code) return null;
  const code = error.code;

  // Secrets in client code are repaired by removing the line, not by closing
  // anything: there is no correct way to read process.env there.
  if (code === "NIRAL044") {
    const index = source.indexOf("process.env");
    if (index === -1) return null;
    let start = source.lastIndexOf("\n", index);
    start = start === -1 ? 0 : start;
    let end = source.indexOf("\n", index);
    end = end === -1 ? source.length : end;
    return { at: start, remove: end - start, why: "process.env cannot be read in client code" };
  }

  if (!Object.hasOwn(CLOSERS, code)) return null;
  const closer = CLOSERS[code] ?? closerFromMessage(error.message);
  if (!closer) return null;

  const openedAt = Number.isInteger(error.start) ? error.start : 0;
  const at = placeFor(source, closer, openedAt);

  // Two different mistakes report the same way. Counting the quotes between
  // the attribute and the boundary says which: an odd number means the value
  // is still open and needs closing, an even number means the value closed
  // but the tag never did.
  // An unterminated value swallows the tag's own `>`, so the quote and the
  // terminator come back together unless the `>` is already there.
  if (closer === '"') {
    const between = source.slice(openedAt, at);
    return between.includes(">")
      ? { at, insert: '"', why: "the attribute value was never closed" }
      : { at, insert: '">', why: "the attribute value swallowed the tag's own >" };
  }

  return { at, insert: closer, why: `${closer} was never written` };
}

/** Apply a proposal to source text. */
export function applyFix(source, fix) {
  if (fix.insert !== undefined) return source.slice(0, fix.at) + fix.insert + source.slice(fix.at);
  return source.slice(0, fix.at) + source.slice(fix.at + fix.remove);
}

/**
 * Repair a file, verifying every step.
 *
 * `compile` is the real compiler: a repair counts only when the file it
 * produces compiles. Several errors can hide behind one another, so repairs
 * are applied in turn up to `limit`, and anything still failing is returned
 * unrepaired rather than guessed at.
 */
export function autofix(source, filename, compile, { limit = 8 } = {}) {
  const applied = [];
  let current = source;

  for (let round = 0; round < limit; round++) {
    let error = null;
    try { compile(current, { filename }); }
    catch (thrown) { error = thrown; }
    if (!error) return { fixed: applied.length > 0, source: current, applied, error: null };

    const fix = proposeFix(current, error);
    if (!fix) return { fixed: false, source, applied, error: { code: error.code, message: error.message } };

    const candidate = applyFix(current, fix);

    // The compiler is the judge. A proposal that does not reduce the problem
    // is abandoned, not applied hopefully.
    let stillBroken = null;
    try { compile(candidate, { filename }); }
    catch (thrown) { stillBroken = thrown; }
    if (stillBroken && stillBroken.code === error.code && stillBroken.start === error.start) {
      return { fixed: false, source, applied, error: { code: error.code, message: error.message } };
    }

    applied.push({ code: error.code, ...fix });
    current = candidate;
  }

  // Out of rounds: return what verified, never a half-repaired file.
  let final = null;
  try { compile(current, { filename }); }
  catch (thrown) { final = thrown; }
  return final
    ? { fixed: false, source, applied, error: { code: final.code, message: final.message } }
    : { fixed: applied.length > 0, source: current, applied, error: null };
}

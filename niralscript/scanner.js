// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { NiralScriptError } from "./errors.js";

export const RESERVED_WORDS = new Set(("await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield state derive input arguments eval").split(" "));

export class Scanner {
  constructor(source, filename = "<anonymous>") {
    this.src = source;
    this.filename = filename;
    this.pos = 0;
  }

  eof() {
    return this.pos >= this.src.length;
  }

  peek(offset = 0) {
    return this.src[this.pos + offset];
  }

  startsWith(text) {
    return this.src.startsWith(text, this.pos);
  }

  eat(text) {
    if (!this.startsWith(text)) return false;
    this.pos += text.length;
    return true;
  }

  expect(text, code, message) {
    if (!this.eat(text)) this.error(code, message);
  }

  read(pattern) {
    pattern.lastIndex = this.pos;
    const match = pattern.exec(this.src);
    if (!match || match.index !== this.pos) return null;
    this.pos += match[0].length;
    return match[0];
  }

  skipWs() {
    while (!this.eof() && /\s/.test(this.peek())) this.pos++;
  }

  readUntil(stop) {
    const start = this.pos;
    while (!this.eof() && !this.startsWith(stop)) this.pos++;
    return this.src.slice(start, this.pos);
  }

  error(code, message, opts = {}) {
    throw new NiralScriptError(code, message, {
      source: this.src,
      filename: this.filename,
      start: opts.start ?? this.pos,
      end: opts.end ?? (opts.start ?? this.pos) + 1,
      hint: opts.hint,
    });
  }
}

const WORD = /[\w$]+/y;
const REGEXP_FLAGS = /[A-Za-z]*/y;
// Words an expression follows, so a "/" after one opens a regular expression.
const BEFORE_EXPRESSION = new Set("return typeof instanceof in of new delete throw case do else await yield".split(" "));

// Reads the regular expression literal whose opening "/" is at the scanner.
export function readRegExp(scanner) {
  const start = scanner.pos;
  let inClass = false;
  scanner.pos++;
  for (;; scanner.pos++) {
    const char = scanner.peek();
    if (char === undefined || /[\n\r\u2028\u2029]/.test(char)) scanner.error("NRS071", "Regular expression is never closed", { start });
    if (char === "\\") scanner.pos++;
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) break;
  }
  const pattern = scanner.src.slice(start + 1, scanner.pos++);
  const flags = scanner.read(REGEXP_FLAGS);
  try { new RegExp(pattern, flags); }
  catch (error) { scanner.error("NRS071", error.message.replace(/^Invalid regular expression: /, "Invalid regular expression "), { start, end: scanner.pos }); }
  return { pattern, flags };
}

// Moves past one token or comment and returns what it was, given the token before
// it: only that tells a division from a regular expression.
function skipToken(scanner, previous) {
  const char = scanner.peek();
  if (char === '"' || char === "'") { skipString(scanner, char); return "value"; }
  if (char === "`") { skipTemplate(scanner); return "value"; }
  if (scanner.startsWith("//")) {
    while (!scanner.eof() && scanner.peek() !== "\n" && !(scanner.peek() === "\r" && scanner.src[scanner.pos + 1] !== "\n")) scanner.pos++;
    return previous;
  }
  if (scanner.startsWith("/*")) { skipBlockComment(scanner); return previous; }
  if (char === "/" && (/^[^\w$)\]}.]$/.test(previous) || previous === "" || BEFORE_EXPRESSION.has(previous))) { readRegExp(scanner); return "value"; }
  const word = scanner.read(WORD);
  if (word) return word;
  // `i++ / 2` divides, though "+" alone comes before an operand.
  if (scanner.eat("++") || scanner.eat("--")) return "value";
  scanner.pos++;
  return /\s/.test(char) ? previous : char;
}

const CONTINUATION = /(?:\s|\/\/[^\r\n]*(?=[\r\n]))+(?=\|>|\?\.|\.[A-Za-z_$#])/y;
export function readExpressionStatement(scanner, stopAtBlock = false) {
  const start = scanner.pos;
  const closers = [];
  let previous = "";
  while (!scanner.eof()) {
    const char = scanner.peek();
    // A line that starts with .name, ?. or |> carries on the one before it.
    if (closers.length === 0 && previous && (char === "\n" || char === "\r")) {
      CONTINUATION.lastIndex = scanner.pos;
      if (CONTINUATION.test(scanner.src)) { scanner.pos = CONTINUATION.lastIndex; continue; }
    }
    if (closers.length === 0 && (char === ";" || char === "\n" || char === "\r" || stopAtBlock && char === "}")) break;
    if ("([{".includes(char)) closers.push({ close: { "(": ")", "[": "]", "{": "}" }[char], start: scanner.pos });
    else if (")]}".includes(char)) {
      if (closers.at(-1)?.close !== char) {
        scanner.error("NRS070", `Unexpected '${char}' in NiralScript expression`);
      }
      closers.pop();
    }
    const tokenStart = scanner.pos;
    const comment = scanner.startsWith("/*");
    previous = skipToken(scanner, previous);
    if (comment && closers.length === 0 && /[\r\n]/.test(scanner.src.slice(tokenStart, scanner.pos))) break;
  }
  if (closers.length) {
    scanner.error("NRS070", `Expected '${closers.at(-1).close}' in NiralScript expression`, {
      start: closers.at(-1).start,
    });
  }
  return scanner.src.slice(start, scanner.pos);
}

function skipString(scanner, quote) {
  const start = scanner.pos;
  scanner.pos++;
  while (!scanner.eof()) {
    const char = scanner.peek();
    if (char === "\\") scanner.pos += 2;
    else if (char === quote) {
      scanner.pos++;
      return;
    } else if (char === "\n") return;
    else scanner.pos++;
  }
  scanner.error("NRS012", "String literal is never closed", { start });
}

function skipTemplate(scanner) {
  const start = scanner.pos;
  scanner.pos++;
  while (!scanner.eof()) {
    const char = scanner.peek();
    if (char === "\\") scanner.pos += 2;
    else if (char === "`") {
      scanner.pos++;
      return;
    } else if (char === "$" && scanner.peek(1) === "{") {
      scanner.pos += 2;
      let depth = 1;
      let previous = "";
      while (!scanner.eof() && depth > 0) {
        const inner = scanner.peek();
        if (inner === "{") depth++;
        else if (inner === "}") depth--;
        previous = skipToken(scanner, previous);
      }
    } else scanner.pos++;
  }
  scanner.error("NRS013", "Template literal is never closed", { start });
}

function skipBlockComment(scanner) {
  const start = scanner.pos;
  scanner.pos += 2;
  while (!scanner.eof() && !scanner.startsWith("*/")) scanner.pos++;
  if (scanner.eof()) scanner.error("NRS014", "Block comment is never closed", { start });
  scanner.pos += 2;
}

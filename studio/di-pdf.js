import { inflateSync } from "node:zlib";

/**
 * Minimal PDF text extraction, no dependencies.
 *
 * Reads the text-showing operators out of each content stream. This covers
 * ordinary text PDFs — exports from word processors, browsers and most
 * generators. It deliberately does NOT attempt:
 *   • scanned or image-only pages (there is no text to find)
 *   • encrypted documents
 *   • exotic CMap encodings beyond the common WinAnsi/Identity-H cases
 *
 * Those cases report what happened instead of returning plausible nonsense,
 * because a wrong extraction is worse than an honest failure.
 */

const MAX_TEXT = 200_000;

/** PDF literal string: (text) with \ escapes and balanced inner parens. */
function readLiteral(bytes, start) {
  const out = [];
  let depth = 1;
  let index = start;
  while (index < bytes.length) {
    const byte = bytes[index];
    if (byte === 0x5c) { // backslash
      const next = bytes[index + 1];
      const simple = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12 }[next];
      if (simple !== undefined) { out.push(simple); index += 2; continue; }
      if (next >= 0x30 && next <= 0x37) { // octal escape
        let digits = "";
        let cursor = index + 1;
        while (digits.length < 3 && bytes[cursor] >= 0x30 && bytes[cursor] <= 0x37) digits += String.fromCharCode(bytes[cursor++]);
        out.push(parseInt(digits, 8) & 0xff);
        index = cursor;
        continue;
      }
      if (next === 10) { index += 2; continue; } // line continuation
      out.push(next); index += 2; continue;
    }
    if (byte === 0x28) depth++;
    else if (byte === 0x29 && --depth === 0) return { bytes: out, end: index + 1 };
    out.push(byte);
    index++;
  }
  return { bytes: out, end: bytes.length };
}

/** PDF hex string: <48656C6C6F>. */
function readHex(bytes, start) {
  let hex = "";
  let index = start;
  while (index < bytes.length && bytes[index] !== 0x3e) {
    const char = String.fromCharCode(bytes[index]);
    if (/[0-9a-fA-F]/.test(char)) hex += char;
    index++;
  }
  if (hex.length % 2) hex += "0";
  const out = [];
  for (let at = 0; at < hex.length; at += 2) out.push(parseInt(hex.slice(at, at + 2), 16));
  return { bytes: out, end: index + 1 };
}

/** Decode string bytes, treating UTF-16BE (BOM or Identity-H pairs) sensibly. */
function decodeString(values) {
  if (values.length >= 2 && values[0] === 0xfe && values[1] === 0xff) {
    const body = values.slice(2);
    return Buffer.from(body.length % 2 ? body.slice(0, -1) : body).swap16().toString("utf16le");
  }
  // Heuristic: long runs of NUL in even positions indicate 2-byte encoding.
  const nulls = values.filter((value, index) => index % 2 === 0 && value === 0).length;
  if (values.length > 4 && nulls > values.length / 4) {
    const even = values.length % 2 ? values.slice(0, -1) : values;
    return Buffer.from(even).swap16().toString("utf16le");
  }
  return Buffer.from(values).toString("latin1");
}

/** Pull text out of one decoded content stream. */
function extractStream(stream) {
  const bytes = stream;
  // Content streams always carry text or graphics operators. Rejecting streams
  // without them keeps colour profiles and font programs out of the output.
  const head = bytes.slice(0, 2048).toString("latin1");
  if (!/\bBT\b|\bTj\b|\bTJ\b|\bTf\b/.test(head) && !/\bBT\b|\bTj\b|\bTJ\b/.test(bytes.toString("latin1").slice(0, 8192))) return "";
  let text = "";
  let pendingArray = null;
  for (let index = 0; index < bytes.length && text.length < MAX_TEXT; index++) {
    const byte = bytes[index];
    if (byte === 0x28) { // (
      const literal = readLiteral(bytes, index + 1);
      const value = decodeString(literal.bytes);
      if (pendingArray) pendingArray.push(value); else text += value;
      index = literal.end - 1;
      continue;
    }
    if (byte === 0x3c && bytes[index + 1] !== 0x3c) { // < but not <<
      const hex = readHex(bytes, index + 1);
      const value = decodeString(hex.bytes);
      if (pendingArray) pendingArray.push(value); else text += value;
      index = hex.end - 1;
      continue;
    }
    if (byte === 0x5b) { pendingArray = []; continue; } // [
    if (byte === 0x5d && pendingArray) { text += pendingArray.join(""); pendingArray = null; continue; } // ]
    // Text-positioning operators imply line or word breaks.
    if (byte === 0x54 && (bytes[index + 1] === 0x2a || bytes[index + 1] === 0x44 || bytes[index + 1] === 0x64)) { text += "\n"; index++; continue; } // T* TD Td
    if (byte === 0x27 || byte === 0x22) text += "\n"; // ' and "
    if (byte === 0x45 && bytes[index + 1] === 0x54) text += "\n"; // ET
  }
  return text;
}

/** Every stream in the file, inflated where the filter says so. */
function* streams(buffer) {
  const marker = Buffer.from("stream");
  let from = 0;
  for (;;) {
    const start = buffer.indexOf(marker, from);
    if (start === -1) return;
    let begin = start + marker.length;
    if (buffer[begin] === 13) begin++;
    if (buffer[begin] === 10) begin++;
    const end = buffer.indexOf(Buffer.from("endstream"), begin);
    if (end === -1) return;
    const dictionary = buffer.slice(Math.max(0, start - 600), start).toString("latin1");
    const raw = buffer.slice(begin, end);
    from = end + 9;
    if (/\/Image|\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode|\/ICCBased|\/Metadata|\/FontFile|\/XML|\/EmbeddedFile|\/N\s+[0-9]/.test(dictionary)) continue;
    if (/\/FlateDecode/.test(dictionary)) {
      try { yield inflateSync(raw); } catch { /* damaged or unsupported stream */ }
    } else if (!/\/Filter/.test(dictionary)) {
      yield raw;
    }
  }
}

/**
 * Extract readable text from a PDF buffer.
 * Returns { text, pages, truncated } or throws a clear, non-guessing error.
 */
export function extractPdfText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5 || buffer.slice(0, 5).toString("latin1") !== "%PDF-") {
    throw new Error("This file is not a PDF.");
  }
  const head = buffer.slice(0, 4096).toString("latin1");
  if (/\/Encrypt\b/.test(buffer.slice(0, 200_000).toString("latin1")) && !/\/Encrypt\s+0\s+0\s+R/.test(head)) {
    throw new Error("This PDF is encrypted, so its text cannot be read. Save an unprotected copy and attach that.");
  }
  let text = "";
  for (const stream of streams(buffer)) {
    text += extractStream(stream);
    if (text.length >= MAX_TEXT) break;
  }
  const cleaned = text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const pages = (buffer.toString("latin1").match(/\/Type\s*\/Page\b/g) || []).length || null;
  if (!cleaned) {
    throw new Error("No readable text was found. This PDF is likely a scan or images only; attach a text version instead.");
  }
  return { text: cleaned.slice(0, MAX_TEXT), pages, truncated: cleaned.length > MAX_TEXT };
}

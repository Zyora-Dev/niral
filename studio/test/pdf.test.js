import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { extractPdfText } from "../di-pdf.js";

/** Build a minimal but structurally real PDF around one content stream. */
function makePdf(content, { compress = true, extra = "" } = {}) {
  const body = Buffer.from(content, "latin1");
  const stream = compress ? deflateSync(body) : body;
  const dictionary = `<< /Length ${stream.length}${compress ? " /Filter /FlateDecode" : ""} >>`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>",
  ];
  let out = Buffer.from(`%PDF-1.4\n${extra}`, "latin1");
  objects.forEach((object, index) => { out = Buffer.concat([out, Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`, "latin1")]); });
  out = Buffer.concat([out, Buffer.from(`4 0 obj\n${dictionary}\nstream\n`, "latin1"), stream, Buffer.from("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF", "latin1")]);
  return out;
}

test("PDF text extraction reads real content and refuses to guess otherwise", () => {
  // Literal strings, hex strings and TJ arrays all yield their text.
  const pdf = makePdf("BT /F1 12 Tf (Hello Niral) Tj T* <4E6578742031> Tj T* [(Split) -200 (array)] TJ ET");
  const result = extractPdfText(pdf);
  assert.match(result.text, /Hello Niral/);
  assert.match(result.text, /Next 1/, "hex strings are decoded");
  assert.match(result.text, /Splitarray/, "TJ arrays are joined");
  assert.equal(result.pages, 1);
  assert.equal(result.truncated, false);

  // Uncompressed streams work too, and escapes are honoured.
  const plain = extractPdfText(makePdf("BT (Line one\\nLine \\(two\\)) Tj ET", { compress: false }));
  assert.match(plain.text, /Line one/);
  assert.match(plain.text, /Line \(two\)/);

  // Nothing is invented when there is no text to find.
  assert.throws(() => extractPdfText(Buffer.from("plain text, not a pdf")), /not a PDF/);
  assert.throws(() => extractPdfText(Buffer.alloc(0)), /not a PDF/);
  assert.throws(() => extractPdfText(Buffer.from("%PDF-1.4\nno streams here")), /No readable text/);
  assert.throws(() => extractPdfText(makePdf("BT (hidden) Tj ET", { extra: "/Encrypt 9 0 R\n" })), /encrypted/);

  // Image-only content streams are skipped rather than emitted as noise.
  assert.throws(() => extractPdfText(makePdf("q 100 0 0 100 0 0 cm /Im0 Do Q")), /No readable text/);
});

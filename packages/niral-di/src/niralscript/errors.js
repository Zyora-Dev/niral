// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
export function sourceLocation(program, node) {
  const owner = program.sources?.find(source => node.start >= source.start && node.start <= source.end);
  return owner
    ? { source: owner.source, filename: owner.filename, start: node.start - owner.start, end: node.end - owner.start }
    : { source: program.source, filename: program.filename, start: node.start, end: node.end };
}

export class NiralScriptError extends Error {
  constructor(code, message, { source, filename, start, end, hint }) {
    super(message);
    this.name = "NiralScriptError";
    this.code = code;
    this.source = source;
    this.filename = filename;
    this.start = start;
    this.end = end;
    this.hint = hint ?? null;
  }

  // Worked out when asked for: reading ahead throws errors nobody sees, and finding
  // the line means going through the file.
  get line() { return this.source.slice(0, Math.max(0, this.start)).split("\n").length; }
  get col() { return this.start - (this.start > 0 ? this.source.lastIndexOf("\n", this.start - 1) + 1 : 0) + 1; }
}

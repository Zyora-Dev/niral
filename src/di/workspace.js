import { constants, openSync, closeSync, fstatSync, readFileSync, writeFileSync, lstatSync, readdirSync, realpathSync, mkdirSync, renameSync, rmSync, existsSync, chmodSync } from "node:fs";
import { resolve, relative, join, dirname, basename, extname, isAbsolute, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";

const PRIVATE_NAMES = /^(?:data|node_modules|dist|build|coverage|vendor|backups?|secrets?|credentials?|\..*)$|(?:^|[._-])(?:env|secrets?|credentials?|private-key|tokens?|passwords?)(?:$|[._-])/i;
const TEXT_EXTENSIONS = new Set([".niral", ".nrs", ".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".css", ".html", ".md", ".json", ".txt", ".sql"]);
const MAX_FILE = 24 * 1024;
// A patch only carries its changed region, so the file it produces may be far
// larger than a single whole-file write is allowed to be.
const MAX_PATCHED_FILE = 512 * 1024;
const MAX_PATCH_EDITS = 16;
const MAX_SEARCH_RESULTS = 60;
const STOP_WORDS = new Set(["the", "and", "for", "that", "this", "with", "from", "where", "how", "does", "are", "was", "has", "have", "its", "into", "use", "used", "using", "when", "which", "what", "all", "any", "get", "set"]);
const MAX_SEARCH_FILES = 2000;
const CHECKABLE = new Set([".niral", ".nrs", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx"]);
const hash = (content) => createHash("sha256").update(content).digest("hex");
const inside = (root, file) => file === root || file.startsWith(root + sep);

let niralCompiler;
let niralScriptCompiler;
/** Load a compiler on first use; checks are rare and these modules are large. */
async function loadCompiler() {
  niralCompiler ??= (await import("../compiler/codegen.js")).compileClient;
  return niralCompiler;
}
async function loadNiralScript() {
  niralScriptCompiler ??= (await import("../../niralscript/compile.js")).compileNiralScript;
  return niralScriptCompiler;
}
let typeStripper;
async function loadStripTypes() {
  typeStripper ??= (await import("../compiler/typescript.js")).stripTypes;
  return typeStripper;
}

/** Syntax-check JavaScript as a module without executing any of it.
 *  `new Function` is script scope, so module keywords are neutralised in place
 *  — keeping the rest of each statement intact so real errors still surface. */
function parseModule(code) {
  const wrapped = code
    .replace(/^([ \t]*)export\s+default\b/gm, "$1void ")
    .replace(/^([ \t]*)export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, "$1")
    .replace(/^([ \t]*)export\s*\{[^}]*\}\s*(?:from\s*["'][^"']*["'])?;?/gm, "$1")
    .replace(/^([ \t]*)export\s*\*[^;\n]*;?/gm, "$1")
    .replace(/^([ \t]*)import\s[^;\n]*;?/gm, "$1")
    .replace(/^([ \t]*)import\s*["'][^"']*["'];?/gm, "$1");
  new Function(`"use strict";\n${wrapped}`);
}

export function createWorkspaceTools({ root, home, readOnly = false }) {
  const workspace = realpathSync(resolve(root));
  let homeParent = resolve(home);
  const missingParts = [];
  while (!existsSync(homeParent)) {
    missingParts.unshift(basename(homeParent));
    homeParent = dirname(homeParent);
  }
  const privateHome = join(realpathSync(homeParent), ...missingParts);
  if (!lstatSync(workspace).isDirectory() || inside(privateHome, workspace)) throw new Error("DI: choose an application workspace outside NIRAL_HOME");
  const backupRoot = join(privateHome, "di-backups", randomUUID());

  function locate(path, { file = false } = {}) {
    if (typeof path !== "string" || !path || path.length > 1024 || isAbsolute(path) || /[\\\x00-\x1f\x7f:]/.test(path)) throw new Error("DI: invalid workspace path");
    const parts = path.split("/");
    if (path !== "." && parts.some((part) => !part || part === "." || part === ".." || PRIVATE_NAMES.test(part))) throw new Error("DI: private or escaping path");
    const target = resolve(workspace, path);
    if (!inside(workspace, target) || inside(privateHome, target)) throw new Error("DI: path outside permitted workspace");
    let cursor = workspace;
    for (const part of relative(workspace, target).split(sep).filter(Boolean)) {
      cursor = join(cursor, part);
      const info = lstatSync(cursor, { throwIfNoEntry: false });
      if (info?.isSymbolicLink() || (cursor !== target && info && !info.isDirectory())) throw new Error("DI: symlink or invalid parent");
    }
    if (file && (!TEXT_EXTENSIONS.has(extname(target).toLowerCase()) || target === workspace)) throw new Error("DI: only supported source/text files are available");
    return target;
  }

  function snapshot(path, maxBytes = MAX_FILE) {
    const target = locate(path, { file: true });
    if (!existsSync(target)) return null;
    const descriptor = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const info = fstatSync(descriptor);
      if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw new Error("DI: file is not a bounded single-link text file");
      const data = readFileSync(descriptor);
      const content = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (content.includes("\0")) throw new Error("DI: binary content is unavailable");
      return { content, hash: hash(data), mode: info.mode & 0o777 };
    } finally { closeSync(descriptor); }
  }

  /** Resolve every anchor against the ORIGINAL text, then apply right-to-left
   *  so one edit can never consume or shift another's match. */
  function applyEdits(original, edits) {
    const resolved = [];
    for (const [index, edit] of edits.entries()) {
      const at = original.indexOf(edit.oldText);
      if (at === -1) throw new Error(`DI: edit ${index + 1} did not match; re-read the file and copy the exact text`);
      if (original.indexOf(edit.oldText, at + 1) !== -1) throw new Error(`DI: edit ${index + 1} matched more than once; include more surrounding context`);
      resolved.push({ start: at, end: at + edit.oldText.length, newText: edit.newText });
    }
    resolved.sort((left, right) => left.start - right.start);
    for (let index = 1; index < resolved.length; index++) {
      if (resolved[index].start < resolved[index - 1].end) throw new Error("DI: edits overlap; combine them into one edit");
    }
    let content = original;
    for (const edit of resolved.slice().reverse()) content = content.slice(0, edit.start) + edit.newText + content.slice(edit.end);
    if (content === original) throw new Error("DI: the edits leave the file unchanged");
    if (Buffer.byteLength(content) > MAX_PATCHED_FILE) throw new Error("DI: the patched file exceeds the size limit");
    return content;
  }

  /** Durable write: back up, write a temp file, re-check the hash, rename. */
  function commit(path, content, expectedHash) {
    const current = snapshot(path, MAX_PATCHED_FILE);
    if ((current?.hash ?? null) !== expectedHash) throw new Error("DI: file changed; read it again before editing");
    const target = locate(path, { file: true });
    mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    const backup = join(backupRoot, `${randomUUID()}.json`);
    writeFileSync(backup, JSON.stringify({ path: target, original: current?.content ?? null, hash: current?.hash ?? null }), { flag: "wx", mode: 0o600 });
    mkdirSync(dirname(target), { recursive: true });
    locate(path, { file: true });
    const temporary = join(dirname(target), `.di-edit-${randomUUID()}`);
    try {
      writeFileSync(temporary, content, { flag: "wx", mode: current?.mode ?? 0o644 });
      if (current) chmodSync(temporary, current.mode);
      if ((snapshot(path, MAX_PATCHED_FILE)?.hash ?? null) !== expectedHash) throw new Error("DI: file changed during edit");
      renameSync(temporary, target);
    } finally { rmSync(temporary, { force: true }); }
    return { written: path, hash: hash(Buffer.from(content)), backup };
  }

  function tool(name, description, properties, execute, { optional: optionalKeys = [], pathless = false, ...extras } = {}) {
    const keys = Object.keys(properties);
    const optional = new Set(optionalKeys);
    const required = keys.filter((key) => !optional.has(key));
    const validationIssue = (args) => {
      if (!args || Array.isArray(args) || typeof args !== "object"
        || Object.keys(args).some((key) => !keys.includes(key))
        || required.some((key) => !Object.hasOwn(args, key))) return "fields";
      if (pathless) return null;
      try { locate(args.path); } catch { return "path"; }
      if (name !== "list_files" && !TEXT_EXTENSIONS.has(extname(args.path).toLowerCase())) return "file_type";
      if (name === "write_file") {
        if (typeof args.content !== "string" || args.content.includes("\0")) return "content";
        if (Buffer.byteLength(args.content) > MAX_FILE) return "content_size";
        if (args.expectedHash !== null && !(typeof args.expectedHash === "string" && /^[a-f0-9]{64}$/.test(args.expectedHash))) return "hash";
      }
      if (name === "patch_file") {
        if (!(typeof args.expectedHash === "string" && /^[a-f0-9]{64}$/.test(args.expectedHash))) return "hash";
        if (!Array.isArray(args.edits) || args.edits.length === 0 || args.edits.length > MAX_PATCH_EDITS) return "edits";
        for (const edit of args.edits) {
          if (!edit || typeof edit !== "object" || Array.isArray(edit)) return "edits";
          const keys = Object.keys(edit);
          if (keys.length !== 2 || !keys.includes("oldText") || !keys.includes("newText")) return "edits";
          if (typeof edit.oldText !== "string" || typeof edit.newText !== "string") return "edits";
          if (!edit.oldText) return "edits";
          if (edit.oldText.includes("\0") || edit.newText.includes("\0")) return "content";
          if (Buffer.byteLength(edit.oldText) > MAX_FILE || Buffer.byteLength(edit.newText) > MAX_FILE) return "content_size";
        }
      }
      return null;
    };
    return {
      name, description, ...extras,
      parameters: { type: "object", properties, required, additionalProperties: false },
      validationIssue,
      validate: (args) => validationIssue(args) === null,
      execute: (args, { signal } = {}) => { signal?.throwIfAborted(); return execute(args); },
    };
  }
  const pathSchema = { type: "string", minLength: 1, maxLength: 1024, description: "Workspace-relative path using /, never an absolute path or URL. '.' lists the workspace root. Private paths and symlinks are blocked. File tools accept only .niral, .nrs, .js, .mjs, .cjs, .ts, .jsx, .tsx, .css, .html, .md, .json, .txt and .sql." };
  const tools = [
    tool("list_files", "List one directory, excluding private paths and symlinks. Requires user approval.", { path: pathSchema }, ({ path }) => {
      const entries = readdirSync(locate(path), { withFileTypes: true });
      const visible = [];
      for (const entry of entries) {
        const child = path === "." ? entry.name : `${path}/${entry.name}`;
        try { locate(child, { file: !entry.isDirectory() }); } catch { continue; }
        if (!entry.isDirectory() && !entry.isFile()) continue;
        visible.push({ name: entry.name, directory: entry.isDirectory() });
        if (visible.length === 100) break;
      }
      return { entries: visible, limited: visible.length === 100 };
    }),
    tool("search_files", "Find code across the project. A single quoted phrase matches literally; several words match lines containing any of them, ranked so the best matches come first. Use this to locate code by meaning, such as 'session cookie expiry', rather than listing directories one by one.", {
      query: { type: "string", minLength: 1, maxLength: 200, description: "Words to find. Several words are ranked by how many appear and how close together; wrap in double quotes to match the exact phrase." },
      pathFilter: { type: "string", maxLength: 200, description: "Optional case-insensitive substring of the file path, such as 'routes' or '.niral'. Use an empty string for the whole project." },
    }, ({ query, pathFilter = "" }) => {
      const phrase = /^".*"$/.test(query.trim());
      const literal = phrase ? query.trim().slice(1, -1).toLowerCase() : query.toLowerCase();
      // Several words are scored rather than required, so a description of the
      // code finds it even when no single line contains the whole query.
      const terms = phrase ? [literal] : [...new Set(literal.split(/[^a-z0-9_$]+/i).filter(term => term.length > 2 && !STOP_WORDS.has(term)))];
      const needle = terms.length ? terms[0] : literal;
      const ranked = !phrase && terms.length > 1;
      const filter = pathFilter.toLowerCase();
      const matches = [];
      let scanned = 0;
      let limited = false;
      const walk = (dir) => {
        if (limited) return;
        let entries;
        try { entries = readdirSync(locate(dir), { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (limited) return;
          const child = dir === "." ? entry.name : `${dir}/${entry.name}`;
          try { locate(child, { file: !entry.isDirectory() }); } catch { continue; }
          if (entry.isDirectory()) { walk(child); continue; }
          if (!entry.isFile() || !TEXT_EXTENSIONS.has(extname(child).toLowerCase())) continue;
          if (filter && !child.toLowerCase().includes(filter)) continue;
          if (++scanned > MAX_SEARCH_FILES) { limited = true; return; }
          let current;
          try { current = snapshot(child, MAX_PATCHED_FILE); } catch { continue; }
          if (!current) continue;
          const lines = current.content.split("\n");
          for (let index = 0; index < lines.length; index++) {
            const line = lines[index].toLowerCase();
            let score = 0;
            if (ranked) {
              for (const term of terms) if (line.includes(term)) score++;
              if (!score) continue;
              // A line holding every term, or the words adjacent, is a better
              // answer than one that happens to mention a single word.
              if (score === terms.length) score += 3;
              if (line.includes(literal)) score += 5;
              // Definitions answer "where is X" better than mentions do.
              if (new RegExp(`\\b(?:function|class|const|let|var|export|state|derive|input)\\b[^=(]{0,40}(?:${terms.join("|")})`, "i").test(line)) score += 3;
              // A long line matching a few terms is usually prose, not code.
              score -= Math.min(2, Math.floor(line.length / 120));
              if (/^\s*(?:\/\/|\*|#|<!--)/.test(lines[index])) score -= 2;
            } else if (!line.includes(needle)) continue;
            matches.push({ path: child, line: index + 1, score, text: lines[index].trim().slice(0, 200) });
            if (matches.length >= MAX_SEARCH_RESULTS * 4) { limited = true; return; }
          }
        }
      };
      walk(".");
      // Best matches first, then file order so related hits stay together.
      if (ranked) matches.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path) || left.line - right.line);
      const results = matches.slice(0, MAX_SEARCH_RESULTS).map(({ score, ...match }) => match);
      return { matches: results, limited: limited || matches.length > results.length, searched: scanned, terms: ranked ? terms : undefined };
    }, { optional: ["pathFilter"], pathless: true, concurrent: true }),
    tool("read_file", "Read an approved UTF-8 source/text file and return the hash required for edits. Files over 24 KiB are returned one page at a time: pass the next startLine from the previous result until truncated is false. The hash always covers the whole file. Read AGENTS.md before editing if present.", {
      path: pathSchema,
      startLine: { type: "integer", minimum: 1, description: "Optional 1-based first line to return; omit for the start of the file." },
    }, ({ path, startLine = 1 }) => {
      const current = snapshot(path, MAX_PATCHED_FILE);
      if (!current) throw new Error("DI: file not found");
      const lines = current.content.split("\n");
      if (!Number.isSafeInteger(startLine) || startLine < 1) throw new Error("DI: startLine must be a positive integer");
      if (startLine > lines.length) throw new Error(`DI: startLine is past the end of the file (${lines.length} lines)`);
      const from = startLine - 1;
      let size = 0;
      let end = from;
      while (end < lines.length && (size += Buffer.byteLength(lines[end]) + 1) <= MAX_FILE) end++;
      // Always return at least one line, even if a single line exceeds the page.
      if (end === from) end = from + 1;
      const truncated = end < lines.length;
      return {
        content: lines.slice(from, end).join("\n"), hash: current.hash,
        startLine: from + 1, endLine: end, lines: lines.length, truncated,
        ...(truncated ? { nextStartLine: end + 1 } : {}),
      };
    }, { optional: ["startLine"], concurrent: true }),
  ];
  tools.push(tool("check_file", "Compile a project file to find syntax and structure errors before relying on it. Run this after writing or patching a .niral, .nrs, .js, .mjs, .cjs or .jsx file, and fix what it reports. A clean result does not prove the code behaves correctly.", { path: pathSchema }, async ({ path }) => {
    const current = snapshot(path, MAX_PATCHED_FILE);
    if (!current) throw new Error("DI: file not found");
    const extension = extname(path).toLowerCase();
    if (!CHECKABLE.has(extension)) return { path, checked: false, reason: `No compiler check is available for ${extension} files.` };
    try {
      // Components and NiralScript go through their real compilers, which
      // also typecheck. JavaScript and TypeScript are parsed only — never
      // executed — so imports are valid and no project code runs.
      if (extension === ".niral") (await loadCompiler())(current.content, { filename: path, runtime: "niral" });
      else if (extension === ".nrs") (await loadNiralScript())(current.content, path);
      else if (extension === ".jsx" || extension === ".tsx") (await loadCompiler())(current.content, { filename: path, runtime: "niral" });
      else if (extension === ".ts") parseModule((await loadStripTypes())(current.content));
      else parseModule(current.content);
      return { path, checked: true, ok: true };
    } catch (error) {
      return {
        path, checked: true, ok: false,
        error: {
          code: typeof error?.code === "string" ? error.code : null,
          message: String(error?.message ?? "").slice(0, 400),
          line: Number.isInteger(error?.line) ? error.line : null,
          column: Number.isInteger(error?.col) ? error.col : null,
        },
      };
    }
  }));
  if (!readOnly) tools.push(tool("patch_file", "Edit part of an existing file by replacing exact text, without resending the whole file. Prefer this over write_file for existing files, and for any file too large to rewrite. Each oldText must appear exactly once and must not overlap another edit.", {
    path: pathSchema,
    edits: {
      type: "array", minItems: 1, maxItems: MAX_PATCH_EDITS,
      description: "Replacements applied together against the file as read. Each oldText must match exactly once, including indentation; include enough surrounding lines to be unique. Use an empty newText to delete.",
      items: {
        type: "object", additionalProperties: false, required: ["oldText", "newText"],
        properties: {
          oldText: { type: "string", minLength: 1, maxLength: MAX_FILE, description: "Exact existing text, matched once." },
          newText: { type: "string", maxLength: MAX_FILE, description: "Replacement text, or empty to delete." },
        },
      },
    },
    expectedHash: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Exact SHA-256 hash returned by read_file. Never guess a hash." },
  }, ({ path, edits, expectedHash }) => {
    const current = snapshot(path, MAX_PATCHED_FILE);
    if (!current) throw new Error("DI: file does not exist; use write_file to create it");
    if (current.hash !== expectedHash) throw new Error("DI: file changed; read it again before editing");
    return { ...commit(path, applyEdits(current.content, edits), expectedHash), edits: edits.length };
  }, { resolve: ({ path, edits, expectedHash }) => {
    const current = snapshot(path, MAX_PATCHED_FILE);
    if (!current) throw new Error("DI: file does not exist; use write_file to create it");
    if (current.hash !== expectedHash) throw new Error("DI: file changed; read it again before editing");
    return { base: current.content, content: applyEdits(current.content, edits) };
  } }));
  if (!readOnly) tools.push(tool("write_file", "Create or replace an approved source/text file, with an external backup. Use the read_file hash for edits, null only for new files. No deletion or shell execution.", {
    path: pathSchema,
    content: { type: "string", maxLength: MAX_FILE, description: "Full UTF-8 text, at most 24576 bytes (24 KiB), without NUL characters. Split larger implementations across smaller source files; do not truncate content." },
    expectedHash: { type: ["string", "null"], pattern: "^[a-f0-9]{64}$", description: "Exact SHA-256 hash returned by read_file for existing files; null only for a new file. Never guess a hash." },
  }, ({ path, content, expectedHash }) => commit(path, content, expectedHash)));
  return tools;
}
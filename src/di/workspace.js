import { constants, openSync, closeSync, fstatSync, readFileSync, writeFileSync, lstatSync, readdirSync, realpathSync, mkdirSync, renameSync, rmSync, existsSync, chmodSync } from "node:fs";
import { resolve, relative, join, dirname, basename, extname, isAbsolute, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { scanSource, isLikelyFalsePositive, summarize, severityOf } from "./audit.js";
import { createDocumentTools } from "./api-tools.js";

const PRIVATE_NAMES = /^(?:data|node_modules|dist|build|coverage|vendor|backups?|secrets?|credentials?|\..*)$|(?:^|[._-])(?:env|secrets?|credentials?|private-key|tokens?|passwords?)(?:$|[._-])/i;

/** Enough findings to act on; a longer list is read by nobody. */
const MAX_AUDIT_FINDINGS = 60;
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

/**
 * The Niral compilers back check_file. They ship with the framework; a
 * standalone DI install may not have them, so each is resolved once and
 * missing ones leave their file types unchecked rather than breaking DI.
 */
const loaded = new Map();
async function optional(specifier, pick) {
  if (!loaded.has(specifier)) {
    loaded.set(specifier, await import(specifier).then(pick, () => null));
  }
  return loaded.get(specifier);
}
const loadCompiler = () => optional("../compiler/codegen.js", module => module.compileClient);
const loadAutofix = () => optional("./autofix.js", module => module.autofix);
const loadNiralScript = () => optional("../../niralscript/compile.js", module => module.compileNiralScript);
const loadStripTypes = () => optional("../compiler/typescript.js", module => module.stripTypes);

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

  function tool(name, description, properties, execute, { optional: optionalKeys = [], pathless = false, directory = false, ...extras } = {}) {
    const keys = Object.keys(properties);
    const optional = new Set(optionalKeys);
    const required = keys.filter((key) => !optional.has(key));
    const validationIssue = (args) => {
      if (!args || Array.isArray(args) || typeof args !== "object"
        || Object.keys(args).some((key) => !keys.includes(key))
        || required.some((key) => !Object.hasOwn(args, key))) return "fields";
      if (pathless) return null;
      try { locate(args.path); } catch { return "path"; }
      if (name !== "list_files" && !directory && !TEXT_EXTENSIONS.has(extname(args.path).toLowerCase())) return "file_type";
      if (name === "move_file") {
        if (typeof args.destination !== "string" || !args.destination.trim()) return "fields";
        try { locate(args.destination); } catch { return "path"; }
        if (!TEXT_EXTENSIONS.has(extname(args.destination).toLowerCase())) return "file_type";
      }
      if ((name === "delete_file" || name === "move_file")
        && !(typeof args.expectedHash === "string" && /^[a-f0-9]{64}$/.test(args.expectedHash))) return "hash";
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
  tools.push(tool("audit_code", "Scan source for the security mistakes that should never ship: credentials written into code, SQL built by joining strings, untrusted values rendered as markup, data executed as code, weak randomness for secrets, and database calls with no visible authorization. Give a path to scan one file, or omit it to scan the project. This is pattern matching: it finds common, obvious problems and cannot see injection that crosses functions, authorization logic or anything in a dependency. Report what it finds and read the code yourself; never call a project secure because this passes.", {
    path: { type: "string", maxLength: 1024, description: "Optional. One workspace-relative file to scan. Omit to scan every source file in the project." },
  }, async ({ path }) => {
    if (typeof path === "string" && path.trim()) {
      const current = snapshot(path, MAX_PATCHED_FILE);
      if (!current) throw new Error("DI: file not found");
      const results = scanSource(current.content, path).filter(result => !isLikelyFalsePositive(result, path));
      return { scanned: 1, summary: summarize(results), findings: results.slice(0, MAX_AUDIT_FINDINGS) };
    }
    const findings = [];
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
        if (++scanned > MAX_SEARCH_FILES) { limited = true; return; }
        let current;
        try { current = snapshot(child, MAX_PATCHED_FILE); } catch { continue; }
        if (!current) continue;
        for (const result of scanSource(current.content, child)) {
          if (!isLikelyFalsePositive(result, child)) findings.push(result);
        }
      }
    };
    walk(".");
    findings.sort((a, b) => severityOf(a) - severityOf(b) || a.file.localeCompare(b.file) || a.line - b.line);
    return {
      scanned, truncated: limited || findings.length > MAX_AUDIT_FINDINGS,
      summary: summarize(findings),
      findings: findings.slice(0, MAX_AUDIT_FINDINGS),
    };
  }));

  tools.push(tool("check_file", "Compile a project file to find syntax and structure errors before relying on it. Run this after writing or patching a .niral, .nrs, .js, .mjs, .cjs or .jsx file, and fix what it reports. A clean result does not prove the code behaves correctly.", { path: pathSchema }, async ({ path }) => {
    const current = snapshot(path, MAX_PATCHED_FILE);
    if (!current) throw new Error("DI: file not found");
    const extension = extname(path).toLowerCase();
    if (!CHECKABLE.has(extension)) return { path, checked: false, reason: `No compiler check is available for ${extension} files.` };
    try {
      // Components and NiralScript go through their real compilers, which
      // also typecheck. JavaScript and TypeScript are parsed only — never
      // executed — so imports are valid and no project code runs.
      if ([".niral", ".jsx", ".tsx"].includes(extension)) {
        const compile = await loadCompiler();
        if (!compile) return { path, checked: false, reason: "The Niral compiler is unavailable, so this file type cannot be checked. Install niral in the project for component checks." };
        compile(current.content, { filename: path, runtime: "niral" });
      } else if (extension === ".nrs") {
        const compile = await loadNiralScript();
        if (!compile) return { path, checked: false, reason: "The NiralScript compiler is unavailable, so .nrs files cannot be checked. Install niral or niralscript in the project." };
        compile(current.content, path);
      } else if (extension === ".ts") {
        const strip = await loadStripTypes();
        parseModule(strip ? strip(current.content) : current.content.replace(/^[ \t]*import\s+type\s[^\n]*$/gm, ""));
      } else parseModule(current.content);
      return { path, checked: true, ok: true };
    } catch (error) {
      // Most of what a component compiler rejects is a missing closer, and
      // the error already says which construct was left open. Where that has
      // one answer, the repair is worked out and verified by recompiling, so
      // the suggestion is known to compile rather than hoped to. It is
      // offered, never applied: writing the file is the caller's decision.
      let repair = null;
      if (extension === ".niral") {
        const compile = await loadCompiler();
        const fix = compile ? await loadAutofix() : null;
        if (fix) {
          try {
            const result = fix(current.content, path, (text, options) => compile(text, { ...options, runtime: "niral" }));
            if (result.fixed) repair = { source: result.source, applied: result.applied.map(step => ({ code: step.code, why: step.why })) };
          } catch { /* a repair that throws is simply not offered */ }
        }
      }
      return {
        path, checked: true, ok: false,
        error: {
          code: typeof error?.code === "string" ? error.code : null,
          message: String(error?.message ?? "").slice(0, 400),
          line: Number.isInteger(error?.line) ? error.line : null,
          column: Number.isInteger(error?.col) ? error.col : null,
        },
        ...(repair ? { repair } : {}),
      };
    }
  }));
  if (!readOnly) tools.push(tool("create_directory", "Create a directory inside the project, including any missing parents. Writing a file already creates its parent directories, so use this only when an empty directory is genuinely wanted.", {
    path: { type: "string", minLength: 1, maxLength: 1024, description: "Project-relative directory path using /. Absolute paths and traversal are blocked." },
  }, ({ path }) => {
    const target = locate(path);
    if (existsSync(target)) {
      if (!lstatSync(target).isDirectory()) throw new Error("DI: a file already exists at that path");
      return { created: path, existed: true };
    }
    mkdirSync(target, { recursive: true });
    locate(path);
    return { created: path, existed: false };
  }, { directory: true }));
  if (!readOnly) tools.push(tool("delete_file", "Permanently delete one project file after the user approves it. The original is backed up outside the project first, but this is not an undo: prefer leaving a file in place unless its removal was asked for. Directories cannot be deleted.", {
    path: pathSchema,
    expectedHash: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Exact SHA-256 hash returned by read_file, so a file that changed since you read it is never deleted." },
  }, ({ path, expectedHash }) => {
    const current = snapshot(path, MAX_PATCHED_FILE);
    if (!current) throw new Error("DI: file not found");
    if (current.hash !== expectedHash) throw new Error("DI: file changed; read it again before deleting");
    const target = locate(path, { file: true });
    // Back up before removing: the content is otherwise unrecoverable.
    mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    const backup = join(backupRoot, `${randomUUID()}.json`);
    writeFileSync(backup, JSON.stringify({ path: target, original: current.content, hash: current.hash, deleted: true }), { flag: "wx", mode: 0o600 });
    if ((snapshot(path, MAX_PATCHED_FILE)?.hash ?? null) !== expectedHash) throw new Error("DI: file changed during delete");
    rmSync(target, { force: true });
    return { deleted: path, backup };
  }), tool("move_file", "Rename or move one project file after the user approves it. The destination must not already exist; existing files are never replaced.", {
    path: pathSchema,
    destination: { type: "string", minLength: 1, maxLength: 1024, description: "The new project-relative path. Its parent directories are created if missing." },
    expectedHash: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Exact SHA-256 hash returned by read_file." },
  }, ({ path, destination, expectedHash }) => {
    const current = snapshot(path, MAX_PATCHED_FILE);
    if (!current) throw new Error("DI: file not found");
    if (current.hash !== expectedHash) throw new Error("DI: file changed; read it again before moving");
    const from = locate(path, { file: true });
    const to = locate(destination, { file: true });
    if (existsSync(to)) throw new Error("DI: the destination already exists; choose another path");
    mkdirSync(dirname(to), { recursive: true });
    locate(destination, { file: true });
    renameSync(from, to);
    return { moved: path, to: destination, hash: current.hash };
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
  // Images and PDFs resolve through the same locate(), so a path that the
  // file tools refuse is refused here too rather than having a second,
  // weaker check of its own.
  tools.push(...createDocumentTools({ locate: path => locate(path, { file: false }) }));

  return tools;
}
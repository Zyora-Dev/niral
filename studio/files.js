import { constants, openSync, closeSync, fstatSync, lstatSync, realpathSync, readdirSync, readSync, writeSync, ftruncateSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { isAbsolute, join, dirname, sep } from "node:path";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";

const maxBytes = 1024 * 1024;
const excluded = new Set([".git", "node_modules", ".niral"]);
const revision = content => createHash("sha256").update(content).digest("hex");

export function createProjectFiles(projectRoot, registeredRoots = () => [], history) {
  function locate(id, path, creating = false) {
    const root = projectRoot(id);
    if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) throw new Error("Project directory has changed. Remove and reopen it.");
    if (typeof path !== "string" || isAbsolute(path) || /[\\\x00-\x1f:]/.test(path)) throw new Error("Choose a relative project path.");
    const parts = path === "" ? [] : path.split("/");
    if (parts.some(part => !part || part === "." || part === ".." || excluded.has(part) || /[. ]$/.test(part))) throw new Error("This path is not available in the IDE.");
    let target = root;
    for (const [index, part] of parts.entries()) {
      target = join(target, part);
      if (creating && index === parts.length - 1) break;
      if (lstatSync(target).isSymbolicLink()) throw new Error("Symbolic links cannot be opened in the IDE.");
    }
    return target;
  }

  function withFile(id, path, writable, callback) {
    if (!path) throw new Error("Choose a file.");
    const target = locate(id, path);
    const descriptor = openSync(target, (writable ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      const info = fstatSync(descriptor);
      if (!info.isFile() || info.size > maxBytes) throw new Error("Only text files up to 1 MiB can be edited.");
      if (info.nlink > 1) throw new Error("Hard-linked files cannot be opened in the IDE.");
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(descriptor, buffer, length, buffer.length - length, length);
        if (!count) break;
        length += count;
      }
      const bytes = buffer.subarray(0, length);
      if (length > maxBytes || bytes.includes(0) || !isUtf8(bytes)) throw new Error("Only UTF-8 text files up to 1 MiB can be edited.");
      return callback(descriptor, bytes.toString("utf8"));
    } finally { closeSync(descriptor); }
  }

  function inspect(id, path) {
    if (!path) throw new Error("The project root cannot be renamed or deleted.");
    const target = locate(id, path);
    if (registeredRoots().some(root => root === target || root.startsWith(target + sep))) throw new Error("This selection contains a registered project. Remove its Studio entry before changing this folder.");
    const hash = createHash("sha256");
    let entries = 0;
    let bytes = 0;
    function visit(current, depth = 0) {
      if (++entries > 10000 || depth > 100) throw new Error("This folder is too large for IDE file operations.");
      const target = locate(id, current);
      const info = lstatSync(target);
      hash.update(JSON.stringify([current.slice(path.length), info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs]));
      if (info.isDirectory()) {
        for (const name of readdirSync(target).sort()) visit(`${current}/${name}`, depth + 1);
      } else {
        if (!info.isFile() || info.nlink > 1) throw new Error("Only regular files and folders without links can be changed in the IDE.");
        const descriptor = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
        try {
          const opened = fstatSync(descriptor);
          if (!opened.isFile() || opened.nlink > 1 || opened.ino !== info.ino || opened.dev !== info.dev) throw new Error("File changed during inspection.");
          const buffer = Buffer.alloc(65536);
          let count;
          while ((count = readSync(descriptor, buffer, 0, buffer.length, null))) {
            bytes += count;
            if (bytes > 64 * 1024 * 1024) throw new Error("This selection exceeds the 64 MiB IDE file-operation limit.");
            hash.update(buffer.subarray(0, count));
          }
        } finally { closeSync(descriptor); }
      }
      return info.isDirectory() ? "directory" : "file";
    }
    const kind = visit(path);
    return { path, kind, entries, revision: hash.digest("hex") };
  }

  function verify(id, path, previous) {
    const current = inspect(id, path);
    if (typeof previous !== "string" || previous !== current.revision) {
      const error = new Error("This selection changed on disk. Cancel and inspect it again before continuing.");
      error.status = 409;
      throw error;
    }
    return current;
  }

  return {
    inspect,
    search(id, { query, matchCase = false, wholeWord = false, pathFilter = "" }) {
      if (typeof query !== "string" || !query.length || query.length > 256 || /[\r\n\0]/.test(query)) throw new Error("Enter a single-line search of 1 to 256 characters.");
      if (typeof matchCase !== "boolean" || typeof wholeWord !== "boolean" || typeof pathFilter !== "string" || pathFilter.length > 256) throw new Error("Invalid search options.");
      const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(wholeWord ? `(?<![\\p{L}\\p{N}_$])${literal}(?![\\p{L}\\p{N}_$])` : literal, matchCase ? "gu" : "giu");
      const index = this.index(id);
      const results = [];
      let scanned = 0;
      let skipped = 0;
      let count = 0;
      let bytes = 0;
      let truncated = index.truncated;
      const deadline = Date.now() + 500;
      for (const path of index.paths) {
        if (!path.toLowerCase().includes(pathFilter.toLowerCase())) continue;
        if (count >= 500 || bytes >= 16 * 1024 * 1024 || Date.now() > deadline) { truncated = true; break; }
        let file;
        try { file = this.read(id, path); } catch { skipped++; continue; }
        scanned++;
        bytes += Buffer.byteLength(file.content);
        const matches = [];
        const lines = file.content.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
        for (const [line, text] of lines.entries()) {
          pattern.lastIndex = 0;
          let match;
          while ((match = pattern.exec(text))) {
            const previewStart = Math.max(0, match.index - 60);
            matches.push({ line: line + 1, column: match.index + 1, endColumn: match.index + match[0].length + 1, text: text.slice(previewStart, previewStart + 400), previewStart });
            if (++count >= 500) { truncated = true; break; }
          }
          if (count >= 500) break;
        }
        if (matches.length) results.push({ path, revision: file.revision, matches });
      }
      return { results, count, scanned, skipped, truncated };
    },
    changes(id, { files }) {
      if (!Array.isArray(files) || files.length > 16 || files.some(file => !file || typeof file.path !== "string" || file.path.length > 1024 || typeof file.revision !== "string")) throw new Error("Check up to 16 file revisions at a time.");
      projectRoot(id);
      return { files: files.map(previous => {
        try {
          const current = this.read(id, previous.path);
          return current.revision === previous.revision ? { path: current.path, state: "unchanged" } : { ...current, state: "changed" };
        } catch (failure) { return { path: previous.path, state: "unavailable", message: failure.message }; }
      }) };
    },
    move(id, { path, destination, revision: previous }) {
      const current = verify(id, path, previous);
      if (!destination || destination === path || destination.startsWith(`${path}/`)) throw new Error("Choose a different destination outside the selected folder.");
      const source = locate(id, path);
      const target = locate(id, destination, true);
      if (!lstatSync(dirname(target)).isDirectory()) throw new Error("Choose an existing destination folder.");
      try { lstatSync(target); throw new Error("The destination already exists. Nothing was overwritten."); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      renameSync(source, target);
      return { ...current, destination };
    },
    remove(id, { path, revision: previous, confirmation }) {
      if (confirmation !== path) throw new Error("Confirm the exact path before deleting it.");
      const current = verify(id, path, previous);
      rmSync(locate(id, path), { recursive: current.kind === "directory" });
      return { path };
    },
    index(id) {
      const pending = [""];
      const paths = [];
      let visited = 0;
      let truncated = false;
      while (pending.length && visited < 200 && paths.length < 10000) {
        const path = pending.shift();
        const listing = this.list(id, path);
        visited++;
        truncated ||= listing.truncated;
        for (const entry of listing.entries) {
          if (entry.kind === "directory") pending.push(entry.path);
          else if (paths.length < 10000) paths.push(entry.path);
          else truncated = true;
        }
      }
      return { paths, truncated: truncated || pending.length > 0 };
    },
    list(id, path = "") {
      const target = locate(id, path);
      const entries = readdirSync(target, { withFileTypes: true })
        .filter(entry => !excluded.has(entry.name) && !entry.isSymbolicLink() && (entry.isFile() || entry.isDirectory()))
        .map(entry => ({ name: entry.name, path: path ? `${path}/${entry.name}` : entry.name, kind: entry.isDirectory() ? "directory" : "file" }))
        .sort((left, right) => (left.kind === right.kind ? left.name.localeCompare(right.name) : left.kind === "directory" ? -1 : 1));
      return { path, entries: entries.slice(0, 1000), truncated: entries.length > 1000 };
    },
    read(id, path) {
      return withFile(id, path, false, (_, content) => ({ path, content, revision: revision(content) }));
    },
    save(id, { path, content, revision: previous }) {
      if (typeof content !== "string" || Buffer.byteLength(content) > maxBytes || content.includes("\0") || typeof previous !== "string") throw new Error("A file revision and UTF-8 text up to 1 MiB are required.");
      return withFile(id, path, true, (descriptor, current) => {
        if (revision(current) !== previous) {
          const error = new Error("This file changed on disk. Reopen it before saving your changes.");
          error.status = 409;
          throw error;
        }
        history?.capture(id, path, current);
        const bytes = Buffer.from(content);
        let written = 0;
        while (written < bytes.length) written += writeSync(descriptor, bytes, written, bytes.length - written, written);
        ftruncateSync(descriptor, bytes.length);
        let historyWarning;
        try { history?.capture(id, path, content); }
        catch { historyWarning = "File saved, but its newest history checkpoint could not be stored."; }
        return { path, content, revision: revision(content), ...(historyWarning ? { historyWarning } : {}) };
      });
    },
    create(id, { path, kind }) {
      if (!path || !["file", "directory"].includes(kind)) throw new Error("Choose a file or folder name.");
      const target = locate(id, path, true);
      if (!lstatSync(dirname(target)).isDirectory()) throw new Error("Choose an existing parent folder.");
      if (kind === "directory") mkdirSync(target);
      else closeSync(openSync(target, "wx", 0o644));
      return { path, kind };
    },
  };
}
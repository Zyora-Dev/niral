import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { privateWrite } from "./auth.js";

export function createHistory(dataDir, { maxBytes = 20 * 1024 * 1024, maxEntries = 200, perFile = 40 } = {}) {
  const directory = join(dataDir, "history");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = id => join(directory, `${createHash("sha256").update(id).digest("hex")}.json`);
  function read(id) {
    try { return JSON.parse(readFileSync(file(id), "utf8")); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
  }
  return {
    capture(id, path, content) {
      const entries = read(id);
      const revision = createHash("sha256").update(content).digest("hex");
      if (entries.find(entry => entry.path === path)?.revision === revision) return;
      entries.unshift({ id: randomUUID(), path, content, revision, time: new Date().toISOString() });
      const counts = new Map();
      let bytes = 0;
      const retained = entries.filter(entry => {
        const count = (counts.get(entry.path) || 0) + 1;
        counts.set(entry.path, count);
        bytes += Buffer.byteLength(JSON.stringify(entry));
        return count <= perFile && bytes <= maxBytes;
      }).slice(0, maxEntries);
      privateWrite(file(id), retained);
    },
    list(id, path) { return read(id).filter(entry => !path || entry.path === path).map(({ content, ...entry }) => entry); },
    get(id, snapshot) {
      const entry = read(id).find(entry => entry.id === snapshot);
      if (!entry) throw new Error("History entry expired or was removed.");
      return entry;
    },
    clear(id) { rmSync(file(id), { force: true }); },
  };
}
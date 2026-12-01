import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, statSync, realpathSync, readdirSync, rmSync } from "node:fs";
import { join, basename, dirname, isAbsolute, resolve, relative, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createApp, frameworkRoot } from "./framework.js";
import { privateWrite } from "./auth.js";
import { createProjectFiles } from "./files.js";
import { createHistory } from "./history.js";

export const languages = ["javascript", "typescript", "niralscript"];
export const serverLanguages = ["javascript", "python", "ruby", "go"];

const serverEntries = {
  python: `<server lang="python">
from datetime import datetime

def load(params):
    return {"started": datetime.now().strftime("%H:%M:%S")}

def hello(name):
    return f"hello {name} - from the server at {datetime.now().strftime('%H:%M:%S')}"
</server>`,
  ruby: `<server lang="ruby">
def load(params)
  { "started" => Time.now.strftime("%H:%M:%S") }
end

def hello(name)
  "hello #{name} - from the server at #{Time.now.strftime('%H:%M:%S')}"
end
</server>`,
  go: `<server lang="go">
import "time"

func load(params map[string]string) map[string]any {
  return map[string]any{"started": time.Now().Format("15:04:05")}
}

func hello(name string) string {
  return "hello " + name + " - from the server at " + time.Now().Format("15:04:05")
}
</server>`,
};

function directory(value) {
  if (typeof value !== "string" || !isAbsolute(value)) throw new Error("Choose an absolute directory path.");
  const path = realpathSync(value);
  if (!statSync(path).isDirectory()) throw new Error("Choose a directory.");
  return path;
}

export function browseDirectories(value = homedir()) {
  const path = directory(value);
  return { path, parent: dirname(path), directories: readdirSync(path, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(entry => ({ name: entry.name, path: join(path, entry.name) }))
    .sort((left, right) => left.name.localeCompare(right.name)) };
}

function containsPath(parent, child) {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function languageEntry(source, language, serverLanguage) {
  if (serverLanguage !== "javascript") source = source.replace(/<server>[\s\S]*?<\/server>/, () => serverEntries[serverLanguage]);
  if (language === "typescript") {
    source = source.replace("<script>", '<script lang="ts">').replace("let count = $state(0)", "let count: number = $state(0)");
  } else if (language === "niralscript") {
    source = source.replace(/<script>([\s\S]*?)<\/script>/, (block, script) => {
      const converted = script.replace("let { started } = $props", "input started: string")
        .replace("if (!draft.trim()) return", "if (!draft.trim()) { return }")
        .replace(/^(\s*)let (\w+) = \$state\((.*)\)$/gm, "$1state $2 = $3");
      return `<script lang="niralscript">${converted}</script>`;
    });
  }
  return source;
}

export function createProjects(dataDir) {
  const history = createHistory(dataDir);
  const file = join(dataDir, "projects.json");
  let records;
  try { records = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; records = []; }
  const processes = new Map();
  const creating = new Set();
  const deleting = new Set();
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("Studio is shutting down."); };
  const assertAvailable = path => {
    if ([...deleting].some(target => containsPath(target, path) || containsPath(path, target))) throw new Error("Project deletion is in progress.");
  };
  const save = () => privateWrite(file, records);
  const find = id => {
    const project = records.find(record => record.id === id);
    if (!project) throw new Error("Project not found.");
    return project;
  };
  const snapshot = project => {
    const runtime = processes.get(project.id);
    return { ...project, autoStart: project.autoStart !== false, requestedPort: project.requestedPort || project.lastPort || 0, status: runtime?.status || "stopped", port: runtime?.port || null, logs: runtime?.logs || "" };
  };
  const log = (runtime, text) => { runtime.logs = (runtime.logs + text).slice(-65536); };

  function open(path, language = "existing", serverLanguage = "existing") {
    assertOpen();
    const canonical = directory(path);
    assertAvailable(canonical);
    if (!statSync(join(canonical, "routes")).isDirectory()) throw new Error("This directory has no Niral routes folder.");
    const existing = records.find(record => record.path === canonical);
    if (existing) return snapshot(existing);
    const project = { id: randomUUID(), name: basename(canonical), path: canonical, language, serverLanguage, requestedPort: 0 };
    records.push(project);
    save();
    return snapshot(project);
  }

  function deletionTarget(project, identity) {
    const canonical = directory(project.path);
    if (canonical !== project.path) throw new Error("Project path has changed. Remove and reopen the project before deleting it.");
    const protectedPaths = [homedir(), dataDir, frameworkRoot, fileURLToPath(new URL(".", import.meta.url))].map(directory);
    if (protectedPaths.some(path => containsPath(canonical, path))) throw new Error("This folder contains a protected home, Studio or framework directory.");
    if (records.some(record => record.id !== project.id && containsPath(canonical, record.path)) || [...creating].some(path => containsPath(canonical, path))) throw new Error("This folder contains another project. Remove its workspace entry first.");
    if (!statSync(join(canonical, "routes")).isDirectory()) throw new Error("This directory no longer has a Niral routes folder.");
    const current = statSync(canonical);
    if (identity && (identity.dev !== current.dev || identity.ino !== current.ino)) throw new Error("Project folder changed while stopping. Deletion cancelled.");
    return current;
  }

  async function stop(id, preserveResume = false) {
    const project = find(id);
    if (!preserveResume && project.wasRunning) {
      project.wasRunning = false;
      save();
    }
    const runtime = processes.get(id);
    if (!runtime?.child || runtime.child.exitCode !== null || runtime.status === "stopped" || runtime.status === "error") return;
    if (runtime.stopping) return runtime.stopping;
    runtime.status = "stopping";
    runtime.stopping = new Promise(resolveStop => {
      const timer = setTimeout(() => {
        if (process.platform === "win32") {
          const killer = spawn("taskkill", ["/PID", String(runtime.child.pid), "/T", "/F"], { stdio: "ignore" });
          killer.on("error", error => log(runtime, error.message));
        } else {
          try { process.kill(-runtime.child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") log(runtime, error.message); }
        }
      }, 2500);
      runtime.child.once("exit", () => { clearTimeout(timer); resolveStop(); });
      if (runtime.child.connected) runtime.child.send("stop", () => {});
      if (process.platform !== "win32") {
        try { process.kill(-runtime.child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") log(runtime, error.message); }
      }
    });
    return runtime.stopping;
  }

  return {
    history,
    files: createProjectFiles(id => {
      assertOpen();
      const project = find(id);
      assertAvailable(project.path);
      return project.path;
    }, () => records.map(project => project.path), history),
    list: () => records.map(snapshot),
    get: id => snapshot(find(id)),
    open,
    setAutoStart(id, enabled) {
      assertOpen();
      const project = find(id);
      assertAvailable(project.path);
      if (typeof enabled !== "boolean") throw new Error("Start with Studio must be true or false.");
      const previous = project.autoStart;
      project.autoStart = enabled;
      try { save(); }
      catch (error) { project.autoStart = previous; throw error; }
      return snapshot(project);
    },
    async resume() {
      assertOpen();
      await Promise.all(records.filter(project => project.autoStart !== false && project.wasRunning === true).map(async project => {
        if (processes.has(project.id)) return;
        try { await this.start(project.id); }
        catch (error) {
          if (!processes.get(project.id)?.child) processes.set(project.id, { status: "error", port: null, logs: `${error.message}\n`, child: null });
        }
      }));
    },
    async create({ parent, name, language = "javascript", serverLanguage = "javascript" }) {
      assertOpen();
      if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)) throw new Error("Use a portable project name: letters, numbers, hyphens or underscores.");
      if (!languages.includes(language)) throw new Error("Unsupported language.");
      if (!serverLanguages.includes(serverLanguage)) throw new Error("Unsupported server language.");
      const path = resolve(directory(parent), name);
      assertAvailable(path);
      if (creating.has(path)) throw new Error("This project is already being created.");
      creating.add(path);
      try {
        createApp({ name, dir: path });
        if (language === "typescript") {
          const { addTypescript } = await import(pathToFileURL(join(frameworkRoot, "src/add/typescript.js")));
          await addTypescript({ root: path });
        }
        if (language !== "javascript" || serverLanguage !== "javascript") {
          const entry = join(path, "routes/index.niral");
          writeFileSync(entry, languageEntry(readFileSync(entry, "utf8"), language, serverLanguage));
        }
        return open(path, language, serverLanguage);
      } finally { creating.delete(path); }
    },
    async start(id, requestedPort) {
      assertOpen();
      const project = find(id);
      assertAvailable(project.path);
      if (requestedPort === undefined) requestedPort = project.requestedPort ?? 0;
      if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535 || (requestedPort > 0 && requestedPort < 1024)) throw new Error("Choose port 1024-65535, or 0 for Automatic.");
      const previous = processes.get(id);
      if (previous && ["starting", "running", "stopping"].includes(previous.status)) throw new Error("Project is already running or stopping.");
      directory(project.path);
      const runtime = { status: "starting", port: null, logs: "", child: null };
      processes.set(id, runtime);
      project.requestedPort = requestedPort;
      save();
      const rememberedPort = Number.isInteger(project.lastPort) && project.lastPort >= 1024 && project.lastPort <= 65535 ? project.lastPort : 0;
      const port = requestedPort || rememberedPort;
      const child = fork(fileURLToPath(new URL("worker.js", import.meta.url)), [project.path, String(port)], {
        cwd: project.path, silent: true, detached: process.platform !== "win32",
        execArgv: [`--env-file-if-exists=${join(project.path, ".env")}`],
      });
      runtime.child = child;
      child.stdout.on("data", data => log(runtime, data.toString()));
      child.stderr.on("data", data => log(runtime, data.toString()));
      child.on("exit", code => { runtime.status = runtime.status === "stopping" || code === 0 ? "stopped" : "error"; runtime.port = null; });
      return new Promise((resolveStart, reject) => {
        const timer = setTimeout(() => {
          log(runtime, "Project startup timed out. Check its logs.\n");
          stop(id, true).catch(() => {});
          reject(new Error("Project startup timed out. Check its logs."));
        }, 20000);
        const fail = error => { clearTimeout(timer); runtime.status = "error"; log(runtime, `${error.message}\n`); reject(error); };
        child.once("error", fail);
        child.once("exit", code => { clearTimeout(timer); reject(new Error(`Project stopped during startup (${code}). ${runtime.logs.slice(-1000)}`)); });
        child.on("message", message => {
          if (message?.type !== "ready") return;
          clearTimeout(timer);
          if (runtime.status !== "starting") return;
          runtime.status = "running";
          runtime.port = message.port;
          project.requestedPort = message.port;
          project.lastPort = message.port;
          project.wasRunning = true;
          try { save(); }
          catch (error) { log(runtime, `Could not remember project port: ${error.message}\n`); }
          resolveStart(snapshot(project));
        });
      });
    },
    stop,
    async remove(id) {
      assertAvailable(find(id).path);
      await stop(id);
      records = records.filter(record => record.id !== id);
      processes.delete(id);
      save();
    },
    async deleteFromDisk(id, confirmation, path) {
      assertOpen();
      const project = find(id);
      if (typeof confirmation !== "string" || confirmation !== project.name || path !== project.path) throw new Error("Type the exact project name and confirm its current path to delete it.");
      assertAvailable(project.path);
      const identity = deletionTarget(project);
      deleting.add(project.path);
      try {
        await stop(id);
        deletionTarget(project, identity);
        rmSync(project.path, { recursive: true });
        records = records.filter(record => record.id !== id);
        processes.delete(id);
        save();
      } finally { deleting.delete(project.path); }
    },
    async close() { closed = true; await Promise.all(records.map(record => stop(record.id, true))); },
  };
}
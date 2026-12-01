import { fork } from "node:child_process";
import { watch } from "node:fs";
import { fileURLToPath } from "node:url";

export function createTestService({ projects, isSessionValid, timeout = 120000 }) {
  const states = new Map();
  let closed = false;
  const key = (id, owner) => JSON.stringify([id, owner]);
  function state(id, owner) {
    projects.get(id);
    if (closed || !isSessionValid(owner)) throw new Error("Test session is unavailable.");
    const name = key(id, owner);
    if (!states.has(name)) {
      if (states.size >= 32) throw new Error("Too many test sessions. Close unused sessions first.");
      states.set(name, { id, owner, status: "idle", tests: [], output: "", error: null, watch: false });
    }
    return states.get(name);
  }
  function snapshot(entry) {
    return { status: entry.status, tests: entry.tests, output: entry.output, error: entry.error, watch: entry.watch };
  }
  function kill(entry) {
    if (!entry.child) return;
    try { process.kill(-entry.child.pid, "SIGKILL"); } catch { entry.child.kill("SIGKILL"); }
  }
  function launch(entry, options) {
    if (entry.child) throw new Error("A test run is already active.");
    if ([...states.values()].filter(item => item.child).length >= 4) throw new Error("At most four test processes can run at once.");
    const project = projects.get(entry.id);
    if (options.file !== undefined) {
      if (typeof options.file !== "string" || !/^[^/\\]+\.test\.js$/.test(options.file)) throw new Error("Choose a test file.");
      projects.files.read(entry.id, `tests/${options.file}`);
    }
    if (options.testId !== undefined && (typeof options.testId !== "string" || options.testId.length > 1024 || !options.file)) throw new Error("Choose a test from a file.");
    entry.options = { file: options.file, testId: options.testId, listOnly: options.listOnly === true };
    entry.status = "running"; entry.error = null; entry.output = ""; entry.tests = [];
    const child = fork(fileURLToPath(new URL("test-worker.js", import.meta.url)), [], { cwd: project.path, detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    entry.child = child;
    const append = chunk => { entry.output = (entry.output + chunk).slice(-65536); };
    child.stdout.on("data", append); child.stderr.on("data", append);
    child.on("message", event => {
      if (event.type === "discovered") entry.tests = event.tests.slice(0, 1000).map(item => ({ ...item, status: "idle" }));
      if (["running", "result"].includes(event.type)) {
        const item = entry.tests.find(item => item.id === event.id);
        if (item) Object.assign(item, event, { status: event.type === "running" ? "running" : event.status, error: event.error?.slice(0, 16384) });
      }
      if (event.type === "fatal") entry.error = event.error;
    });
    child.on("error", error => { entry.error = error.message; });
    const timer = setTimeout(() => { entry.error = "Test run exceeded two minutes."; kill(entry); }, timeout);
    child.once("exit", code => {
      clearTimeout(timer);
      kill(entry);
      entry.child = null;
      if (entry.status !== "cancelled") entry.status = code === 0 && !entry.error ? "passed" : "failed";
      for (const item of entry.tests) if (item.status === "running") item.status = entry.status;
      if (entry.pending && entry.watch) { entry.pending = false; rerun(entry); }
    });
    child.send({ projectDir: project.path, ...entry.options });
  }
  function rerun(entry) {
    if (!entry.watch) return;
    if (entry.child) { entry.pending = true; return; }
    try { launch(entry, { ...entry.options, listOnly: false }); }
    catch (error) { entry.error = error.message; }
  }
  function stop(entry) {
    clearTimeout(entry.debounce); entry.watcher?.close(); entry.watcher = null;
    entry.watch = false; entry.pending = false; entry.status = "cancelled";
    const child = entry.child;
    if (!child) return Promise.resolve();
    return new Promise(resolve => { child.once("exit", resolve); kill(entry); });
  }
  const sweep = setInterval(() => {
    for (const [name, entry] of states) if (!isSessionValid(entry.owner)) { void stop(entry); states.delete(name); }
  }, 15000);
  sweep.unref();
  return {
    get(id, owner) { return snapshot(state(id, owner)); },
    async action(id, owner, options) {
      const entry = state(id, owner);
      if (options.action === "stop") await stop(entry);
      else if (options.action === "run" || options.action === "discover") launch(entry, { ...options, listOnly: options.action === "discover" });
      else if (options.action === "watch") {
        if (typeof options.enabled !== "boolean") throw new Error("Choose a watch setting.");
        if (!options.enabled) { entry.watcher?.close(); entry.watcher = null; clearTimeout(entry.debounce); entry.watch = false; entry.pending = false; }
        else if (!entry.watch) {
          entry.watcher = watch(projects.get(id).path, { recursive: true }, (event, file) => {
            if (!file || String(file).split(/[\\/]/).some(part => [".git", ".niral", "node_modules"].includes(part))) return;
            clearTimeout(entry.debounce); entry.debounce = setTimeout(() => rerun(entry), 300);
          });
          entry.watcher.on("error", error => { entry.error = error.message; entry.watcher?.close(); entry.watch = false; });
          entry.watch = true;
          entry.options = {};
          rerun(entry);
        }
      } else throw new Error("Unknown test action.");
      return snapshot(entry);
    },
    async closeOwner(owner) { for (const [name, entry] of states) if (entry.owner === owner) { await stop(entry); states.delete(name); } },
    async closeProject(id) { for (const [name, entry] of states) if (entry.id === id) { await stop(entry); states.delete(name); } },
    async close() { closed = true; clearInterval(sweep); await Promise.all([...states.values()].map(stop)); states.clear(); },
  };
}
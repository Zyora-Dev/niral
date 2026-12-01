import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import pty from "node-pty";

export function createTerminals({ getProject, isSessionValid, shell = process.platform === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/sh" }) {
  const sessions = new Map();
  const stopping = new Set();
  let closed = false;
  const describe = terminal => ({ id: terminal.id, name: terminal.name, status: terminal.status, exitCode: terminal.exitCode });
  const size = (cols, rows) => {
    if (![cols, rows].every(value => Number.isInteger(value) && value >= 2 && value <= 500)) throw new Error("Terminal dimensions must be between 2 and 500.");
  };
  const access = (projectId, owner, id) => {
    if (closed || !isSessionValid(owner)) throw new Error("Terminal session is unavailable.");
    getProject(projectId);
    const terminal = sessions.get(id);
    if (!terminal || terminal.projectId !== projectId || terminal.owner !== owner) throw new Error("Terminal not found.");
    terminal.touched = Date.now();
    return terminal;
  };
  const emit = (terminal, event) => {
    for (const listener of terminal.listeners) listener(event);
  };
  function dispose(terminal) {
    sessions.delete(terminal.id);
    stopping.add(terminal.stopped);
    terminal.stopped.then(() => stopping.delete(terminal.stopped));
    if (terminal.status === "running") {
      terminal.status = "closed";
      try { terminal.process.kill(); } catch {}
      terminal.killTimer = setTimeout(() => {
        try { terminal.process.kill("SIGKILL"); } catch {}
      }, 750);
    }
    emit(terminal, { type: "closed" });
    terminal.listeners.clear();
    return terminal.stopped;
  }
  const sweep = setInterval(() => {
    for (const terminal of sessions.values()) {
      if (!isSessionValid(terminal.owner) || (!terminal.listeners.size && Date.now() - terminal.touched > 10 * 60 * 1000)) dispose(terminal);
    }
  }, 15000);
  sweep.unref();

  return {
    list(projectId, owner) {
      if (closed || !isSessionValid(owner)) throw new Error("Terminal session is unavailable.");
      getProject(projectId);
      return [...sessions.values()].filter(terminal => terminal.projectId === projectId && terminal.owner === owner).map(terminal => {
        terminal.touched = Date.now();
        return describe(terminal);
      });
    },
    create(projectId, owner, { cols = 80, rows = 24 } = {}) {
      if (closed || !isSessionValid(owner)) throw new Error("Terminal session is unavailable.");
      const project = getProject(projectId);
      size(cols, rows);
      if (sessions.size >= 32 || [...sessions.values()].filter(terminal => terminal.projectId === projectId && terminal.owner === owner).length >= 8) throw new Error("Terminal limit reached. Close a terminal before opening another.");
      if (process.platform !== "win32" && !isAbsolute(shell)) throw new Error("SHELL must be an absolute executable path.");
      const processHandle = pty.spawn(shell, process.platform === "win32" ? ["-NoLogo"] : ["-i"], {
        name: "xterm-256color", cwd: project.path, cols, rows,
        env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "NiralStudio" },
      });
      const terminal = {
        id: randomUUID(), projectId, owner, name: basename(shell), process: processHandle,
        status: "running", exitCode: null, output: "", listeners: new Set(), touched: Date.now(),
      };
      terminal.stopped = new Promise(resolve => {
        processHandle.onExit(({ exitCode }) => {
          clearTimeout(terminal.killTimer);
          terminal.status = "exited";
          terminal.exitCode = exitCode;
          emit(terminal, { type: "exit", ...describe(terminal) });
          resolve();
        });
      });
      processHandle.onData(data => {
        terminal.output = (terminal.output + data).slice(-262144);
        emit(terminal, { type: "data", data });
      });
      sessions.set(terminal.id, terminal);
      return describe(terminal);
    },
    write(projectId, owner, id, data) {
      const terminal = access(projectId, owner, id);
      if (typeof data !== "string" || data.length > 8192) throw new Error("Terminal input must be text of at most 8192 characters.");
      if (terminal.status !== "running") throw new Error("This shell has exited.");
      terminal.process.write(data);
    },
    resize(projectId, owner, id, cols, rows) {
      const terminal = access(projectId, owner, id);
      size(cols, rows);
      if (terminal.status === "running") terminal.process.resize(cols, rows);
    },
    rename(projectId, owner, id, name) {
      const terminal = access(projectId, owner, id);
      if (typeof name !== "string" || !name.trim() || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Use a terminal name of 1 to 64 printable characters.");
      terminal.name = name.trim();
      emit(terminal, { type: "state", ...describe(terminal) });
      return describe(terminal);
    },
    subscribe(projectId, owner, id, listener) {
      const terminal = access(projectId, owner, id);
      terminal.listeners.add(listener);
      listener({ type: "snapshot", data: terminal.output, ...describe(terminal) });
      return () => { terminal.listeners.delete(listener); terminal.touched = Date.now(); };
    },
    remove(projectId, owner, id) { return dispose(access(projectId, owner, id)); },
    closeProject(projectId) { return Promise.all([...sessions.values()].filter(terminal => terminal.projectId === projectId).map(dispose)); },
    closeOwner(owner) { return Promise.all([...sessions.values()].filter(terminal => terminal.owner === owner).map(dispose)); },
    async close() {
      closed = true;
      clearInterval(sweep);
      await Promise.all([...sessions.values()].map(dispose));
      await Promise.all(stopping);
    },
  };
}
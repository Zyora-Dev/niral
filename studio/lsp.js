import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, relative, isAbsolute } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
import { frameworkCli } from "./framework.js";

const actions = new Set(["sync", "completion", "hover", "definition", "diagnostics", "workspace-diagnostics", "close", "dispose"]);

export function createLanguageServers({ projects, isSessionValid }) {
  const sessions = new Map();
  let closed = false;

  function stop(state) {
    if (state.stopping) return state.stopping;
    sessions.delete(state.key);
    state.connection.dispose();
    state.stopping = new Promise(resolve => {
      if (state.child.exitCode !== null || state.child.signalCode) { resolve(); return; }
      const timer = setTimeout(() => state.child.kill("SIGKILL"), 1500);
      timer.unref();
      state.child.once("close", () => { clearTimeout(timer); resolve(); });
      state.child.kill();
    });
    return state.stopping;
  }

  async function call(state, method, params) {
    let timer;
    try {
      return await Promise.race([
        state.connection.sendRequest(method, params),
        new Promise((_, reject) => { timer = setTimeout(() => { void stop(state); reject(new Error("Niral language server timed out.")); }, 10000); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  function start(project, owner, key) {
    if (sessions.size >= 8) throw new Error("Too many language-server workspaces. Close an unused IDE window.");
    const child = spawn(process.execPath, [frameworkCli, "lsp"], { cwd: project.path, stdio: ["pipe", "pipe", "pipe"] });
    const connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
    const state = { child, connection, key, session: randomUUID(), owner, projectId: project.id, documents: new Map(), diagnostics: new Map(), queue: Promise.resolve(), lastUsed: Date.now(), error: "" };
    sessions.set(key, state);
    child.stderr.on("data", () => {});
    child.on("error", error => { state.error = error.message; });
    child.on("exit", () => { state.error ||= "Niral language server exited. Reconnecting."; });
    connection.onError(error => { state.error = error[0]?.message || "Language-server transport failed."; });
    connection.onNotification("textDocument/publishDiagnostics", params => {
      if (state.documents.has(params.uri) && Array.isArray(params.diagnostics)) state.diagnostics.set(params.uri, params.diagnostics.slice(0, 500));
    });
    connection.listen();
    state.ready = call(state, "initialize", { processId: process.pid, rootUri: pathToFileURL(project.path).href, capabilities: {} })
      .then(() => connection.sendNotification("initialized", {}));
    state.ready.catch(() => {});
    return state;
  }

  const sweep = setInterval(() => {
    for (const state of sessions.values()) if (!isSessionValid(state.owner) || Date.now() - state.lastUsed > 300000) void stop(state);
  }, 30000);
  sweep.unref();

  return {
    async handle(projectId, owner, input) {
      if (closed || !isSessionValid(owner)) throw new Error("Language-server session is closed.");
      if (!input || !actions.has(input.action) || typeof input.client !== "string" || !/^[\w-]{1,80}$/.test(input.client)) throw new Error("Invalid language-server request.");
      const project = projects.get(projectId);
      const key = JSON.stringify([owner, projectId, input.client]);
      let state = sessions.get(key);
      if (input.action === "dispose") { if (state) await stop(state); return { ok: true }; }
      if (state?.error || state?.stopping) { await stop(state); state = undefined; }
      if (!state && ["diagnostics", "close"].includes(input.action)) return { session: null, documents: [] };
      if (!state && !["sync", "workspace-diagnostics"].includes(input.action)) throw new Error("Open the document before requesting language features.");
      if (input.action === "workspace-diagnostics" && (!Array.isArray(input.paths) || input.paths.length > 8 || input.paths.some(path => typeof path !== "string" || path.length > 1024 || !/\.(niral|nrs)$/.test(path)))) throw new Error("Check up to eight Niral or NiralScript files at a time.");
      if (input.action === "sync") {
        if (typeof input.path !== "string" || !/\.(niral|nrs)$/.test(input.path)) throw new Error("Choose a Niral or NiralScript document.");
        projects.files.read(projectId, input.path);
        if (typeof input.content !== "string" || Buffer.byteLength(input.content) > 1048576 || input.content.includes("\0") || !Number.isSafeInteger(input.version) || input.version < 1) throw new Error("Invalid language-server document.");
      }
      state ??= start(project, owner, key);
      state.lastUsed = Date.now();
      const work = state.queue.then(async () => {
        if (state.error || state.stopping) throw new Error(state.error || "Language-server session is closed.");
        await state.ready;
        if (input.action === "workspace-diagnostics") {
          const temporary = [];
          const files = [];
          const skipped = [];
          try {
            for (const path of new Set(input.paths)) {
              let file;
              try { file = projects.files.read(projectId, path); }
              catch (failure) { skipped.push({ path, message: failure.message }); continue; }
              const uri = pathToFileURL(join(project.path, path)).href;
              const opened = state.documents.get(uri);
              if (opened) { files.push({ path, uri, version: opened.version }); continue; }
              state.documents.set(uri, { path, version: 1, content: file.content, size: Buffer.byteLength(file.content) });
              temporary.push(uri);
              files.push({ path, uri, revision: file.revision });
              await state.connection.sendNotification("textDocument/didOpen", { textDocument: { uri, version: 1, languageId: path.endsWith(".nrs") ? "niralscript" : "niral", text: file.content } });
            }
            if (files.length) {
              await call(state, "textDocument/hover", { textDocument: { uri: files[0].uri }, position: { line: 0, character: 0 } });
              await new Promise(resolve => setTimeout(resolve, 200));
              await call(state, "textDocument/hover", { textDocument: { uri: files[0].uri }, position: { line: 0, character: 0 } });
            }
            return { session: state.session, files: files.map(({ uri, ...file }) => ({ ...file, diagnostics: state.diagnostics.get(uri) || [] })), skipped };
          } finally {
            for (const uri of temporary) {
              state.documents.delete(uri); state.diagnostics.delete(uri);
            }
            try {
              for (const uri of temporary) if (!state.stopping) await state.connection.sendNotification("textDocument/didClose", { textDocument: { uri } });
            } catch (failure) { await stop(state); throw failure; }
          }
        }
        if (input.action === "diagnostics") return { session: state.session, documents: [...state.documents].map(([uri, document]) => ({ path: document.path, version: document.version, diagnostics: state.diagnostics.get(uri) || [] })) };
        const document = [...state.documents].find(([, value]) => value.path === input.path);
        if (input.action === "close") {
          if (document) {
            state.documents.delete(document[0]); state.diagnostics.delete(document[0]);
            await state.connection.sendNotification("textDocument/didClose", { textDocument: { uri: document[0] } });
          }
          return { ok: true };
        }
        if (input.action === "sync") {
          projects.files.read(projectId, input.path);
          const uri = pathToFileURL(join(project.path, input.path)).href;
          const previous = state.documents.get(uri);
          if (previous && input.version < previous.version) return { session: state.session, version: previous.version };
          if (previous && input.version === previous.version) {
            if (previous.content !== input.content) throw new Error("Document version does not match its content.");
            return { session: state.session, version: previous.version };
          }
          const size = Buffer.byteLength(input.content);
          const total = [...state.documents.values()].reduce((sum, value) => sum + value.size, 0) - (previous?.size || 0) + size;
          if ((!previous && state.documents.size >= 64) || total > 8 * 1048576) throw new Error("Language-server workspace exceeds 64 documents or 8 MiB.");
          state.documents.set(uri, { path: input.path, content: input.content, version: input.version, size });
          await state.connection.sendNotification(previous ? "textDocument/didChange" : "textDocument/didOpen", previous
            ? { textDocument: { uri, version: input.version }, contentChanges: [{ text: input.content }] }
            : { textDocument: { uri, version: input.version, languageId: input.path.endsWith(".nrs") ? "niralscript" : "niral", text: input.content } });
          await call(state, "textDocument/hover", { textDocument: { uri }, position: { line: 0, character: 0 } });
          return { session: state.session, version: input.version };
        }
        if (!document || input.version !== document[1].version) throw Object.assign(new Error("Document changed. Request language information again."), { status: 409 });
        const position = input.position;
        if (!position || ![position.line, position.character].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 1048576)) throw new Error("Invalid document position.");
        const result = await call(state, `textDocument/${input.action}`, { textDocument: { uri: document[0] }, position });
        if (input.action !== "definition") return { result };
        const locations = [];
        for (const location of (Array.isArray(result) ? result : result ? [result] : [])) {
          try {
            const path = relative(project.path, fileURLToPath(location.uri)).split("\\").join("/");
            if (isAbsolute(path) || path === ".." || path.startsWith("../")) continue;
            projects.files.read(projectId, path);
            locations.push({ path, range: location.range });
          } catch {}
        }
        return { result: locations };
      });
      state.queue = work.catch(() => {});
      return work;
    },
    async closeOwner(owner) { await Promise.all([...sessions.values()].filter(state => state.owner === owner).map(stop)); },
    async closeProject(projectId) { await Promise.all([...sessions.values()].filter(state => state.projectId === projectId).map(stop)); },
    async close() { closed = true; clearInterval(sweep); await Promise.all([...sessions.values()].map(stop)); },
  };
}
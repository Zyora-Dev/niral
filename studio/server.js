import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { createAuth } from "./auth.js";
import { createProjects, browseDirectories, languages, serverLanguages } from "./projects.js";
import { launch, defaultDataDir } from "./platform.js";
import { createTerminals } from "./terminals.js";
import { createProjectGit } from "./git.js";
import { createLanguageServers } from "./lsp.js";
import { createTestService } from "./test-service.js";
import { createDI } from "./di.js";

async function inspectProject(projects, id, options) {
  const project = projects.get(id);
  if (project.status !== "running" || !Number.isInteger(project.port) || project.port < 1 || project.port > 65535) throw new Error("Start the project to inspect its server.");
  const response = await fetch(`http://127.0.0.1:${project.port}/@niral/devtools`, {
    method: options ? "POST" : "GET", headers: { "x-niral-devtools": "1", "content-type": "application/json" },
    body: options ? JSON.stringify({ capture: options.capture, inspect: options.inspect, clear: options.clear }) : undefined,
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error("The project's Niral devtools endpoint is unavailable. Restart it with the current framework."); }
  let length = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 4 * 1024 * 1024) throw new Error("Inspector response exceeds 4 MiB.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function acquireLock(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, "studio.lock");
  const value = JSON.stringify({ pid: process.pid });
  try { writeFileSync(file, value, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    let active = true;
    try {
      const lock = JSON.parse(readFileSync(file, "utf8"));
      if (!Number.isInteger(lock.pid) || lock.pid <= 0) throw new Error("Invalid Studio lock; inspect the data directory.");
      try { process.kill(lock.pid, 0); }
      catch (failure) { if (failure.code === "ESRCH") active = false; else throw failure; }
    } catch (failure) { throw new Error(`Cannot verify Studio lock: ${failure.message}`); }
    if (active) throw new Error("Studio is already running for this data directory.");
    unlinkSync(file);
    writeFileSync(file, value, { flag: "wx", mode: 0o600 });
  }
  return {
    setUrl(url) { writeFileSync(file, JSON.stringify({ pid: process.pid, url }), { mode: 0o600 }); },
    release() { try { unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; } },
  };
}

function cookie(value, clear = false) {
  return `niral_studio=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${clear ? 0 : 7 * 86400}`;
}

async function body(request, limit = 16384) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") throw new Error("JSON request required.");
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new Error("Request is too large.");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("Expected a JSON object.");
  return value;
}

export async function startStudio({ dataDir = defaultDataDir(), port = 5188, launchProject = launch, diEnv = process.env, diFetch } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid Studio port.");
  const lock = acquireLock(dataDir);
  let auth;
  let projects;
  try { auth = createAuth(dataDir); projects = createProjects(dataDir); }
  catch (error) { lock.release(); throw error; }
  const terminals = createTerminals({ getProject: id => projects.get(id), isSessionValid: session => !!auth.user(session) });
  const git = createProjectGit(id => projects.get(id));
  const languageServers = createLanguageServers({ projects, isSessionValid: session => !!auth.user(session) });
  const tests = createTestService({ projects, isSessionValid: session => !!auth.user(session) });
  const di = createDI({ projects, dataDir, getOwner: session => auth.user(session)?.username, isSessionValid: session => !!auth.user(session), env: diEnv, languageServers, tests, git, inspect: id => inspectProject(projects, id), ...(diFetch ? { fetchImpl: diFetch } : {}) });
  let origin;
  let shuttingDown = false;
  const requests = new Set();
  const streams = new Set();
  const staticFiles = {
    "/": ["text/html; charset=utf-8", new URL("public/index.html", import.meta.url)],
    "/app.js": ["text/javascript; charset=utf-8", new URL("public/app.js", import.meta.url)],
    "/style.css": ["text/css; charset=utf-8", new URL("public/style.css", import.meta.url)],
    "/new-project.js": ["text/javascript; charset=utf-8", new URL("public/new-project.js", import.meta.url)],
    "/ide.js": ["text/javascript; charset=utf-8", new URL("public/ide.js", import.meta.url)],
    "/ide.css": ["text/css; charset=utf-8", new URL("public/ide.css", import.meta.url)],
    "/monaco/codicon.ttf": ["font/ttf", new URL("public/monaco/codicon.ttf", import.meta.url)],
    "/new-project.css": ["text/css; charset=utf-8", new URL("public/new-project.css", import.meta.url)],
    "/logo.png": ["image/png", new URL("public/logo.png", import.meta.url)],
    "/favicon.png": ["image/png", new URL("public/favicon.png", import.meta.url)],
  };
  for (const name of ["editor", "typescript", "html", "css", "json"]) {
    staticFiles[`/monaco/${name}.worker.js`] = ["text/javascript; charset=utf-8", new URL(`public/monaco/${name}.worker.js`, import.meta.url)];
  }
  for (const path of ["/dashboard", "/settings", "/projects/new", "/login", "/setup"]) staticFiles[path] = staticFiles["/"];
  const iconRoot = join(dirname(createRequire(import.meta.url).resolve("lucide-static/package.json")), "icons");
  for (const name of ["plus", "folder-open", "folder", "play", "square", "rotate-cw", "code-xml", "terminal", "external-link", "trash-2", "x", "arrow-up", "arrow-right", "log-out", "layout-grid", "search", "eye", "eye-off", "chevron-right", "scroll-text", "refresh-cw", "monitor", "check", "settings"]) {
    staticFiles[`/icons/${name}.svg`] = ["image/svg+xml", join(iconRoot, `${name}.svg`)];
  }
  const handle = async (request, response) => {
    const send = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (shuttingDown) return send(503, { error: "Studio is shutting down." });
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    const url = new URL(request.url, origin);
    const idePage = /^\/projects\/[0-9a-f-]{36}\/ide$/.test(url.pathname);
    const styleNonce = randomBytes(18).toString("base64");
    response.setHeader("Content-Security-Policy", `default-src 'self'; script-src 'self'; worker-src 'self'; font-src 'self'; style-src 'self' 'nonce-${styleNonce}'; style-src-attr ${idePage ? "'unsafe-inline'" : "'none'"}; img-src 'self'; connect-src 'self'; frame-src ${idePage ? "http://localhost:*" : "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    response.setHeader("X-Frame-Options", "DENY");
    if (request.headers.host !== new URL(origin).host || (request.headers.origin && request.headers.origin !== origin)
      || request.headers["sec-fetch-site"] === "cross-site") return send(403, { error: "Local same-origin access required." });
    const session = request.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith("niral_studio="))?.slice(13);
    const user = auth.user(session);
    try {
      const asset = staticFiles[url.pathname] || (/^\/projects\/[0-9a-f-]{36}(?:\/ide)?$/.test(url.pathname) ? staticFiles["/"] : null);
      if (request.method === "GET" && asset) {
        const [type, path] = asset;
        const content = readFileSync(path);
        response.writeHead(200, { "content-type": type });
        response.end(type.startsWith("text/html") ? content.toString("utf8").replace("__STUDIO_STYLE_NONCE__", styleNonce) : content);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/status") return send(200, { needsSetup: auth.needsSetup, user, home: user ? homedir() : null, platform: process.platform, languages, serverLanguages });
      if (request.method === "POST") {
        if (request.headers.origin !== origin) return send(403, { error: "Origin required." });
        if (!["/api/setup", "/api/login"].includes(url.pathname) && !user) return send(401, { error: "Please log in." });
        const input = await body(request, url.pathname === "/api/attachments/pdf" ? 29 * 1024 * 1024 : /^\/api\/projects\/[^/]+\/(?:file\/save|lsp)$/.test(url.pathname) ? 8 * 1024 * 1024 : /^\/api\/projects\/[^/]+\/di$/.test(url.pathname) ? 384 * 1024 : 16384);
        if (["/api/setup", "/api/login"].includes(url.pathname)) {
          try {
            const value = url.pathname === "/api/setup" ? auth.setup(input.token, input.username, input.password) : auth.login(input.username, input.password);
            response.setHeader("Set-Cookie", cookie(value));
            return send(200, { ok: true });
          } catch (error) { return send(403, { error: error.message }); }
        }
        if (url.pathname === "/api/logout") {
          auth.logout(session);
          await terminals.closeOwner(session);
          await languageServers.closeOwner(session);
          await tests.closeOwner(session);
          await di.closeOwner(session);
          response.setHeader("Set-Cookie", cookie("", true));
          return send(200, { ok: true });
        }
        if (url.pathname === "/api/attachments/pdf") {
          // The browser cannot parse PDFs, so it posts the bytes and gets text.
          if (typeof input.data !== "string" || input.data.length > 28 * 1024 * 1024) throw new Error("Attach a PDF of 20 MB or less.");
          let buffer;
          try { buffer = Buffer.from(input.data, "base64"); } catch { throw new Error("The attachment could not be read."); }
          const { extractPdfText } = await import("./di-pdf.js");
          return send(200, extractPdfText(buffer));
        }
        if (url.pathname === "/api/projects/create") return send(201, await projects.create(input));
        if (url.pathname === "/api/projects/open") return send(201, projects.open(input.path));
        if (url.pathname === "/api/projects/clone") {
          const path = await git.clone(input);
          try { return send(201, projects.open(path)); }
          catch { throw new Error(`Repository cloned to ${path}, but it could not be opened as a Niral project. A routes folder is required. The cloned files were kept.`); }
        }
        const languageAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/lsp$/);
        if (languageAction) return send(200, await languageServers.handle(languageAction[1], session, input));
        const diAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/di(\/settings)?$/);
        if (diAction) return send(200, diAction[2] ? await di.settings(diAction[1], session, input) : await di.action(diAction[1], session, input));
        const workbenchAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/(tests|inspector)$/);
        if (workbenchAction) return send(200, workbenchAction[2] === "tests"
          ? await tests.action(workbenchAction[1], session, input)
          : await inspectProject(projects, workbenchAction[1], input));
        const gitAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/git\/(init|branch|remote|fetch|pull|push|stage|unstage|discard|commit|switch)$/);
        if (gitAction) return send(200, await git.action(gitAction[1], gitAction[2], input));
        const terminalAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/terminals\/(?:([^/]+)\/)?(create|write|resize|rename|close)$/);
        if (terminalAction) {
          const [, projectId, terminalId, action] = terminalAction;
          if (action === "create" && !terminalId) return send(201, terminals.create(projectId, session, input));
          if (action === "write") terminals.write(projectId, session, terminalId, input.data);
          else if (action === "resize") terminals.resize(projectId, session, terminalId, input.cols, input.rows);
          else if (action === "rename") return send(200, terminals.rename(projectId, session, terminalId, input.name));
          else if (action === "close") await terminals.remove(projectId, session, terminalId);
          else throw new Error("Invalid terminal action.");
          return send(200, { ok: true });
        }
        const fileAction = url.pathname.match(/^\/api\/projects\/([^/]+)\/(file\/save|files\/(?:create|move|delete|changes))$/);
        if (fileAction) {
          const action = { "file/save": "save", "files/create": "create", "files/move": "move", "files/delete": "remove", "files/changes": "changes" }[fileAction[2]];
          return send(action === "create" ? 201 : 200, projects.files[action](fileAction[1], input));
        }
        const match = url.pathname.match(/^\/api\/projects\/([^/]+)\/(auto-start|start|stop|restart|remove|delete|vscode|terminal)$/);
        if (match) {
          const [, id, action] = match;
          const project = projects.get(id);
          if (["remove", "delete"].includes(action)) { await tests.closeProject(id); await di.closeProject(id); }
          if (action === "auto-start") return send(200, projects.setAutoStart(id, input.enabled));
          if (action === "start") return send(200, await projects.start(id, input.port ?? project.requestedPort));
          if (action === "restart") { await projects.stop(id); return send(200, await projects.start(id, input.port ?? project.requestedPort)); }
          if (action === "stop") await projects.stop(id);
          if (action === "remove") await projects.remove(id);
          if (action === "delete") await projects.deleteFromDisk(id, input.confirmation, input.path);
          if (["remove", "delete"].includes(action)) { await terminals.closeProject(id); await languageServers.closeProject(id); }
          if (["vscode", "terminal"].includes(action)) await launchProject(action, project.path);
          return send(200, { ok: true });
        }
      }
      if (!user) return send(401, { error: "Please log in." });
      if (request.method === "GET" && url.pathname === "/api/projects") return send(200, projects.list());
      const diEvents = url.pathname.match(/^\/api\/projects\/([^/]+)\/di\/events$/);
      if (request.method === "GET" && diEvents) {
        // Live DI run events. The client still loads a snapshot separately and
        // falls back to polling if this stream is unavailable.
        const unsubscribe = di.subscribe(diEvents[1], session, event => {
          if (response.destroyed) return;
          if (response.writableLength > 1048576) { response.destroy(); return; }
          response.write(`data: ${JSON.stringify(event)}\n\n`);
        });
        response.writeHead(200, { "content-type": "text/event-stream", Connection: "keep-alive", "X-Accel-Buffering": "no" });
        response.write(": open\n\n");
        streams.add(response);
        const timer = setInterval(() => {
          if (!auth.user(session)) { response.end(); return; }
          response.write(": heartbeat\n\n");
        }, 15000);
        response.on("close", () => { clearInterval(timer); unsubscribe(); streams.delete(response); });
        return;
      }
      const diRead = url.pathname.match(/^\/api\/projects\/([^/]+)\/di(\/settings)?$/);
      if (request.method === "GET" && diRead) return send(200, diRead[2] ? await di.settings(diRead[1], session) : di.get(diRead[1], session));
      const workbenchRead = url.pathname.match(/^\/api\/projects\/([^/]+)\/(history|tests|inspector)$/);
      if (request.method === "GET" && workbenchRead) {
        const [, id, action] = workbenchRead;
        projects.get(id);
        if (action === "tests") return send(200, tests.get(id, session));
        if (action === "inspector") return send(200, await inspectProject(projects, id));
        return send(200, url.searchParams.has("snapshot") ? projects.history.get(id, url.searchParams.get("snapshot")) : projects.history.list(id, url.searchParams.get("path")));
      }
      const gitRead = url.pathname.match(/^\/api\/projects\/([^/]+)\/git(?:\/(diff))?$/);
      if (request.method === "GET" && gitRead) return send(200, gitRead[2]
        ? await git.diff(gitRead[1], url.searchParams.get("path"), url.searchParams.get("staged") === "true")
        : await git.status(gitRead[1]));
      const terminalRead = url.pathname.match(/^\/api\/projects\/([^/]+)\/terminals(?:\/([^/]+)\/events)?$/);
      if (request.method === "GET" && terminalRead) {
        const [, projectId, terminalId] = terminalRead;
        if (!terminalId) return send(200, terminals.list(projectId, session));
        const unsubscribe = terminals.subscribe(projectId, session, terminalId, event => {
          if (!response.headersSent) response.writeHead(200, { "content-type": "text/event-stream", Connection: "keep-alive", "X-Accel-Buffering": "no" });
          if (response.destroyed) return;
          if (response.writableLength > 1048576) { response.destroy(); return; }
          response.write(`data: ${JSON.stringify(event)}\n\n`);
          if (event.type === "closed") response.end();
        });
        streams.add(response);
        const timer = setInterval(() => {
          if (!auth.user(session)) { response.end(); return; }
          response.write(": heartbeat\n\n");
        }, 15000);
        response.on("close", () => { clearInterval(timer); unsubscribe(); streams.delete(response); });
        return;
      }
      const inspection = url.pathname.match(/^\/api\/projects\/([^/]+)\/files\/inspect$/);
      if (request.method === "GET" && inspection) return send(200, projects.files.inspect(inspection[1], url.searchParams.get("path")));
      const search = url.pathname.match(/^\/api\/projects\/([^/]+)\/search$/);
      if (request.method === "GET" && search) return send(200, projects.files.search(search[1], {
        query: url.searchParams.get("query"), matchCase: url.searchParams.get("matchCase") === "true",
        wholeWord: url.searchParams.get("wholeWord") === "true", pathFilter: url.searchParams.get("pathFilter") || "",
      }));
      const fileRead = url.pathname.match(/^\/api\/projects\/([^/]+)\/(files|file|file-index)$/);
      if (request.method === "GET" && fileRead?.[2] === "file-index") return send(200, projects.files.index(fileRead[1]));
      if (request.method === "GET" && fileRead) return send(200,
        fileRead[2] === "files" ? projects.files.list(fileRead[1], url.searchParams.get("path") || "") : projects.files.read(fileRead[1], url.searchParams.get("path")));
      if (request.method === "GET" && url.pathname === "/api/directories") return send(200, browseDirectories(url.searchParams.get("path") || homedir()));
      if (request.method === "GET" && url.pathname === "/api/events") {
        response.writeHead(200, { "content-type": "text/event-stream", "Connection": "keep-alive" });
        streams.add(response);
        const update = () => {
          if (!auth.user(session)) { response.end(); return; }
          response.write(`data: ${JSON.stringify(projects.list())}\n\n`);
        };
        update();
        const timer = setInterval(update, 1500);
        response.on("close", () => { clearInterval(timer); streams.delete(response); });
        return;
      }
      send(404, { error: "Not found." });
    } catch (error) { if (!response.headersSent) send(error.status === 409 ? 409 : 400, { error: error.message }); else response.end(); }
  };
  const server = createServer((request, response) => {
    const work = handle(request, response);
    requests.add(work);
    work.catch(() => response.destroy()).finally(() => requests.delete(work));
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    }).catch(async error => {
      if (error.code !== "EADDRINUSE" || port === 0) throw error;
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    });
  } catch (error) { await terminals.close(); await languageServers.close(); await tests.close(); await di.close(); lock.release(); throw error; }
  origin = `http://127.0.0.1:${server.address().port}`;
  const url = auth.needsSetup ? `${origin}/#setup=${auth.setupToken}` : origin;
  lock.setUrl(url);
  const ready = projects.resume();
  let closing;
  return {
    origin, url, projects, ready,
    close() {
      closing ??= (async () => {
        shuttingDown = true;
        for (const response of streams) response.end();
        await Promise.allSettled([...requests]);
        await terminals.close();
        await languageServers.close();
        await tests.close();
        await di.close();
        await projects.close();
        await ready;
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        lock.release();
      })();
      return closing;
    },
  };
}
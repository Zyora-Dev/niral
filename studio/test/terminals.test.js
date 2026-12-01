import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTerminals } from "../terminals.js";
import { startStudio } from "../server.js";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { nonceStyles } from "../build-ui.js";

test("terminal shells are independent, scoped, resizable and cleaned up", { timeout: 15000, skip: process.platform === "win32" }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-terminal-")));
  const terminals = createTerminals({
    getProject(id) { if (id !== "project") throw new Error("Unknown project"); return { path: root }; },
    isSessionValid: owner => ["owner", "other"].includes(owner), shell: "/bin/sh",
  });
  const waitFor = (id, pattern) => new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => { unsubscribe(); reject(new Error(`Missing terminal output: ${pattern}`)); }, 5000);
    const unsubscribe = terminals.subscribe("project", "owner", id, event => {
      output += event.data || "";
      if (pattern.test(output)) { clearTimeout(timer); queueMicrotask(() => { unsubscribe(); resolve(output); }); }
    });
  });
  try {
    assert.throws(() => terminals.create("project", "invalid"), /unavailable/);
    const first = terminals.create("project", "owner");
    const second = terminals.create("project", "owner");
    assert.notEqual(first.id, second.id);
    assert.equal(terminals.list("project", "owner").length, 2);
    assert.deepEqual(terminals.list("project", "other"), []);
    assert.throws(() => terminals.write("project", "other", first.id, "exit\r"), /not found/);
    assert.throws(() => terminals.resize("project", "owner", first.id, 0, 24), /dimensions/);
    assert.throws(() => terminals.write("project", "owner", first.id, "x".repeat(8193)), /8192/);
    assert.throws(() => terminals.rename("project", "owner", first.id, "bad\nname"), /printable/);
    assert.equal(terminals.rename("project", "owner", first.id, "Tests").name, "Tests");
    terminals.resize("project", "owner", first.id, 100, 30);
    const dimensions = waitFor(first.id, /30 100/);
    terminals.write("project", "owner", first.id, "stty size\r");
    await dimensions;
    const directory = waitFor(first.id, new RegExp(root));
    terminals.write("project", "owner", first.id, "pwd\r");
    await directory;
    terminals.write("project", "owner", first.id, "STUDIO_TEST_VALUE=first\r");
    const independent = waitFor(second.id, /\r\nindependent\r\n/);
    terminals.write("project", "owner", second.id, "printf '%s\\n' \"${STUDIO_TEST_VALUE:-independent}\"\r");
    await independent;
    await terminals.remove("project", "owner", first.id);
    assert.equal(terminals.list("project", "owner").length, 1);
    const alive = waitFor(second.id, /\r\nstill-alive\r\n/);
    terminals.write("project", "owner", second.id, "printf '%s\\n' still-alive\r");
    await alive;
    const trapped = waitFor(second.id, /\r\ntrap-ready\r\n/);
    terminals.write("project", "owner", second.id, "trap '' HUP; printf '%s\\n' trap-ready\r");
    await trapped;
    for (let index = 0; index < 7; index++) terminals.create("project", "owner");
    assert.throws(() => terminals.create("project", "owner"), /limit reached/);
    await terminals.closeProject("project");
    assert.deepEqual(terminals.list("project", "owner"), []);
  } finally { await terminals.close(); rmSync(root, { recursive: true, force: true }); }
});

test("terminal panel creates, switches, renames and closes tabs with nonce-styled xterm", { timeout: 15000 }, async () => {
  const bundled = await build({
    stdin: { contents: 'export { TerminalPanel } from "./terminal-panel"; export { createElement } from "react"; export { createRoot } from "react-dom/client";', resolveDir: new URL("../client/", import.meta.url).pathname, loader: "js" },
    bundle: true, format: "iife", globalName: "terminalTest", write: false,
    loader: { ".css": "empty" }, plugins: [nonceStyles],
    tsconfig: new URL("../jsconfig.json", import.meta.url).pathname,
  });
  const dom = new JSDOM('<meta name="style-nonce" content="terminal-test-nonce"><div id="root"></div>', { runScripts: "outside-only", pretendToBeVisual: true, url: "http://127.0.0.1:5188" });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  dom.window.ResizeObserver = class { observe() {} disconnect() {} };
  dom.window.HTMLCanvasElement.prototype.getContext = () => ({ measureText: () => ({ width: 8, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 3 }) });
  const sessions = [];
  const connections = new Set();
  const calls = [];
  let serial = 0;
  dom.window.EventSource = class {
    constructor(url) {
      this.id = url.split("/").at(-2);
      connections.add(this);
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "snapshot", ...sessions.find(session => session.id === this.id), data: "ready\r\n" }) }));
    }
    close() { connections.delete(this); }
  };
  const request = async (path, value) => {
    calls.push({ path, value });
    if (value === undefined) return sessions.map(session => ({ ...session }));
    if (path.endsWith("/create")) {
      const session = { id: `session-${++serial}`, name: "sh", status: "running", exitCode: null };
      sessions.push(session);
      return { ...session };
    }
    const id = path.split("/").at(-2);
    if (path.endsWith("/close")) sessions.splice(sessions.findIndex(session => session.id === id), 1);
    if (path.endsWith("/rename")) {
      const session = sessions.find(session => session.id === id);
      session.name = value.name;
      return { ...session };
    }
    return { ok: true };
  };
  const until = async predicate => {
    const deadline = Date.now() + 2500;
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail("Terminal UI did not reach the expected state.");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  let root;
  try {
    dom.window.eval(bundled.outputFiles[0].text);
    const { TerminalPanel, createRoot, createElement } = dom.window.terminalTest;
    root = createRoot(dom.window.document.getElementById("root"));
    let visible = true;
    let view = "terminal";
    const render = () => root.render(createElement(TerminalPanel, {
      project: { id: "project", name: "Project", logs: "Server output" }, request, visible, view, createSignal: 0,
      problems: createElement("p", null, "Example diagnostic"), problemCount: 1,
      onView(next) { view = next; render(); }, onClose() { visible = false; render(); }, onMaximize() {},
    }));
    const button = label => dom.window.document.querySelector(`button[aria-label="${label}"]`);
    render();
    await until(() => dom.window.document.getElementById("terminal-tab-session-1"));
    await until(() => connections.size === 1);
    const shadow = dom.window.document.querySelector(".ide-terminal-host").shadowRoot;
    assert.ok(shadow.querySelector(".xterm-helper-textarea"));
    assert.equal(shadow.querySelectorAll("style").length, 3);
    for (const style of shadow.querySelectorAll("style")) assert.equal(style.nonce, "terminal-test-nonce");
    button("New terminal").click();
    await until(() => dom.window.document.getElementById("terminal-tab-session-2"));
    await until(() => [...connections][0]?.id === "session-2");
    assert.equal(connections.size, 1);
    dom.window.document.getElementById("terminal-tab-session-1").click();
    await until(() => [...connections][0]?.id === "session-1");
    const paste = new dom.window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "echo test\n" } });
    shadow.querySelector("textarea").dispatchEvent(paste);
    await until(() => calls.some(call => call.path.endsWith("/session-1/write") && call.value.data.includes("echo test")));
    button("Rename terminal").click();
    await until(() => dom.window.document.querySelector('input[aria-label="Terminal name"]'));
    const input = dom.window.document.querySelector('input[aria-label="Terminal name"]');
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(input, "Tests");
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    button("Save terminal name").click();
    await until(() => dom.window.document.getElementById("terminal-tab-session-1")?.textContent.includes("Tests"));
    dom.window.document.getElementById("ide-problems-tab").click();
    await until(() => connections.size === 0 && !dom.window.document.getElementById("ide-problems").hidden);
    assert.equal(dom.window.document.getElementById("ide-problems").textContent, "Example diagnostic");
    assert.equal(dom.window.document.querySelector(".ide-terminal-host").shadowRoot, shadow);
    assert.equal(sessions.length, 2);
    assert.equal(serial, 2);
    dom.window.document.querySelector('[aria-controls="ide-terminals"]').click();
    await until(() => [...connections][0]?.id === "session-1");
    assert.equal(dom.window.document.getElementById("ide-problems").hidden, true);
    assert.equal(dom.window.document.querySelector(".ide-terminal-host").shadowRoot, shadow);
    button("Hide panel").click();
    await until(() => connections.size === 0);
    assert.equal(sessions.length, 2);
    visible = true;
    render();
    await until(() => connections.size === 1);
    button("Kill terminal").click();
    await until(() => !dom.window.document.getElementById("terminal-tab-session-1"));
    assert.equal(sessions.length, 1);
    await until(() => [...connections][0]?.id === "session-2");
    button("New terminal").click();
    const storageKey = "niral.ide.terminal.project";
    await until(() => JSON.parse(dom.window.localStorage.getItem(storageKey))?.active === "session-3");
    const remount = () => {
      root.unmount();
      root = createRoot(dom.window.document.getElementById("root"));
      render();
    };
    remount();
    await until(() => [...connections][0]?.id === "session-3");
    assert.equal(dom.window.document.getElementById("terminal-tab-session-3").getAttribute("aria-selected"), "true");
    assert.equal(serial, 3);
    assert.equal(connections.size, 1);
    for (const saved of [JSON.stringify({ version: 1, active: "closed-session" }), "invalid JSON"]) {
      dom.window.localStorage.setItem(storageKey, saved);
      remount();
      await until(() => [...connections][0]?.id === "session-2");
      assert.equal(dom.window.document.getElementById("terminal-tab-session-2").getAttribute("aria-selected"), "true");
      assert.equal(serial, 3);
    }
  } finally { root?.unmount(); dom.window.close(); }
});

test("terminal HTTP API authenticates, streams output and revokes sessions on logout", { timeout: 15000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-terminal-api-")));
  const studio = await startStudio({ dataDir: join(root, "state"), port: 0 });
  let cookie = "";
  const post = (path, value, origin = studio.origin) => fetch(studio.origin + path, {
    method: "POST", headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify(value),
  });
  let reader;
  try {
    assert.equal((await post("/api/projects/missing/terminals/create", {})).status, 401);
    assert.equal((await fetch(studio.origin + "/api/projects/missing/terminals/secret/events")).status, 401);
    const token = new URLSearchParams(new URL(studio.url).hash.slice(1)).get("setup");
    const setup = await post("/api/setup", { token, username: "admin", password: "terminal-test-password" });
    cookie = setup.headers.get("set-cookie").split(";")[0];
    const project = await studio.projects.create({ parent: root, name: "terminal-test" });
    const endpoint = `/api/projects/${project.id}/terminals`;
    assert.equal((await post(`${endpoint}/create`, {}, "https://evil.example")).status, 403);
    const response = await post(`${endpoint}/create`, {});
    assert.equal(response.status, 201);
    const terminal = await response.json();
    const stream = await fetch(studio.origin + `${endpoint}/${terminal.id}/events`, { headers: { cookie }, signal: AbortSignal.timeout(10000) });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("content-type"), /text\/event-stream/);
    reader = stream.body.getReader();
    const snapshot = new TextDecoder().decode((await reader.read()).value);
    assert.match(snapshot, /"type":"snapshot"/);
    assert.equal((await post(`${endpoint}/${terminal.id}/resize`, { cols: 120, rows: 30 })).status, 200);
    assert.equal((await post(`${endpoint}/${terminal.id}/rename`, { name: "Tests" })).status, 200);
    assert.equal((await post(`${endpoint}/${terminal.id}/write`, { data: "echo terminal-http-ready\r" })).status, 200);
    let output = "";
    while (!output.includes("terminal-http-ready")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      output += new TextDecoder().decode(chunk.value);
    }
    const login = await post("/api/login", { username: "admin", password: "terminal-test-password" });
    const otherCookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(studio.origin + `${endpoint}/${terminal.id}/events`, { headers: { cookie: otherCookie } })).status, 400);
    assert.equal((await post("/api/logout", {})).status, 200);
    assert.equal((await post(`${endpoint}/${terminal.id}/write`, { data: "echo forbidden\r" })).status, 401);
    await reader.cancel();
    reader = null;
    cookie = otherCookie;
    const replacement = await (await post(`${endpoint}/create`, {})).json();
    assert.equal((await post(`${endpoint}/${replacement.id}/close`, {})).status, 200);
    assert.deepEqual(await (await fetch(studio.origin + endpoint, { headers: { cookie } })).json(), []);
    await post(`${endpoint}/create`, {});
  } finally { await reader?.cancel(); await studio.close(); rmSync(root, { recursive: true, force: true }); }
});
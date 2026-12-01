import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProjectTests, testRunnerProtocol } from "../../src/test-runner.js";
import { createHistory } from "../history.js";
import { createProjectFiles } from "../files.js";
import { createTestService } from "../test-service.js";
import { startStudio } from "../server.js";
import { restoreHunks } from "../client/history-restore.js";
import { JSDOM } from "jsdom";
import { installStudioBridge } from "../../src/dev/studio-client.js";

test("preview bridge authenticates parent, origin and channel before intercepting clicks", () => {
  const dom = new JSDOM('<button id="target">Action</button>', { url: "http://localhost:59999/" });
  try {
    const messages = [];
    const parent = { postMessage: (data, origin) => messages.push({ data, origin }) };
    const view = { parent, document: dom.window.document, location: dom.window.location, addEventListener: dom.window.addEventListener.bind(dom.window) };
    installStudioBridge(view);
    const target = view.document.getElementById("target");
    const location = { path: "routes/index.niral", line: 3, column: 1 };
    view.__NIRAL_STUDIO__.mark(target, location);
    const channel = "abcdefgh-12345678";
    const message = (source, origin, data = {}) => dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source, origin, data: { type: "niral-studio", channel, inspect: true, ...data } }));
    message(parent, "https://evil.test");
    message({}, "http://127.0.0.1:5188");
    assert.equal(messages.length, 0);
    const click = () => { const event = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }); target.dispatchEvent(event); return event.defaultPrevented; };
    assert.equal(click(), false);
    message(parent, "http://127.0.0.1:5188");
    assert.equal(messages[0].data.ready, true);
    assert.equal(click(), true);
    assert.deepEqual(messages.at(-1).data.location, location);
    message(parent, "http://127.0.0.1:5189", { inspect: false });
    message(parent, "http://127.0.0.1:5188", { channel: "wrong-channel-1234", inspect: false });
    assert.equal(click(), true);
    message(parent, "http://127.0.0.1:5188", { inspect: false });
    assert.equal(click(), false);
  } finally { dom.window.close(); }
});

test("a clicked preview element carries its tag and source into the DI composer", () => {
  const dom = new JSDOM('<main><button id="target">Action</button></main>', { url: "http://localhost:59999/" });
  try {
    const messages = [];
    const parent = { postMessage: data => messages.push(data) };
    const view = { parent, document: dom.window.document, location: dom.window.location, addEventListener: dom.window.addEventListener.bind(dom.window) };
    installStudioBridge(view);
    const target = view.document.getElementById("target");
    const location = { path: "routes/index.niral", line: 45, column: 5 };
    view.__NIRAL_STUDIO__.mark(target, location);
    const channel = "abcdefgh-12345678";
    dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: parent, origin: "http://127.0.0.1:5188", data: { type: "niral-studio", channel, inspect: true } }));
    target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));

    // The bridge reports the element's own tag alongside its compiled location.
    const selection = messages.at(-1);
    assert.deepEqual(selection.location, location);
    assert.equal(selection.tag, "button");

    // That selection is what the DI composer turns into a prompt and attachment.
    const element = { ...selection.location, tag: selection.tag };
    const label = `${element.tag ? `the <${element.tag}> element` : "the element"} at ${element.path}:${element.line}:${element.column}`;
    assert.equal(`In ${label}, `, "In the <button> element at routes/index.niral:45:5, ");

    // An unmarked element yields nothing, so DI is never seeded with a guess.
    messages.length = 0;
    view.document.querySelector("main").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(messages.length, 0);
  } finally { dom.window.close(); }
});

test("selective history restoration preserves unselected edits and CRLF", () => {
  const change = { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 };
  assert.equal(restoreHunks("keep\r\nnew\r\n", "old\r\nrestored\r\n", [change]), "keep\r\nrestored\r\n");
  assert.equal(restoreHunks("a\nb", "a\nx\nb", [{ originalStartLineNumber: 1, originalEndLineNumber: 0, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 }]), "a\nx\nb");
  assert.equal(restoreHunks("a\nx\nb", "a\nb", [{ originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 1, modifiedEndLineNumber: 0 }]), "a\nb");
});

test("workbench APIs require authentication and expose guarded history, tests and managed traces", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-workbench-http-")));
  const app = await startStudio({ dataDir: join(root, "studio"), port: 0 });
  try {
    const projectRoot = join(root, "project");
    mkdirSync(join(projectRoot, "routes"), { recursive: true });
    writeFileSync(join(projectRoot, "routes", "index.niral"), "<h1>Hello</h1>");
    const project = app.projects.open(projectRoot);
    const base = `${app.origin}/api/projects/${project.id}`;
    for (const endpoint of ["history", "tests", "inspector"]) assert.equal((await fetch(`${base}/${endpoint}`)).status, 401);
    const setup = await fetch(`${app.origin}/api/setup`, { method: "POST", headers: { Origin: app.origin, "content-type": "application/json" }, body: JSON.stringify({ token: new URL(app.url).hash.slice(7), username: "tester", password: "temporary-test-password" }) });
    assert.equal(setup.status, 200);
    const headers = { cookie: setup.headers.get("set-cookie").split(";")[0], origin: app.origin, "content-type": "application/json" };
    const current = app.projects.files.read(project.id, "routes/index.niral");
    assert.equal((await fetch(`${base}/file/save`, { method: "POST", headers, body: JSON.stringify({ ...current, content: "<h1>Saved</h1>" }) })).status, 200);
    const history = await (await fetch(`${base}/history`, { headers })).json();
    assert.equal(history.length, 2);
    assert.equal((await (await fetch(`${base}/history?snapshot=${history[1].id}`, { headers })).json()).content, "<h1>Hello</h1>");
    assert.equal((await fetch(`${base}/inspector`, { headers })).status, 400);
    const running = await app.projects.start(project.id, 0);
    await fetch(`http://127.0.0.1:${running.port}/`);
    const traces = await (await fetch(`${base}/inspector`, { headers })).json();
    assert.equal(traces.traces[0].module, "routes/index.niral");
    assert.equal(traces.inspect, false);
    // Element marking is compiled in, so Studio must forward the flag to the dev
    // server and the module must only carry mark() calls while it is enabled.
    const compiled = async () => (await fetch(`http://127.0.0.1:${running.port}/routes/index.niral`, { headers: { host: `127.0.0.1:${running.port}` } })).text();
    assert.doesNotMatch(await compiled(), /__NIRAL_STUDIO__/);
    const enabled = await (await fetch(`${base}/inspector`, { method: "POST", headers, body: JSON.stringify({ inspect: true }) })).json();
    assert.equal(enabled.inspect, true);
    assert.match(await compiled(), /__NIRAL_STUDIO__\?\.mark\(/);
    const disabled = await (await fetch(`${base}/inspector`, { method: "POST", headers, body: JSON.stringify({ inspect: false }) })).json();
    assert.equal(disabled.inspect, false);
    assert.doesNotMatch(await compiled(), /__NIRAL_STUDIO__/);
    assert.equal((await fetch(`${base}/tests`, { method: "POST", headers, body: JSON.stringify({ action: "discover" }) })).status, 200);
    assert.equal((await fetch(`${base}/tests`, { method: "POST", headers: { ...headers, origin: "https://evil.test" }, body: JSON.stringify({ action: "run" }) })).status, 403);
    assert.match((await fetch(`${app.origin}/projects/${project.id}/ide`)).headers.get("content-security-policy"), /frame-src http:\/\/localhost:\*/);
  } finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
});

test("history captures before and after saves, persists, bounds retention and rejects stale writes", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-history-")));
  try {
    const history = createHistory(join(root, "data"), { perFile: 3 });
    const files = createProjectFiles(() => root, undefined, history);
    writeFileSync(join(root, "sample.txt"), "original");
    const original = files.read("project", "sample.txt");
    files.save("project", { ...original, content: "second" });
    assert.deepEqual(history.list("project").map(entry => history.get("project", entry.id).content), ["second", "original"]);
    assert.throws(() => files.save("project", { ...original, content: "stale" }), /changed on disk/);
    for (const content of ["third", "fourth"]) files.save("project", { ...files.read("project", "sample.txt"), content });
    assert.equal(createHistory(join(root, "data")).list("project").length, 3);
    assert.throws(() => files.save("project", { ...original, path: "../outside" }), /not available/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("isolated test service discovers, runs one test, watches edits and cancels", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-runner-")));
  const files = createProjectFiles(() => root);
  const service = createTestService({ projects: { get: () => ({ path: root }), files }, isSessionValid: owner => owner === "session" });
  const wait = async predicate => {
    const deadline = Date.now() + 7000;
    while (!predicate()) { if (Date.now() > deadline) throw new Error("Timed out"); await new Promise(resolve => setTimeout(resolve, 20)); }
  };
  try {
    mkdirSync(join(root, "tests"));
    const path = join(root, "tests", "sample.test.js");
    writeFileSync(path, 'test("passes", () => eq(1, 1)); test("fails", () => eq(1, 2));');
    await service.action("project", "session", { action: "discover" });
    await wait(() => service.get("project", "session").status !== "running");
    assert.equal(service.get("project", "session").tests.length, 2);
    await service.action("project", "session", { action: "run", file: "sample.test.js", testId: "sample.test.js:0" });
    await wait(() => service.get("project", "session").status !== "running");
    assert.equal(service.get("project", "session").status, "passed");
    assert.equal(service.get("project", "session").tests[1].status, "idle");
    await service.action("project", "session", { action: "watch", enabled: true });
    await wait(() => service.get("project", "session").status === "failed");
    writeFileSync(path, 'test("edited", () => eq(2, 2));');
    await wait(() => service.get("project", "session").tests[0]?.name === "edited" && service.get("project", "session").status === "passed");
    await service.action("project", "session", { action: "stop" });
    assert.equal(service.get("project", "session").watch, false);
    await assert.rejects(service.action("project", "invalid", { action: "run" }), /unavailable/);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project tests report individual results and select one test without replacing ambient globals", async () => {
  assert.equal(testRunnerProtocol, 1);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-tests-")));
  const previous = globalThis.test;
  try {
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests", "sample.test.js"), 'test("passes", () => eq(1, 1)); test("fails", () => eq(1, 2));');
    const events = [];
    const result = await runProjectTests({ projectDir: root, file: "sample.test.js", testId: "sample.test.js:1", onEvent: event => events.push(event) });
    assert.deepEqual(result, { pass: 0, fail: 1 });
    assert.equal(events[0].tests.length, 2);
    assert.equal(events.filter(event => event.type === "result").length, 1);
    assert.match(events.find(event => event.type === "result").error, /sample\.test\.js/);
    assert.equal(globalThis.test, previous);
    await assert.rejects(runProjectTests({ projectDir: root, file: "../escape.test.js" }), /Choose a test/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
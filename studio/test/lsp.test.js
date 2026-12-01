import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjects } from "../projects.js";
import { createLanguageServers } from "../lsp.js";
import { connectLanguageServer } from "../client/language-server.js";

test("Studio bridges the real Niral language server with isolated unsaved documents", { timeout: 20000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-lsp-")));
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "app/routes"), { recursive: true });
  writeFileSync(join(root, "app/main.nrs"), "state disk = 1;\ndisk = disk + 1;");
  const projects = createProjects(join(root, "state"));
  const project = projects.open(join(root, "app"));
  const server = createLanguageServers({ projects, isSessionValid: owner => owner === "owner" });
  const request = input => server.handle(project.id, "owner", { client: "first", ...input });
  try {
    await assert.rejects(server.handle(project.id, "stranger", { client: "first", action: "sync" }), /closed/);
    await assert.rejects(request({ action: "exit" }), /Invalid/);
    await assert.rejects(request({ action: "sync", path: "../outside.nrs", content: "", version: 1 }));
    symlinkSync(join(root, "app/main.nrs"), join(root, "app/link.nrs"));
    await assert.rejects(request({ action: "sync", path: "link.nrs", content: "", version: 1 }), /Symbolic/);
    const content = "state count = 1;\ncount = count + 1;";
    await request({ action: "sync", path: "main.nrs", content, version: 1 });
    const completion = await request({ action: "completion", path: "main.nrs", version: 1, position: { line: 1, character: 3 } });
    assert.ok((completion.result.items || completion.result).some(item => item.label === "count"), JSON.stringify({ completion, diagnostics: await request({ action: "diagnostics" }) }));
    const hover = await request({ action: "hover", path: "main.nrs", version: 1, position: { line: 1, character: 2 } });
    assert.match(hover.result.contents.value, /count/);
    const definition = await request({ action: "definition", path: "main.nrs", version: 1, position: { line: 1, character: 2 } });
    assert.equal(definition.result[0].path, "main.nrs");
    assert.equal(definition.result[0].range.start.line, 0);
    await request({ action: "sync", path: "main.nrs", content: "state count = ;", version: 2 });
    const diagnostics = await request({ action: "diagnostics" });
    assert.equal(diagnostics.documents[0].version, 2);
    assert.ok(diagnostics.documents[0].diagnostics.length);
    await assert.rejects(request({ action: "hover", path: "main.nrs", version: 1, position: { line: 0, character: 1 } }), /changed/);
    assert.equal((await request({ action: "sync", path: "main.nrs", content, version: 1 })).version, 2);
    writeFileSync(join(project.path, "helper.nrs"), "export const shared: number = 7;");
    await request({ action: "sync", path: "helper.nrs", content: "export const shared: string = 'updated';", version: 1 });
    await request({ action: "sync", path: "main.nrs", content: "import { shared } from './helper.nrs';\nconst copied = shared;", version: 3 });
    const imported = await request({ action: "definition", path: "main.nrs", version: 3, position: { line: 1, character: 17 } });
    assert.equal(imported.result[0].path, "helper.nrs");
    const importedHover = await request({ action: "hover", path: "main.nrs", version: 3, position: { line: 1, character: 17 } });
    assert.match(importedHover.result.contents.value, /string/);
    writeFileSync(join(project.path, "routes/page.niral"), "<p>Saved</p>");
    await request({ action: "sync", path: "routes/page.niral", content: "<script>\nlet count = $state(0);\n</script>\n<p>{count}</p>", version: 1 });
    const component = await request({ action: "completion", path: "routes/page.niral", version: 1, position: { line: 1, character: 13 } });
    assert.ok(component.result.some(item => item.label.includes("state")));
    assert.equal((await request({ action: "definition", path: "routes/page.niral", version: 1, position: { line: 1, character: 5 } })).result.length, 0);
    await server.handle(project.id, "owner", { client: "second", action: "sync", path: "main.nrs", content: "state separate = 1;\nseparate = 2;", version: 1 });
    assert.equal((await request({ action: "diagnostics" })).documents[0].version, 3);
    await request({ action: "close", path: "main.nrs" });
    await request({ action: "close", path: "helper.nrs" });
    await request({ action: "close", path: "routes/page.niral" });
    assert.deepEqual((await request({ action: "diagnostics" })).documents, []);
    await server.closeOwner("owner");
    assert.equal((await request({ action: "diagnostics" })).session, null);
    await request({ action: "sync", path: "main.nrs", content, version: 4 });
    const recovered = await request({ action: "diagnostics" });
    assert.notEqual(recovered.session, diagnostics.session);
    assert.equal(recovered.documents[0].version, 4);
    writeFileSync(join(project.path, "unopened.nrs"), "state invalid = ;");
    const workspace = await request({ action: "workspace-diagnostics", paths: ["unopened.nrs", "main.nrs", "link.nrs", "../outside.nrs"] });
    assert.ok(workspace.files.find(file => file.path === "unopened.nrs").diagnostics.length);
    assert.match(workspace.files.find(file => file.path === "unopened.nrs").revision, /^[a-f0-9]{64}$/);
    assert.equal(workspace.files.find(file => file.path === "main.nrs").version, 4);
    assert.deepEqual(workspace.skipped.map(file => file.path), ["link.nrs", "../outside.nrs"]);
    assert.deepEqual((await request({ action: "diagnostics" })).documents.map(file => file.path), ["main.nrs"]);
    writeFileSync(join(project.path, "unopened.nrs"), "state valid = 1;");
    assert.equal((await request({ action: "workspace-diagnostics", paths: ["unopened.nrs"] })).files[0].diagnostics.length, 0);
    await assert.rejects(request({ action: "workspace-diagnostics", paths: Array(9).fill("main.nrs") }), /eight/);
  } finally { await server.close(); await projects.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Monaco language adapter maps features, ignores stale results and disposes providers", { timeout: 12000 }, async () => {
  const providers = new Map();
  const registered = new Set();
  const calls = [];
  const states = [];
  const workspaceStates = [];
  let markers = [];
  let opener;
  let opened;
  let version = 1;
  let content = "state count = 1;";
  let destroyed = false;
  let releaseCompletion;
  let delayCompletion = false;
  let session = "initial";
  let lost = false;
  let failDiagnostics = false;
  let delayWorkspace = false;
  let releaseWorkspace;
  const changed = new Set();
  const closing = new Set();
  const subscribe = (listeners, callback) => { listeners.add(callback); return { dispose: () => listeners.delete(callback) }; };
  const model = {
    uri: { path: "/project/main.nrs", scheme: "file" },
    getLanguageId: () => "niralscript", getVersionId: () => version, getValue: () => content,
    isDisposed: () => destroyed, getWordUntilPosition: () => ({ startColumn: 1, endColumn: 4 }),
    onDidChangeContent: callback => subscribe(changed, callback), onWillDispose: callback => subscribe(closing, callback),
  };
  const register = (name, provider) => {
    providers.set(name, provider); registered.add(name);
    return { dispose: () => registered.delete(name) };
  };
  const monaco = {
    Uri: { from: value => value }, MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
    editor: { setModelMarkers: (_model, owner, values) => { assert.equal(owner, "niral-lsp"); markers = values; }, registerEditorOpener: value => { opener = value; return register("opener", value); } },
    languages: {
      CompletionItemKind: { Snippet: 27, Text: 18 }, CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
      registerCompletionItemProvider: (language, provider) => register(`${language}:completion`, provider),
      registerHoverProvider: (language, provider) => register(`${language}:hover`, provider),
      registerDefinitionProvider: (language, provider) => register(`${language}:definition`, provider),
    },
  };
  const location = { start: { line: 0, character: 2 }, end: { line: 0, character: 7 } };
  const completion = { result: { items: [{ label: "state", kind: 15, insertTextFormat: 2, textEdit: { range: location, newText: "state ${1:name} = 0;" } }] } };
  const request = async (_url, input) => {
    if (_url.endsWith("/file-index")) return { paths: ["main.nrs", "unopened.nrs", "ignored.txt"], truncated: false };
    calls.push(input);
    if (input.action === "workspace-diagnostics") {
      if (delayWorkspace) await new Promise(resolve => { releaseWorkspace = resolve; });
      return { session, files: [{ path: "main.nrs", version, diagnostics: [] }, { path: "unopened.nrs", revision: "disk-revision", diagnostics: [{ range: location, message: "Unopened warning", severity: 2 }] }], skipped: [] };
    }
    if (input.action === "diagnostics" && failDiagnostics) { failDiagnostics = false; throw new Error("Temporary connection failure"); }
    if (input.action === "sync") { lost = false; return { session, version: input.version }; }
    if (input.action === "diagnostics") return lost ? { session: null, documents: [] } : { session, documents: [{ path: "main.nrs", version: 1, diagnostics: [{ range: location, message: "Example warning", severity: 2, code: "TEST" }] }] };
    if (input.action === "completion") return delayCompletion ? new Promise(resolve => { releaseCompletion = () => resolve(completion); }) : completion;
    if (input.action === "hover") return { result: { contents: { kind: "markdown", value: "**state**" }, range: location } };
    if (input.action === "definition") return { result: [{ path: "helper.nrs", range: location }] };
    return { ok: true };
  };
  const until = async (predicate, timeout = 2000) => {
    const deadline = Date.now() + timeout;
    while (!predicate()) { if (Date.now() > deadline) assert.fail("Adapter did not reach expected state."); await new Promise(resolve => setTimeout(resolve, 5)); }
  };
  const client = connectLanguageServer(monaco, { projectId: "project", request, onStatus: state => states.push(state), onWorkspace: state => workspaceStates.push(state), openDocument: async (...args) => { opened = args; } });
  try {
    client.attach(model);
    await until(() => markers.length);
    assert.equal(markers[0].severity, 4);
    assert.equal(markers[0].startColumn, 3);
    await client.checkWorkspace();
    assert.equal(workspaceStates.at(-1).checking, false);
    assert.equal(workspaceStates.at(-1).checked, 2);
    assert.equal(workspaceStates.at(-1).files.length, 1);
    assert.equal(workspaceStates.at(-1).files[0].diagnostics[0].revision, "disk-revision");
    assert.equal(workspaceStates.at(-1).files[0].diagnostics[0].severity, 4);
    const position = { lineNumber: 1, column: 4 };
    const suggestions = await providers.get("niralscript:completion").provideCompletionItems(model, position, {}, {});
    assert.equal(suggestions.suggestions[0].insertTextRules, 4);
    assert.equal(suggestions.suggestions[0].range.endColumn, 8);
    const hover = await providers.get("niralscript:hover").provideHover(model, position, {});
    assert.equal(hover.contents[0].isTrusted, false);
    assert.equal(hover.contents[0].supportHtml, false);
    const definition = await providers.get("niralscript:definition").provideDefinition(model, position, {});
    assert.equal(definition[0].uri.path, "/project/helper.nrs");
    assert.equal(await opener.openCodeEditor(null, definition[0].uri, definition[0].range), true);
    assert.equal(opened[0], "helper.nrs");
    assert.equal(await opener.openCodeEditor(null, { scheme: "file", path: "/other/helper.nrs" }, location), false);
    delayCompletion = true;
    const pending = providers.get("niralscript:completion").provideCompletionItems(model, position, {}, {});
    await until(() => releaseCompletion);
    version = 2; content = "state latest = 2;";
    for (const listener of changed) listener();
    assert.deepEqual(markers, []);
    releaseCompletion();
    assert.deepEqual((await pending).suggestions, []);
    await until(() => calls.some(input => input.action === "sync" && input.version === 2));
    assert.deepEqual(markers, []);
    const beforeCancellation = calls.length;
    assert.equal(await providers.get("niralscript:hover").provideHover(model, position, { isCancellationRequested: true }), null);
    assert.equal(calls.length, beforeCancellation);
    const beforeReconnect = calls.filter(input => input.action === "sync").length;
    session = "restarted"; lost = true;
    await until(() => calls.filter(input => input.action === "sync").length > beforeReconnect);
    assert.equal(calls.filter(input => input.action === "sync").at(-1).content, content);
    assert.equal(calls.filter(input => input.action === "sync").at(-1).version, version);
    await until(() => states.at(-1).label === "Niral ready");
    failDiagnostics = true;
    await until(() => states.at(-1).detail === "Temporary connection failure");
    assert.equal(states.at(-1).label, "Niral reconnecting");
    version = 3; content = "state duringOutage = 3;";
    for (const listener of changed) listener();
    await until(() => states.at(-1).label === "Niral ready", 4000);
    assert.equal(calls.filter(input => input.action === "sync").at(-1).content, content);
    assert.equal(calls.filter(input => input.action === "sync").at(-1).version, version);
    for (const listener of closing) listener();
    destroyed = true;
    await until(() => calls.some(input => input.action === "close"));
    delayWorkspace = true;
    const pendingWorkspace = client.checkWorkspace();
    await until(() => releaseWorkspace);
    const reportsBeforeDispose = workspaceStates.length;
    client.dispose();
    releaseWorkspace();
    await pendingWorkspace;
    assert.equal(workspaceStates.length, reportsBeforeDispose);
    await until(() => calls.some(input => input.action === "dispose"));
    assert.equal(registered.size, 0);
    assert.equal(changed.size, 0);
    assert.ok(states.some(state => state.label === "Niral ready"));
  } finally { releaseCompletion?.(); releaseWorkspace?.(); client.dispose(); }
});

test("DI's diagnostics client reports real problems and passes clean files", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-lsp-di-")));
  try {
    const projectRoot = join(root, "project");
    mkdirSync(join(projectRoot, "routes"), { recursive: true });
    writeFileSync(join(projectRoot, "routes", "good.niral"), "<script>let a = $state(1)</script><h1>{a}</h1>");
    writeFileSync(join(projectRoot, "routes", "bad.niral"), "<div><h1>never closed</h1>");
    const projects = createProjects(join(root, "studio"));
    const project = projects.open(projectRoot);
    const servers = createLanguageServers({ projects, isSessionValid: () => true });
    try {
      // DI uses its own client id; omitting it was rejected before reaching the server.
      const result = await servers.handle(project.id, "owner", {
        action: "workspace-diagnostics", client: "di",
        paths: ["routes/good.niral", "routes/bad.niral"],
      });
      const byPath = Object.fromEntries(result.files.map(file => [file.path, file.diagnostics]));
      assert.equal(byPath["routes/good.niral"].length, 0, "a valid component reports nothing");
      assert.ok(byPath["routes/bad.niral"].length > 0, "an unclosed tag is reported");
      assert.match(byPath["routes/bad.niral"][0].message, /never closed/);
      assert.deepEqual(result.skipped, []);
      await assert.rejects(servers.handle(project.id, "owner", { action: "workspace-diagnostics", paths: ["routes/good.niral"] }), /Invalid language-server request/);
    } finally { await servers.close(); await projects.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

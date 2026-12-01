import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, realpathSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { get } from "node:http";
import { createContext, runInContext } from "node:vm";
import { MessageChannel, Worker as ThreadWorker } from "node:worker_threads";
import { startStudio } from "../server.js";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { defaultEditorSettings, normalizeEditorSettings, readEditorSettings } from "../client/editor-settings.js";
import { DI_PRESETS } from "../../src/di/cli.js";

test("Studio keeps dashboard, IDE and terminal surfaces dark with readable text", () => {
  const dom = new JSDOM(readFileSync(new URL("../public/index.html", import.meta.url), "utf8"), { url: "http://localhost/" });
  try {
    const { document } = dom.window;
    assert.equal(document.documentElement.classList.contains("dark"), true);
    assert.equal(document.querySelector('meta[name="color-scheme"]').content, "dark");
    for (const file of ["style.css", "new-project.css", "ide.css"]) {
      const style = document.createElement("style");
      style.textContent = readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8");
      document.head.append(style);
    }
    document.querySelector("#project-grid").innerHTML = '<article class="studio-project bg-background text-foreground"><header class="project-heading"><h2>Project</h2></header><footer class="project-controls bg-muted">Controls</footer></article>';
    document.querySelector("#ide-root").innerHTML = '<div class="niral-ide"><aside class="ide-explorer">Files</aside><div class="ide-editor-header">Tabs</div><aside class="di-panel"><article class="di-message" data-role="user">Message</article><div class="di-code-block">Code</div><form class="di-composer"><textarea>Prompt</textarea></form></aside><section class="ide-terminal-panel"><div class="ide-terminal-tabs">Terminal</div></section><div class="ide-tools">Tools</div><dialog class="di-settings">Settings</dialog></div>';
    const computed = selector => dom.window.getComputedStyle(document.querySelector(selector));
    const luminance = color => {
      const channels = color.match(/[\d.]+/g).slice(0, 3).map(value => {
        const channel = Number(value) / 255;
        return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
      });
      return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
    };
    for (const selector of ["html", ".sidebar", ".studio-project", ".project-controls", ".niral-ide", ".ide-explorer", ".ide-editor-header", ".di-panel", ".di-message", ".di-code-block", ".di-composer", ".ide-terminal-panel", ".ide-terminal-tabs", ".ide-tools", ".di-settings"]) {
      const style = computed(selector);
      assert.match(style.backgroundColor, /^rgb\(/, `${selector} must have an opaque surface`);
      const background = luminance(style.backgroundColor);
      assert.ok(background < .04, `${selector} must stay dark`);
      assert.ok((luminance(style.color) + .05) / (background + .05) >= 4.5, `${selector} must have readable text`);
    }
    assert.equal(computed("#new-project").backgroundColor, "rgb(242, 181, 68)");
    assert.equal(computed("#new-project").color, "rgb(16, 16, 16)");
    assert.equal(computed(".brand img").filter, "none");
  } finally {
    dom.window.close();
  }
});

test("Monaco models preserve content and undo while tokenizing Niral's embedded languages", { timeout: 15000 }, async () => {
  const bundled = await build({
    stdin: { contents: 'export * as monaco from "monaco-editor/editor"; export { createDocument, formatStyleBlocks, expandDocumentStyles, applyEditorSettings } from "./monaco-editor.js"; export { CSSWorker } from "monaco-editor/languages/features/css/cssWorker.js"; export { language } from "./monaco-language.js";', resolveDir: new URL("../client/", import.meta.url).pathname, loader: "js" },
    bundle: true, format: "iife", globalName: "editorTest", write: false,
    loader: { ".css": "empty", ".ttf": "empty" },
  });
  const dom = new JSDOM('<meta name="style-nonce" content="test-nonce">', { runScripts: "outside-only", pretendToBeVisual: true });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const workers = [];
  const workerPaths = [];
  let rejectWorkerFailure;
  const workerFailure = new Promise((resolve, reject) => { rejectWorkerFailure = reject; });
  dom.window.Worker = class {
    constructor(path) {
      assert.match(path, /^\/monaco\/[a-z]+\.worker\.js$/);
      workerPaths.push(path);
      this.listeners = new Map();
      this.thread = new ThreadWorker(`
        const { parentPort } = require('node:worker_threads');
        globalThis.self = globalThis;
        globalThis.postMessage = message => parentPort.postMessage(message);
        const listeners = new Map();
        globalThis.addEventListener = (type, listener) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(listener);
        };
        globalThis.removeEventListener = (type, listener) => listeners.get(type)?.delete(listener);
        parentPort.on('message', data => {
          globalThis.onmessage?.({ data });
          for (const listener of listeners.get('message') || []) listener({ data });
        });
        ${readFileSync(new URL(`../public${path}`, import.meta.url), "utf8")}
      `, { eval: true });
      workers.push(this.thread);
      this.thread.on("message", data => this.dispatch("message", { data }));
      this.thread.on("error", error => { rejectWorkerFailure(error); this.dispatch("error", { error, message: error.message }); });
    }
    dispatch(type, event) {
      this[`on${type}`]?.(event);
      for (const listener of this.listeners.get(type) || []) listener(event);
    }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(listener);
    }
    removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
    postMessage(message, transfer) { this.thread.postMessage(message, transfer); }
    terminate() { return this.thread.terminate(); }
  };
  try {
  dom.window.eval(bundled.outputFiles[0].text);
  const { monaco, createDocument, formatStyleBlocks, expandDocumentStyles, applyEditorSettings, CSSWorker, language } = dom.window.editorTest;
  assert.deepEqual(normalizeEditorSettings({ fontSize: 999, tabSize: 0, wordWrap: "false" }), defaultEditorSettings);
  assert.deepEqual(readEditorSettings({ getItem() { throw new Error("blocked"); } }), defaultEditorSettings);
  assert.deepEqual(readEditorSettings({ getItem() { return "invalid"; } }), defaultEditorSettings);
  for (const [path, source, expected] of [
    ["app.js", 'const title = "Hello"; // note', [["const", "keyword"], ['"Hello"', "string"], ["// note", "comment"]]],
    ["app.nrs", "input name: string;\nstate count = 1;\nderive total = count + 1;", [["input", "keyword"], ["state", "keyword"], ["derive", "keyword"]]],
    ["app.niral", '<script lang="niralscript">\nstate count = 1;\n</script>\n<server lang="python">\ndef load(params):\n  return "Hello"\n</server>\n<style>h1 { color: red; }</style>', [["state", "keyword"], ["def", "keyword"], ["return", "keyword"], ["Hello", "string"], ["color:", "attribute.name"]]],
    ["typed.niral", '<script lang="ts">const count: number = 1;</script><server>export function load() { return 1; }</server>', [["const", "keyword"], ["export", "keyword"], ["return", "keyword"]]],
    ["ruby.niral", "<server lang='rb'>\ndef load(params)\n  return 'hello'\nend\n</server><h1>Title</h1>", [["def", "keyword"], ["return", "keyword"], ["h1", "tag"]]],
    ["go.niral", '<server lang=go>\nfunc load() string { return "Hello" }\n</server>', [["func", "keyword"], ["return", "keyword"]]],
  ]) {
    const lines = source.split("\n");
    const tokens = monaco.editor.tokenize(source, language(path).id).flatMap((line, lineIndex) => line.map((token, index) => ({ text: lines[lineIndex].slice(token.offset, line[index + 1]?.offset).trim(), type: token.type })));
    for (const [text, type] of expected) {
      assert.ok(tokens.some(token => token.text === text && token.type.startsWith(type)), `${path}: ${text} must have ${type}; ${JSON.stringify(tokens)}`);
    }
  }
  const original = "const title = 'Hello';\r\nconst count = 1;\r\n";
  const first = createDocument("fixture", "first.nrs", original, "niralscript");
  const second = createDocument("fixture", "second.nrs", "const other = 2;", "niralscript");
  assert.equal(first.getValue(), original);
  assert.equal(first.getEOL(), "\r\n");
  let appliedSettings;
  applyEditorSettings({ updateOptions(options) { appliedSettings = options; } }, [first, second], { fontSize: 18, tabSize: 4, insertSpaces: false, detectIndentation: false, wordWrap: false, formatOnPaste: true });
  assert.equal(appliedSettings.fontSize, 18);
  assert.equal(appliedSettings.wordWrap, "off");
  assert.equal(appliedSettings.formatOnPaste, true);
  assert.equal(first.getOptions().tabSize, 4);
  assert.equal(second.getOptions().insertSpaces, false);
  assert.equal(first.getValue(), original);
  const version = first.getVersionId();
  first.pushEditOperations([], [{ range: new monaco.Range(1, 1, 1, 1), text: "// note\r\n" }], () => null);
  first.pushStackElement();
  assert.ok(first.getVersionId() > version);
  assert.notEqual(first.getValue(), original);
  assert.equal(second.getValue(), "const other = 2;");
  await first.undo();
  assert.equal(first.getValue(), original);
  await first.redo();
  assert.ok(first.getValue().startsWith("// note\r\n"));
  first.setValue(original);
  assert.equal(first.getValue(), original);
  first.dispose(); second.dispose();
  const beforeStyles = '<script>const example = "<style>fake { color: red; }</style>";</script>\r\n<server lang="python">\r\ndef load(params):\r\n  return "unchanged"\r\n</server>\r\n<!-- <style>fake { color: blue; }</style> -->\r\n<main>Unchanged</main>\r\n';
  const compactStyles = '<style>\r\n  .shell * { box-sizing: border-box; }\r\n  :global(body) { margin: 0; background: #171719; }\r\n  @media (max-width: 600px) { main { padding: 32px 20px; } }\r\n  .label::before { content: "a;b"; }\r\n</style>';
  const afterStyles = '\r\n<style lang="scss">$color: red; .other { color: $color; }</style>\r\n';
  const componentSource = beforeStyles + compactStyles + afterStyles;
  const component = createDocument("fixture", "format.niral", componentSource, "niral");
  let disposedWorkers = 0;
  const workerFactory = configuration => {
    const worker = new CSSWorker({ getMirrorModels: () => monaco.editor.getModels().map(model => ({ uri: model.uri, version: model.getVersionId(), getValue: () => model.getValue() })) }, configuration.createData);
    return { withSyncedResources: async () => worker, dispose() { disposedWorkers++; } };
  };
  const formatting = await formatStyleBlocks(component, { insertSpaces: true, tabSize: 2 }, workerFactory);
  assert.equal(formatting.length, 1);
  component.pushStackElement();
  component.pushEditOperations([], formatting, () => null);
  component.pushStackElement();
  assert.ok(component.getValue().startsWith(beforeStyles));
  assert.ok(component.getValue().endsWith(afterStyles));
  assert.match(component.getValue(), /  \.shell \*\r\n  \{\r\n    box-sizing: border-box;\r\n  \}/);
  assert.match(component.getValue(), /  :global\(body\)\r\n  \{\r\n    margin: 0;\r\n    background: #171719;\r\n  \}/);
  assert.match(component.getValue(), /  @media \(max-width: 600px\)\r\n  \{\r\n    main\r\n    \{\r\n      padding: 32px 20px;/);
  assert.match(component.getValue(), /content: "a;b";/);
  assert.equal((await formatStyleBlocks(component, { insertSpaces: true, tabSize: 2 }, workerFactory)).length, 0);
  assert.equal(disposedWorkers, 2);
  assert.equal(monaco.editor.getModels().length, 1);
  await component.undo();
  assert.equal(component.getValue(), componentSource);
  let dirty = false;
  const listener = component.onDidChangeContent(() => { dirty = component.getValue() !== componentSource; });
  assert.equal(await expandDocumentStyles(component, workerFactory), true);
  assert.equal(dirty, true);
  assert.match(component.getValue(), /  \.shell \*\r\n  \{\r\n    box-sizing: border-box;\r\n  \}/);
  await component.undo();
  assert.equal(component.getValue(), componentSource);
  assert.equal(dirty, false);
  const expanding = expandDocumentStyles(component, workerFactory);
  component.pushEditOperations([], [{ range: new monaco.Range(1, 1, 1, 1), text: "<!-- user edit -->\r\n" }], () => null);
  assert.equal(await expanding, false);
  assert.equal(component.getValue(), "<!-- user edit -->\r\n" + componentSource);
  listener.dispose();
  component.dispose();
  const liveWorkerModel = createDocument("fixture", "worker.niral", "<style>\n.shell * { box-sizing: border-box; }\n</style>", "niral");
  assert.equal(await Promise.race([expandDocumentStyles(liveWorkerModel), workerFailure]), true);
  assert.match(liveWorkerModel.getValue(), /\.shell \*\n  \{\n    box-sizing: border-box;\n  \}/);
  assert.deepEqual(workerPaths, ["/monaco/css.worker.js"]);
  liveWorkerModel.dispose();
  assert.equal(monaco.editor.getModels().length, 0);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
    dom.window.close();
  }
});

test("Source Control setup and remote dialogs confirm actions and preserve failed inputs", { timeout: 15000 }, async () => {
  const bundled = await build({
    stdin: { contents: 'import React from "react"; import { createRoot } from "react-dom/client"; import { SourceControl } from "./source-control.jsx"; export function mount(host, props) { const root = createRoot(host); root.render(React.createElement(SourceControl, props)); return () => root.unmount(); }', resolveDir: new URL("../client/", import.meta.url).pathname, loader: "js" },
    bundle: true, format: "iife", globalName: "sourceTest", write: false,
    loader: { ".css": "empty", ".ttf": "empty" },
    tsconfig: new URL("../jsconfig.json", import.meta.url).pathname,
  });
  const dom = new JSDOM('<meta name="style-nonce" content="test-nonce"><div id="root"></div>', { runScripts: "outside-only", pretendToBeVisual: true, url: "http://127.0.0.1:5188" });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const document = dom.window.document;
  const state = { available: false, entries: [], branch: "", branches: [], remotes: [], head: "", revision: "revision-1" };
  const calls = [];
  let fail = false;
  let releaseFetch;
  let unmount;
  const until = async predicate => {
    const deadline = Date.now() + 2500;
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail("Source Control did not reach the expected state.");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const control = label => document.querySelector(`button[aria-label="${label}"]`);
  const modal = () => document.querySelector('[aria-labelledby="ide-git-operation-title"]');
  const idle = () => document.querySelector('[aria-label="Source Control"]')?.getAttribute("aria-busy") === "false";
  const submit = () => modal().querySelector('button[type="submit"]').click();
  const fill = async (label, value) => {
    const input = document.querySelector(`input[aria-label="${label}"]`);
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await until(() => input.defaultValue === value);
  };
  const begin = async label => { control(label).click(); await until(() => modal().open); };
  try {
    dom.window.eval(bundled.outputFiles[0].text);
    unmount = dom.window.sourceTest.mount(document.getElementById("root"), {
      project: { id: "project", path: "/fixture" }, endpoint: "/api/projects/project", visible: true,
      request: async () => structuredClone(state), onDiff() {}, onOpen() {},
      onAction: async (action, input) => {
        calls.push({ action, ...input });
        if (fail) throw new Error("Test Git failure");
        if (action === "init") Object.assign(state, { available: true, branch: "main", branches: ["main"] });
        if (action === "remote") state.remotes.push(input.remote);
        if (action === "branch") { state.branch = input.branch; state.branches.push(input.branch); }
        if (action === "fetch") await new Promise(resolve => { releaseFetch = resolve; });
        if (action === "clone") return { id: "cloned-id", name: input.name };
        return structuredClone(state);
      },
    });
    await until(() => control("Initialize Repository") && idle());
    await begin("Initialize Repository");
    modal().dispatchEvent(new dom.window.Event("cancel", { cancelable: true }));
    await until(() => !modal().open);
    assert.equal(calls.length, 0);
    await begin("Initialize Repository");
    fail = true;
    submit();
    await until(() => idle() && modal().querySelector('[role="alert"]'));
    assert.equal(modal().open, true);
    fail = false;
    submit();
    await until(() => idle() && !modal().open && control("Create Branch"));
    assert.equal(calls.at(-1).confirmation, "/fixture");
    assert.equal(control("Create Branch").disabled, true);
    assert.equal(control("Fetch").disabled, true);
    await begin("Add Remote");
    await fill("Repository URL", "https://example.invalid/team/repo.git");
    fail = true;
    submit();
    await until(() => idle() && modal().querySelector('[role="alert"]'));
    assert.equal(document.querySelector('[aria-label="Repository URL"]').value, "https://example.invalid/team/repo.git");
    fail = false;
    submit();
    await until(() => idle() && !modal().open);
    assert.equal(calls.at(-1).remote, "origin");
    assert.equal(control("Fetch").disabled, false);
    control("Fetch").click();
    await until(() => releaseFetch && !idle());
    assert.equal(control("Push Changes").disabled, true);
    assert.equal(control("Clone Repository").disabled, true);
    releaseFetch();
    await until(idle);
    state.head = "12345";
    control("Refresh Source Control").click();
    await until(() => idle() && !control("Create Branch").disabled);
    await begin("Create Branch");
    await fill("New branch name", "feature/ui");
    submit();
    await until(() => idle() && !modal().open);
    assert.equal(calls.at(-1).branch, "feature/ui");
    await begin("Push Changes");
    const beforeCancel = calls.length;
    [...modal().querySelectorAll("button")].find(button => button.textContent === "Cancel").click();
    await until(() => !modal().open);
    assert.equal(calls.length, beforeCancel);
    await begin("Push Changes");
    submit();
    await until(() => idle() && !modal().open);
    assert.equal(calls.at(-1).confirmation, "origin/feature/ui");
    await begin("Pull Changes");
    submit();
    await until(() => idle() && !modal().open);
    assert.equal(calls.at(-1).action, "pull");
    assert.equal(calls.at(-1).confirmation, "origin/feature/ui");
    await begin("Clone Repository");
    await fill("Repository URL", "https://example.invalid/team/repo.git");
    await fill("Clone parent folder", "/projects");
    await fill("Clone folder name", "copy");
    submit();
    await until(() => idle() && !modal().open);
    assert.equal(calls.at(-1).action, "clone");
    assert.equal(calls.at(-1).confirmation, "copy");
    assert.equal(document.querySelector('a[href="/projects/cloned-id/ide"]').textContent, "Open copy");
  } finally { unmount?.(); dom.window.close(); }
});

test("IDE restores project tabs, protects modified files and handles Source Control actions", { timeout: 15000 }, async () => {
  const bundled = await build({
    stdin: { contents: 'export { mountIDE, disposeIDE } from "./ide.jsx"; export { normalizeDISettings } from "./di-panel.jsx"; export { flushSync } from "react-dom"; export * as monaco from "monaco-editor/editor"; export { javascriptDefaults } from "monaco-editor/languages/features/typescript/register";', resolveDir: new URL("../client/", import.meta.url).pathname, loader: "js" },
    bundle: true, format: "iife", globalName: "workspaceTest", write: false,
    loader: { ".css": "empty", ".ttf": "empty" },
    tsconfig: new URL("../jsconfig.json", import.meta.url).pathname,
    plugins: [{ name: "workspace-test-editor", setup(bundler) {
      bundler.onResolve({ filter: /^\.\/monaco-editor\.js$/ }, args => /\/(ide|source-control|workbench|di-panel)\.jsx$/.test(args.importer) ? { path: "editor", namespace: "workspace-test" } : undefined);
      bundler.onResolve({ filter: /^\.\/terminal-panel$/ }, () => ({ path: "terminal", namespace: "workspace-test" }));
      bundler.onLoad({ filter: /.*/, namespace: "workspace-test" }, args => ({
        contents: args.path === "terminal" ? "export function TerminalPanel(props) { window.testPanel = props; return props.view === 'problems' && props.visible ? props.problems : null; }" : `
          export { createDocument, observeProblems, applyEditorSettings } from ${JSON.stringify(new URL("../client/monaco-editor.js", import.meta.url).pathname)};
          import { expandDocumentStyles as expandStyles } from ${JSON.stringify(new URL("../client/monaco-editor.js", import.meta.url).pathname)};
          export function expandDocumentStyles(model) { return window.testFormat ? window.testFormat(model) : expandStyles(model); }
          export function createLanguageClient(options) { window.testLanguage = options; return { attach() {}, dispose() {}, checkWorkspace() { window.testCheckCount = (window.testCheckCount || 0) + 1; } }; }
          export function createEditor() {
            return window.testEditor = {
              setModel(model) { this.model = model; }, saveViewState() { return null; },
              getPosition() { return { lineNumber: 1, column: 1 }; },
              setSelection(selection) { this.selection = selection; }, revealRangeInCenter() {},
              focus() {}, updateOptions(options) { this.options = { ...this.options, ...options }; }, restoreViewState() {}, dispose() {}
            };
          }
          export function createDiffEditor(host, original, modified, language, options = {}) {
            window.testDiff = { original, modified, disposed: false, report: options.onChanges };
            const diff = window.testDiff;
            return { dispose() { diff.disposed = true; } };
          }`,
        resolveDir: new URL("../client/", import.meta.url).pathname, loader: "js",
      }));
    } }],
  });
  const dom = new JSDOM('<meta name="style-nonce" content="test-nonce"><div id="root"></div>', { runScripts: "outside-only", pretendToBeVisual: true, url: "http://127.0.0.1:5188" });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLElement.prototype.scrollIntoView = function () {};
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const files = new Map([["first.nrs", "state first = 1;"], ["second.nrs", "state second = 2;"]]);
  dom.window.TextEncoder = TextEncoder;
  const diActions = [];
  const diChats = new Map();
  let diChatId = "initial-chat";
  let diState = { status: "idle", messages: [], proposals: [], approval: null, error: null };
  let diProvider = { config: { protocol: "responses", baseURL: "http://localhost:9999/v1", model: "fixture", auth: "none" }, revision: "di-config", credentialAvailable: true };
  const diSettingsActions = [];
  let failDIModels = false;
  const diPresets = [...DI_PRESETS, { id: "bedrock", name: "AWS Bedrock", config: { protocol: "bedrock", auth: "iam", baseURL: "", region: "" } }, { id: "custom", name: "Custom", config: { protocol: "chat-completions", auth: "bearer", baseURL: "" } }];
  let diNewFile = false;
  let diAgentPath = "routes/about/index.niral";
  const writes = [];
  let failSave = false;
  let releaseSave;
  let delaySave = false;
  const gitState = { available: true, branch: "main", branches: ["main", "other"], remotes: ["origin"], head: "1234567890", revision: "git-revision", entries: [{ path: "first.nrs", index: " ", worktree: "M" }] };
  const gitOperations = [];
  let failGit = false;
  let removeOnSwitch = false;
  let failMutation = false;
  let delayChanges = false;
  let releaseChanges;
  let delaySearch = false;
  let releaseSearch;
  const searches = [];
  const diskChecks = [];
  const testActions = [];
  const inspectorActions = [];
  let capturing = false;
  const historyVersion = { id: "checkpoint", path: "first.nrs", revision: "history-revision", time: "2026-01-01T00:00:00Z", content: "state first = 1;\nstate extra = 2;" };
  const request = async (path, input) => {
    const url = new URL(path, dom.window.location);
    if (url.pathname.endsWith("/di/settings")) {
      if (input) diSettingsActions.push(input);
      if (input?.action === "models") {
        if (failDIModels) throw new Error("Catalogue unavailable");
        return { revision: diProvider.revision, models: [{ id: "fixture", name: "Fixture" }, { id: "configured-fixture", name: "Configured Fixture" }] };
      }
      if (input?.action === "activate-profile") {
        const selected = diProvider.profiles.find(item => item.id === input.profileId);
        diProvider = { ...diProvider, ...selected, activeProfile: selected.id, revision: `di-config-${diSettingsActions.length}` };
      } else if (input?.action === "delete-profile") {
        diProvider = { ...diProvider, profiles: diProvider.profiles.filter(item => item.id !== input.profileId), revision: `di-config-${diSettingsActions.length}` };
      } else if (input) {
        diProvider = { ...diProvider, revision: `di-config-${diSettingsActions.length}`, provider: input.provider || diProvider.provider, credentialSource: input.credentials ? "local" : diProvider.credentialSource, config: input.model ? { ...diProvider.config, model: input.model } : input.config };
        if (diProvider.profiles) {
          const id = input.newProfile ? `profile-${diSettingsActions.length}` : input.profileId || diProvider.activeProfile;
          const profile = { id, name: input.name || diProvider.config.model, provider: diProvider.provider, config: diProvider.config, credentialSource: diProvider.credentialSource, credentialAvailable: true };
          diProvider = { ...diProvider, profiles: [...diProvider.profiles.filter(item => item.id !== id), profile], activeProfile: id };
        }
      }
      return structuredClone({ ...diProvider, presets: diPresets });
    }
    if (url.pathname.endsWith("/di")) {
      if (input) {
        diActions.push(input);
        if (input.action === "new") { diChatId = `chat-${diActions.length}`; diState = { status: "idle", messages: [], proposals: [], approval: null, error: null }; }
        if (input.action === "open") { diChatId = input.id; diState = structuredClone(diChats.get(input.id).state); }
        if (input.action === "rename") diChats.get(input.id).title = input.title;
        if (input.action === "delete") { diChats.delete(input.id); if (diChatId === input.id) { diChatId = "deleted-chat"; diState = { status: "idle", messages: [], proposals: [], approval: null, error: null }; } }
        if (input.action === "start") diState = { ...diState, status: "running", messages: [...diState.messages, { id: String(diActions.length), role: "user", content: input.prompt }], approval: { id: "approval", name: "read_file", arguments: { path: "first.nrs" } } };
        if (input.action === "start" && input.agent) {
          const runId = `agent-${diActions.length}`;
          diState = { ...diState, runId, runMode: "agent", approval: null, changes: diState.changes || [], edit: { id: runId, runId, path: diAgentPath, base: files.get(diAgentPath) || "", content: "<h1>Agent page</h1>", revision: files.has(diAgentPath) ? `disk:${files.get(diAgentPath)}` : null } };
        }
        if (input.action === "edit") {
          assert.equal(input.id, diState.edit.id);
          assert.equal(input.runId, diState.runId);
          if (input.approved) {
            files.set(diState.edit.path, diState.edit.content);
            diState.changes.push({ ...diState.edit, hash: `disk:${diState.edit.content}`, status: "written" });
          }
          diState = { ...diState, edit: null, status: "completed" };
        }
        if (input.action === "keep" || input.action === "undo") {
          const change = diState.changes.find(change => change.id === input.id);
          if (input.action === "undo") {
            assert.equal(`disk:${files.get(change.path)}`, change.hash);
            if (change.revision === null) files.delete(change.path);
            else files.set(change.path, change.base);
          }
          change.status = input.action === "keep" ? "kept" : "undone";
        }
        if (input.action === "approve") diState = { ...diState, status: "completed", approval: null, proposals: input.approved ? [{ id: "proposal", path: "first.nrs", base: files.get("first.nrs"), content: "state proposed = 33;", revision: `disk:${files.get("first.nrs")}`, status: "pending" }] : [] };
        if (input.action === "approve" && input.approved && diNewFile) diState.proposals = [{ id: "new-proposal", path: "new-di.nrs", base: "", content: "state created = 1;", revision: null, status: "pending" }];
        if (input.action === "resolve") diState = { ...diState, proposals: diState.proposals.map(proposal => proposal.id === input.id ? { ...proposal, status: input.status } : proposal) };
        if (input.action === "cancel") diState = { ...diState, status: "cancelled", approval: null };
        if (input.action === "clear") diState = { status: "idle", messages: [], proposals: [], approval: null, error: null };
        if (diState.messages.length) diChats.set(diChatId, { id: diChatId, title: diChats.get(diChatId)?.title || diState.messages[0].content.split("\n")[0], state: structuredClone(diState) });
      }
      return structuredClone({ ...diState, chatId: diChatId, title: diChats.get(diChatId)?.title || "New chat", chats: [...diChats.values()].map(({ state, ...chat }) => ({ ...chat, messageCount: state.messages.length })), context: { messages: diState.messages.length, bytes: 100, maxMessages: 16, maxBytes: 32768 } });
    }
    if (url.pathname.endsWith("/history")) return url.searchParams.has("snapshot") ? historyVersion : [historyVersion];
    if (url.pathname.endsWith("/tests")) {
      if (input) testActions.push(input);
      return { status: "failed", watch: false, tests: [{ id: "sample.test.js:0", path: "tests/sample.test.js", name: "sample fails", status: "failed", error: "Error: failed\n at /fixture/tests/sample.test.js:2:3" }], output: "test output" };
    }
    if (url.pathname.endsWith("/inspector")) {
      if (input) { inspectorActions.push(input); if (typeof input.capture === "boolean") capturing = input.capture; }
      return { capture: capturing, traces: [{ requestId: "trace", kind: "rpc", fn: "sample", module: "first.nrs", route: "/@niral/rpc", status: 200, duration: 2, method: "POST", loads: [], ...(capturing ? { input: [123], response: "result" } : {}) }] };
    }
    if (url.pathname.endsWith("/search")) {
      searches.push(url.searchParams);
      const query = url.searchParams.get("query");
      const results = [...files].flatMap(([path, content]) => {
        const column = content.indexOf(query) + 1;
        return column ? [{ path, revision: `disk:${content}`, matches: [{ line: 1, column, endColumn: column + query.length, text: content, previewStart: 0 }] }] : [];
      });
      const result = { results, count: results.length, skipped: 0, truncated: false };
      if (delaySearch) await new Promise(resolve => { releaseSearch = resolve; });
      return result;
    }
    if (url.pathname.endsWith("/files/changes")) {
      diskChecks.push(input.files);
      const result = { files: input.files.map(({ path, revision }) => !files.has(path) ? { path, state: "unavailable", message: "File no longer exists." } : revision === `disk:${files.get(path)}` ? { path, state: "unchanged" } : { path, state: "changed", content: files.get(path), revision: `disk:${files.get(path)}` }) };
      if (delayChanges) await new Promise(resolve => { releaseChanges = resolve; });
      return result;
    }
    if (url.pathname.endsWith("/git")) return structuredClone(gitState);
    if (url.pathname.endsWith("/git/diff")) return { path: "first.nrs", staged: url.searchParams.get("staged") === "true", original: "state first = 0;", modified: files.get("first.nrs") };
    if (url.pathname.includes("/git/")) {
      const action = url.pathname.split("/").pop();
      gitOperations.push({ action, ...input });
      if (failGit) throw new Error("Git operation failed.");
      if (action === "stage") gitState.entries = [{ path: "first.nrs", index: "M", worktree: " " }];
      if (action === "unstage") gitState.entries = [{ path: "first.nrs", index: " ", worktree: "M" }];
      if (action === "discard") { files.set("first.nrs", "state first = 0;"); gitState.entries = []; }
      if (action === "commit") gitState.entries = [];
      if (action === "pull") files.set("first.nrs", "state first = 43;");
      if (action === "switch") {
        gitState.branch = input.branch;
        if (removeOnSwitch) files.delete("first.nrs");
        else files.set("first.nrs", "state first = 42;");
      }
      return structuredClone(gitState);
    }
    if (url.pathname.endsWith("/files/inspect")) {
      const path = url.searchParams.get("path");
      return { path, kind: files.has(path) ? "file" : "directory", revision: "selection" };
    }
    if (url.pathname.endsWith("/files/create")) {
      assert.equal(input.kind, "file");
      assert.equal(files.has(input.path), false);
      files.set(input.path, "");
      return { path: input.path, kind: "file" };
    }
    if (/\/files\/(move|delete)$/.test(url.pathname)) {
      if (failMutation) throw Object.assign(new Error("Selection changed on disk."), { status: 409 });
      for (const [path, content] of [...files]) if (path === input.path || path.startsWith(`${input.path}/`)) {
        files.delete(path);
        if (url.pathname.endsWith("/move")) files.set(input.destination + path.slice(input.path.length), content);
      }
      return { path: input.path, destination: input.destination };
    }
    if (url.pathname.endsWith("/files")) {
      const parent = url.searchParams.get("path");
      const prefix = parent ? `${parent}/` : "";
      const entries = new Map();
      for (const path of files.keys()) if (path.startsWith(prefix)) {
        const parts = path.slice(prefix.length).split("/");
        entries.set(parts[0], { name: parts[0], path: prefix + parts[0], kind: parts.length > 1 ? "directory" : "file" });
      }
      return { entries: [...entries.values()] };
    }
    if (url.pathname.endsWith("/file")) {
      const name = url.searchParams.get("path");
      if (!files.has(name)) throw new Error("File no longer exists.");
      return { content: files.get(name), revision: `disk:${files.get(name)}` };
    }
    if (url.pathname.endsWith("/file/save")) {
      if (failSave || input.revision !== `disk:${files.get(input.path)}`) throw Object.assign(new Error("File changed on disk."), { status: 409 });
      if (delaySave) await new Promise(resolve => { releaseSave = resolve; });
      writes.push(input);
      files.set(input.path, input.content);
      return { content: input.content, revision: `disk:${input.content}` };
    }
    throw new Error(`Unexpected request: ${path}`);
  };
  const until = async predicate => {
    const deadline = Date.now() + 2500;
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail(`IDE did not reach the expected state. ${[...dom.window.document.querySelectorAll('[role="alert"]')].map(element => element.textContent).join(" ")}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const document = dom.window.document;
  const stored = id => JSON.parse(dom.window.localStorage.getItem(`niral.ide.tabs.${id}`));
  const views = id => JSON.parse(dom.window.localStorage.getItem(`niral.ide.views.${id}`));
  const draftKey = (id, path) => `niral.ide.draft.${id}.${encodeURIComponent(path)}`;
  const draft = (id, path) => JSON.parse(dom.window.localStorage.getItem(draftKey(id, path)));
  const control = label => document.querySelector(`button[aria-label="${label}"]`);
  const tab = path => document.querySelector(`.ide-tab-select[title="${path}"]`);
  const activeTab = path => tab(path)?.getAttribute("aria-pressed") === "true" && dom.window.testEditor.model?.uri.path.endsWith(path);
  const closeTab = path => document.querySelector(`button[aria-label="Close ${path}"]`).click();
  const modal = () => document.querySelector('[aria-labelledby="ide-close-title"]');
  const choice = label => [...modal().querySelectorAll("button")].find(button => button.textContent === label).click();
  const open = async path => { document.querySelector(`.ide-file-row[aria-label="${path}"]`).click(); await until(() => activeTab(path)); };
  let disposeIDE;
  try {
    dom.window.eval(bundled.outputFiles[0].text);
    const api = dom.window.workspaceTest;
    api.javascriptDefaults.setModeConfiguration({ ...api.javascriptDefaults.modeConfiguration, diagnostics: false });
    disposeIDE = api.disposeIDE;
    const mount = async (id = "alpha") => {
      api.mountIDE(document.getElementById("root"), { project: { id, name: id, path: "/fixture", status: id === "workbench" ? "running" : "stopped", port: id === "workbench" ? 59999 : null }, request, onDirtyChange() {}, onAction() {} });
      await until(() => document.querySelector(".ide-file-row") || document.querySelector('section[aria-label="Source Control"]') || document.querySelector('[aria-label="Search sidebar"]'));
    };
    await mount();
    await until(() => views("alpha"));
    const defaultViews = { version: 1, sidebar: "files", explorer: true, logs: false, panelView: "terminal", panelMaximized: false, toolView: null };
    assert.deepEqual(views("alpha"), defaultViews);
    control("Source Control").click();
    await until(() => views("alpha").sidebar === "git");
    [...document.querySelectorAll(".ide-menu button")].find(button => button.textContent === "Process output").click();
    await until(() => dom.window.testPanel.visible && dom.window.testPanel.view === "output");
    dom.window.testPanel.onMaximize();
    await until(() => views("alpha").panelMaximized);
    disposeIDE();
    await mount();
    assert.equal(control("Source Control").getAttribute("aria-pressed"), "true");
    assert.equal(dom.window.testPanel.visible, true);
    assert.equal(dom.window.testPanel.view, "output");
    assert.equal(dom.window.testPanel.maximized, true);
    control("Toggle terminal").click();
    await until(() => views("alpha").panelView === "terminal");
    disposeIDE();
    await mount();
    assert.equal(dom.window.testPanel.view, "terminal");
    assert.equal(dom.window.testPanel.visible, true);
    control("Toggle explorer").click();
    dom.window.testPanel.onClose();
    await until(() => !views("alpha").explorer && !views("alpha").logs);
    disposeIDE();
    await mount();
    assert.equal(document.querySelector(".ide-explorer").hidden, true);
    assert.equal(document.querySelector(".ide-explorer").getAttribute("aria-label"), "Source Control sidebar");
    assert.equal(dom.window.testPanel.visible, false);
    disposeIDE();
    await mount("beta");
    await until(() => views("beta"));
    assert.deepEqual(views("beta"), defaultViews);
    assert.equal(views("alpha").sidebar, "git");
    assert.equal(document.querySelector(".ide-explorer").getAttribute("aria-label"), "File explorer");
    disposeIDE();
    for (const invalid of ["invalid JSON", JSON.stringify({ version: 2, sidebar: "git" }), JSON.stringify({ version: 1, sidebar: "unknown", explorer: "false", logs: "true", panelView: "unknown", panelMaximized: "true" })]) {
      dom.window.localStorage.setItem("niral.ide.views.beta", invalid);
      await mount("beta");
      await until(() => views("beta")?.sidebar === "files");
      assert.deepEqual(views("beta"), defaultViews);
      disposeIDE();
    }
    const storagePrototype = dom.window.Storage.prototype;
    const { getItem, setItem } = storagePrototype;
    try {
      storagePrototype.getItem = storagePrototype.setItem = () => { throw new Error("Storage unavailable"); };
      await mount("unavailable");
      assert.equal(document.querySelector(".ide-explorer").getAttribute("aria-label"), "File explorer");
      control("Source Control").click();
      await until(() => control("Source Control").getAttribute("aria-pressed") === "true");
      disposeIDE();
    } finally { Object.assign(storagePrototype, { getItem, setItem }); }
    dom.window.localStorage.removeItem("niral.ide.views.alpha");
    await mount();
    const fileMenu = document.querySelector(".ide-menu");
    const fileSummary = fileMenu.querySelector("summary");
    const pointerDown = target => target.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true, composed: true }));
    fileSummary.click();
    assert.equal(fileMenu.open, true);
    pointerDown(fileMenu.querySelector("button"));
    assert.equal(fileMenu.open, true);
    pointerDown(document.body);
    assert.equal(fileMenu.open, false);
    fileSummary.click();
    const shadowHost = document.createElement("div");
    document.querySelector(".niral-ide").append(shadowHost);
    const shadowButton = document.createElement("button");
    shadowHost.attachShadow({ mode: "open" }).append(shadowButton);
    shadowButton.addEventListener("pointerdown", event => event.stopPropagation());
    pointerDown(shadowButton);
    assert.equal(fileMenu.open, false);
    shadowHost.remove();
    fileSummary.click();
    fileMenu.querySelector("button").focus();
    assert.equal(fileMenu.open, true);
    const escape = new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    fileMenu.querySelector("button").dispatchEvent(escape);
    assert.equal(fileMenu.open, false);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(document.activeElement, fileSummary);
    fileSummary.click();
    document.querySelector(".ide-command-trigger").focus();
    assert.equal(fileMenu.open, false);
    fileSummary.click();
    const viewMenu = [...document.querySelectorAll(".ide-menu")].find(menu => menu.querySelector("summary").textContent === "View");
    pointerDown(viewMenu.querySelector("summary"));
    viewMenu.querySelector("summary").click();
    assert.equal(fileMenu.open, false);
    assert.equal(viewMenu.open, true);
    [...viewMenu.querySelectorAll("button")].find(button => button.textContent === "Process output").click();
    assert.equal(viewMenu.open, false);
    await open("first.nrs");
    await open("second.nrs");
    tab("first.nrs").click();
    await until(() => stored("alpha")?.active === "first.nrs");
    assert.deepEqual(stored("alpha").tabs, ["first.nrs", "second.nrs"]);
    disposeIDE();
    fileMenu.open = true;
    pointerDown(document.body);
    assert.equal(fileMenu.open, true);
    await mount();
    await until(() => activeTab("first.nrs") && tab("second.nrs"));
    assert.equal(dom.window.testEditor.model.getValue(), files.get("first.nrs"));
    dom.window.testEditor.model.setValue("state first = 9;");
    await until(() => document.querySelector(".ide-dirty-dot"));
    disposeIDE();
    await mount();
    await until(() => activeTab("first.nrs") && tab("second.nrs"));
    assert.equal(dom.window.testEditor.model.getValue(), "state first = 9;");
    assert.equal(files.get("first.nrs"), "state first = 1;");
    assert.match(document.querySelector(".ide-save-state").textContent, /Recovered/);
    const unload = new dom.window.Event("beforeunload", { cancelable: true });
    assert.equal(dom.window.dispatchEvent(unload), false);
    tab("second.nrs").click();
    await until(() => activeTab("second.nrs"));
    closeTab("first.nrs");
    await until(() => modal().open);
    assert.match(modal().textContent, /first.nrs/);
    choice("Cancel");
    await until(() => !modal().open);
    assert.ok(tab("first.nrs"));
    assert.ok(document.querySelector(".ide-dirty-dot"));
    closeTab("first.nrs");
    await until(() => modal().open);
    choice("Don't Save");
    await until(() => !tab("first.nrs") && stored("alpha").tabs.length === 1);
    assert.equal(draft("alpha", "first.nrs"), null);
    assert.equal(writes.length, 0);
    disposeIDE();
    await mount();
    await until(() => activeTab("second.nrs"));
    assert.equal(tab("first.nrs"), null);
    dom.window.testEditor.model.setValue("state second = 20;");
    await until(() => document.querySelector(".ide-dirty-dot"));
    closeTab("second.nrs");
    await until(() => modal().open);
    failSave = true;
    choice("Save");
    await until(() => modal().querySelector('[role="alert"]'));
    assert.match(modal().textContent, /File changed on disk/);
    assert.equal(draft("alpha", "second.nrs").content, "state second = 20;");
    assert.ok(tab("second.nrs"));
    assert.equal(modal().open, true);
    failSave = false;
    delaySave = true;
    choice("Save");
    await until(() => releaseSave);
    dom.window.testEditor.model.setValue("state second = 21;");
    releaseSave();
    await until(() => modal().textContent.includes("changed while saving"));
    assert.equal(draft("alpha", "second.nrs").content, "state second = 21;");
    assert.equal(draft("alpha", "second.nrs").revision, "disk:state second = 20;");
    assert.ok(tab("second.nrs"));
    delaySave = false;
    choice("Save");
    await until(() => !tab("second.nrs") && stored("alpha").tabs.length === 0);
    assert.equal(files.get("second.nrs"), "state second = 21;");
    assert.equal(draft("alpha", "second.nrs"), null);
    assert.equal(dom.window.dispatchEvent(new dom.window.Event("beforeunload", { cancelable: true })), true);
    disposeIDE();
    await mount();
    assert.equal(document.querySelectorAll(".ide-tab").length, 0);
    await open("first.nrs");
    closeTab("first.nrs");
    await until(() => !tab("first.nrs"));
    assert.equal(modal().open, false);
    disposeIDE();
    dom.window.localStorage.setItem("niral.ide.tabs.alpha", JSON.stringify({ version: 1, tabs: ["missing.nrs", "second.nrs", "first.nrs"], active: "missing.nrs" }));
    await mount();
    await until(() => activeTab("second.nrs") && tab("first.nrs"));
    await until(() => stored("alpha").tabs.length === 2);
    assert.deepEqual(stored("alpha").tabs, ["second.nrs", "first.nrs"]);
    disposeIDE();
    dom.window.localStorage.setItem("niral.ide.tabs.beta", "invalid JSON");
    await mount("beta");
    assert.equal(document.querySelectorAll(".ide-tab").length, 0);
    await open("first.nrs");
    dom.window.testEditor.model.setValue("state first = 99;");
    closeTab("first.nrs");
    await until(() => modal().open);
    modal().dispatchEvent(new dom.window.Event("cancel", { cancelable: true }));
    await until(() => !modal().open);
    assert.ok(tab("first.nrs"));
    assert.deepEqual(stored("alpha").tabs, ["second.nrs", "first.nrs"]);
    const source = () => document.querySelector('section[aria-label="Source Control"]');
    const sourceIdle = () => source()?.getAttribute("aria-busy") === "false";
    control("Source Control").click();
    await until(() => control("Stage first.nrs") && sourceIdle());
    control("Stage first.nrs").click();
    await until(() => source().textContent.includes("Save all editor changes") && sourceIdle());
    assert.equal(gitOperations.length, 0);
    assert.equal(dom.window.testEditor.model.getValue(), "state first = 99;");
    control("Save all files").click();
    await until(() => !document.querySelector(".ide-dirty-dot"));
    control("Compare unstaged first.nrs").click();
    await until(() => dom.window.testDiff);
    assert.equal(dom.window.testDiff.original, "state first = 0;");
    assert.equal(dom.window.testDiff.modified, "state first = 99;");
    control("Close diff").click();
    await until(() => dom.window.testDiff.disposed);
    assert.ok(activeTab("first.nrs"));
    control("Stage first.nrs").click();
    await until(() => control("Unstage first.nrs") && sourceIdle());
    assert.equal(gitOperations.at(-1).action, "stage");
    control("Unstage first.nrs").click();
    await until(() => control("Stage first.nrs") && sourceIdle());
    assert.equal(gitOperations.at(-1).action, "unstage");
    const discardModal = () => document.querySelector('[aria-labelledby="ide-discard-title"]');
    const discardChoice = label => [...discardModal().querySelectorAll("button")].find(button => button.textContent === label).click();
    control("Discard first.nrs").click();
    await until(() => discardModal().open);
    const beforeCancel = gitOperations.length;
    discardChoice("Cancel");
    await until(() => !discardModal().open);
    assert.equal(gitOperations.length, beforeCancel);
    assert.equal(files.get("first.nrs"), "state first = 99;");
    control("Discard first.nrs").click();
    await until(() => discardModal().open);
    failGit = true;
    discardChoice("Discard changes");
    await until(() => discardModal().querySelector('[role="alert"]') && sourceIdle());
    assert.equal(discardModal().open, true);
    assert.equal(dom.window.testEditor.model.getValue(), "state first = 99;");
    failGit = false;
    discardChoice("Discard changes");
    await until(() => !discardModal().open && sourceIdle());
    assert.equal(gitOperations.at(-1).confirmation, "first.nrs");
    assert.equal(dom.window.testEditor.model.getValue(), "state first = 0;");
    assert.equal(dom.window.testEditor.options.readOnly, false);
    assert.equal(document.querySelector(".ide-dirty-dot"), null);
    gitState.entries = [{ path: "first.nrs", index: "M", worktree: " " }];
    control("Refresh Source Control").click();
    await until(() => control("Unstage first.nrs") && sourceIdle());
    const message = document.querySelector('[aria-label="Commit message"]');
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(message, "My staged changes");
    message.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const commit = () => source().querySelector('button[type="submit"]');
    await until(() => !commit().disabled);
    failGit = true;
    commit().click();
    await until(() => source().textContent.includes("Git operation failed") && sourceIdle());
    assert.equal(message.value, "My staged changes");
    failGit = false;
    commit().click();
    await until(() => message.value === "" && sourceIdle());
    assert.equal(gitOperations.at(-1).message, "My staged changes");
    assert.equal(commit().disabled, true);
    control("Pull Changes").click();
    const pullDialog = document.querySelector('[aria-labelledby="ide-git-operation-title"]');
    await until(() => pullDialog.open);
    pullDialog.querySelector('button[type="submit"]').click();
    await until(() => sourceIdle() && !pullDialog.open);
    assert.equal(gitOperations.at(-1).action, "pull");
    assert.equal(gitOperations.at(-1).confirmation, "origin/main");
    assert.equal(dom.window.testEditor.model.getValue(), "state first = 43;");
    const branch = document.querySelector('[aria-label="Current Git branch"]');
    branch.value = "other";
    branch.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await until(() => gitState.branch === "other" && sourceIdle());
    assert.equal(dom.window.testEditor.model.getValue(), "state first = 42;");
    removeOnSwitch = true;
    branch.value = "main";
    branch.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await until(() => sourceIdle() && document.querySelector(".ide-dirty-dot"));
    assert.equal(dom.window.testEditor.model.getValue(), "state first = 42;");
    assert.equal(dom.window.dispatchEvent(new dom.window.Event("beforeunload", { cancelable: true })), false);
    disposeIDE();
    files.set("first.nrs", "state first = 1;");
    files.set("second.nrs", "state second = 2;");
    await mount("recovery");
    await open("first.nrs");
    const recoveredText = "\uFEFFstate first = 7;\r\nstate label = 'caf\u00e9';\r\n";
    dom.window.testEditor.model.setValue(recoveredText);
    assert.equal(draft("recovery", "first.nrs").content, recoveredText);
    await open("second.nrs");
    dom.window.testEditor.model.setValue("state second = 8;");
    disposeIDE();
    dom.window.localStorage.removeItem("niral.ide.tabs.recovery");
    files.set("first.nrs", "state first = 100;");
    files.delete("second.nrs");
    await mount("recovery");
    await until(() => activeTab("first.nrs") && tab("second.nrs"));
    assert.equal(dom.window.testEditor.model.getValue(undefined, true), recoveredText);
    assert.match(document.querySelector(".ide-error").textContent, /changed on disk/);
    const beforeRecoverySave = writes.length;
    control("Save file").click();
    await until(() => document.querySelector(".ide-error").textContent.includes("Save is blocked"));
    assert.equal(writes.length, beforeRecoverySave);
    assert.equal(files.get("first.nrs"), "state first = 100;");
    assert.equal(draft("recovery", "first.nrs").content, recoveredText);
    let download;
    let downloadedBlob;
    dom.window.URL.createObjectURL = blob => { downloadedBlob = blob; return "blob:recovered-draft"; };
    dom.window.URL.revokeObjectURL = () => {};
    dom.window.HTMLAnchorElement.prototype.click = function () { download = this.download; };
    control("Download unsaved copy").click();
    assert.equal(download, "first.nrs");
    const downloadedBytes = await new Promise((resolve, reject) => {
      const reader = new dom.window.FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(downloadedBlob);
    });
    assert.equal(Buffer.from(downloadedBytes).toString("utf8"), recoveredText);
    dom.window.confirm = () => false;
    control("Reload file from disk").click();
    assert.equal(dom.window.testEditor.model.getValue(undefined, true), recoveredText);
    dom.window.confirm = () => true;
    control("Reload file from disk").click();
    await until(() => dom.window.testEditor.model.getValue() === files.get("first.nrs"));
    assert.equal(draft("recovery", "first.nrs"), null);
    tab("second.nrs").click();
    await until(() => activeTab("second.nrs"));
    assert.equal(dom.window.testEditor.model.getValue(), "state second = 8;");
    assert.match(document.querySelector(".ide-error").textContent, /could not be read/);
    closeTab("second.nrs");
    await until(() => modal().open);
    choice("Save");
    await until(() => modal().querySelector('[role="alert"]'));
    assert.equal(writes.length, beforeRecoverySave);
    assert.equal(draft("recovery", "second.nrs").content, "state second = 8;");
    choice("Cancel");
    disposeIDE();
    files.set("second.nrs", "state second = 8;");
    await mount("recovery");
    await until(() => activeTab("second.nrs"));
    assert.equal(draft("recovery", "second.nrs"), null);
    assert.equal(document.querySelector(".ide-dirty-dot"), null);
    dom.window.testEditor.model.setValue("state second = 9;");
    disposeIDE();
    await mount("isolated");
    assert.equal(document.querySelectorAll(".ide-tab").length, 0);
    assert.equal(draft("recovery", "second.nrs").content, "state second = 9;");
    disposeIDE();
    await mount("recovery");
    await until(() => activeTab("second.nrs"));
    assert.equal(dom.window.testEditor.model.getValue(), "state second = 9;");
    control("Save file").click();
    await until(() => !document.querySelector(".ide-dirty-dot"));
    assert.equal(files.get("second.nrs"), "state second = 9;");
    assert.equal(draft("recovery", "second.nrs"), null);
    const savedModel = dom.window.testEditor.model;
    savedModel.pushEditOperations([], [{ range: savedModel.getFullModelRange(), text: "state second = 99;" }], () => null);
    assert.equal(draft("recovery", "second.nrs").content, "state second = 99;");
    savedModel.undo();
    assert.equal(savedModel.getValue(), "state second = 9;");
    assert.equal(draft("recovery", "second.nrs"), null);
    try {
      storagePrototype.setItem = function (key, value) {
        if (key.startsWith("niral.ide.draft.")) throw new Error("Quota exceeded");
        return setItem.call(this, key, value);
      };
      dom.window.testEditor.model.setValue("state second = 10;");
      await until(() => document.querySelector(".ide-error")?.textContent.includes("Draft recovery could not be updated"));
      assert.equal(dom.window.testEditor.model.getValue(), "state second = 10;");
      assert.equal(dom.window.dispatchEvent(new dom.window.Event("beforeunload", { cancelable: true })), false);
    } finally { storagePrototype.setItem = setItem; }
    dom.window.testEditor.model.setValue("state second = 11;");
    assert.equal(draft("recovery", "second.nrs").content, "state second = 11;");
    const otherWindowDraft = { ...draft("recovery", "second.nrs"), content: "state second = 200;" };
    dom.window.localStorage.setItem(draftKey("recovery", "second.nrs"), JSON.stringify(otherWindowDraft));
    dom.window.testEditor.model.setValue("state second = 12;");
    await until(() => document.querySelector(".ide-error")?.textContent.includes("another IDE window"));
    assert.equal(dom.window.testEditor.model.getValue(), "state second = 12;");
    assert.deepEqual(draft("recovery", "second.nrs"), otherWindowDraft);
    closeTab("second.nrs");
    await until(() => modal().open);
    choice("Don't Save");
    await until(() => !tab("second.nrs"));
    assert.deepEqual(draft("recovery", "second.nrs"), otherWindowDraft);
    disposeIDE();
    for (const invalid of ["invalid JSON", JSON.stringify({ version: 2 }), JSON.stringify({ version: 1, path: "bad.nrs", content: 3 })]) {
      dom.window.localStorage.setItem(draftKey("invalid-draft", "bad.nrs"), invalid);
      await mount("invalid-draft");
      assert.match(document.querySelector(".ide-error").textContent, /saved drafts could not be read/);
      assert.equal(dom.window.localStorage.getItem(draftKey("invalid-draft", "bad.nrs")), invalid);
      assert.equal(document.querySelectorAll(".ide-tab").length, 0);
      disposeIDE();
    }
    files.clear();
    files.set("group/first.nrs", "state first = 1;");
    files.set("group/second.nrs", "state second = 2;");
    await mount("explorer");
    control("group").click();
    await until(() => control("group/first.nrs"));
    await open("group/second.nrs");
    await open("group/first.nrs");
    dom.window.testEditor.model.setValue(recoveredText);
    const mutationModal = () => document.querySelector('[aria-labelledby="ide-mutation-title"]');
    const startMutation = async (path, action) => {
      control(`Actions for ${path}`).click();
      await until(() => document.querySelector('[aria-label="File actions"]').open);
      api.flushSync(() => [...document.querySelector('[aria-label="File actions"]').querySelectorAll("button")].find(button => button.textContent === action).click());
      await until(() => mutationModal().open && !mutationModal().querySelector("input").disabled);
    };
    const fillMutation = async value => {
      const field = mutationModal().querySelector("input");
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(field, value);
      field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      await until(() => field.getAttribute("value") === value);
    };
    const cancelMutation = async () => {
      [...mutationModal().querySelectorAll("button")].find(button => button.textContent === "Cancel").click();
      await until(() => !mutationModal().open);
    };
    await startMutation("group", "Rename or move");
    assert.equal(dom.window.testEditor.options.readOnly, true);
    await fillMutation("moved");
    failMutation = true;
    assert.equal(mutationModal().querySelector('button[type="submit"]').disabled, false, mutationModal().outerHTML);
    assert.equal(mutationModal().querySelector("form").checkValidity(), true, mutationModal().outerHTML);
    mutationModal().querySelector('button[type="submit"]').click();
    try { await until(() => mutationModal().querySelector('[role="alert"]')); }
    catch (failure) { assert.fail(`${failure.message} ${mutationModal().outerHTML}`); }
    assert.equal(files.has("group/first.nrs"), true);
    assert.equal(draft("explorer", "group/first.nrs").content, recoveredText);
    await cancelMutation();
    assert.equal(dom.window.testEditor.options.readOnly, false);
    failMutation = false;
    await startMutation("group", "Rename or move");
    await fillMutation("moved");
    mutationModal().querySelector('button[type="submit"]').click();
    await until(() => !mutationModal().open && activeTab("moved/first.nrs") && control("Actions for moved"));
    assert.equal(dom.window.testEditor.model.getValue(undefined, true), recoveredText);
    assert.equal(draft("explorer", "group/first.nrs"), null);
    assert.equal(draft("explorer", "moved/first.nrs").content, recoveredText);
    assert.ok(tab("moved/second.nrs"));
    control("Save file").click();
    await until(() => !draft("explorer", "moved/first.nrs"));
    assert.equal(files.get("moved/first.nrs"), recoveredText);
    dom.window.testEditor.model.setValue("state retained = 9;");
    await startMutation("moved", "Delete");
    await cancelMutation();
    assert.equal(files.has("moved/first.nrs"), true);
    await startMutation("moved", "Delete");
    assert.equal(mutationModal().querySelector('button[type="submit"]').disabled, true);
    await fillMutation("moved");
    mutationModal().querySelector('button[type="submit"]').click();
    await until(() => !mutationModal().open && !tab("moved/second.nrs"));
    assert.equal(files.has("moved/first.nrs"), false);
    assert.equal(dom.window.testEditor.model.getValue(), "state retained = 9;");
    const savedBeforeDelete = writes.length;
    control("Save file").click();
    await until(() => document.querySelector(".ide-error")?.textContent.includes("deleted from disk"));
    assert.equal(writes.length, savedBeforeDelete);
    disposeIDE();
    files.set("remaining.nrs", "state remaining = 1;");
    await mount("explorer");
    await until(() => activeTab("moved/first.nrs"));
    assert.equal(dom.window.testEditor.model.getValue(), "state retained = 9;");
    disposeIDE();
    files.clear();
    files.set("first.nrs", "state first = 1;");
    files.set("second.nrs", "state second = 2;");
    await mount("workspace-tools");
    await open("first.nrs");
    const firstModel = dom.window.testEditor.model;
    const fill = (label, value) => api.flushSync(() => {
      const field = document.querySelector(`[aria-label="${label}"]`);
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(field, value);
      field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    control("Workspace search").click();
    await until(() => views("workspace-tools").sidebar === "search");
    fill("Search saved files", "second");
    await until(() => document.querySelector('.ide-result[title="second.nrs:1:7"]'));
    document.querySelector('.ide-result[title="second.nrs:1:7"]').click();
    await until(() => activeTab("second.nrs") && dom.window.testEditor.selection?.startColumn === 7);
    assert.equal(dom.window.testEditor.selection.endColumn, 13);
    files.set("second.nrs", "state external = 5;");
    document.querySelector('.ide-result[title="second.nrs:1:7"]').click();
    await until(() => document.querySelector(".ide-error")?.textContent.includes("Search result changed"));
    delaySearch = true;
    fill("Search saved files", "first");
    await until(() => releaseSearch);
    fill("Search saved files", "no match");
    delaySearch = false;
    releaseSearch();
    await until(() => document.querySelector(".ide-workspace-search").textContent.includes("0 matches"));
    assert.equal(document.querySelectorAll(".ide-workspace-search .ide-result").length, 0);
    control("Match case").click();
    control("Match whole word").click();
    fill("Path contains", "routes/");
    await until(() => searches.at(-1).get("pathFilter") === "routes/");
    assert.equal(searches.at(-1).get("matchCase"), "true");
    assert.equal(searches.at(-1).get("wholeWord"), "true");
    control("Clear search").click();
    await until(() => !document.querySelector('[aria-label="Search saved files"]').value);
    const mark = { startLineNumber: 1, endLineNumber: 1, startColumn: 7, endColumn: 12, message: "Example error", severity: 8, source: "test", code: "TEST" };
    const otherModel = api.monaco.editor.createModel("other", "plaintext", api.monaco.Uri.parse("file:/other-project/outside.nrs"));
    api.monaco.editor.setModelMarkers(otherModel, "test", [mark]);
    api.monaco.editor.setModelMarkers(firstModel, "test", [mark]);
    await until(() => dom.window.testPanel.problemCount === 1);
    [...document.querySelectorAll(".ide-menu button")].find(button => button.textContent === "Problems").click();
    await until(() => document.querySelector(".ide-problem"));
    document.querySelector(".ide-problem").click();
    await until(() => activeTab("first.nrs") && dom.window.testEditor.selection.endColumn === 12);
    fill("Filter problems", "absent");
    assert.equal(document.querySelectorAll(".ide-problem").length, 0);
    fill("Filter problems", "Example");
    assert.equal(document.querySelectorAll(".ide-problem").length, 1);
    const severity = document.querySelector('[aria-label="Problem severity"]');
    api.flushSync(() => { severity.value = "4"; severity.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
    assert.equal(document.querySelectorAll(".ide-problem").length, 0);
    closeTab("first.nrs");
    await until(() => dom.window.testPanel.problemCount === 0);
    otherModel.dispose();
    fill("Filter problems", "");
    api.flushSync(() => { severity.value = "all"; severity.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
    files.set("unopened.nrs", "state invalid = ;");
    const publishWorkspace = revision => api.flushSync(() => dom.window.testLanguage.onWorkspace({ checked: 3, total: 3, checking: false, files: [{ path: "unopened.nrs", diagnostics: [{ ...mark, path: "unopened.nrs", revision }] }] }));
    publishWorkspace(`disk:${files.get("unopened.nrs")}`);
    assert.equal(dom.window.testPanel.problemCount, 1);
    const checksBeforeRefresh = dom.window.testCheckCount || 0;
    control("Refresh project problems").click();
    assert.equal(dom.window.testCheckCount, checksBeforeRefresh + 1);
    files.set("unopened.nrs", "state changed = ;");
    document.querySelector(".ide-problem").click();
    await until(() => document.querySelector(".ide-error")?.textContent.includes("diagnostic changed on disk"));
    assert.equal(tab("unopened.nrs"), null);
    publishWorkspace(`disk:${files.get("unopened.nrs")}`);
    document.querySelector(".ide-problem").click();
    await until(() => activeTab("unopened.nrs"));
    await until(() => dom.window.testPanel.problemCount === 0);
    closeTab("unopened.nrs");
    await until(() => dom.window.testPanel.problemCount === 1);
    api.flushSync(() => dom.window.testLanguage.onWorkspace({ files: [], checked: 3, total: 3, checking: false }));
    await until(() => activeTab("second.nrs"));
    const focus = () => dom.window.dispatchEvent(new dom.window.Event("focus"));
    const exactExternal = "\uFEFFstate external = 6;\r\n";
    files.set("second.nrs", exactExternal);
    focus();
    await until(() => dom.window.testEditor.model.getValue(undefined, true) === exactExternal);
    assert.equal(document.querySelector(".ide-dirty-dot"), null);
    assert.equal(draft("workspace-tools", "second.nrs"), null);
    delayChanges = true;
    files.set("second.nrs", "state stale = 7;");
    focus();
    await until(() => releaseChanges);
    dom.window.testEditor.model.setValue("state retained = 8;");
    delayChanges = false;
    releaseChanges();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(dom.window.testEditor.model.getValue(), "state retained = 8;");
    focus();
    await until(() => document.querySelector(".ide-error")?.textContent.includes("Editor changes were retained"));
    const writesBeforeConflict = writes.length;
    control("Save file").click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(writes.length, writesBeforeConflict);
    assert.equal(draft("workspace-tools", "second.nrs").content, "state retained = 8;");
    control("Reload file from disk").click();
    await until(() => dom.window.testEditor.model.getValue() === "state stale = 7;");
    dom.window.testEditor.model.setValue("state ownSave = 9;");
    releaseChanges = undefined;
    delayChanges = true;
    files.set("second.nrs", "state transient = 10;");
    focus();
    await until(() => releaseChanges);
    files.set("second.nrs", "state stale = 7;");
    await until(() => !control("Save file").disabled);
    control("Save file").click();
    await until(() => files.get("second.nrs") === "state ownSave = 9;");
    delayChanges = false;
    releaseChanges();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(dom.window.testEditor.model.getValue(), "state ownSave = 9;");
    assert.equal(document.querySelector(".ide-dirty-dot"), null);
    files.delete("second.nrs");
    focus();
    await until(() => document.querySelector(".ide-error")?.textContent.includes("unavailable on disk"));
    assert.equal(draft("workspace-tools", "second.nrs").content, "state ownSave = 9;");
    assert.ok(diskChecks.every(batch => batch.length <= 16));
    disposeIDE();
    await mount("workspace-tools");
    await until(() => activeTab("second.nrs"));
    assert.equal(dom.window.testEditor.model.getValue(), "state ownSave = 9;");
    assert.equal(dom.window.testPanel.view, "problems");
    assert.equal(views("workspace-tools").sidebar, "search");
    disposeIDE();
    files.set("settings.niral", "<style>.item { color: red; }</style>");
    let formats = 0;
    let rejectFormatting = false;
    dom.window.testFormat = async model => {
      if (model.getLanguageId() !== "niral") return false;
      formats++;
      if (rejectFormatting) throw new Error("Formatter unavailable");
      return false;
    };
    await mount("settings");
    control("Editor settings").click();
    const settingsDialog = document.querySelector('[aria-labelledby="ide-settings-title"]');
    assert.equal(settingsDialog.open, true);
    assert.equal(dom.window.testEditor.options.fontSize, 13);
    const toggleSetting = label => api.flushSync(() => [...settingsDialog.querySelectorAll("label")].find(element => element.textContent === label).querySelector("input").click());
    const selectSetting = (label, value) => api.flushSync(() => {
      const field = settingsDialog.querySelector(`[aria-label="${label}"]`);
      field.value = value;
      field.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    toggleSetting("Format Niral CSS on open");
    toggleSetting("Detect indentation from file");
    toggleSetting("Word wrap");
    toggleSetting("Format on paste");
    toggleSetting("Format on type");
    selectSetting("Tab size", "4");
    selectSetting("Indentation", "tabs");
    fill("Font size", "18");
    assert.equal(dom.window.testEditor.options.fontSize, 18);
    assert.equal(dom.window.testEditor.options.lineHeight, 27);
    assert.equal(dom.window.testEditor.options.wordWrap, "off");
    assert.equal(dom.window.testEditor.options.formatOnPaste, true);
    assert.equal(dom.window.testEditor.options.formatOnType, true);
    control("Close editor settings").click();
    await open("settings.niral");
    assert.equal(formats, 0);
    assert.equal(dom.window.testEditor.model.getOptions().tabSize, 4);
    assert.equal(dom.window.testEditor.model.getOptions().insertSpaces, false);
    assert.equal(control("Save file").disabled, true);
    control("Editor settings").click();
    selectSetting("Tab size", "8");
    assert.equal(dom.window.testEditor.model.getOptions().tabSize, 8);
    assert.equal(control("Save file").disabled, true);
    toggleSetting("Format Niral CSS on save");
    control("Close editor settings").click();
    dom.window.testEditor.model.setValue("<style>.item { color: blue; }</style>");
    await until(() => !control("Save file").disabled);
    rejectFormatting = true;
    const writesBeforeFormatting = writes.length;
    control("Save file").click();
    await until(() => document.querySelector(".ide-error")?.textContent.includes("Formatter unavailable"));
    assert.equal(writes.length, writesBeforeFormatting);
    assert.ok(document.querySelector(".ide-dirty-dot"));
    rejectFormatting = false;
    control("Save file").click();
    await until(() => writes.length > writesBeforeFormatting);
    assert.equal(formats, 2);
    disposeIDE();
    await mount("settings");
    await until(() => activeTab("settings.niral"));
    assert.equal(formats, 2);
    assert.equal(dom.window.testEditor.options.fontSize, 18);
    assert.equal(dom.window.testEditor.model.getOptions().tabSize, 8);
    control("Editor settings").click();
    control("Reset editor settings").click();
    await until(() => dom.window.testEditor.options.fontSize === 13);
    assert.equal(dom.window.testEditor.options.wordWrap, "on");
    assert.deepEqual(JSON.parse(dom.window.localStorage.getItem("niral.ide.editor-settings")).settings, defaultEditorSettings);
    assert.equal(control("Save file").disabled, true);
    disposeIDE();
    files.set("first.nrs", "state first = 8;\nstate extra = 9;");
    files.set("tests/sample.test.js", "test('sample', () => {\n  throw Error('failure');\n});");
    await mount("workbench");
    await open("first.nrs");
    const keptEditor = dom.window.testEditor;
    const keptModel = keptEditor.model;
    control("Local history").click();
    await until(() => document.querySelector(".history-timeline button"));
    const compare = async () => {
      dom.window.testDiff = null;
      document.querySelector(".history-timeline button").click();
      await until(() => dom.window.testDiff?.report);
    };
    await compare();
    assert.equal(dom.window.testDiff.original, files.get("first.nrs"));
    assert.equal(dom.window.testDiff.modified, historyVersion.content);
    api.flushSync(() => dom.window.testDiff.report([{ originalStartLineNumber: 1, originalEndLineNumber: 1, modifiedStartLineNumber: 1, modifiedEndLineNumber: 1 }]));
    api.flushSync(() => document.querySelector(".history-hunks input").click());
    [...document.querySelectorAll(".ide-tools button")].find(button => button.textContent === "Restore selected (1)").click();
    const restoreDialog = () => document.querySelector('dialog[aria-label="Restore history into editor"]');
    const confirmRestore = async () => { await until(() => restoreDialog().open); [...restoreDialog().querySelectorAll("button")].find(button => button.textContent === "Restore").click(); };
    await confirmRestore();
    await until(() => keptModel.getValue() === "state first = 1;\nstate extra = 9;");
    assert.equal(files.get("first.nrs"), "state first = 8;\nstate extra = 9;");
    keptModel.undo();
    assert.equal(keptModel.getValue(), files.get("first.nrs"));
    await compare();
    keptModel.setValue("state newer = 10;");
    control("Restore entire version").click();
    await confirmRestore();
    await until(() => document.querySelector(".workbench-error")?.textContent.includes("editor changed"));
    assert.equal(keptModel.getValue(), "state newer = 10;");
    await compare();
    files.set("first.nrs", "state external = 11;");
    control("Restore entire version").click();
    await confirmRestore();
    await until(() => document.querySelector(".workbench-error")?.textContent.includes("file changed"));
    assert.equal(keptModel.getValue(), "state newer = 10;");
    control("Reload file from disk").click();
    await until(() => keptModel.getValue() === files.get("first.nrs"));
    await compare();
    control("Restore entire version").click();
    await confirmRestore();
    await until(() => keptModel.getValue() === historyVersion.content);
    keptModel.undo();
    assert.equal(keptModel.getValue(), files.get("first.nrs"));
    control("Live preview").click();
    await until(() => document.querySelector('iframe[title="Project preview"]'));
    const frame = document.querySelector('iframe[title="Project preview"]');
    assert.equal(frame.src, "http://localhost:59999/");
    assert.equal(frame.sandbox?.contains?.("allow-top-navigation") || frame.getAttribute("sandbox").includes("allow-top-navigation"), false);
    let handshake;
    frame.contentWindow.postMessage = (message, origin) => { handshake = { message, origin }; };
    frame.dispatchEvent(new dom.window.Event("load"));
    await until(() => handshake);
    assert.equal(handshake.origin, "http://localhost:59999");
    const receive = (source, origin, data) => dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source, origin, data: { ...handshake.message, ...data } }));
    const selection = keptEditor.selection;
    receive(frame.contentWindow, "http://evil.test", { location: { path: "first.nrs", line: 2, column: 1 } });
    receive(dom.window, handshake.origin, { location: { path: "first.nrs", line: 2, column: 1 } });
    receive(frame.contentWindow, handshake.origin, { channel: "wrong-channel", location: { path: "first.nrs", line: 2, column: 1 } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(keptEditor.selection, selection);
    receive(frame.contentWindow, handshake.origin, { ready: true, pathname: "/" });
    receive(frame.contentWindow, handshake.origin, { location: { path: "first.nrs", line: 1, column: 3 } });
    await until(() => keptEditor.selection?.startColumn === 3);
    assert.equal(dom.window.testEditor, keptEditor);
    assert.equal(keptEditor.model, keptModel);
    control("Tests").click();
    await until(() => document.querySelector(".workbench-test-row"));
    assert.equal(testActions.length, 0);
    control("Run test sample fails").click();
    await until(() => testActions.length === 1);
    assert.deepEqual(JSON.parse(JSON.stringify(testActions[0])), { action: "run", file: "sample.test.js", testId: "sample.test.js:0" });
    document.querySelector(".workbench-test-row .workbench-row").click();
    await until(() => document.querySelector(".workbench-detail .workbench-source"));
    document.querySelector(".workbench-detail .workbench-source").click();
    await until(() => activeTab("tests/sample.test.js") && keptEditor.selection?.startLineNumber === 2);
    control("Run file tests/sample.test.js").click();
    await until(() => testActions.length === 2);
    assert.equal(testActions[1].testId, undefined);
    control("Server inspector").click();
    await until(() => document.querySelector('[aria-label="Requests"] button'));
    document.querySelector('[aria-label="Requests"] button').click();
    await until(() => document.querySelector(".workbench-detail h3")?.textContent === "sample");
    document.querySelector(".workbench-check input").click();
    await until(() => document.querySelector(".workbench-warning"));
    assert.equal(inspectorActions.length, 0);
    [...document.querySelectorAll(".workbench-warning button")].find(button => button.textContent === "Enable capture").click();
    await until(() => inspectorActions.length === 1 && document.querySelector(".workbench-detail pre"));
    assert.equal(inspectorActions[0].capture, true);
    await until(() => views("workbench").toolView === "inspector");
    disposeIDE();
    dom.window.localStorage.setItem("niral.ide.di.settings", JSON.stringify({ mode: "collapsed", width: 380, readOnly: false, agent: false }));
    await mount("workbench");
    await until(() => document.querySelector('[aria-label="Server and RPC inspector"]'));
    assert.equal(views("workbench").toolView, "inspector");
    await open("first.nrs");
    const diEditor = dom.window.testEditor;
    const diModel = diEditor.model;
    const diOriginal = diModel.getValue();
    const beforeDIWrites = writes.length;
    control("Open DI panel").click();
    await until(() => document.querySelector('.di-panel[data-mode="docked"]'));
    assert.equal(document.querySelector(".di-heading h2").textContent, "Chat");
    assert.equal(control("Threads").getAttribute("role"), "tab");
    assert.equal(control("Conversation").getAttribute("aria-selected"), "true");
    assert.equal(control("Toggle DI panel").querySelector(".di-mark").textContent, "Di");
    assert.ok(document.querySelector(".di-composer").contains(document.querySelector('[aria-label="DI mode"]')));
    assert.ok(document.querySelector(".di-composer").contains(control("Select DI model")));
    assert.equal(document.querySelector('[aria-label="DI mode"]').value, "agent");
    for (const value of [undefined, null, {}, { readOnly: false }, { width: 440, readOnly: false }, { readOnly: false, agent: false }]) {
      const normalized = api.normalizeDISettings(value);
      assert.equal(normalized.version, 2);
      assert.equal(normalized.agent, true);
      assert.equal(normalized.readOnly, false);
    }
    assert.equal(api.normalizeDISettings({ readOnly: true }).agent, false);
    assert.equal(api.normalizeDISettings({ readOnly: true }).readOnly, true);
    assert.equal(api.normalizeDISettings({ version: 2, readOnly: false, agent: false }).agent, false);
    assert.equal(api.normalizeDISettings({ readOnly: false, agent: true }).agent, true);
    api.flushSync(() => {
      const mode = document.querySelector('[aria-label="DI mode"]');
      Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set.call(mode, "edit");
      mode.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    let catalogueConfirmations = 0;
    dom.window.confirm = () => { catalogueConfirmations++; return true; };
    control("Select DI model").click();
    await until(() => control("Use model configured-fixture") && !control("Use model configured-fixture").disabled);
    assert.equal(document.querySelector('dialog[aria-label="DI settings"]').open, false);
    control("Use model configured-fixture").click();
    await until(() => !document.querySelector('[aria-label="DI model selection"]'));
    assert.equal(diProvider.config.model, "configured-fixture");
    const initialCatalogueRequests = diSettingsActions.filter(input => input.action === "models").length;
    control("Select DI model").click();
    await until(() => control("Use model fixture") && !control("Use model fixture").disabled);
    assert.equal(catalogueConfirmations, 1);
    assert.equal(diSettingsActions.filter(input => input.action === "models").length, initialCatalogueRequests);
    control("Close model list").click();
    diProvider.config.model = "fixture";
    api.flushSync(() => control("DI settings").click());
    const diDialog = document.querySelector('dialog[aria-label="DI settings"]');
    await until(() => diDialog.open && !diDialog.querySelector('button[type="submit"]').disabled && [...diDialog.querySelectorAll("input")].some(input => input.value === "fixture"));
    assert.equal(control("DI settings models").getAttribute("aria-selected"), "true");
    assert.equal(diDialog.querySelector(".di-advanced").open, false);
    api.flushSync(() => control("DI settings panel").click());
    assert.equal(diDialog.querySelector(".di-connections").hidden, true);
    const widthInput = document.querySelector('[aria-label="DI panel width"]');
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(widthInput, "520");
    widthInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    widthInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert.equal(diDialog.querySelector('input[type="checkbox"]').checked, false);
    await until(() => JSON.parse(dom.window.localStorage.getItem("niral.ide.di.settings"))?.width === 520);
    assert.equal(JSON.parse(dom.window.localStorage.getItem("niral.ide.di.settings")).readOnly, false);
    api.flushSync(() => control("DI settings models").click());
    const modelInput = [...diDialog.querySelectorAll("label")].find(label => label.textContent === "Exact model or deployment").querySelector("input");
    api.flushSync(() => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(modelInput, "configured-fixture");
      modelInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      modelInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    dom.window.confirm = () => true;
    diDialog.querySelector('button[type="submit"]').click();
    await until(() => !diDialog.open);
    assert.equal(diProvider.config.model, "configured-fixture");
    const savedDIProvider = structuredClone(diProvider);
    api.flushSync(() => control("DI settings").click());
    await until(() => diDialog.open && !diDialog.querySelector('button[type="submit"]').disabled);
    const diField = label => document.querySelector(`[aria-label="${label}"]`);
    assert.deepEqual([...diField("DI provider").options].map(option => option.textContent), ["OpenAI", "Anthropic", "Azure OpenAI", "AWS Bedrock", "Custom"]);
    const setDIField = (label, value) => api.flushSync(() => {
      const field = diField(label);
      const prototype = field.tagName === "SELECT" ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(field, value);
      field.dispatchEvent(new dom.window.Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    });
    setDIField("DI provider", "azure");
    setDIField("DI protocol", "chat-completions");
    setDIField("DI API base URL", "https://test.openai.azure.com/openai/v1");
    setDIField("DI API version", "preview");
    setDIField("DI API key", "fake-ui-azure-key");
    diDialog.querySelector('button[type="submit"]').click();
    await until(() => !diDialog.open);
    assert.equal(diSettingsActions.at(-1).config.protocol, "chat-completions");
    assert.equal(diSettingsActions.at(-1).config.apiVersion, "preview");
    api.flushSync(() => control("DI settings").click());
    await until(() => diDialog.open && !diDialog.querySelector('button[type="submit"]').disabled);
    assert.equal(diField("DI protocol").value, "chat-completions");
    assert.equal(diField("DI API version").value, "preview");
    assert.equal(diField("DI API base URL").value, "https://test.openai.azure.com/openai/v1");
    setDIField("DI provider", "openai");
    assert.equal(diField("DI output token budget").placeholder, "Provider default");
    assert.equal(diField("DI output token budget").type, "number");
    setDIField("DI provider", "anthropic");
    assert.match(diField("DI output token budget").placeholder, /4096/);
    setDIField("DI provider", "openai");
    assert.equal(diField("DI API key").type, "password");
    setDIField("DI API key", "fake-ui-api-key");
    setDIField("DI provider", "bedrock");
    assert.equal(diField("AWS secret access key").type, "password");
    assert.equal(diField("AWS session token").type, "password");
    assert.equal(diField("AWS secret access key").value, "");
    setDIField("AWS region", "us-east-1");
    setDIField("AWS access key ID", "AKIDEXAMPLE");
    setDIField("AWS secret access key", "fake-ui-aws-secret");
    setDIField("AWS session token", "fake-ui-session-token");
    setDIField("DI output token budget", "32768");
    diDialog.querySelector('button[type="submit"]').click();
    await until(() => !diDialog.open);
    assert.deepEqual(structuredClone(diSettingsActions.at(-1).credentials), { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake-ui-aws-secret", sessionToken: "fake-ui-session-token" });
    assert.equal(diSettingsActions.at(-1).config.model, "");
    assert.equal(diSettingsActions.at(-1).provider, "bedrock");
    assert.equal(diSettingsActions.at(-1).config.maxOutputTokens, 32768);
    assert.equal(diField("AWS secret access key").value, "");
    assert.ok(!JSON.stringify({ ...dom.window.localStorage }).includes("fake-ui"));
    api.flushSync(() => control("DI settings").click());
    await until(() => diDialog.open && !diDialog.querySelector('button[type="submit"]').disabled);
    assert.equal(diField("DI output token budget").value, "32768");
    setDIField("DI output token budget", "");
    diDialog.querySelector('button[type="submit"]').click();
    await until(() => !diDialog.open);
    assert.equal(Object.hasOwn(diSettingsActions.at(-1).config, "maxOutputTokens"), false);
    api.flushSync(() => control("DI settings").click());
    await until(() => diDialog.open && !diDialog.querySelector('button[type="submit"]').disabled);
    assert.equal(diField("DI output token budget").value, "");
    setDIField("AWS secret access key", "cancelled-secret");
    api.flushSync(() => control("Close DI settings").click());
    assert.equal(diField("AWS secret access key").value, "");
    diProvider = { ...savedDIProvider, activeProfile: "original", profiles: [{ id: "original", name: "Original", provider: "custom", config: savedDIProvider.config, credentialSource: "none", credentialAvailable: true }] };
    api.flushSync(() => control("DI settings").click());
    await until(() => diDialog.open && !diDialog.querySelector('button[type="submit"]').disabled && control("Edit connection Original"));
    const beforeDraft = diSettingsActions.length;
    api.flushSync(() => control("Add DI connection").click());
    assert.equal(diField("DI model ID").value, "");
    setDIField("DI connection name", "Second");
    setDIField("DI model ID", "second-model");
    setDIField("DI API key", "fake-second-ui-key");
    assert.equal(diSettingsActions.length, beforeDraft);
    diDialog.querySelector('button[type="submit"]').click();
    await until(() => !diDialog.open);
    assert.equal(diSettingsActions.at(-1).newProfile, true);
    assert.equal(diProvider.profiles.length, 2);
    assert.deepEqual(structuredClone(diProvider.profiles.find(item => item.id === "original").config), structuredClone(savedDIProvider.config));
    api.flushSync(() => control("DI settings").click());
    await until(() => diDialog.open && control("Edit connection Second") && !diDialog.querySelector('button[type="submit"]').disabled);
    assert.equal(diField("DI API key").placeholder, "Saved locally");
    assert.equal(control("Remove connection Second").disabled, true);
    const beforeEdit = diSettingsActions.length;
    api.flushSync(() => control("Edit connection Original").click());
    assert.equal(diField("DI model ID").value, savedDIProvider.config.model);
    assert.equal(diSettingsActions.length, beforeEdit);
    assert.equal(diProvider.config.model, "second-model");
    api.flushSync(() => control("Add DI connection").click());
    setDIField("DI API key", "cancelled-connection-key");
    api.flushSync(() => control("Close DI settings").click());
    assert.equal(diField("DI API key").value, "");
    assert.equal(diSettingsActions.length, beforeEdit);
    const beforeSavedPicker = diSettingsActions.filter(input => input.action === "models").length;
    control("Select DI model").click();
    await until(() => control("Use connection Original") && !control("Use connection Original").disabled);
    assert.equal(diSettingsActions.filter(input => input.action === "models").length, beforeSavedPicker);
    control("Use connection Original").click();
    await until(() => !document.querySelector('[aria-label="DI model selection"]'));
    assert.equal(diSettingsActions.at(-1).action, "activate-profile");
    assert.equal(diProvider.activeProfile, "original");
    api.flushSync(() => control("DI settings").click());
    await until(() => diDialog.open && control("Remove connection Second") && !control("Remove connection Second").disabled);
    control("Remove connection Second").click();
    await until(() => !control("Edit connection Second"));
    assert.equal(diProvider.profiles.length, 1);
    assert.equal(diProvider.activeProfile, "original");
    api.flushSync(() => control("Close DI settings").click());
    assert.ok(!JSON.stringify({ ...dom.window.localStorage }).includes("fake-second-ui-key"));
    diProvider = savedDIProvider;
    control("Expand DI panel").click();
    await until(() => document.querySelector('.ide-main[data-di-mode="expanded"]'));
    assert.equal(dom.window.testEditor, diEditor);
    assert.equal(diEditor.model, diModel);
    control("Restore DI panel").click();
    await until(() => document.querySelector('.ide-main[data-di-mode="docked"]'));
    const messageDI = value => {
      const textarea = document.querySelector('[aria-label="Message DI"]');
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(textarea, value);
      textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };
    messageDI("Update this source");
    control("Attach current editor snapshot").click();
    await until(() => document.querySelector(".di-attachment"));
    control("Collapse DI panel").click();
    await until(() => document.querySelector('.di-panel[data-mode="collapsed"]'));
    control("Open DI panel").click();
    await until(() => !control("Send to DI").disabled);
    assert.equal(document.querySelector('[aria-label="Message DI"]').value, "Update this source");
    dom.window.confirm = () => false;
    const catalogueRequests = () => diSettingsActions.filter(input => input.action === "models").length;
    const previousCatalogues = catalogueRequests();
    control("Select DI model").click();
    await until(() => document.querySelector('[aria-label="DI model selection"]') && !control("Refresh DI models").disabled);
    assert.equal(catalogueRequests(), previousCatalogues);
    catalogueConfirmations = 0;
    dom.window.confirm = () => { catalogueConfirmations++; return true; };
    failDIModels = true;
    control("Refresh DI models").click();
    await until(() => document.querySelector(".di-model-menu .di-error"));
    assert.match(document.querySelector(".di-model-menu .di-error").textContent, /Catalogue unavailable/);
    failDIModels = false;
    control("Refresh DI models").click();
    await until(() => control("Use model fixture") && !control("Use model fixture").disabled);
    assert.equal(catalogueConfirmations, 1);
    // The picker lists models directly; there is no search field to filter them.
    assert.equal(diField("Search DI models"), null);
    assert.ok(document.querySelector(".di-model-list button"));
    control("Use model fixture").click();
    await until(() => !document.querySelector('[aria-label="DI model selection"]'));
    assert.equal(document.querySelector('[aria-label="Message DI"]').value, "Update this source");
    assert.ok(document.querySelector(".di-attachment"));
    diProvider = { ...diProvider, revision: "externally-changed-di-settings" };
    control("Send to DI").click();
    await until(() => document.querySelector(".di-error")?.textContent.includes("DI settings changed") && !control("Send to DI").disabled);
    assert.equal(diActions.length, 0);
    assert.equal(document.querySelector('[aria-label="Message DI"]').value, "Update this source");
    const disclosures = [];
    dom.window.confirm = text => { disclosures.push(text); return true; };
    const diInput = document.querySelector('[aria-label="Message DI"]');
    for (const options of [{ shiftKey: true }, { isComposing: true }]) {
      const keyboard = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
      diInput.dispatchEvent(keyboard);
      assert.equal(keyboard.defaultPrevented, false);
      assert.equal(disclosures.length, 0);
    }
    diInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await until(() => document.querySelector('[aria-label="DI tool approval"]'));
    assert.equal(disclosures.length, 0);
    assert.equal(diActions[0].consent, true);
    assert.match(diActions[0].prompt, /Explicitly attached editor snapshot \(first.nrs\)/);
    assert.ok(diActions[0].prompt.includes(diOriginal));
    assert.equal(diActions[0].readOnly, false);
    [...document.querySelectorAll(".di-approval button")].find(button => button.textContent === "Deny").click();
    await until(() => !document.querySelector(".di-approval") && control("Send to DI"));
    assert.equal(diActions.at(-1).approved, false);
    messageDI("Propose an edit");
    await until(() => !control("Send to DI").disabled);
    control("Send to DI").click();
    await until(() => document.querySelector(".di-approval"));
    assert.equal(disclosures.length, 0);
    [...document.querySelectorAll(".di-approval button")].find(button => button.textContent === "Allow once").click();
    await until(() => document.querySelector(".di-proposal button"));
    const reviewDI = () => document.querySelector(".di-proposal button").click();
    diModel.setValue("state personal = 22;");
    reviewDI();
    await until(() => document.querySelector(".di-error")?.textContent.includes("unsaved edits"));
    assert.equal(diModel.getValue(), "state personal = 22;");
    diModel.setValue(diOriginal);
    reviewDI();
    await until(() => document.querySelector(".di-diff") && dom.window.testDiff.modified === "state proposed = 33;");
    assert.equal(dom.window.testDiff.modified, "state proposed = 33;");
    diModel.setValue("state changedDuringReview = 23;");
    const applyDI = () => [...document.querySelectorAll(".di-review button")].find(button => button.textContent === "Apply to editor").click();
    applyDI();
    await until(() => document.querySelector(".di-error")?.textContent.includes("editor changed"));
    assert.equal(diModel.getValue(), "state changedDuringReview = 23;");
    diModel.setValue(diOriginal);
    reviewDI();
    await until(() => !document.querySelector(".di-error") && !document.querySelector(".di-review button").disabled);
    applyDI();
    await until(() => diModel.getValue() === "state proposed = 33;");
    assert.equal(files.get("first.nrs"), diOriginal);
    assert.equal(writes.length, beforeDIWrites);
    diModel.undo();
    assert.equal(diModel.getValue(), diOriginal);
    await until(() => diActions.at(-1).status === "applied");
    diNewFile = true;
    messageDI("Create a NiralScript file");
    await until(() => !control("Send to DI").disabled);
    control("Send to DI").click();
    await until(() => document.querySelector(".di-approval"));
    [...document.querySelectorAll(".di-approval button")].find(button => button.textContent === "Allow once").click();
    await until(() => document.querySelector(".di-proposal button"));
    reviewDI();
    await until(() => document.querySelector(".di-diff"));
    assert.equal(files.has("new-di.nrs"), false);
    applyDI();
    await until(() => activeTab("new-di.nrs") && dom.window.testEditor.model.getValue() === "state created = 1;");
    assert.equal(files.get("new-di.nrs"), "");
    assert.equal(writes.length, beforeDIWrites);
    dom.window.testEditor.model.undo();
    assert.equal(dom.window.testEditor.model.getValue(), "");
    await until(() => diActions.at(-1).status === "applied");
    control("Collapse DI panel").click();
    await until(() => document.querySelector('.di-panel[data-mode="collapsed"]'));
    disposeIDE();
    await mount("workbench");
    assert.equal(document.querySelector(".di-panel").dataset.mode, "collapsed");
    assert.equal(document.querySelector(".ide-main").style.getPropertyValue("--di-width"), "520px");
    assert.equal(document.querySelector('[aria-label="DI mode"]').value, "edit");
    control("Open DI panel").click();
    await until(() => control("New DI chat") && !control("New DI chat").disabled);
    assert.ok(document.querySelector(".di-context").textContent.includes("Context"));
    control("New DI chat").click();
    await until(() => document.querySelector(".di-chat-heading > span").textContent === "New chat");
    assert.equal(document.querySelectorAll(".di-message").length, 0);
    control("Threads").click();
    await until(() => document.querySelector(".di-chat-open"));
    assert.equal(control("Threads").getAttribute("aria-selected"), "true");
    control("Threads").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    await until(() => control("Conversation").getAttribute("aria-selected") === "true");
    assert.equal(document.activeElement, control("Conversation"));
    control("Threads").click();
    await until(() => document.querySelector(".di-chat-open"));
    assert.equal(document.querySelector(".di-composer").hidden, true);
    const savedTitle = "Update this source";
    control(`Rename chat ${savedTitle}`).click();
    await until(() => document.querySelector('[aria-label="Chat title"]'));
    const titleInput = document.querySelector('[aria-label="Chat title"]');
    api.flushSync(() => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(titleInput, "Saved decisions");
      titleInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    control("Save chat title").click();
    await until(() => control("Open chat Saved decisions"));
    control("Open chat Saved decisions").click();
    await until(() => !document.querySelector(".di-history") && document.querySelectorAll(".di-message").length > 0);
    assert.equal(document.querySelector(".di-chat-heading > span").textContent, "Saved decisions");
    control("Threads").click();
    await until(() => control("Delete chat Saved decisions"));
    control("Delete chat Saved decisions").click();
    await until(() => document.querySelector(".di-history-empty")?.textContent === "No saved threads");
    control("Conversation").click();
    setDIField("DI mode", "agent");
    let agentConfirmations = 0;
    dom.window.confirm = () => { agentConfirmations++; return false; };
    const agentActions = diActions.length;
    const agentWrites = writes.length;
    async function sendAgent() {
      const actionCount = diActions.length;
      messageDI("Create or update the page");
      await until(() => !control("Send to DI").disabled);
      control("Send to DI").click();
      await until(() => diActions.length > actionCount && diActions.at(-1).action === "edit" && control("Send to DI") && !document.querySelector('[aria-label="Message DI"]').disabled);
    }
    await sendAgent();
    await until(() => activeTab(diAgentPath) && dom.window.testEditor.model.getValue() === "<h1>Agent page</h1>");
    assert.equal(files.get(diAgentPath), "<h1>Agent page</h1>");
    assert.equal(document.querySelector(".di-approval"), null);
    assert.equal(diActions.slice(agentActions).filter(action => action.action === "start").length, 1);
    assert.equal(diActions.slice(agentActions).filter(action => action.action === "edit").length, 1);
    assert.equal(writes.length, agentWrites);
    assert.ok(control(`Keep ${diAgentPath}`));
    assert.equal(control(`View changes ${diAgentPath}`).parentElement.querySelector("small").textContent, "Saved");
    assert.equal(control(`Review ${diAgentPath}`), null);
    control(`View changes ${diAgentPath}`).click();
    await until(() => document.querySelector(".di-diff"));
    assert.equal([...document.querySelectorAll(".di-review button")].some(button => button.textContent === "Apply to editor"), false);
    control(`Undo ${diAgentPath}`).click();
    await until(() => !files.has(diAgentPath) && !activeTab(diAgentPath));

    diAgentPath = "first.nrs";
    tab(diAgentPath).click();
    await until(() => activeTab(diAgentPath));
    const agentModel = dom.window.testEditor.model;
    const agentOriginal = files.get(diAgentPath);
    agentModel.setValue("state unsaved = 123;");
    await sendAgent();
    assert.equal(diActions.at(-1).approved, false);
    assert.equal(files.get(diAgentPath), agentOriginal);
    assert.equal(agentModel.getValue(), "state unsaved = 123;");
    assert.match(document.querySelector(".di-error").textContent, /unsaved edits/);
    agentModel.setValue(agentOriginal);
    await sendAgent();
    assert.equal(diActions.at(-1).approved, true);
    assert.equal(dom.window.testEditor.model, agentModel);
    assert.equal(agentModel.getValue(), "<h1>Agent page</h1>");
    assert.equal(files.get(diAgentPath), "<h1>Agent page</h1>");
    control(`Undo ${diAgentPath}`).click();
    await until(() => agentModel.getValue() === agentOriginal && files.get(diAgentPath) === agentOriginal);
    await sendAgent();
    control(`Keep ${diAgentPath}`).click();
    await until(() => !control(`Keep ${diAgentPath}`));
    assert.equal(files.get(diAgentPath), "<h1>Agent page</h1>");
    assert.equal(writes.length, agentWrites);

    diAgentPath = "draft-agent.nrs";
    dom.window.localStorage.setItem(draftKey("workbench", diAgentPath), JSON.stringify({ content: "state draft = 1;" }));
    await sendAgent();
    assert.equal(diActions.at(-1).approved, false);
    assert.equal(files.has(diAgentPath), false);
    assert.ok(dom.window.localStorage.getItem(draftKey("workbench", diAgentPath)));
    assert.equal(agentConfirmations, 0);
    diState = { ...diState, status: "running", partial: { id: "live", content: "Reading the route" }, progress: { type: "tool", name: "read_file" }, activity: [{ id: "read", name: "read_file", path: "routes/contact.niral", status: "running" }] };
    await until(() => document.querySelector('[aria-label="Live DI response"]')?.textContent.includes("Reading the route"));
    assert.match(document.querySelector('[aria-label="DI activity"]').textContent, /Read fileroutes\/contact.niralrunning/);
    assert.equal(document.querySelector(".di-progress").textContent, "Read file");
    diState.partial.content += " before editing.";
    diState.activity[0].status = "completed";
    diState.progress = { type: "preparing", name: "write_file" };
    await until(() => document.querySelector('[aria-label="Live DI response"]')?.textContent.includes("before editing."));
    assert.equal(document.querySelector(".di-progress").textContent, "Preparing: Save file");
    assert.match(document.querySelector('[aria-label="DI activity"]').textContent, /completed/);
    diState.status = "cancelled";
    await until(() => document.querySelector('[aria-label="Live DI response"]')?.textContent.includes("Interrupted"));
    assert.equal(document.querySelector(".di-progress"), null);
  } finally { disposeIDE?.(); dom.window.close(); }
});

test("DI Markdown formats responses without active HTML or remote images and copies exact code", async () => {
  const bundled = await build({
    stdin: { contents: 'import { createRoot } from "react-dom/client"; export { act } from "react"; import { MarkdownMessage, CopyText } from "./di-markdown.jsx"; let root; export function render(host, content) { root ??= createRoot(host); root.render(<><MarkdownMessage content={content} /><CopyText label="Copy response" getText={() => content} /></>); } export function dispose() { root?.unmount(); }', resolveDir: new URL("../client/", import.meta.url).pathname, loader: "jsx" },
    bundle: true, format: "iife", globalName: "markdownTest", write: false,
    tsconfig: new URL("../jsconfig.json", import.meta.url).pathname,
  });
  const dom = new JSDOM('<div id="root"></div>', { runScripts: "outside-only" });
  const document = dom.window.document;
  const channels = [];
  dom.window.MessageChannel = class extends MessageChannel {
    constructor() { super(); channels.push(this); }
  };
  const copied = [];
  Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async text => { copied.push(text); } } });
  dom.window.IS_REACT_ACT_ENVIRONMENT = true;
  const content = [
    "# Project Overview", "", "A **Niral** app with `<server>` and `load()`.", "",
    "| File | Route | Purpose |", "| --- | --- | --- |", "| `app.niral` | `/` | Home |", "",
    "## Key Details", "", "- Components", "  - Nested detail", "", "1. Build", "2. Run", "",
    "- [x] Reviewed", "", "> Quoted text", "", "---", "",
    "```js", "const value = '<safe>';", "```", "",
    "[Docs](https://example.com/docs) [Email](mailto:hello@example.com)", "",
    "[Unsafe](javascript:alert%281%29) [File](file:///etc/passwd) [App](/api/settings)", "",
    "![Remote](https://tracker.example/pixel) ![Data](data:image/svg+xml;base64,PHN2Zz4=)", "",
    '<script>globalThis.injected = true</script>', "",
    '<img src="https://tracker.example/raw" onerror="globalThis.injected = true">', "",
    '<iframe src="https://tracker.example/frame"></iframe>', "",
    '<a href="https://tracker.example/raw" onclick="globalThis.injected = true">Raw link</a>', "",
    "```unlisted_language", '<script>alert("literal")</script>', "```",
  ].join("\n");
  let api;
  try {
    dom.window.eval(bundled.outputFiles[0].text);
    api = dom.window.markdownTest;
    await api.act(async () => api.render(document.getElementById("root"), content));
    assert.equal(document.querySelector("h1").textContent, "Project Overview");
    assert.equal(document.querySelector("h2").textContent, "Key Details");
    assert.equal(document.querySelector("strong").textContent, "Niral");
    assert.equal(document.querySelector("p code").textContent, "<server>");
    assert.equal(document.querySelectorAll("table th").length, 3);
    assert.equal(document.querySelector("table td code").textContent, "app.niral");
    assert.equal(document.querySelector(".di-table-scroll").tabIndex, 0);
    assert.equal(document.querySelector("ul ul li").textContent, "Nested detail");
    assert.equal(document.querySelectorAll("ol li").length, 2);
    assert.equal(document.querySelector('input[type="checkbox"]').disabled, true);
    assert.ok(document.querySelector("blockquote"));
    assert.ok(document.querySelector("hr"));
    assert.equal(document.querySelector(".di-code-heading span").textContent, "js");
    assert.equal(document.querySelector("pre code").textContent, "const value = '<safe>';\n");
    assert.ok(document.querySelector("pre .hljs-keyword"));
    assert.equal(document.querySelectorAll("pre code")[1].textContent, '<script>alert("literal")</script>\n');
    assert.deepEqual([...document.querySelectorAll("a")].map(link => link.getAttribute("href")), ["https://example.com/docs", "mailto:hello@example.com"]);
    for (const link of document.querySelectorAll("a")) {
      assert.equal(link.target, "_blank");
      assert.equal(link.rel, "noopener noreferrer");
    }
    assert.equal(document.querySelectorAll("img, script, iframe, object, embed, [onclick], [onerror]").length, 0);
    assert.equal(dom.window.injected, undefined);
    assert.ok(document.querySelector(".di-image-alt"));
    await api.act(async () => document.querySelector('[aria-label="Copy code"]').click());
    assert.equal(copied[0], "const value = '<safe>';\n");
    assert.ok(document.querySelector('[aria-label="Copied"]'));
    const responseCopy = document.querySelector('[aria-label="Copy response"]');
    await api.act(async () => responseCopy.click());
    assert.equal(copied[1], content);
    dom.window.navigator.clipboard.writeText = async () => { throw new Error("Clipboard denied"); };
    await api.act(async () => responseCopy.click());
    assert.equal(responseCopy.getAttribute("aria-label"), "Copy failed");
  } finally {
    if (api) await api.act(async () => api.dispose());
    for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
    dom.window.close();
  }
});

test("project startup checkboxes preserve controlled state and respect pending actions", async () => {
  const bundled = await build({
    stdin: { contents: 'import { flushSync } from "react-dom"; import { mountProjectCards } from "./project-cards.jsx"; import { mountProjectDetails } from "./project-details.jsx"; export function render(cards, details, props) { flushSync(() => { mountProjectCards(cards, props.cards); mountProjectDetails(details, props.details); }); }', resolveDir: new URL("../client/", import.meta.url).pathname, loader: "js" },
    bundle: true, format: "iife", globalName: "preferencesTest", write: false,
    tsconfig: new URL("../jsconfig.json", import.meta.url).pathname,
  });
  const dom = new JSDOM('<div id="cards"></div><div id="details"></div>', { runScripts: "outside-only", pretendToBeVisual: true });
  const document = dom.window.document;
  const calls = [];
  const render = (autoStart, busy = false, status = "stopped") => {
    const project = { id: "sample", name: "Sample", path: "/fixture", language: "javascript", serverLanguage: "javascript", status, autoStart, requestedPort: 58099 };
    dom.window.preferencesTest.render(document.getElementById("cards"), document.getElementById("details"), {
      cards: { projects: [project], ports: new Map(), pending: new Set(busy ? [project.id] : []), onPortChange() {}, onAutoStartChange: (id, enabled) => calls.push({ id, enabled }) },
      details: { project, busy, port: "58099", onPortChange() {}, onError() {}, onAutoStartChange: enabled => calls.push({ id: project.id, enabled }) },
    });
  };
  const checkboxes = () => [...document.querySelectorAll('input[type="checkbox"]')];
  try {
    dom.window.eval(bundled.outputFiles[0].text);
    render(true);
    assert.equal(checkboxes().length, 2);
    for (const checkbox of checkboxes()) {
      assert.equal(checkbox.getAttribute("aria-label"), "Start Sample with Studio");
      assert.equal(checkbox.checked, true);
      assert.equal(checkbox.disabled, false);
      checkbox.click();
      assert.equal(checkbox.checked, true);
    }
    assert.deepEqual(calls, [{ id: "sample", enabled: false }, { id: "sample", enabled: false }]);
    render(false);
    for (const checkbox of checkboxes()) {
      assert.equal(checkbox.checked, false);
      checkbox.click();
    }
    assert.deepEqual(calls.slice(2), [{ id: "sample", enabled: true }, { id: "sample", enabled: true }]);
    for (const [autoStart, busy, status] of [[false, true, "stopped"], [true, false, "starting"], [true, false, "stopping"], [undefined, false, "stopped"]]) {
      render(autoStart, busy, status);
      for (const checkbox of checkboxes()) {
        assert.equal(checkbox.disabled, true);
        checkbox.click();
      }
    }
    assert.equal(calls.length, 4);
    render(false, false, "running");
    assert.ok(checkboxes().every(checkbox => !checkbox.checked && !checkbox.disabled));
  } finally { dom.window.close(); }
});

test("setup link survives a browser handoff and is cleared after authentication", async () => {
  const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  async function browser(address, signedIn = false, setupRequired = true) {
    const storage = new Map();
    const elements = new Map();
    const calls = [];
    let authenticated = signedIn;
    const context = createContext({
      location: new URL(address), URLSearchParams,
      sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
      history: { replaceState: (_, __, path) => { context.location = new URL(path, context.location); } },
      window: { addEventListener() {} },
      document: {
        querySelector(selector) {
          if (!elements.has(selector)) elements.set(selector, { value: "", elements: { confirmation: {}, password: {} }, classList: { toggle() {} }, addEventListener() {} });
          return elements.get(selector);
        },
        querySelectorAll: () => [],
      },
      fetch: async (path, options) => {
        calls.push({ path, options });
        return { ok: true, json: async () => path === "/api/status" ? { needsSetup: !authenticated && setupRequired, user: authenticated ? { username: "admin" } : null, platform: "darwin" } : [] };
      },
      EventSource: class { close() {} },
    });
    const loading = runInContext(source, context);
    runInContext("loadProjectForm = async () => {}; loadProjectCards = async () => {}; loadProjectDetails = async () => {};", context);
    await loading;
    assert.equal(elements.get("#loading").textContent, undefined);
    return { context, storage, elements, calls, login: async () => { authenticated = true; await runInContext("initialize()", context); } };
  }
  const first = await browser("http://127.0.0.1:5188/?view=setup#setup=test-setup-token");
  assert.equal(first.context.location.hash, "#setup=test-setup-token");
  const second = await browser(first.context.location.href);
  assert.equal(second.storage.get("setup"), "test-setup-token");
  assert.equal(second.elements.get("#auth-error").hidden, true);
  await second.login();
  assert.equal(second.context.location.hash, "");
  assert.equal(second.context.location.pathname, "/dashboard");
  assert.equal(second.context.location.search, "");
  assert.equal(second.storage.has("setup"), false);
  assert.equal(second.elements.get("#dashboard-page").hidden, false);
  assert.equal(second.elements.get("#settings-page").hidden, true);
  await runInContext('ports.set("port-check", ""); projectAction("port-check", "start")', second.context);
  assert.equal(runInContext('ports.has("port-check")', second.context), false);
  await runInContext('ports.set("port-check", "58099"); projectAction("port-check", "restart")', second.context);
  assert.equal(runInContext('ports.has("port-check")', second.context), false);
  const settings = await browser("http://127.0.0.1:5188/settings", true);
  await runInContext('ports.set("port-check", "58099"); projectAction("port-check", "auto-start", { enabled: false })', second.context);
  const autoStartCall = second.calls.find(call => call.path === "/api/projects/port-check/auto-start");
  assert.deepEqual(JSON.parse(autoStartCall.options.body), { enabled: false });
  assert.equal(runInContext('ports.get("port-check")', second.context), "58099");
  assert.equal(settings.context.location.pathname, "/settings");
  assert.equal(settings.elements.get("#settings-page").hidden, false);
  assert.equal(settings.elements.get("#dashboard-page").hidden, true);
  const guest = await browser("http://127.0.0.1:5188/settings", false, false);
  assert.equal(guest.context.location.pathname, "/login");
  assert.equal(guest.context.location.search, "?next=%2Fsettings");
  await guest.login();
  assert.equal(guest.context.location.pathname, "/settings");
  const create = await browser("http://127.0.0.1:5188/projects/new", true);
  assert.equal(create.context.location.pathname, "/projects/new");
  assert.equal(create.elements.get("#new-project-page").hidden, false);
  assert.equal(create.elements.get("#dashboard-page").hidden, true);
  assert.equal(create.elements.get("#settings-page").hidden, true);
  const createGuest = await browser("http://127.0.0.1:5188/projects/new", false, false);
  assert.equal(createGuest.context.location.search, "?next=%2Fprojects%2Fnew");
  await createGuest.login();
  assert.equal(createGuest.context.location.pathname, "/projects/new");
  const detailsPath = "/projects/00000000-0000-0000-0000-000000000000";
  const detailsGuest = await browser(`http://127.0.0.1:5188${detailsPath}`, false, false);
  assert.equal(detailsGuest.context.location.pathname, "/login");
  assert.equal(detailsGuest.context.location.search, `?next=${encodeURIComponent(detailsPath)}`);
  await detailsGuest.login();
  assert.equal(detailsGuest.context.location.pathname, detailsPath);
  assert.equal(detailsGuest.elements.get("#project-details-page").hidden, false);
  assert.equal(detailsGuest.elements.get("#dashboard-page").hidden, true);
  assert.equal(detailsGuest.context.document.title, "Project not found | Niral Studio");
});

test("local API protects setup, filesystem and processes, and exposes the project workflow", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-api-")));
  const launched = [];
  const studio = await startStudio({ dataDir: join(root, "state"), port: 0, launchProject: async (...args) => launched.push(args) });
  let cookie = "";
  const post = (path, value, origin = studio.origin) => fetch(studio.origin + path, { method: "POST", headers: { origin, "content-type": "application/json", cookie }, body: JSON.stringify(value) });
  try {
    await assert.rejects(startStudio({ dataDir: join(root, "state"), port: 0 }), /already running/);
    assert.equal((await fetch(studio.origin + "/api/projects")).status, 401);
    assert.equal((await fetch(studio.origin + "/api/directories")).status, 401);
    assert.equal((await fetch(studio.origin + "/api/projects/unknown/files")).status, 401);
    assert.equal((await fetch(studio.origin + "/api/projects/unknown/file-index")).status, 401);
    assert.equal((await fetch(studio.origin + "/api/projects/unknown/file?path=secret")).status, 401);
    assert.equal((await post("/api/projects/unknown/file/save", {})).status, 401);
    assert.equal((await post("/api/projects/unknown/lsp", {})).status, 401);
    assert.equal((await post("/api/projects/unknown/files/move", {})).status, 401);
    assert.equal((await post("/api/projects/unknown/files/delete", {})).status, 401);
    assert.equal((await post("/api/projects/unknown/files/changes", {})).status, 401);
    assert.equal((await fetch(studio.origin + "/api/projects/unknown/search?query=secret")).status, 401);
    assert.equal((await fetch(studio.origin + "/api/projects/unknown/files/inspect?path=notes.txt")).status, 401);
    assert.equal((await post("/api/projects/unknown/auto-start", { enabled: false })).status, 401);
    assert.equal((await post("/api/projects/unknown/delete", { confirmation: "unknown", path: root })).status, 401);
    const page = await fetch(studio.origin);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Niral Studio/);
    assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.match(page.headers.get("content-security-policy"), /worker-src 'self'/);
    assert.match(page.headers.get("content-security-policy"), /font-src 'self'/);
    assert.doesNotMatch(page.headers.get("content-security-policy"), /unsafe-inline|unsafe-eval|blob:|data:/);
    for (const path of ["/dashboard", "/settings", "/projects/new", "/projects/00000000-0000-0000-0000-000000000000", "/projects/00000000-0000-0000-0000-000000000000/ide", "/login", "/setup"]) {
      const route = await fetch(studio.origin + path);
      assert.equal(route.status, 200, path);
      assert.match(route.headers.get("content-type"), /text\/html/);
      const html = await route.text();
      assert.match(html, /id="workspace"/);
      const nonce = html.match(/name="style-nonce" content="([^"]+)"/)[1];
      assert.ok(route.headers.get("content-security-policy").includes(`'nonce-${nonce}'`));
      const policy = route.headers.get("content-security-policy");
      assert.match(policy, /(?:^|; )script-src 'self';/);
      assert.match(policy, /(?:^|; )style-src 'self' 'nonce-[^']+';/);
      assert.ok(policy.includes(`style-src-attr ${path.endsWith("/ide") ? "'unsafe-inline'" : "'none'"};`), path);
      assert.doesNotMatch(policy, /unsafe-eval|blob:|data:/);
      assert.ok(!html.includes("__STUDIO_STYLE_NONCE__"));
    }
    for (const path of ["/app.js", "/style.css", "/ide.js", "/ide.css", "/new-project.js", "/new-project.css", "/logo.png", "/favicon.png", "/icons/play.svg", "/icons/code-xml.svg", "/icons/settings.svg", "/monaco/codicon.ttf", ...["editor", "typescript", "html", "css", "json"].map(name => `/monaco/${name}.worker.js`)]) {
      const asset = await fetch(studio.origin + path);
      assert.equal(asset.status, 200, path);
      if (path.endsWith(".worker.js")) assert.match(asset.headers.get("content-type"), /text\/javascript/);
      if (path.endsWith(".ttf")) assert.equal(asset.headers.get("content-type"), "font/ttf");
      assert.ok((await asset.arrayBuffer()).byteLength > 0, path);
    }
    const forgedHostStatus = await new Promise((resolve, reject) => {
      get(studio.origin + "/api/status", { headers: { Host: "evil.example" } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    assert.equal(forgedHostStatus, 403);
    assert.equal((await post("/api/setup", {}, "https://evil.example")).status, 403);
    assert.equal((await fetch(studio.origin + "/api/setup", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403);
    assert.equal((await fetch(studio.origin + "/api/setup", { method: "POST", headers: { origin: studio.origin, "content-type": "text/plain" }, body: "{}" })).status, 400);
    const token = new URLSearchParams(new URL(studio.url).hash.slice(1)).get("setup");
    const setup = await post("/api/setup", { token, username: "admin", password: "test-password-123" });
    assert.equal(setup.status, 200);
    assert.match(setup.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
    cookie = setup.headers.get("set-cookie").split(";")[0];
    const status = await (await fetch(studio.origin + "/api/status", { headers: { cookie } })).json();
    assert.deepEqual(status.serverLanguages, ["javascript", "python", "ruby", "go"]);
    assert.equal((await post("/api/projects/create", { parent: root, name: "invalid-backend", serverLanguage: "rust" })).status, 400);
    const polyglot = await post("/api/projects/create", { parent: root, name: "python-app", language: "niralscript", serverLanguage: "python" });
    assert.equal(polyglot.status, 201);
    assert.equal((await polyglot.json()).serverLanguage, "python");
    assert.match(readFileSync(join(root, "python-app/routes/index.niral"), "utf8"), /<server lang="python">/);
    assert.equal((await post("/api/setup", { token, username: "other", password: "test-password-123" })).status, 403);
    const created = await post("/api/projects/create", { parent: root, name: "app" });
    assert.equal(created.status, 201);
    const project = await created.json();
    const fileApi = `/api/projects/${project.id}`;
    assert.equal(project.autoStart, true);
    assert.equal((await post(`${fileApi}/auto-start`, { enabled: false }, "https://evil.example")).status, 403);
    for (const enabled of [undefined, null, "false", 0]) {
      assert.equal((await post(`${fileApi}/auto-start`, { enabled })).status, 400);
      assert.equal(studio.projects.get(project.id).autoStart, true);
    }
    const preference = await post(`${fileApi}/auto-start`, { enabled: false });
    assert.equal(preference.status, 200);
    assert.equal((await preference.json()).autoStart, false);
    assert.equal(JSON.parse(readFileSync(join(root, "state/projects.json"), "utf8")).find(record => record.id === project.id).autoStart, false);
    assert.equal((await post(`${fileApi}/auto-start`, { enabled: true })).status, 200);
    assert.equal((await post(`${fileApi}/files/create`, { path: "notes.txt", kind: "file" })).status, 201);
    const indexed = await fetch(studio.origin + `${fileApi}/file-index`, { headers: { cookie } });
    assert.equal(indexed.status, 200);
    const index = await indexed.json();
    assert.ok(index.paths.includes("notes.txt"));
    assert.ok(index.paths.includes("routes/index.niral"));
    assert.equal(index.truncated, false);
    const file = await (await fetch(studio.origin + `${fileApi}/file?path=notes.txt`, { headers: { cookie } })).json();
    assert.equal(file.content, "");
    assert.equal((await post(`${fileApi}/file/save`, { ...file, content: "IDE saved" }, "https://evil.example")).status, 403);
    assert.equal((await post(`${fileApi}/file/save`, { ...file, content: "IDE saved" })).status, 200);
    assert.equal((await post(`${fileApi}/file/save`, { ...file, content: "stale" })).status, 409);
    assert.equal(readFileSync(join(project.path, "notes.txt"), "utf8"), "IDE saved");
    const searched = await fetch(studio.origin + `${fileApi}/search?query=IDE%20saved&matchCase=true`, { headers: { cookie } });
    assert.equal(searched.status, 200);
    assert.equal((await searched.json()).results[0].path, "notes.txt");
    assert.equal((await fetch(studio.origin + `${fileApi}/search?query=`, { headers: { cookie } })).status, 400);
    assert.equal((await post(`${fileApi}/files/changes`, { files: [file] }, "https://evil.example")).status, 403);
    const changes = await post(`${fileApi}/files/changes`, { files: [file] });
    assert.equal(changes.status, 200);
    assert.equal((await changes.json()).files[0].content, "IDE saved");
    const inspect = async path => (await fetch(studio.origin + `${fileApi}/files/inspect?path=${encodeURIComponent(path)}`, { headers: { cookie } })).json();
    const selection = await inspect("notes.txt");
    assert.equal((await post(`${fileApi}/files/move`, { ...selection, destination: "renamed.txt" }, "https://evil.example")).status, 403);
    writeFileSync(join(project.path, "notes.txt"), "Changed outside IDE");
    assert.equal((await post(`${fileApi}/files/move`, { ...selection, destination: "renamed.txt" })).status, 409);
    assert.equal((await post(`${fileApi}/files/move`, { ...await inspect("notes.txt"), destination: "renamed.txt" })).status, 200);
    const renamed = await inspect("renamed.txt");
    assert.equal((await post(`${fileApi}/files/delete`, { ...renamed, confirmation: "wrong" })).status, 400);
    assert.equal((await post(`${fileApi}/files/delete`, { ...renamed, confirmation: "renamed.txt" })).status, 200);
    writeFileSync(join(project.path, "symbols.nrs"), "state count = 1;");
    const document = { client: "http-test", action: "sync", path: "symbols.nrs", version: 1, content: "state changed = 2;" };
    assert.equal((await post(`${fileApi}/lsp`, document, "https://evil.example")).status, 403);
    assert.equal((await post(`${fileApi}/lsp`, { ...document, action: "exit" })).status, 400);
    assert.equal((await post(`${fileApi}/lsp`, { ...document, path: "../outside.nrs" })).status, 400);
    assert.equal((await post(`${fileApi}/lsp`, document)).status, 200);
    const suggestions = await post(`${fileApi}/lsp`, { ...document, action: "completion", position: { line: 0, character: 10 } });
    assert.equal(suggestions.status, 200);
    assert.ok((await suggestions.json()).result.some(item => item.label === "changed"));
    assert.equal(readFileSync(join(project.path, "symbols.nrs"), "utf8"), "state count = 1;");
    assert.equal((await fetch(studio.origin + `${fileApi}/file?path=../state/auth.json`, { headers: { cookie } })).status, 400);
    assert.equal((await post(`/api/projects/${project.id}/vscode`, {})).status, 200);
    assert.deepEqual(launched, [["vscode", project.path]]);
    const started = await post(`/api/projects/${project.id}/start`, { port: 0 });
    assert.equal(started.status, 200);
    assert.equal((await started.json()).status, "running");
    const restarted = await post(`/api/projects/${project.id}/restart`, { port: 0 });
    assert.equal(restarted.status, 200);
    assert.equal((await restarted.json()).status, "running");
    assert.equal((await post(`/api/projects/${project.id}/stop`, {})).status, 200);
    const deletionPath = `/api/projects/${project.id}/delete`;
    const confirmation = { confirmation: project.name, path: project.path };
    assert.equal((await post(deletionPath, confirmation, "https://evil.example")).status, 403);
    assert.equal((await fetch(studio.origin + deletionPath, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(confirmation) })).status, 403);
    for (const input of [{}, { confirmation: project.name }, { ...confirmation, confirmation: "wrong" }, { ...confirmation, path: root }]) {
      assert.equal((await post(deletionPath, input)).status, 400);
      assert.ok(existsSync(project.path));
    }
    assert.equal((await post(deletionPath, confirmation)).status, 200);
    assert.equal(existsSync(project.path), false);
    assert.equal(studio.projects.list().some(record => record.id === project.id), false);
    await post("/api/logout", {});
    assert.equal((await fetch(studio.origin + "/api/projects", { headers: { cookie } })).status, 401);
    assert.equal((await post("/api/login", { username: "admin", password: "test-password-123" })).status, 200);
  } finally { await studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test("occupied Studio port falls back, shutdown stops managed projects and startup resumes them", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-shutdown-")));
  const first = await startStudio({ dataDir: join(root, "first"), port: 0 });
  let second;
  try {
    second = await startStudio({ dataDir: join(root, "second"), port: Number(new URL(first.origin).port) });
    assert.notEqual(first.origin, second.origin);
    const project = await first.projects.create({ parent: root, name: "shutdown-check" });
    const running = await first.projects.start(project.id);
    const response = await fetch(`http://127.0.0.1:${running.port}`);
    assert.equal(response.status, 200);
    await response.text();
    await first.close();
    await assert.rejects(fetch(`http://127.0.0.1:${running.port}`));
    await assert.rejects(first.projects.start(project.id), /shutting down/);
    const reopened = await startStudio({ dataDir: join(root, "first"), port: 0 });
    try {
      await reopened.ready;
      assert.equal(reopened.projects.get(project.id).status, "running");
      assert.equal(reopened.projects.get(project.id).port, running.port);
      assert.equal((await fetch(`http://127.0.0.1:${running.port}`)).status, 200);
    }
    finally { await reopened.close(); }
    const interrupted = await startStudio({ dataDir: join(root, "first"), port: 0 });
    await interrupted.close();
    await interrupted.ready;
    assert.equal(interrupted.projects.get(project.id).status, "stopped");
    await assert.rejects(fetch(`http://127.0.0.1:${running.port}`));
  } finally { await first.close(); await second?.close(); rmSync(root, { recursive: true, force: true }); }
});
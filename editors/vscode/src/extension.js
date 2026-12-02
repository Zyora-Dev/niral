/**
 * Niral VS Code extension — a ZERO-DEPENDENCY LSP client.
 *
 * Spawns `niral lsp` (stdio) and bridges it to the VS Code API by hand:
 * diagnostics, completions and hover. No vscode-languageclient, no
 * node_modules — the extension is a single file, like the framework it
 * serves.
 */

const vscode = require("vscode");
const { spawn } = require("node:child_process");
const { DIViewProvider } = require("./di-view");
const { existsSync } = require("node:fs");
const path = require("node:path");

let proc = null;
let nextId = 1;
const pending = new Map(); // id → resolve
let diagnostics = null;
let output = null;
let status = null;
const languages = ["niral", "niralscript"];

function log(line) {
  output?.appendLine(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
}

let lastStatus = { icon: "circle-outline", tooltip: "Niral" };

function setStatus(icon, tooltip) {
  if (icon) lastStatus = { icon, tooltip };
  if (!status) return;
  status.text = `$(${lastStatus.icon}) Niral`;
  status.tooltip = lastStatus.tooltip;
  const active = vscode.window.activeTextEditor;
  const relevant = active && languages.includes(active.document.languageId);
  if (relevant && vscode.workspace.getConfiguration("niral").get("showStatusBar", true)) status.show();
  else status.hide();
}

function findServer() {
  const configured = vscode.workspace.getConfiguration("niral").get("serverPath");
  if (configured && existsSync(configured)) return configured;
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const candidates = [
      path.join(folder.uri.fsPath, "node_modules", "niral", "bin", "niral.js"),
      path.join(folder.uri.fsPath, "niral", "bin", "niral.js"),
      path.join(folder.uri.fsPath, "..", "niral", "bin", "niral.js"),
      path.join(folder.uri.fsPath, "bin", "niral.js"),
    ];
    for (const c of candidates) if (existsSync(c)) return c;
  }
  return null;
}

function send(msg) {
  if (!proc?.stdin.writable) return false;
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  proc.stdin.write(body);
  return true;
}

function request(method, params) {
  const id = nextId++;
  if (!send({ jsonrpc: "2.0", id, method, params })) return Promise.resolve(null);
  return new Promise((resolve) => {
    pending.set(id, resolve);
    setTimeout(() => {
      if (pending.delete(id)) resolve(null);
    }, 3000);
  });
}

const notifyServer = (method, params) => send({ jsonrpc: "2.0", method, params });

function onServerMessage(msg) {
  if (msg.id !== undefined && pending.has(msg.id)) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg.result ?? null);
    return;
  }
  if (msg.method === "textDocument/publishDiagnostics") {
    const { uri, diagnostics: items } = msg.params;
    diagnostics.set(
      vscode.Uri.parse(uri),
      items.map((d) => {
        const range = new vscode.Range(
          d.range.start.line, d.range.start.character,
          d.range.end.line, d.range.end.character
        );
        const diag = new vscode.Diagnostic(range, d.message, vscode.DiagnosticSeverity.Error);
        diag.source = d.source ?? "niral";
        if (d.code) diag.code = d.code;
        if (d.relatedInformation) diag.relatedInformation = d.relatedInformation.map(info => new vscode.DiagnosticRelatedInformation(
          new vscode.Location(vscode.Uri.parse(info.location.uri), new vscode.Range(
            info.location.range.start.line, info.location.range.start.character,
            info.location.range.end.line, info.location.range.end.character
          )), info.message
        ));
        return diag;
      })
    );
  }
}

function attachReader(stream) {
  let buf = Buffer.alloc(0);
  stream.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const len = Number(buf.slice(0, headerEnd).toString("utf8").match(/Content-Length:\s*(\d+)/i)?.[1]);
      const start = headerEnd + 4;
      if (!Number.isFinite(len) || buf.length < start + len) return;
      const body = buf.slice(start, start + len).toString("utf8");
      buf = buf.slice(start + len);
      try {
        onServerMessage(JSON.parse(body));
      } catch {
        /* ignore malformed frames */
      }
    }
  });
}

function syncDoc(doc, isOpen) {
  if (!languages.includes(doc.languageId)) return;
  const uri = doc.uri.toString();
  if (isOpen) {
    notifyServer("textDocument/didOpen", { textDocument: { uri, languageId: doc.languageId, version: doc.version, text: doc.getText() } });
  } else {
    notifyServer("textDocument/didChange", {
      textDocument: { uri, version: doc.version },
      contentChanges: [{ text: doc.getText() }],
    });
  }
}

function stopServer() {
  pending.clear();
  diagnostics?.clear();
  const dying = proc;
  proc = null;
  try {
    dying?.kill();
  } catch {
    /* already gone */
  }
}

function startServer() {
  stopServer();

  if (!vscode.workspace.isTrusted) {
    log("Workspace is not trusted — the language server stays off.");
    setStatus("shield", "Niral: trust this workspace to enable diagnostics and completions.");
    return;
  }

  const serverPath = findServer();
  if (!serverPath) {
    log("Could not find the niral CLI. Set `niral.serverPath` to <niral>/bin/niral.js.");
    setStatus("warning", "Niral: CLI not found. Highlighting and snippets still work — set `niral.serverPath` for diagnostics and completions.");
    return;
  }

  log(`Starting language server: ${serverPath}`);
  setStatus("loading~spin", "Niral: starting the language server…");

  proc = spawn(process.execPath, [serverPath, "lsp"], { stdio: ["pipe", "pipe", "pipe"] });
  const started = proc;
  attachReader(proc.stdout);
  proc.stderr.on("data", (chunk) => log(String(chunk).trimEnd()));
  proc.on("error", (err) => {
    if (proc !== started) return;
    log(`Failed to start: ${err.message}`);
    setStatus("error", `Niral: the language server failed to start — ${err.message}`);
  });
  proc.on("exit", (code) => {
    if (proc !== started) return;
    proc = null;
    log(`Language server exited with code ${code}.`);
    setStatus("error", "Niral: the language server stopped. Run “Niral: Restart Language Server”.");
  });

  const config = vscode.workspace.getConfiguration("niral");
  request("initialize", {
    processId: process.pid, capabilities: {},
    workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map(folder => ({ uri: folder.uri.toString(), name: folder.name })),
    initializationOptions: {
      niralscriptGlobals: config.get("niralscriptGlobals", []),
      niralscriptStrictTypes: config.get("niralscriptStrictTypes", false),
    },
  }).then(() => {
    if (proc !== started) return;
    notifyServer("initialized", {});
    setStatus("check", `Niral: language server ready.\n${serverPath}`);
    for (const doc of vscode.workspace.textDocuments) syncDoc(doc, true);
  });
}

/** Guided provider setup. The key goes to SecretStorage, never to settings. */
async function configureDI(context) {
  const presets = [
    { label: "OpenAI", detail: "Responses, bearer auth", protocol: "responses", baseURL: "https://api.openai.com/v1", auth: "bearer" },
    { label: "Anthropic", detail: "Messages, x-api-key", protocol: "anthropic", baseURL: "https://api.anthropic.com/v1", auth: "x-api-key", apiVersion: "2023-06-01" },
    { label: "Azure OpenAI", detail: "Responses, api-key", protocol: "responses", baseURL: "", auth: "api-key" },
    { label: "Custom", detail: "Any compatible endpoint", protocol: "chat-completions", baseURL: "", auth: "bearer" },
  ];
  const preset = await vscode.window.showQuickPick(presets, { title: "Niral DI — provider", placeHolder: "Choose a provider" });
  if (!preset) return;

  const baseURL = await vscode.window.showInputBox({
    title: "API base URL",
    prompt: "Without the final /responses, /chat/completions or /messages path.",
    value: preset.baseURL,
    ignoreFocusOut: true,
    validateInput: value => {
      if (!value?.trim()) return "An API base URL is required.";
      try {
        const url = new URL(value);
        if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return "HTTPS is required except on loopback.";
      } catch { return "Enter a valid URL."; }
      return null;
    },
  });
  if (!baseURL) return;

  const model = await vscode.window.showInputBox({
    title: "Model or deployment",
    prompt: "The exact name. Nothing is substituted for you.",
    ignoreFocusOut: true,
    validateInput: value => (value?.trim() ? null : "A model name is required."),
  });
  if (!model) return;

  let apiVersion = preset.apiVersion ?? "";
  if (preset.label === "Azure OpenAI" || preset.label === "Custom") {
    const answer = await vscode.window.showInputBox({
      title: "API version",
      prompt: "Azure deployments are version-pinned, for example 2025-04-01-preview. Leave empty if your endpoint does not need one.",
      value: apiVersion,
      ignoreFocusOut: true,
    });
    if (answer === undefined) return;
    apiVersion = answer.trim();
  }

  const key = await vscode.window.showInputBox({
    title: "API key",
    prompt: "Stored in VS Code's encrypted secret storage, never in settings or your project.",
    password: true,
    ignoreFocusOut: true,
  });
  if (key === undefined) return;

  const config = vscode.workspace.getConfiguration("niral.di");
  const target = vscode.ConfigurationTarget.Global;
  await config.update("protocol", preset.protocol, target);
  await config.update("baseURL", baseURL.trim(), target);
  await config.update("model", model.trim(), target);
  await config.update("auth", preset.auth, target);
  await config.update("apiVersion", apiVersion, target);
  if (key) await context.secrets.store("niral.di.apiKey", key);

  vscode.window.showInformationMessage(`Niral DI configured: ${preset.label} / ${model.trim()}.`);
}

function activate(context) {
  diagnostics = vscode.languages.createDiagnosticCollection("niral");
  output = vscode.window.createOutputChannel("Niral");
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = "niral.showOutput";
  context.subscriptions.push(diagnostics, output, status);

  // DI chat sidebar. The agent engine comes from the project's niral install,
  // so the extension itself stays dependency-free.
  const di = new DIViewProvider(context, log);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("niral.di.chat", di, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("niral.di.focus", () => vscode.commands.executeCommand("niral.di.chat.focus")),
    vscode.commands.registerCommand("niral.di.clear", () => { di.session?.clear(); }),
    vscode.commands.registerCommand("niral.di.configure", () => configureDI(context)),
    vscode.commands.registerCommand("niral.restartServer", () => startServer()),
    vscode.commands.registerCommand("niral.showOutput", () => output.show(true)),
    vscode.commands.registerCommand("niral.openDocs", () =>
      vscode.env.openExternal(vscode.Uri.parse("https://niral.site"))),
    vscode.window.onDidChangeActiveTextEditor(() => setStatus()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("niral")) startServer();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => startServer())
  );

  startServer();

  // document lifecycle → server
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => syncDoc(doc, true)),
    vscode.workspace.onDidChangeTextDocument((e) => syncDoc(e.document, false)),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (languages.includes(doc.languageId)) {
        notifyServer("textDocument/didClose", { textDocument: { uri: doc.uri.toString() } });
      }
    })
  );

  // completions
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      languages,
      {
        async provideCompletionItems(doc, position) {
          const items = await request("textDocument/completion", {
            textDocument: { uri: doc.uri.toString() },
            position: { line: position.line, character: position.character },
          });
          return (items ?? []).map((it) => {
            const item = new vscode.CompletionItem(it.label, (it.kind ?? 1) - 1);
            item.detail = it.detail;
            if (it.insertTextFormat === 2) item.insertText = new vscode.SnippetString(it.insertText);
            else if (it.insertText) item.insertText = it.insertText;
            return item;
          });
        },
      },
      "{", "#", ":", "@", "$", "<", " "
    )
  );

  // hover
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(languages, {
      async provideHover(doc, position) {
        const res = await request("textDocument/hover", {
          textDocument: { uri: doc.uri.toString() },
          position: { line: position.line, character: position.character },
        });
        if (!res?.contents?.value) return null;
        return new vscode.Hover(new vscode.MarkdownString(res.contents.value));
      },
    })
  );

  context.subscriptions.push(vscode.languages.registerDefinitionProvider("niralscript", {
    async provideDefinition(doc, position) {
      const result = await request("textDocument/definition", {
        textDocument: { uri: doc.uri.toString() }, position: { line: position.line, character: position.character },
      });
      if (!result) return null;
      return new vscode.Location(vscode.Uri.parse(result.uri), new vscode.Range(
        result.range.start.line, result.range.start.character, result.range.end.line, result.range.end.character
      ));
    },
  }));
}

function deactivate() {
  stopServer();
}

module.exports = { activate, deactivate };

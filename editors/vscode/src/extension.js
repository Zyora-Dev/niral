/**
 * Niral DI — a coding agent in the sidebar.
 *
 * The agent engine is the `niral-di` package, bundled with this extension, so
 * DI works in any project whether or not it uses Niral. Language support for
 * `.niral` and `.nrs` lives in the separate Niral extension; registering it
 * here too would give anyone with both installed duplicate grammars.
 */

const vscode = require("vscode");
const { DIViewProvider } = require("./di-view");

let output;

function log(line) {
  output?.appendLine(line);
}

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
  output = vscode.window.createOutputChannel("Niral DI");
  context.subscriptions.push(output);

  const di = new DIViewProvider(context, log);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("niral.di.chat", di, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("niral.di.focus", () => vscode.commands.executeCommand("niral.di.chat.focus")),
    vscode.commands.registerCommand("niral.di.clear", () => { di.session?.clear(); }),
    vscode.commands.registerCommand("niral.di.configure", () => configureDI(context)),
  );
}

function deactivate() {}

module.exports = { activate, deactivate };

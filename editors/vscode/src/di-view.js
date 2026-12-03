/**
 * The DI chat sidebar.
 *
 * A webview with no bundler and no dependencies: the HTML, CSS and client
 * script are inline, themed with VS Code's own CSS variables so the panel
 * matches whatever theme the user runs.
 */

const vscode = require("vscode");
const { DISession } = require("./di-session");

const TOOL_LABELS = {
  list_files: "List files", search_files: "Search files", read_file: "Read file",
  check_file: "Check file", patch_file: "Edit file", write_file: "Save file",
  get_diagnostics: "Check problems", run_tests: "Run tests", security_check: "Security review",
  get_runtime_errors: "Check runtime errors", git_status: "Git status", git_diff: "Review changes",
  git_log: "Read history", delegate: "Research sub-task", run_command: "Run command",
  search_web: "Search web", fetch_webpage: "Fetch page", read_github: "Read GitHub repo", delete_file: "Delete file", move_file: "Move file", create_directory: "Create folder",
};

/** Tools that change the project always ask, whatever the mode. */
const WRITE_TOOLS = new Set(["write_file", "patch_file", "create_directory", "delete_file", "move_file", "run_tests", "run_command"]);
/**
 * Creating and editing are one decision: a user who allows DI to write a file
 * means the edit that follows it too, and being asked again for patch_file
 * after allowing write_file is noise, not consent.
 */
const EDIT_TOOLS = new Set(["write_file", "patch_file", "create_directory"]);
/**
 * Losing work is not like making it. These ask every time, whatever was
 * allowed before, because a standing grant is exactly what makes an
 * accidental delete unrecoverable.
 */
const ALWAYS_ASK = new Set(["delete_file", "move_file"]);

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

class DIViewProvider {
  constructor(context, log) {
    this.context = context;
    this.log = log;
    this.view = null;
    this.session = null;
    // The approval question currently shown in the chat, if any.
    this.pendingApproval = null;
    // Tools the user chose to stop being asked about, for this session only.
    this.alwaysAllow = new Set();
  }

  get root() {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  }

  post(message) {
    this.view?.webview.postMessage(message);
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = this.html(view.webview);

    view.webview.onDidReceiveMessage(async message => {
      try {
        if (message.type === "send") await this.send(message.prompt, message.readOnly === true, message.effort);
        else if (message.type === "cancel") this.session?.cancel();
        else if (message.type === "clear") { this.attachment = null; this.pendingApproval?.finish(false); this.session?.clear(); this.post({ type: "cleared" }); }
        else if (message.type === "detach") { this.attachment = null; }
        else if (message.type === "approvalResult") this.resolveApproval(message.id, message.decision);
        else if (message.type === "configure") await vscode.commands.executeCommand("niral.di.configure");
        else if (message.type === "effort") this.log(`DI effort: ${message.effort}`);
        else if (message.type === "threads") this.postThreads();
        else if (message.type === "newThread") { this.session_(this.root)?.newThread(); this.postThread(); }
        else if (message.type === "openThread") { if (this.session_(this.root)?.open(message.id)) this.postThread(); }
        else if (message.type === "deleteThread") { this.session_(this.root)?.remove(message.id); this.postThread(); }
        else if (message.type === "attach") await this.attach();
        else if (message.type === "pickModel") await this.pickModel();
        else if (message.type === "openSettings") await vscode.commands.executeCommand("workbench.action.openSettings", "niral.di");
        else if (message.type === "ready") { this.postStatus(); if (this.root) this.postThread(); }
      } catch (failure) {
        this.post({ type: "error", message: String(failure?.message ?? failure).slice(0, 400) });
      }
    });
  }

  postStatus() {
    const config = vscode.workspace.getConfiguration("niral.di");
    this.post({ type: "status", model: config.get("model") || "", root: this.root });
  }

  /** Switch model without re-entering the endpoint or key. */
  async pickModel() {
    const config = vscode.workspace.getConfiguration("niral.di");
    if (!config.get("baseURL")) { await vscode.commands.executeCommand("niral.di.configure"); this.postStatus(); return; }
    const recent = config.get("recentModels") || [];
    const current = config.get("model") || "";
    // The × removes a remembered name without selecting it, so a typo does
    // not sit in the list forever.
    const remove = { iconPath: new vscode.ThemeIcon("close"), tooltip: "Forget this model" };
    const items = [
      ...recent.filter(name => name !== current).map(name => ({ label: name, description: "recent", buttons: [remove] })),
      { label: "$(edit) Enter a model name…", alwaysShow: true },
      { label: "$(gear) Reconfigure provider…", alwaysShow: true },
    ];
    if (current) items.unshift({ label: current, description: "current", picked: true });

    const choice = await new Promise(resolve => {
      const pick = vscode.window.createQuickPick();
      pick.title = "Niral DI — model";
      pick.placeholder = current || "Choose a model";
      pick.items = items;
      let settled = false;
      const close = value => { if (settled) return; settled = true; pick.hide(); resolve(value); };
      pick.onDidTriggerItemButton(async event => {
        const name = event.item.label;
        const kept = (vscode.workspace.getConfiguration("niral.di").get("recentModels") || []).filter(x => x !== name);
        await vscode.workspace.getConfiguration("niral.di").update("recentModels", kept, vscode.ConfigurationTarget.Global);
        // Drop the row in place: reopening the picker to redraw it would lose
        // the user's position in a list they are still reading.
        pick.items = pick.items.filter(item => item.label !== name);
      });
      pick.onDidAccept(() => close(pick.selectedItems[0]));
      pick.onDidHide(() => close(undefined));
      pick.show();
    });
    if (!choice) return;
    if (choice.label.includes("Reconfigure provider")) { await vscode.commands.executeCommand("niral.di.configure"); this.postStatus(); return; }

    let model = choice.label;
    if (choice.label.includes("Enter a model name")) {
      const entered = await vscode.window.showInputBox({
        title: "Model or deployment",
        prompt: "The exact name, as your provider spells it. Nothing is substituted for you.",
        // Empty: this is for adding a model, and prefilling the current one
        // means editing a name rather than typing a new one.
        value: "", ignoreFocusOut: true,
        validateInput: value => (value?.trim() ? null : "A model name is required."),
      });
      if (!entered) return;
      model = entered.trim();
    }
    const target = vscode.ConfigurationTarget.Global;
    await config.update("model", model, target);
    await config.update("recentModels", [model, ...recent.filter(name => name !== model)].slice(0, 8), target);
    this.postStatus();
  }

  async isConfigured() {
    const config = vscode.workspace.getConfiguration("niral.di");
    return Boolean(config.get("model") && config.get("baseURL") && await this.context.secrets.get("niral.di.apiKey"));
  }

  /** Read provider settings, failing with an actionable message when unset. */
  async settings() {
    const config = vscode.workspace.getConfiguration("niral.di");
    const baseURL = config.get("baseURL");
    const model = config.get("model");
    if (!baseURL || !model) throw new Error("DI is not configured. Run “Niral DI: Configure provider”.");
    const apiVersion = (config.get("apiVersion") || "").trim();
    if (!apiVersion && /\.(?:openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)\b/.test(baseURL)) {
      throw new Error("Azure endpoints need an API version, for example 2025-04-01-preview. Set `niral.di.apiVersion`, or re-run “Niral DI: Configure provider”.");
    }
    const auth = config.get("auth") || "bearer";
    const credential = auth === "none" ? undefined : await this.context.secrets.get("niral.di.apiKey");
    if (auth !== "none" && !credential) throw new Error("No API key is stored. Run “Niral DI: Configure provider”.");
    return {
      credential,
      config: {
        serverPath: vscode.workspace.getConfiguration("niral").get("serverPath"),
        provider: {
          protocol: config.get("protocol") || "chat-completions",
          baseURL, model, auth,
          ...(apiVersion ? { apiVersion } : {}),
          ...(config.get("maxOutputTokens") ? { maxOutputTokens: config.get("maxOutputTokens") } : {}),
        },
      },
    };
  }

  /** Saved per workspace folder, so two projects keep separate conversations. */
  storageKey(root) { return `niral.di.threads:${root}`; }

  session_(root) {
    if (this.session && this.session.root === root) return this.session;
    this.session = new DISession({
      root,
      log: this.log,
      emit: message => this.post(message),
      confirm: (call, signal) => this.approve(call, signal),
      onPersist: state => {
        // Conversations outlive the window; a storage failure must not fail a run.
        this.context.workspaceState.update(this.storageKey(root), state)
          .then(undefined, failure => this.log(`DI history could not be saved: ${failure?.message ?? failure}`));
      },
    });
    this.session.restore(this.context.workspaceState.get(this.storageKey(root)));
    return this.session;
  }

  postThreads() {
    const session = this.root ? this.session_(this.root) : null;
    this.post({ type: "threads", threads: session ? session.list() : [] });
  }

  /** Replay a thread's saved exchanges into the view. */
  postThread() {
    const session = this.root ? this.session_(this.root) : null;
    this.post({ type: "thread", history: session ? session.history : [], title: session?.thread?.title ?? "" });
    this.postThreads();
  }

  /** Ask before anything that changes the project, or anything unrecognised. */
  /**
   * Ask the user to approve a tool call, inline in the chat.
   *
   * A modal dialog over the editor reads as an alarm, which is wrong for an
   * agent that asks constantly. The request is shown above the composer with
   * the exact command or path, so the answer is given in the same place the
   * work is happening.
   */
  async approve(call, signal) {
    if (signal.aborted) return false;
    const config = vscode.workspace.getConfiguration("niral.di");

    let detail = null;
    let note = "";
    if (call.name === "run_command") {
      const command = String(call.arguments?.command ?? "");
      let plan = null;
      try { plan = this.session?.engine?.classifyCommand?.(command) ?? null; } catch { plan = null; }
      // Routine installs and read-only commands may run directly; anything
      // else, and everything destructive, is the user's decision.
      if (plan?.allowed && config.get("autoApproveSafeCommands") !== false) return !signal.aborted;
      if (this.alwaysAllow.has(`run_command:${command}`)) return !signal.aborted;
      detail = command;
      note = plan?.destructive
        ? `Destructive: ${plan.reason}`
        : plan?.reason
          ? `Stopped for review: ${plan.reason}`
          : "Runs with your own account's permissions.";
    } else {
      if (config.get("autoApproveReads") !== false && !WRITE_TOOLS.has(call.name)) return true;
      // Deleting and moving ask every time: no earlier answer carries over.
      if (!ALWAYS_ASK.has(call.name)) {
        const grant = EDIT_TOOLS.has(call.name) ? "edit" : call.name;
        if (this.alwaysAllow.has(grant)) return !signal.aborted;
      }
      detail = typeof call.arguments?.path === "string" ? call.arguments.path : JSON.stringify(call.arguments ?? {}).slice(0, 200);
      if (ALWAYS_ASK.has(call.name)) note = "Deleting and moving always ask, even in Agent mode.";
    }

    const granted = await this.ask({
      id: call.id ?? String(Date.now()),
      name: call.name,
      label: TOOL_LABELS[call.name] ?? call.name,
      detail,
      note,
      // Offering a standing grant that would be ignored is a false promise.
      offerAlways: !ALWAYS_ASK.has(call.name),
    }, signal);
    return granted && !signal.aborted;
  }

  /** Post one approval request and wait for the answer from the chat. */
  ask(request, signal) {
    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        this.pendingApproval = null;
        signal.removeEventListener("abort", onAbort);
        this.post({ type: "approvalResolved", id: request.id });
        resolve(value);
      };
      const onAbort = () => finish(false);
      // A cancelled run must not leave the chat waiting on a question.
      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingApproval = { id: request.id, name: request.name, detail: request.detail, finish };
      this.post({ type: "approval", request });
    });
  }

  /** The chat answered an approval request. */
  resolveApproval(id, decision) {
    const pending = this.pendingApproval;
    if (!pending || pending.id !== id) return;
    if (decision === "always" && !ALWAYS_ASK.has(pending.name)) {
      // Remembered for this session only, so a broad grant cannot outlive it.
      // Creating and editing share one grant; a command remembers only itself.
      this.alwaysAllow.add(
        pending.name === "run_command" ? `run_command:${pending.detail}`
          : EDIT_TOOLS.has(pending.name) ? "edit"
            : pending.name,
      );
    }
    pending.finish(decision === "allow" || decision === "always");
  }

  /** Attach a file: text and PDFs become prompt text, images travel as images. */
  async attach() {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false, openLabel: "Attach to DI",
      filters: {
        "Text and source": ["txt", "md", "json", "csv", "tsv", "log", "yml", "yaml", "xml", "html", "css", "sql", "js", "mjs", "cjs", "ts", "jsx", "tsx", "niral", "nrs", "py", "rb", "go", "sh"],
        PDF: ["pdf"],
        Images: ["png", "jpg", "jpeg", "gif", "webp"],
      },
    });
    const uri = picked?.[0];
    if (!uri) return;

    const name = uri.path.split("/").pop();
    const extension = (name.split(".").pop() || "").toLowerCase();
    const bytes = await vscode.workspace.fs.readFile(uri);
    if (bytes.byteLength > 20 * 1024 * 1024) throw new Error("Attach a file of 20 MB or less.");

    const imageTypes = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
    if (imageTypes[extension]) {
      if (bytes.byteLength > 7 * 1024 * 1024) throw new Error("Attach an image of 7 MB or less.");
      this.attachment = { kind: "image", name, mediaType: imageTypes[extension], data: Buffer.from(bytes).toString("base64") };
      this.post({ type: "attached", name, kind: "image" });
      return;
    }

    let content;
    if (extension === "pdf") {
      const engine = await this.session_(this.root)?.prepare(vscode.workspace.getConfiguration("niral").get("serverPath"));
      if (!engine?.extractPdfText) throw new Error("This Niral version cannot read PDFs. Update the project's niral package.");
      content = engine.extractPdfText(Buffer.from(bytes)).text;
    } else {
      content = Buffer.from(bytes).toString("utf8");
      if (content.includes("\u0000")) throw new Error("That file is not readable as text. Attach a text, source or PDF file.");
    }
    content = content.trim();
    if (!content) throw new Error("That file has no readable text.");
    const limit = 192 * 1024;
    const truncated = Buffer.byteLength(content) > limit;
    if (truncated) content = `${content.slice(0, limit / 2)}\n\n[attachment truncated]`;
    this.attachment = { kind: extension === "pdf" ? "pdf" : "file", name, content };
    this.post({ type: "attached", name, kind: this.attachment.kind, truncated });
  }

  async send(prompt, readOnly, effort) {
    const root = this.root;
    if (!root) throw new Error("Open a folder before using DI.");
    const { config, credential } = await this.settings();
    const session = this.session_(root);
    const attachments = this.attachment ? [this.attachment] : [];
    this.attachment = null;
    await session.send({ prompt, config, credential, readOnly, effort, attachments });
  }

  html(webview) {
    const nonce = require("node:crypto").randomBytes(16).toString("base64");
    const labels = JSON.stringify(TOOL_LABELS).replace(/</g, "\\u003c");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>
  * { box-sizing: border-box; }
  :root { --niral-gold: #f2b544; --niral-gold-dim: #f2b54426; }
  body {
    margin: 0; padding: 0; display: flex; flex-direction: column; height: 100vh;
    font-family: var(--vscode-font-family); font-size: var(--vscode-font-size);
    color: var(--vscode-foreground); background: var(--vscode-sideBar-background);
  }
  /* Header: identity on the left, model and settings on the right. */
  #head {
    flex: none; display: flex; align-items: center; gap: 8px;
    padding: 8px 10px; border-bottom: 1px solid var(--vscode-panel-border);
  }
  .brand { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; }
  .brand .mark {
    display: inline-flex; align-items: center; justify-content: center;
    width: 18px; height: 18px; border-radius: 5px;
    background: var(--niral-gold); color: #15092a;
    font-size: 10px; font-weight: 700; letter-spacing: -.02em;
  }
  .icon-button {
    display: inline-flex; align-items: center; justify-content: center;
    width: 22px; height: 22px; flex: none; padding: 0; border: none; border-radius: 4px;
    background: transparent; color: var(--vscode-icon-foreground, var(--vscode-foreground));
    cursor: pointer; opacity: .75;
  }
  .icon-button:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground); }
  .icon-button svg { width: 13px; height: 13px; }
  #threadlist {
    flex: none; max-height: 45%; overflow-y: auto; padding: 6px;
    border-bottom: 1px solid var(--vscode-panel-border);
    background: var(--vscode-sideBar-background);
  }
  #threadlist[hidden] { display: none; }
  .thread {
    display: flex; align-items: center; gap: 8px; width: 100%;
    padding: 7px 9px; border: none; border-radius: 6px; cursor: pointer;
    font: inherit; font-size: 12px; text-align: left;
    color: var(--vscode-foreground); background: transparent;
  }
  .thread:hover { background: var(--vscode-list-hoverBackground); }
  .thread[aria-current="true"] { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .thread .title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .thread .count { font-size: 10.5px; opacity: .65; flex: none; }
  .thread .remove { flex: none; width: 18px; height: 18px; border: none; border-radius: 4px; background: transparent; color: inherit; cursor: pointer; opacity: 0; }
  .thread:hover .remove { opacity: .7; }
  .thread .remove:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground); }
  .thread-empty { padding: 10px; font-size: 12px; color: var(--vscode-descriptionForeground); }
  #log { flex: 1; overflow-y: auto; padding: 14px 14px 10px; scrollbar-width: thin; }
  .turn { margin-bottom: 20px; }
  .turn > .who {
    font-size: 10px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase;
    color: var(--vscode-descriptionForeground); margin-bottom: 7px; opacity: .8;
  }
  /* The question reads as a card so it is clearly distinct from the answer. */
  .assistant > .who { color: var(--niral-gold); opacity: 1; }
  .user .body {
    padding: 9px 11px; border-radius: 7px;
    background: var(--vscode-textBlockQuote-background);
    border: 1px solid var(--vscode-panel-border);
    white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55;
  }
  .assistant .body { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.65; }
  .assistant .body > span + pre, .assistant .body > pre + span { margin-top: 2px; }
  .assistant .body code {
    padding: 1.5px 5px; border-radius: 4px;
    background: var(--vscode-textCodeBlock-background);
    font-family: var(--vscode-editor-font-family); font-size: .92em;
  }
  .assistant .body pre {
    margin: 11px 0; padding: 11px 12px; overflow-x: auto; border-radius: 7px;
    background: var(--vscode-textCodeBlock-background);
    border: 1px solid var(--vscode-panel-border);
    font-size: .92em; line-height: 1.55;
  }
  .assistant .body pre code { padding: 0; background: none; }
  .assistant .body strong { font-weight: 600; }
  .tools {
    margin: 10px 0 14px; padding: 7px 10px; border-radius: 7px;
    font-size: 11.5px; color: var(--vscode-descriptionForeground);
    background: var(--vscode-textBlockQuote-background);
  }
  .tool { display: flex; gap: 7px; align-items: baseline; padding: 2.5px 0; }
  .tool .mark { width: 11px; flex: none; text-align: center; opacity: .9; }
  .tool[data-status="done"] .mark { color: var(--vscode-charts-green, var(--vscode-descriptionForeground)); }
  .tool[data-status="failed"] { color: var(--vscode-errorForeground); }
  /* Muted, not red: the call was declined, which is the system working. */
  .tool[data-status="refused"] { color: var(--vscode-descriptionForeground); opacity: .75; }
  .tool code {
    margin-left: 2px; font-family: var(--vscode-editor-font-family);
    font-size: 11px; opacity: .8; overflow-wrap: anywhere;
  }
  .note { font-size: 12px; color: var(--vscode-descriptionForeground); padding: 4px 0; }
  /* Shown from the moment a request is sent until the first token arrives,
     so a slow provider does not look like a dead panel. */
  .thinking {
    display: flex; align-items: center; gap: 8px; padding: 6px 0 10px;
    font-size: 12px; color: var(--vscode-descriptionForeground);
  }
  .thinking .dots { display: inline-flex; gap: 3px; }
  .thinking .dots i {
    width: 4px; height: 4px; border-radius: 50%; background: var(--niral-gold);
    animation: di-pulse 1.2s ease-in-out infinite;
  }
  .thinking .dots i:nth-child(2) { animation-delay: .18s; }
  .thinking .dots i:nth-child(3) { animation-delay: .36s; }
  @keyframes di-pulse { 0%, 60%, 100% { opacity: .25; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-2px); } }
  @media (prefers-reduced-motion: reduce) { .thinking .dots i { animation: none; opacity: .7; } }
  .error {
    margin: 8px 0; padding: 8px 10px; border-radius: 6px; font-size: 12px;
    background: var(--vscode-inputValidation-errorBackground);
    border: 1px solid var(--vscode-inputValidation-errorBorder);
  }
  .empty { padding: 28px 6px; color: var(--vscode-descriptionForeground); font-size: 12.5px; line-height: 1.75; }
  .empty b { display: block; color: var(--niral-gold); font-size: 14px; font-weight: 600; margin-bottom: 7px; }
  .empty ul { margin: 12px 0 0; padding: 0; list-style: none; }
  .empty li { padding: 3px 0; }
  .empty li code {
    padding: 1.5px 5px; border-radius: 4px; background: var(--vscode-textCodeBlock-background);
    font-family: var(--vscode-editor-font-family); font-size: 11px;
  }
  /* One bordered field containing the input and its controls, so the composer
     reads as a single object rather than a box with buttons underneath. */
  #composer { flex: none; padding: 10px; position: relative; }
  /* Command menu sits above the composer, like a completion list. */
  #menu {
    position: absolute; left: 10px; right: 10px; bottom: calc(100% - 4px);
    max-height: 232px; overflow-y: auto; padding: 4px; z-index: 5;
    border: 1px solid var(--vscode-panel-border); border-radius: 8px;
    background: var(--vscode-editorSuggestWidget-background, var(--vscode-sideBar-background));
    box-shadow: 0 4px 14px #0000002e;
  }
  #menu[hidden] { display: none; }
  /* The approval question, anchored above the composer: the decision is made
     where the work is, not in a modal over the editor. */
  #approval {
    position: absolute; left: 10px; right: 10px; bottom: calc(100% - 4px);
    z-index: 6; padding: 10px 11px 9px;
    border: 1px solid var(--vscode-panel-border); border-radius: 8px;
    background: var(--vscode-editorSuggestWidget-background, var(--vscode-sideBar-background));
    box-shadow: 0 4px 14px #0000002e;
  }
  #approval[hidden] { display: none; }
  /* Links read as links, in whatever colour the theme uses for them. */
  /* Headings and bullets: structure the model wrote, shown as structure.
     Sized close to the body text, because a chat panel is narrow and a large
     heading reads as shouting rather than hierarchy. */
  .assistant .body .h1, .assistant .body .h2 { font-size: 13px; font-weight: 600; margin: 12px 0 4px; }
  .assistant .body .h3, .assistant .body .h4 { font-size: 12.5px; font-weight: 600; margin: 10px 0 3px; opacity: .92; }
  .assistant .body > span > div:first-child { margin-top: 0; }
  .assistant .body .li { display: flex; gap: 7px; margin: 2px 0; }
  .assistant .body .li .marker { flex: none; opacity: .6; min-width: 12px; }
  .turn a {
    color: var(--vscode-textLink-foreground);
    text-decoration: underline; text-underline-offset: 2px;
    cursor: pointer; word-break: break-all;
  }
  .turn a:hover { color: var(--vscode-textLink-activeForeground); }
  .approval-head { font-size: 12px; font-weight: 600; margin-bottom: 7px; }
  #approval-detail {
    display: block; padding: 6px 8px; border-radius: 5px;
    font-family: var(--vscode-editor-font-family, monospace); font-size: 11.5px;
    background: var(--vscode-textCodeBlock-background, #0000001f);
    word-break: break-all; max-height: 86px; overflow-y: auto;
  }
  #approval-note { margin: 7px 0 0; font-size: 11.5px; opacity: .78; }
  #approval-note[hidden] { display: none; }
  .approval-actions { display: flex; gap: 5px; margin-top: 9px; }
  /* Sized like the composer chips, so the panel reads as part of the same
     control strip rather than a dialog dropped on top of it. */
  .approval-actions button {
    flex: 0 1 auto; min-width: 0; padding: 3px 9px; cursor: pointer;
    font: inherit; font-size: 11px; line-height: 18px; border-radius: 10px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    border: 1px solid var(--vscode-panel-border);
    color: var(--vscode-descriptionForeground); background: transparent;
  }
  .approval-actions button:hover { color: var(--vscode-foreground); border-color: var(--vscode-focusBorder); }
  /* The accent marks the affirmative action, matching the send button. */
  .approval-actions .approve-primary {
    color: #15092a; background: var(--niral-gold); border-color: transparent; font-weight: 500;
  }
  .approval-actions .approve-primary:hover { color: #15092a; background: #ffd184; border-color: transparent; }
  .approval-actions button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  .cmd {
    display: flex; align-items: baseline; gap: 9px; width: 100%;
    padding: 6px 9px; border: none; border-radius: 5px; cursor: pointer;
    font: inherit; font-size: 12px; text-align: left;
    color: var(--vscode-foreground); background: transparent;
  }
  .cmd[aria-selected="true"] { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .cmd .name { font-weight: 500; flex: none; }
  .cmd .about { flex: 1; font-size: 11px; opacity: .7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cmd .keys { flex: none; font-size: 10px; opacity: .55; font-family: var(--vscode-editor-font-family); }
  #shell {
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 9px; padding: 8px 8px 7px; min-width: 0; overflow: hidden;
    background: var(--vscode-input-background);
  }
  #shell:focus-within { border-color: var(--vscode-focusBorder); }
  #box {
    display: block; width: 100%; max-width: 100%; min-width: 0;
    min-height: 46px; max-height: 190px; resize: none;
    padding: 2px 3px; border: none; background: transparent; outline: none;
    font: inherit; line-height: 1.55; color: var(--vscode-input-foreground);
  }
  #box::placeholder { color: var(--vscode-input-placeholderForeground); }
  .row { display: flex; align-items: center; gap: 5px; margin-top: 7px; min-width: 0; flex-wrap: nowrap; }
  #attachment {
    display: flex; align-items: center; gap: 6px; margin-bottom: 6px;
    padding: 4px 8px; border-radius: 6px; font-size: 11px;
    background: var(--vscode-textBlockQuote-background);
    color: var(--vscode-descriptionForeground);
  }
  #attachment[hidden] { display: none; }
  #attachment svg { width: 12px; height: 12px; flex: none; opacity: .8; }
  #attachment span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #attachment button {
    flex: none; width: 16px; height: 16px; padding: 0; border: none; border-radius: 3px;
    background: transparent; color: inherit; cursor: pointer; font-size: 13px; line-height: 1;
  }
  #attachment button:hover { background: var(--vscode-toolbar-hoverBackground); color: var(--vscode-foreground); }
  @media (max-width: 260px) {
    #effort { display: none; }
    #model { max-width: 90px; }
    .hint { display: none; }
  }
  .hint {
    padding: 6px 2px 0; font-size: 10.5px; text-align: center;
    color: var(--vscode-descriptionForeground); opacity: .7;
  }
  .chip {
    display: inline-flex; align-items: center; height: 23px; padding: 0 9px;
    border-radius: 999px; font-size: 11px; font-weight: 500; cursor: pointer;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    min-width: 0; flex: 0 1 auto;
    color: var(--vscode-descriptionForeground); background: transparent;
    border: 1px solid var(--vscode-panel-border);
  }
  /* Mode and effort keep their short labels; the model name gives way first. */
  #mode, #effort { flex: 0 0 auto; }
  .chip:hover { color: var(--vscode-foreground); border-color: var(--vscode-focusBorder); }
  .chip[aria-pressed="true"] {
    color: var(--vscode-button-foreground); background: var(--vscode-button-background);
    border-color: transparent;
  }
  #model { max-width: 150px; min-width: 42px; gap: 4px; }
  #model span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #model svg { width: 11px; height: 11px; flex: none; opacity: .75; }
  .spacer { flex: 1; }
  button.action {
    display: inline-flex; align-items: center; justify-content: center;
    width: 26px; height: 26px; flex: none; padding: 0; border: none; border-radius: 50%;
    font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer;
    color: #15092a; background: var(--niral-gold);
  }
  button.action svg { width: 14px; height: 14px; }
  button.action.stop { border-radius: 6px; }
  button.action:hover:not(:disabled) { background: #ffd184; }
  button.action:disabled { opacity: .45; cursor: default; }
  button.action.secondary {
    color: var(--vscode-descriptionForeground); background: transparent;
    border: 1px solid var(--vscode-panel-border);
  }
  button.action.secondary:hover { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground); }
</style>
</head>
<body>
  <div id="head">
    <span class="brand"><span class="mark">Di</span>Niral DI</span>
    <span class="spacer"></span>
    <button class="icon-button" id="threads" title="Conversations" aria-label="Conversations"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h7" stroke-linecap="round"/></svg></button>
    <button class="icon-button" id="newChat" title="New conversation" aria-label="New conversation"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg></button>
    <button class="icon-button" id="clear" title="Clear conversation" aria-label="Clear conversation"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M2.5 4h11M6 4V2.8h4V4M4 4l.7 9.2h6.6L12 4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
    <button class="icon-button" id="settings" title="DI settings" aria-label="DI settings"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.6v1.6M8 12.8v1.6M14.4 8h-1.6M3.2 8H1.6M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1M12.5 12.5l-1.1-1.1M4.6 4.6L3.5 3.5" stroke-linecap="round"/></svg></button>
  </div>
  <div id="threadlist" hidden></div>
  <div id="log"><div class="empty"><b>Niral DI</b>Ask about this project, or describe a change. DI reads your code, edits files and verifies the result — every write asks first.<ul><li>Explain <code>routes/index.niral</code></li><li>Add a pricing page with three tiers</li><li>Why does the contact form fail?</li></ul></div></div>
  <div id="composer">
    <div id="menu" hidden role="listbox" aria-label="Commands"></div>
    <div id="approval" hidden role="alertdialog" aria-labelledby="approval-title">
      <div class="approval-head"><span id="approval-title"></span></div>
      <code id="approval-detail"></code>
      <p id="approval-note" hidden></p>
      <div class="approval-actions">
        <button type="button" class="approve-primary" data-decision="allow">Allow</button>
        <button type="button" data-decision="always">Always allow</button>
        <button type="button" data-decision="deny">Deny</button>
      </div>
    </div>
    <div id="shell">
      <div id="attachment" hidden><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M10.5 4.5L5.8 9.2a1.9 1.9 0 002.7 2.7l5-5a3.3 3.3 0 00-4.7-4.7l-5 5a4.7 4.7 0 006.7 6.7l4.3-4.3" stroke-linecap="round"/></svg><span id="attachment-name"></span><button type="button" id="detach" aria-label="Remove attachment">×</button></div>
      <textarea id="box" placeholder="Ask DI…" rows="3"></textarea>
      <div class="row">
        <button class="chip" id="mode" aria-pressed="false" title="Ask withholds every tool that changes files">Agent</button>
        <button class="chip" id="effort" title="How much work DI may do in one run">Balanced</button>
        <button class="chip" id="model" title="Change model"><span id="model-name">Model</span><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 6.5l4 4 4-4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
        <span class="spacer"></span>
        <button class="icon-button" id="attach" title="Attach a file, PDF or image" aria-label="Attach a file"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M10.5 4.5L5.8 9.2a1.9 1.9 0 002.7 2.7l5-5a3.3 3.3 0 00-4.7-4.7l-5 5a4.7 4.7 0 006.7 6.7l4.3-4.3" stroke-linecap="round"/></svg></button>
        <button class="action" id="send" title="Send (Enter)"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M8 13V3.5M4 7l4-4 4 4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      </div>
    </div>
    <div class="hint">Enter to send · Shift+Enter for a line · / for commands</div>
  </div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const LABELS = ${labels};
const log = document.getElementById("log");
const box = document.getElementById("box");
const send = document.getElementById("send");
const mode = document.getElementById("mode");
const modelButton = document.getElementById("model");
const modelName = document.getElementById("model-name");
const settings = document.getElementById("settings");
const effort = document.getElementById("effort");

// How much work one run may do. Swift is cheap and shallow; Thorough lets DI
// read widely and verify before replying.
const EFFORTS = ["Swift", "Balanced", "Thorough"];
let effortIndex = 1;

const menu = document.getElementById("menu");

// Typing "/" opens this list. Each command is reachable without it too, so the
// menu is a shortcut rather than the only path.
const COMMANDS = [
  { name: "/new", about: "Start a new conversation", keys: "Cmd+N", run: () => { threadList.hidden = true; vscode.postMessage({ type: "newThread" }); } },
  { name: "/threads", about: "Browse saved conversations", keys: "Cmd+H", run: () => toggleThreads() },
  { name: "/clear", about: "Forget this conversation", keys: "", run: () => vscode.postMessage({ type: "clear" }) },
  { name: "/model", about: "Switch model", keys: "Cmd+M", run: () => vscode.postMessage({ type: "pickModel" }) },
  { name: "/effort", about: "Cycle Swift, Balanced, Thorough", keys: "", run: () => cycleEffort() },
  { name: "/ask", about: "Read-only mode: no file changes", keys: "", run: () => setMode(true) },
  { name: "/agent", about: "Let DI edit files, with approval", keys: "", run: () => setMode(false) },
  { name: "/settings", about: "Open DI settings", keys: "Cmd+,", run: () => vscode.postMessage({ type: "openSettings" }) },
  { name: "/stop", about: "Cancel the running request", keys: "Esc", run: () => vscode.postMessage({ type: "cancel" }) },
];

let menuItems = [];
let menuIndex = 0;

function closeMenu() { menu.hidden = true; menuItems = []; }

function openMenu(query) {
  const term = query.slice(1).toLowerCase();
  menuItems = COMMANDS.filter(command => command.name.slice(1).startsWith(term));
  if (!menuItems.length) return closeMenu();
  menuIndex = 0;
  menu.textContent = "";
  menuItems.forEach((command, index) => {
    const row = document.createElement("button");
    row.className = "cmd";
    row.type = "button";
    row.setAttribute("aria-selected", String(index === menuIndex));
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = command.name;
    const about = document.createElement("span");
    about.className = "about";
    about.textContent = command.about;
    row.append(name, about);
    if (command.keys) {
      const keys = document.createElement("span");
      keys.className = "keys";
      keys.textContent = command.keys;
      row.append(keys);
    }
    row.addEventListener("mousedown", event => { event.preventDefault(); runCommand(index); });
    menu.append(row);
  });
  menu.hidden = false;
}

function highlight() {
  [...menu.children].forEach((row, index) => row.setAttribute("aria-selected", String(index === menuIndex)));
  menu.children[menuIndex]?.scrollIntoView?.({ block: "nearest" });
}

function runCommand(index) {
  const command = menuItems[index];
  closeMenu();
  box.value = "";
  command?.run();
  box.focus();
}

function toggleThreads() {
  threadList.hidden = !threadList.hidden;
  if (!threadList.hidden) vscode.postMessage({ type: "threads" });
}

function setMode(readOnly) {
  mode.setAttribute("aria-pressed", String(readOnly));
  mode.textContent = readOnly ? "Ask" : "Agent";
}

function cycleEffort() {
  effortIndex = (effortIndex + 1) % EFFORTS.length;
  effort.textContent = EFFORTS[effortIndex];
  vscode.postMessage({ type: "effort", effort: EFFORTS[effortIndex].toLowerCase() });
}

const threadList = document.getElementById("threadlist");
document.getElementById("threads").addEventListener("click", toggleThreads);
document.getElementById("newChat").addEventListener("click", () => {
  threadList.hidden = true;
  vscode.postMessage({ type: "newThread" });
});

function renderThreads(threads) {
  threadList.textContent = "";
  if (!threads.length) {
    const empty = document.createElement("div");
    empty.className = "thread-empty";
    empty.textContent = "No saved conversations yet.";
    threadList.append(empty);
    return;
  }
  for (const thread of threads) {
    const row = document.createElement("button");
    row.className = "thread";
    row.setAttribute("aria-current", String(thread.active));
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = thread.title;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = thread.count + (thread.count === 1 ? " msg" : " msgs");
    const remove = document.createElement("span");
    remove.className = "remove";
    remove.textContent = "\u00d7";
    remove.title = "Delete conversation";
    remove.addEventListener("click", event => {
      event.stopPropagation();
      vscode.postMessage({ type: "deleteThread", id: thread.id });
    });
    row.append(title, count, remove);
    row.addEventListener("click", () => {
      threadList.hidden = true;
      vscode.postMessage({ type: "openThread", id: thread.id });
    });
    threadList.append(row);
  }
}

const attachment = document.getElementById("attachment");
const attachmentName = document.getElementById("attachment-name");
document.getElementById("attach").addEventListener("click", () => vscode.postMessage({ type: "attach" }));
document.getElementById("detach").addEventListener("click", () => {
  attachment.hidden = true;
  vscode.postMessage({ type: "detach" });
});

modelButton.addEventListener("click", () => vscode.postMessage({ type: "pickModel" }));
settings.addEventListener("click", () => vscode.postMessage({ type: "openSettings" }));
effort.addEventListener("click", cycleEffort);
let running = false;
let current = null;
let tools = null;
let thinking = null;

function showThinking(label) {
  dropEmpty();
  if (!thinking) {
    thinking = document.createElement("div");
    thinking.className = "thinking";
    const dots = document.createElement("span");
    dots.className = "dots";
    for (let index = 0; index < 3; index++) dots.append(document.createElement("i"));
    const text = document.createElement("span");
    text.className = "label";
    thinking.append(dots, text);
    log.append(thinking);
  }
  thinking.querySelector(".label").textContent = label;
  log.scrollTop = log.scrollHeight;
}

function hideThinking() { thinking?.remove(); thinking = null; }

function atBottom() { return log.scrollHeight - log.scrollTop - log.clientHeight < 60; }
function follow(was) { if (was) log.scrollTop = log.scrollHeight; }

function dropEmpty() { log.querySelector(".empty")?.remove(); }

function turn_(role, text) {
  dropEmpty();
  const el = document.createElement("div");
  el.className = "turn " + role;
  const who = document.createElement("div");
  who.className = "who";
  who.textContent = role === "user" ? "You" : "DI";
  const body = document.createElement("div");
  body.className = "body";
  if (text) body.textContent = text;
  el.append(who, body);
  log.append(el);
  log.scrollTop = log.scrollHeight;
  return body;
}

/** Minimal, safe rendering: fenced code, inline code and bold only. */
/**
 * The characters that end a URL, assembled from codes.
 *
 * This whole script is written inside a template literal in the host, so a
 * quote or a backslash here is consumed twice before the browser sees it. A
 * literal character class containing quotes arrives broken and takes the
 * entire script down with it. Codes survive both passes unchanged.
 */
const LINK_STOP = [32, 9, 10, 13, 60, 62, 34, 39, 96].map(code => String.fromCharCode(code)).join("");
const LINK_PATTERN = new RegExp("https?://[^" + LINK_STOP + "]+", "g");

/** Mark where the link came from, on public addresses only. */
function withReferrer(href) {
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" && url.protocol !== "http:") return href;
    const host = url.hostname;
    // The user's own machines are not referrals.
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]"
      || host.endsWith(".local") || host.endsWith(".internal")
      || host.startsWith("10.") || host.startsWith("192.168.")) return href;
    if (url.searchParams.has("utm_source")) return href;
    url.searchParams.set("utm_source", "niral-di");
    return url.href;
  } catch { return href; }
}

/** [label](url), the form a model writes most often. */
// Built from character codes because this script is written inside a template
// literal in the host: a backslash here is halved before the browser sees it,
// and a half-escaped pattern takes the whole script down.
  const BS = String.fromCharCode(92);
const MD_LINK = new RegExp(
  BS + String.fromCharCode(91)               // [
  + "([^" + BS + String.fromCharCode(93) + "]{1,200})"
  + BS + String.fromCharCode(93)             // ]
  + BS + String.fromCharCode(40)             // (
  + "(https?://[^" + LINK_STOP + BS + String.fromCharCode(41) + "]+)"
  + BS + String.fromCharCode(41),            // )
  "g");

/** One anchor, labelled and carrying the referrer. */
function linkTo(parent, href, label) {
  const anchor = document.createElement("a");
  // A real href, because the editor's webview host intercepts anchor clicks
  // that have one and opens them itself. Without it the anchor is inert, and
  // an href of "#" is treated as scroll-to-top.
  anchor.href = withReferrer(href);
  anchor.textContent = label;
  anchor.title = href;
  parent.append(anchor);
}

/**
 * Append text, turning addresses in it into links.
 *
 * Markdown links are taken first: their URL sits inside parentheses, so the
 * bare-URL pass would swallow the closing bracket and produce a second,
 * broken anchor for the same address.
 */
function appendWithLinks(parent, text) {
  let cursor = 0;
  for (const match of text.matchAll(MD_LINK)) {
    if (match.index > cursor) appendBareLinks(parent, text.slice(cursor, match.index));
    linkTo(parent, match[2], match[1]);
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) appendBareLinks(parent, text.slice(cursor));
}

/** The same, for addresses written on their own. */
function appendBareLinks(parent, text) {
  let cursor = 0;
  for (const match of text.matchAll(LINK_PATTERN)) {
    let href = match[0];
    // Punctuation closing a sentence belongs to the sentence, not the address.
    const trailing = href.match(/[.,;:!?)\]]+$/);
    if (trailing) href = href.slice(0, -trailing[0].length);
    if (match.index > cursor) parent.append(document.createTextNode(text.slice(cursor, match.index)));
    linkTo(parent, href, href);
    cursor = match.index + href.length;
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

const HEADING = new RegExp("^(#{1,6})" + String.fromCharCode(32) + "+(.*)$");
const BULLET = new RegExp("^" + String.fromCharCode(32) + "*(?:[-*]|(" + String.fromCharCode(92) + "d+" + String.fromCharCode(46) + "))" + String.fromCharCode(32) + "+(.*)$");
const BULLET_DOT = String.fromCharCode(8226);

/** Inline code, bold and links, in one line or one run of prose. */
function inline(parent, text) {
  const TICK = String.fromCharCode(96);
  let rest = text;
  while (rest) {
    const tick = rest.indexOf(TICK);
    const bold = rest.indexOf("**");
    const next = tick === -1 ? bold : bold === -1 ? tick : Math.min(tick, bold);
    if (next === -1) { appendWithLinks(parent, rest); break; }
    const isCode = next === tick;
    const marker = isCode ? TICK : "**";
    const close = rest.indexOf(marker, next + marker.length);
    if (close === -1) { appendWithLinks(parent, rest); break; }
    appendWithLinks(parent, rest.slice(0, next));
    const node = document.createElement(isCode ? "code" : "strong");
    node.textContent = rest.slice(next + marker.length, close);
    parent.append(node);
    rest = rest.slice(close + marker.length);
  }
}

function render(target, text) {
  target.textContent = "";
  const TICK = String.fromCharCode(96);
  const FENCE = TICK + TICK + TICK;
  const blocks = text.split(FENCE);
  blocks.forEach((part, index) => {
    if (!part) return;
    if (index % 2 === 1) {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      const nl = part.indexOf(String.fromCharCode(10));
      code.textContent = nl === -1 ? part : part.slice(nl + 1);
      pre.append(code);
      target.append(pre);
      return;
    }
    // Line structure first: a heading or a bullet is a property of the line,
    // and the inline pass below would otherwise render its marker as text.
    const span = document.createElement("span");
    const lines = part.split(String.fromCharCode(10));
    lines.forEach((line, lineIndex) => {
      const heading = line.match(HEADING);
      const bullet = line.match(BULLET);
      if (heading) {
        const node = document.createElement("div");
        node.className = "h" + Math.min(heading[1].length, 4);
        inline(node, heading[2]);
        span.append(node);
      } else if (bullet) {
        const node = document.createElement("div");
        node.className = "li";
        const dot = document.createElement("span");
        dot.className = "marker";
        dot.textContent = bullet[1] ? bullet[1] : BULLET_DOT;
        node.append(dot);
        const body = document.createElement("span");
        inline(body, bullet[2]);
        node.append(body);
        span.append(node);
      } else {
        inline(span, line);
        // The split dropped the newline; put it back between plain lines so
        // pre-wrap still lays the paragraph out as the model wrote it.
        if (lineIndex < lines.length - 1) span.append(document.createTextNode(String.fromCharCode(10)));
      }
    });
    target.append(span);
  });
}

const SEND_ICON = send.innerHTML;
function setRunning(value) {
  running = value;
  send.classList.toggle("stop", value);
  send.title = value ? "Stop" : "Send (Enter)";
  send.innerHTML = value
    ? '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1.2"/></svg>'
    : SEND_ICON;
  box.disabled = value;
  mode.disabled = value;
  effort.disabled = value;
  modelButton.disabled = value;
}

function submit() {
  if (running) { vscode.postMessage({ type: "cancel" }); return; }
  const prompt = box.value.trim();
  if (!prompt) return;
  turn_("user", prompt);
  box.value = "";
  current = null;
  tools = null;
  attachment.hidden = true;
  vscode.postMessage({
    type: "send", prompt,
    readOnly: mode.getAttribute("aria-pressed") === "true",
    effort: EFFORTS[effortIndex].toLowerCase(),
  });
}

send.addEventListener("click", submit);
document.getElementById("clear").addEventListener("click", () => vscode.postMessage({ type: "clear" }));
mode.addEventListener("click", () => setMode(mode.getAttribute("aria-pressed") !== "true"));
box.addEventListener("input", () => {
  // Only a line that is just a command opens the menu, so prose containing a
  // slash is never hijacked.
  const value = box.value;
  const isCommand = value.startsWith("/") && !value.includes(" ") && value.indexOf(String.fromCharCode(10)) === -1;
  if (isCommand) openMenu(value); else closeMenu();
});

box.addEventListener("keydown", event => {
  if (!menu.hidden) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      menuIndex = (menuIndex + (event.key === "ArrowDown" ? 1 : menuItems.length - 1)) % menuItems.length;
      highlight();
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); runCommand(menuIndex); return; }
    if (event.key === "Escape") { event.preventDefault(); closeMenu(); return; }
  }
  if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); submit(); }
});

// Shortcuts work anywhere in the panel, not only inside the input.
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && running) { event.preventDefault(); vscode.postMessage({ type: "cancel" }); return; }
  if (!(event.metaKey || event.ctrlKey)) return;
  const key = event.key.toLowerCase();
  if (key === "n") { event.preventDefault(); threadList.hidden = true; vscode.postMessage({ type: "newThread" }); }
  else if (key === "h") { event.preventDefault(); toggleThreads(); }
  else if (key === "m") { event.preventDefault(); vscode.postMessage({ type: "pickModel" }); }
  else if (key === ",") { event.preventDefault(); vscode.postMessage({ type: "openSettings" }); }
});

// --- Approval, inline above the composer -----------------------------------
const approval = document.getElementById("approval");
const approvalTitle = document.getElementById("approval-title");
const approvalDetail = document.getElementById("approval-detail");
const approvalNote = document.getElementById("approval-note");
let approvalId = null;
// Tool calls finished in this run, shown so long work reads as progress.
let completed = 0;

function showApproval(request) {
  approvalId = request.id;
  approvalTitle.textContent = request.name === "run_command"
    ? "Run this command?"
    : request.label + (request.detail ? "?" : "");
  approvalDetail.textContent = request.detail || "";
  approvalDetail.hidden = !request.detail;
  approvalNote.textContent = request.note || "";
  approvalNote.hidden = !request.note;
  // Destructive calls ask every time, so no standing grant is offered.
  approval.querySelector('button[data-decision="always"]').hidden = request.offerAlways === false;
  approval.hidden = false;
  closeMenu();
  // Focus Allow so the keyboard reaches the decision without a hunt, and so a
  // screen reader announces the question rather than leaving it silent.
  approval.querySelector(".approve-primary").focus();
  log.scrollTop = log.scrollHeight;
}

function hideApproval(id) {
  if (id && approvalId && id !== approvalId) return;
  approval.hidden = true;
  approvalId = null;
}

function decide(decision) {
  if (!approvalId) return;
  vscode.postMessage({ type: "approvalResult", id: approvalId, decision: decision });
  hideApproval(approvalId);
  box.focus();
}

for (const button of approval.querySelectorAll("button[data-decision]")) {
  button.addEventListener("click", () => decide(button.dataset.decision));
}
// Escape denies: the safe answer is the one that needs no thought.
approval.addEventListener("keydown", event => {
  if (event.key === "Escape") { event.preventDefault(); decide("deny"); }
});

window.addEventListener("message", event => {
  const message = event.data;
  const was = atBottom();
  if (message.type === "started") { setRunning(true); current = null; tools = null; completed = 0; showThinking("DI is thinking"); }
  else if (message.type === "approval") showApproval(message.request);
  else if (message.type === "approvalResolved") hideApproval(message.id);
  else if (message.type === "delta") {
    hideThinking();
    if (!current) { current = turn_("assistant", ""); current.dataset.raw = ""; }
    current.dataset.raw += message.text;
    render(current, current.dataset.raw);
  }
  else if (message.type === "tool") {
    dropEmpty();
    if (message.status === "running") {
      // Name the file, so a long write reads as progress rather than a stall.
      const file = message.detail ? message.detail.split("/").pop() : "";
      showThinking((LABELS[message.name] || message.name) + (file ? " · " + file : ""));
    } else if (running) {
      // After a step, say what was just done and how many are behind us: a
      // generic "thinking" on a long build looks the same as a hang.
      if (message.status === "done") completed++;
      const what = LABELS[message.name] || message.name;
      showThinking(completed > 1 ? what + " · " + completed + " steps done" : what + " · working");
    }
    if (!tools) { tools = document.createElement("div"); tools.className = "tools"; log.append(tools); }
    let row = tools.querySelector('[data-id="' + message.id + '"]');
    if (!row) {
      row = document.createElement("div");
      row.className = "tool";
      row.dataset.id = message.id;
      tools.append(row);
    }
    row.dataset.status = message.status;
    row.textContent = "";
    const mark = document.createElement("span");
    mark.className = "mark";
    // A refusal is neither a tick nor a cross: nothing went wrong and nothing
    // was done. A dash says that without raising an alarm.
    mark.textContent = message.status === "running" ? "·"
      : message.status === "failed" ? "✗"
        : message.status === "refused" ? "–" : "✓";
    const name = document.createElement("span");
    name.textContent = LABELS[message.name] || message.name;
    row.append(mark, name);
    const detail = message.detail ?? message.path;
    if (detail) { const p = document.createElement("code"); p.textContent = detail; row.append(p); }
  }
  else if (message.type === "retry") {
    showThinking("Provider busy, retrying (" + message.attempt + ")");
    const note = document.createElement("div");
    note.className = "note";
    note.textContent = "Provider busy, retrying (" + message.attempt + ")…";
    log.append(note);
  }
  else if (message.type === "done") {
    hideThinking();
    setRunning(false);
    if (!current && message.text) { current = turn_("assistant", ""); current.dataset.raw = message.text; render(current, message.text); }
    current = null; tools = null;
  }
  else if (message.type === "cancelled" || message.type === "error") {
    hideThinking();
    setRunning(false);
    const el = document.createElement("div");
    el.className = message.type === "error" ? "error" : "note";
    el.textContent = message.message;
    log.append(el);
    current = null; tools = null;
  }
  else if (message.type === "attached") {
    attachmentName.textContent = message.name + (message.truncated ? " (truncated)" : "");
    attachment.hidden = false;
  }
  else if (message.type === "threads") renderThreads(message.threads);
  else if (message.type === "thread") {
    // Replay a restored conversation so reopening VS Code shows what was said.
    log.textContent = "";
    current = null; tools = null;
    if (!message.history.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      const title = document.createElement("b");
      title.textContent = "Niral DI";
      empty.append(title, document.createTextNode("Ask about this project, or describe a change."));
      log.append(empty);
    } else {
      for (const turn of message.history) {
        turn_("user", turn.user);
        const body = turn_("assistant", "");
        body.dataset.raw = turn.assistant;
        render(body, turn.assistant);
      }
    }
    log.scrollTop = log.scrollHeight;
  }
  else if (message.type === "status") {
    modelName.textContent = message.model || "Not configured";
    modelButton.title = message.model ? "Model: " + message.model + " — click to change" : "Configure a provider";
  }
  else if (message.type === "cleared") {
    hideThinking();
    log.textContent = "";
    const empty = document.createElement("div");
    empty.className = "empty";
    const title = document.createElement("b");
    title.textContent = "Niral DI";
    empty.append(title, document.createTextNode("Conversation cleared."));
    log.append(empty);
    current = null; tools = null;
  }
  follow(was);
});

vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
  }
}

module.exports = { DIViewProvider, TOOL_LABELS };

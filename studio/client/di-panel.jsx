import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Maximize2, Minimize2, Settings, ArrowUp, Square, Plus, Paperclip, FileCode2, X, Check, RefreshCw, Pencil, Trash2, Database, Search, Undo2, LoaderCircle } from "lucide-react";
import { createDiffEditor } from "./monaco-editor.js";
import { language } from "./monaco-language.js";
import { CopyText, MarkdownMessage } from "./di-markdown.jsx";

export const diSettingsKey = "niral.ide.di.settings";
export function DiMark({ size = 18, ...props }) {
  return <span {...props} className="di-mark" style={{ width: size, height: size }} aria-hidden="true">Di</span>;
}
export function normalizeDISettings(value = {}) {
  return { version: 2, mode: ["collapsed", "docked", "expanded"].includes(value?.mode) ? value.mode : "collapsed", width: Number.isFinite(value?.width) ? Math.max(360, Math.min(900, Math.round(value.width))) : 560, readOnly: value?.readOnly === true, agent: value?.readOnly !== true && (value?.version !== 2 || value?.agent !== false) };
}
export function readDISettings() {
  try { return normalizeDISettings(JSON.parse(localStorage.getItem(diSettingsKey))); }
  catch { return normalizeDISettings(); }
}
function IconButton({ label, icon: Icon, ...props }) {
  return <button type="button" className="workbench-icon" aria-label={label} title={label} {...props}><Icon size={16} aria-hidden="true" /></button>;
}
const empty = { status: "idle", messages: [], proposals: [], changes: [], activity: [], chats: [], approval: null, error: null, partial: null, progress: null, edit: null };
const blankConfig = { protocol: "responses", baseURL: "", model: "", auth: "bearer", keyEnv: "", apiVersion: "", region: "", maxOutputTokens: "" };
const emptyCredentials = { apiKey: "", accessKeyId: "", secretAccessKey: "", sessionToken: "" };
const toolLabels = { list_files: "List files", read_file: "Read file", search: "Search files", search_files: "Search files", search_web: "Search web", fetch_webpage: "Fetch webpage", read_github: "Read GitHub repo", delete_file: "Delete file", move_file: "Move file", create_directory: "Create folder", write_file: "Save file", patch_file: "Edit file", check_file: "Check file", get_diagnostics: "Check problems", run_tests: "Run tests", git_status: "Check Git status", git_diff: "Review changes", git_log: "Read history", security_check: "Security review", get_runtime_errors: "Check runtime errors", delegate: "Research sub-task", run_command: "Run command", propose_file: "Prepare proposal" };

/** Every state write goes through this, so no render can meet a missing list.
 *  Server snapshots, live events and action results all vary in shape. */
function normalize(state) {
  return {
    ...empty, ...state,
    messages: Array.isArray(state?.messages) ? state.messages : [],
    activity: Array.isArray(state?.activity) ? state.activity : [],
    proposals: Array.isArray(state?.proposals) ? state.proposals : [],
    changes: Array.isArray(state?.changes) ? state.changes : [],
    chats: Array.isArray(state?.chats) ? state.chats : [],
  };
}

/** Merge one live run event into the panel's state, without a refetch.
 *  Named distinctly: the component defines its own apply() for proposals,
 *  which would otherwise shadow this one inside the stream handler. */
function applyRunEvent(state, event) {
  const previous = normalize(state);
  switch (event.type) {
    case "partial-start":
      return { ...previous, status: "running", partial: { id: event.id, content: "" }, progress: event.progress ?? previous.progress };
    case "text-delta": {
      // Ignore deltas for a superseded turn.
      if (previous.partial && previous.partial.id !== event.id) return previous;
      const content = (previous.partial?.content ?? "") + event.text;
      return { ...previous, status: "running", partial: { id: event.id, content }, progress: { type: "responding" } };
    }
    case "assistant": {
      const messages = previous.messages;
      const existing = new Set(messages.map(message => message.id));
      const added = (event.messages ?? []).filter(message => message?.id && !existing.has(message.id));
      return { ...previous, partial: null, messages: added.length ? [...messages, ...added] : messages };
    }
    case "progress":
      return { ...previous, progress: event.progress ?? null };
    case "activity": {
      if (!event.activity?.id) return previous;
      const activity = previous.activity;
      const index = activity.findIndex(item => item.id === event.activity.id);
      const next = index === -1
        ? [...activity, event.activity].slice(-32)
        : activity.map((item, at) => (at === index ? { ...item, ...event.activity } : item));
      return { ...previous, activity: next, progress: event.progress ?? previous.progress };
    }
    case "done":
      // A snapshot refresh follows and carries the authoritative status. A
      // cancelled run keeps its partial text, shown as "Interrupted".
      return { ...previous, progress: null, partial: event.status === "cancelled" ? previous.partial : null };
    default:
      return previous;
  }
}

function ProposalDiff({ proposal }) {
  const host = useRef(null);
  useEffect(() => {
    const diff = createDiffEditor(host.current, proposal.base, proposal.content, language(proposal.path).id, { originalLabel: "Before", modifiedLabel: proposal.hash ? "Saved by Agent" : "DI proposal" });
    return () => diff.dispose();
  }, [proposal]);
  return <div ref={host} className="di-diff" aria-label={`Proposed changes to ${proposal.path}`} />;
}

export function DIPanel({ endpoint, request, layout, onLayout, settingsSignal, elementSignal, getContext, getTarget, applyProposal, applyAgentEdit }) {
  const viewId = useId();
  const [data, setData] = useState(empty);
  const [provider, setProvider] = useState(null);
  const [config, setConfig] = useState(blankConfig);
  const [providerChoice, setProviderChoice] = useState("custom");
  const [settingsTab, setSettingsTab] = useState("models");
  const [profileId, setProfileId] = useState(null);
  const [profileName, setProfileName] = useState("");
  const [newConnection, setNewConnection] = useState(false);
  const [credentialMode, setCredentialMode] = useState("local");
  const [credentials, setCredentials] = useState(emptyCredentials);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [models, setModels] = useState([]);
  const [modelRevision, setModelRevision] = useState(null);
  const [prompt, setPrompt] = useState("");
  const [attachment, setAttachment] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState(null);
  const [activeRun, setActiveRun] = useState(null);
  const handledEdit = useRef(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [chatQuery, setChatQuery] = useState("");
  const [renaming, setRenaming] = useState(null);
  const [chatTitle, setChatTitle] = useState("");
  const conversation = useRef(null);
  const composer = useRef(null);
  const filePicker = useRef(null);
  const follow = useRef(true);
  const settings = useRef(null);
  const modelPicker = useRef(null);
  const modelCatalogue = useRef(null);
  const alive = useRef(true);
  const streaming = useRef(false);
  const generation = useRef(0);
  const lock = useRef(false);
  const visible = layout.mode !== "collapsed";
  const running = data.status === "running";
  const chats = (data.chats || []).filter(chat => chat.title.toLowerCase().includes(chatQuery.toLowerCase()));
  const filteredModels = models;
  const editingConnection = newConnection ? null : provider?.profiles?.find(item => item.id === profileId) || provider;
  const savedCredential = editingConnection?.credentialSource === "local" && ["protocol", "auth", "baseURL", "keyEnv", "region"].every(key => (config[key] || "") === (editingConnection.config?.[key] || ""));
  const savedModels = provider?.profiles || [];
  useEffect(() => {
    if (!modelPickerOpen) return;
    const dismiss = event => { if (!modelPicker.current?.contains(event.target)) setModelPickerOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("focusin", dismiss); };
  }, [modelPickerOpen]);
  useEffect(() => {
    if (follow.current && conversation.current) conversation.current.scrollTop = conversation.current.scrollHeight;
  }, [data.messages.at(-1)?.id, data.partial?.content, data.activity?.at(-1)?.id, data.activity?.at(-1)?.status, data.approval?.id, data.chatId, historyOpen]);
  const fetchState = useEffectEvent(() => request(`${endpoint}/di`));
  const fetchSettings = useEffectEvent(() => request(`${endpoint}/di/settings`));
  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; }; }, []);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    fetchSettings().then(current => { if (active && !lock.current) setProvider(current); }).catch(failure => { if (active && !lock.current) setError(failure.message); });
    return () => { active = false; };
  }, [visible, endpoint]);
  // The live stream is opened ONCE per panel. It must not depend on `running`:
  // that is derived from the status the stream itself delivers, so including it
  // would tear down and reconnect the EventSource on its own first event.
  const refreshState = useEffectEvent(async () => {
    const current = generation.current;
    try { const result = await fetchState(); if (current === generation.current && !lock.current) setData(normalize(result)); }
    catch (failure) { if (current === generation.current && !lock.current) setError(failure.message); }
  });
  useEffect(() => {
    if (!visible) return;
    let active = true;
    let stream;
    try {
      stream = new EventSource(`${endpoint}/di/events`);
      stream.onopen = () => { if (active) streaming.current = true; };
      stream.onerror = () => { streaming.current = false; };
      stream.onmessage = message => {
        // `lock` suppresses STALE snapshot polls during an action. Live events
        // are never stale — they are the newest state — so they must not be
        // dropped here, or the reply only appears once the run finishes.
        if (!active) return;
        let event;
        try { event = JSON.parse(message.data); } catch { return; }
        // A malformed event must never take down the panel: keep the last good
        // state and let the next snapshot reconcile it.
        setData(previous => { try { return normalize(applyRunEvent(previous, event)); } catch { return previous; } });
        if (event.type === "done") refreshState();
      };
    } catch { streaming.current = false; }
    return () => { active = false; streaming.current = false; stream?.close(); };
  }, [endpoint, visible]);
  // Snapshot polling: the initial load, reconciliation, and the fallback when
  // the stream never connects. It backs off while the stream is live.
  useEffect(() => {
    if (!visible && !running) return;
    let active = true;
    let timer;
    async function poll() {
      await refreshState();
      if (active) timer = setTimeout(poll, streaming.current ? 5000 : running ? 400 : 1000);
    }
    poll();
    return () => { active = false; clearTimeout(timer); };
  }, [endpoint, visible, running]);
  const MAX_ATTACHMENT = 192 * 1024;
  /** Attach an uploaded file: text is read here, PDFs are extracted by Studio. */
  function attachFile(file) {
    return perform(async () => {
      if (file.size > 20 * 1024 * 1024) throw new Error("Attach a file of 20 MB or less.");
      const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
      const imageType = ["image/png", "image/jpeg", "image/gif", "image/webp"].find(type => file.type === type)
        || ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" })[file.name.split(".").pop()?.toLowerCase()];
      if (imageType) {
        if (file.size > 7 * 1024 * 1024) throw new Error("Attach an image of 7 MB or less.");
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = "";
        for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
        setAttachment({ path: file.name, kind: "image", mediaType: imageType, data: btoa(binary), content: "" });
        return;
      }
      let content;
      if (isPdf) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = "";
        for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
        const result = await request("/api/attachments/pdf", { data: btoa(binary) });
        content = result.text;
      } else {
        content = await file.text();
        // A binary file read as text is mostly replacement characters.
        if (/\u0000/.test(content.slice(0, 4096)) || (content.match(/\uFFFD/g) || []).length > content.length / 20) {
          throw new Error("This file is not readable as text. Attach a text, source or PDF file.");
        }
      }
      content = content.trim();
      if (!content) throw new Error("That file has no readable text.");
      const truncated = new TextEncoder().encode(content).length > MAX_ATTACHMENT;
      if (truncated) content = content.slice(0, MAX_ATTACHMENT / 2) + "\n\n[attachment truncated]";
      setAttachment({ path: file.name, content, kind: isPdf ? "pdf" : "file", truncated });
    });
  }
  async function openSettings() {
    setModelPickerOpen(false); setCredentials(emptyCredentials); setSettingsTab("models");
    if (!settings.current.open) settings.current.showModal();
    await perform(async () => {
      const current = await request(`${endpoint}/di/settings`);
      if (alive.current) { setProvider(current); editConnection(current.profiles?.find(item => item.id === current.activeProfile) || current); }
    });
  }
  function closeSettings() { setCredentials(emptyCredentials); settings.current.close(); }
  function editConnection(item) {
    setProfileId(item.id || null); setProfileName(item.name || ""); setNewConnection(false);
    setConfig({ ...blankConfig, ...item.config }); setProviderChoice(item.provider || "custom");
    setCredentialMode(item.credentialSource === "environment" && item.credentialAvailable ? "environment" : "local");
    setCredentials(emptyCredentials); setError("");
  }
  function addConnection() {
    setProfileId(null); setProfileName(""); setNewConnection(true); setError("");
    setCredentialMode("local"); chooseProvider("openai");
  }
  async function removeConnection(item) {
    if (!window.confirm(`Remove saved connection "${item.name}" and its local credentials?`)) return;
    await perform(async () => {
      const current = await request(`${endpoint}/di/settings`, { action: "delete-profile", profileId: item.id, revision: provider.revision });
      if (alive.current) { setProvider(current); if (profileId === item.id) editConnection(current.profiles.find(profile => profile.id === current.activeProfile)); }
    });
  }
  async function useConnection(item) {
    if (item.id === provider.activeProfile) { setModelPickerOpen(false); return; }
    if (["protocol", "baseURL", "auth", "region"].some(key => item.config[key] !== provider.config?.[key]) && !window.confirm(`Switch DI to ${item.name} at ${item.config.baseURL}? Future messages will use this connection.`)) return;
    await perform(async () => {
      const current = await request(`${endpoint}/di/settings`, { action: "activate-profile", profileId: item.id, revision: provider.revision });
      if (alive.current) { setProvider(current); setModelPickerOpen(false); modelCatalogue.current = null; }
    });
  }
  function chooseProvider(value) {
    const preset = provider?.presets?.find(item => item.id === value);
    if (!preset) return;
    setProviderChoice(value); setCredentials(emptyCredentials);
    setConfig({ ...blankConfig, ...preset.config, keyEnv: ({ openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", azure: "AZURE_OPENAI_API_KEY" })[value] || "DI_API_KEY" });
  }
  async function loadModels(refresh = false) {
    await perform(async () => {
      const current = await request(`${endpoint}/di/settings`);
      if (!alive.current) return;
      setProvider(current); setModelRevision(current.revision);
      if (modelCatalogue.current?.endpoint !== endpoint || modelCatalogue.current?.revision !== current.revision) modelCatalogue.current = null;
      setModels(!current.profiles?.length && current.config?.model ? [{ id: current.config.model, name: current.config.model }] : []);
      if (!refresh && current.profiles?.length) return;
      if (!current.config) throw new Error("No provider configured. Open DI Settings to add one.");
      if (!current.credentialAvailable) throw new Error("Add credentials in DI Settings before loading models.");
      if (!refresh && modelCatalogue.current?.models) { setModels(modelCatalogue.current.models); return; }
      if (!modelCatalogue.current) {
        if (!window.confirm(`Load the model catalogue from ${current.config.baseURL}${current.config.region ? ` in ${current.config.region}` : ""}? This sends the configured credentials, but no chat or source code, and does not run a model.`)) return;
        modelCatalogue.current = { endpoint, revision: current.revision, models: null };
      }
      const result = await request(`${endpoint}/di/settings`, { action: "models", revision: current.revision, consent: true });
      if (alive.current) {
        modelCatalogue.current = { endpoint, revision: result.revision, models: result.models };
        setModels(result.models); setModelRevision(result.revision);
      }
    });
  }
  async function selectModel(model) {
    await perform(async () => {
      const current = await request(`${endpoint}/di/settings`, { model, revision: modelRevision });
      if (alive.current) {
        if (modelCatalogue.current?.endpoint === endpoint && modelCatalogue.current?.revision === modelRevision) modelCatalogue.current.revision = current.revision;
        setProvider(current); setModelPickerOpen(false);
      }
    });
  }
  const requestSettings = useEffectEvent(openSettings);
  useEffect(() => { if (settingsSignal) void requestSettings(); }, [settingsSignal]);
  useEffect(() => {
    const element = elementSignal?.element;
    if (!element) return;
    const label = `${element.tag ? `the <${element.tag}> element` : "the element"} at ${element.path}:${element.line}:${element.column}`;
    setPrompt(previous => previous.trim() ? previous : `In ${label}, `);
    setError("");
    try { setAttachment(getContext(element.path)); }
    catch (failure) { setError(failure.message); }
    composer.current?.focus();
  }, [elementSignal]);
  async function perform(operation) {
    if (lock.current) return;
    lock.current = true; generation.current++; setBusy(true); setError("");
    try { return await operation(); }
    catch (failure) { if (alive.current) setError(failure.message); }
    finally { lock.current = false; generation.current++; if (alive.current) setBusy(false); }
  }
  async function action(input) {
    const result = await request(`${endpoint}/di`, { ...input, chatId: data.chatId });
    if (alive.current) setData(normalize(result));
    return result;
  }
  const executeEdit = useEffectEvent(async edit => {
    if (lock.current || handledEdit.current === edit.id) return;
    handledEdit.current = edit.id;
    await perform(async () => {
      let committed = false;
      try {
        await applyAgentEdit(edit, async () => {
          const current = await action({ action: "edit", id: edit.id, runId: edit.runId, approved: true });
          committed = true;
          const change = current.changes.find(item => item.id === edit.id);
          if (!change) throw new Error("The file write could not be confirmed. Check the saved file before continuing.");
          return change;
        });
      } catch (failure) {
        if (!committed) {
          try { await action({ action: "edit", id: edit.id, runId: edit.runId, approved: false }); } catch {}
        }
        throw failure;
      }
    });
  });
  useEffect(() => {
    if (data.edit && data.runId === activeRun && !busy) void executeEdit(data.edit);
  }, [data.edit?.id, data.runId, activeRun, busy]);
  async function undoChange(change) {
    await perform(async () => {
      await applyAgentEdit(change, () => action({ action: "undo", id: change.id }), true);
      if (alive.current) setReview(null);
    });
  }
  async function changeChat(input) {
    if ((prompt.trim() || attachment || review || data.changes?.some(change => change.status === "written")) && !window.confirm("Switch chats and discard the unsent message, attachment and open comparison? Saved file changes remain, but their DI review controls will be cleared.")) return;
    await perform(async () => {
      await action(input);
      if (!alive.current) return;
      setPrompt(""); setAttachment(null); setReview(null); setActiveRun(null); setHistoryOpen(false); setRenaming(null); follow.current = true;
    });
  }
  async function send(event) {
    event.preventDefault();
    if (running || !prompt.trim()) return;
    await perform(async () => {
      const current = await request(`${endpoint}/di/settings`);
      if (!alive.current) return;
      setProvider(current);
      if (provider?.revision !== current.revision) throw new Error("DI settings changed. Review the selected model and send again.");
      if (!current.config) throw new Error("Configure a provider in DI settings first.");
      if (!current.config.model) throw new Error("Choose a model from the DI model list before sending.");
      if (!current.credentialAvailable) throw new Error("Add the provider credentials in DI Settings before sending.");
      const label = attachment?.kind === "pdf" ? "Attached PDF text" : attachment?.kind === "file" ? "Attached file" : "Explicitly attached editor snapshot";
      const images = attachment?.kind === "image" ? [{ mediaType: attachment.mediaType, data: attachment.data }] : undefined;
      const text = prompt + (attachment && attachment.kind !== "image" ? `\n\n${label} (${attachment.path}):\n${attachment.content}` : attachment?.kind === "image" ? `\n\n(Attached image: ${attachment.path})` : "");
      if (new TextEncoder().encode(text).length > 262144) throw new Error("Prompt and attachment must fit within 256 KiB.");
      const started = await action({ action: "start", prompt: text, readOnly: layout.readOnly, agent: !layout.readOnly && layout.agent, consent: true, revision: current.revision, ...(images ? { images } : {}) });
      if (alive.current) { setActiveRun(started.runId); setPrompt(""); setAttachment(null); }
    });
  }
  async function compare(proposal) {
    await perform(async () => {
      const target = await getTarget(proposal);
      if (alive.current) setReview({ proposal, target });
    });
  }
  async function apply() {
    const selected = review;
    await perform(async () => {
      const current = await request(`${endpoint}/di`);
      if (!alive.current) return;
      if (!current.proposals.some(proposal => proposal.id === selected.proposal.id && proposal.status === "pending")) throw new Error("This proposal is no longer pending. Close the comparison and refresh your review.");
      if (!window.confirm(selected.proposal.revision === null ? `Create an empty ${selected.proposal.path} on disk and put this proposal into an unsaved editor? Save separately to persist its contents.` : `Apply the proposal to ${selected.proposal.path} as an unsaved, undoable editor change?`)) return;
      await applyProposal(selected.proposal, selected.target);
      if (alive.current) setReview(null);
      await action({ action: "resolve", id: selected.proposal.id, status: "applied" });
    });
  }
  async function saveSettings(event) {
    event.preventDefault();
    await perform(async () => {
      const next = { protocol: config.protocol, baseURL: config.baseURL.trim(), model: config.model.trim(), auth: config.auth };
      if (String(config.maxOutputTokens).trim()) {
        next.maxOutputTokens = Number(config.maxOutputTokens);
        if (!Number.isSafeInteger(next.maxOutputTokens) || next.maxOutputTokens < 1) throw new Error("Output token budget must be a positive integer.");
      }
      if (providerChoice === "bedrock") next.region = config.region.trim();
      else {
        if (next.auth !== "none") next.keyEnv = config.keyEnv.trim() || "NIRAL_STUDIO_API_KEY";
        if (config.apiVersion.trim()) next.apiVersion = config.apiVersion.trim();
      }
      const input = { config: next, provider: providerChoice, revision: provider?.revision ?? null, ...(profileName.trim() ? { name: profileName.trim() } : {}), ...(newConnection ? { newProfile: true } : profileId ? { profileId } : {}) };
      if (credentialMode === "environment" || next.auth === "none") input.credentials = null;
      else if (Object.values(credentials).some(Boolean)) input.credentials = Object.fromEntries(Object.entries(credentials).filter(([key, value]) => value && (providerChoice === "bedrock" ? key !== "apiKey" : key === "apiKey")));
      if (!window.confirm(providerChoice === "bedrock" ? "Save Bedrock settings locally in Studio? Entered credentials are stored as a private plaintext file on this device. No model request will be sent." : "Save provider settings? A selected model also updates shared niral di configuration. Entered credentials are stored as a private plaintext file for Studio only. No model request will be sent.")) return;
      const current = await request(`${endpoint}/di/settings`, input);
      if (alive.current) { setProvider(current); closeSettings(); }
    });
  }
  return <>
    <aside className="di-panel" aria-label="Developer Intelligence" data-mode={layout.mode}>
      <header className="di-heading">
        {visible ? <><DiMark /><h2>Chat</h2><IconButton label="New DI chat" icon={Plus} title="New thread" disabled={busy || running || !data.chats} onClick={() => changeChat({ action: "new" })} /><IconButton label="DI settings" icon={Settings} onClick={openSettings} /><IconButton label={layout.mode === "expanded" ? "Restore DI panel" : "Expand DI panel"} icon={layout.mode === "expanded" ? Minimize2 : Maximize2} onClick={() => onLayout({ ...layout, mode: layout.mode === "expanded" ? "docked" : "expanded" })} /><IconButton label="Collapse DI panel" icon={ChevronRight} onClick={() => onLayout({ ...layout, mode: "collapsed" })} /></> : <><IconButton label={data.approval ? "Open DI approval" : "Open DI panel"} icon={DiMark} data-attention={!!data.approval} onClick={() => onLayout({ ...layout, mode: "docked" })} /><IconButton label="DI settings" icon={Settings} onClick={openSettings} /></>}
      </header>
      <div className="di-content" hidden={!visible}>
        <div className="di-views" role="tablist" aria-label="DI views" onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === "Home" ? false : event.key === "End" ? true : !historyOpen;
          setHistoryOpen(next);
          event.currentTarget.querySelectorAll('[role="tab"]')[Number(next)].focus();
        }}>
          <button type="button" role="tab" id={`${viewId}-conversation-tab`} aria-label="Conversation" aria-selected={!historyOpen} aria-controls={`${viewId}-conversation`} tabIndex={historyOpen ? -1 : 0} onClick={() => setHistoryOpen(false)}>Conversation</button>
          <button type="button" role="tab" id={`${viewId}-threads-tab`} aria-label="Threads" aria-selected={historyOpen} aria-controls={`${viewId}-threads`} tabIndex={historyOpen ? 0 : -1} onClick={() => setHistoryOpen(true)}>Threads<span className="di-thread-count">{data.chats?.length || 0}</span></button>
        </div>
        <div className="di-chat-heading" hidden={!historyOpen && data.messages.length <= 2}><span title={data.title || "New chat"}>{historyOpen ? "Threads" : data.title || "New chat"}</span><small role="status">{historyOpen ? `${data.chats?.length || 0} saved` : data.approval ? "Approval needed" : running ? "Working" : ""}</small></div>
        {(error || data.error) && <p className="di-error" role="alert">{error || data.error}</p>}
        {historyOpen && <section className="di-history" role="tabpanel" id={`${viewId}-threads`} aria-labelledby={`${viewId}-threads-tab`} aria-label="Saved DI chats">
          <label className="di-history-search"><Search size={14} aria-hidden="true" /><input aria-label="Search DI chats" placeholder="Search threads" value={chatQuery} onChange={event => setChatQuery(event.target.value)} /></label>
          {!chats.length && <p className="di-history-empty">{!data.chats ? "Threads unavailable" : chatQuery ? "No matching threads" : "No saved threads"}</p>}
          <div className="di-chat-list">{chats.map(chat => <div className="di-chat-row" data-active={chat.id === data.chatId} key={chat.id}>
            {renaming === chat.id ? <form className="di-chat-rename" onSubmit={event => { event.preventDefault(); void perform(async () => { await action({ action: "rename", id: chat.id, title: chatTitle }); setRenaming(null); }); }}><input aria-label="Chat title" maxLength={80} value={chatTitle} onChange={event => setChatTitle(event.target.value)} autoFocus /><button type="submit" aria-label="Save chat title" title="Save chat title" disabled={busy || !chatTitle.trim()}><Check size={14} /></button><IconButton label="Cancel chat rename" icon={X} onClick={() => setRenaming(null)} /></form> : <><button className="di-chat-open" disabled={busy || running} aria-label={`Open chat ${chat.title}`} aria-current={chat.id === data.chatId ? "true" : undefined} onClick={() => changeChat({ action: "open", id: chat.id })}><span>{chat.title}</span><small>{chat.messageCount} messages{chat.updatedAt ? ` / ${new Date(chat.updatedAt).toLocaleDateString()}` : ""}</small></button><IconButton label={`Rename chat ${chat.title}`} icon={Pencil} disabled={busy || running} onClick={() => { setRenaming(chat.id); setChatTitle(chat.title); }} /><IconButton label={`Delete chat ${chat.title}`} icon={Trash2} disabled={busy || running} onClick={() => { if (window.confirm(`Delete saved chat "${chat.title}" and its local transcript? This cannot be undone.`)) void perform(async () => { await action({ action: "delete", id: chat.id }); if (chat.id === data.chatId) { setReview(null); setAttachment(null); } }); }} /></>}
          </div>)}</div>
        </section>}
        <div className="di-conversation" role="tabpanel" id={`${viewId}-conversation`} aria-labelledby={`${viewId}-conversation-tab`} aria-label="DI conversation" hidden={historyOpen} ref={conversation} onScroll={event => { const target = event.currentTarget; follow.current = target.scrollHeight - target.scrollTop - target.clientHeight < 48; }}>
          {!data.messages.length && <div className="di-empty"><DiMark size={44} /><h3>Di</h3></div>}
          {data.messages.map(message => <article className="di-message" data-role={message.role} key={message.id}><header>{message.role === "user" ? <strong>You</strong> : <DiMark size={18} />}<CopyText label={message.role === "user" ? "Copy message" : "Copy response"} getText={() => message.content} /></header>{message.role === "user" ? <div className="di-user-text">{message.content}</div> : <MarkdownMessage content={message.content} />}</article>)}
          {!!data.activity?.length && <ol className="di-activity" data-idle={!running || undefined} aria-label="DI activity">{data.activity.map(item => <li key={item.id} data-status={item.status}>{item.status === "running" ? <LoaderCircle size={14} className="di-spinner" aria-hidden="true" /> : item.status === "completed" ? <Check size={14} aria-hidden="true" /> : <X size={14} aria-hidden="true" />}<span>{toolLabels[item.name] || item.name}{item.path && <code>{item.path}</code>}{item.detail && <code title={item.detail}>{item.detail}</code>}</span><small>{item.status}</small></li>)}</ol>}
          {data.partial?.content && <article className="di-message" data-role="assistant" aria-label="Live DI response"><header><DiMark size={18} />{!running && <small>Interrupted</small>}</header><MarkdownMessage content={data.partial.content} /></article>}
          {running && !data.approval && <div className="di-progress" role="status"><LoaderCircle size={14} className="di-spinner" aria-hidden="true" />{data.edit ? "Checking editor before saving" : data.progress?.type === "retrying" ? `Provider busy, retrying (${data.progress.attempt})` : data.progress?.type === "preparing" ? `Preparing: ${toolLabels[data.progress.name] || data.progress.name}` : data.progress?.type === "tool" ? toolLabels[data.progress.name] || data.progress.name : data.partial?.content ? "Responding" : "Waiting for response"}</div>}
          {data.edit && activeRun !== data.runId && <button disabled={busy} onClick={() => setActiveRun(data.runId)}>Continue Agent edits</button>}
          {data.runMode === "agent" && data.status === "completed" && !!data.activity?.length && !data.changes?.some(change => change.runId === data.runId) && <p className="di-note" role="status">No files changed</p>}
          {!!data.changes?.length && <section aria-label="Agent changed files"><h3>Changed files</h3>{[...data.changes].reverse().map(change => <div className="di-proposal" key={change.id}><span title={change.path}>{change.path}</span><small>{["written", "kept"].includes(change.status) ? "Saved" : change.status}</small><button disabled={busy} aria-label={`View changes ${change.path}`} onClick={() => setReview({ proposal: change, saved: true })}>View changes</button>{change.status === "written" && <><IconButton label={`Keep ${change.path}`} icon={Check} disabled={busy || running} onClick={() => perform(() => action({ action: "keep", id: change.id }))} /><IconButton label={`Undo ${change.path}`} icon={Undo2} disabled={busy || running} onClick={() => undoChange(change)} /></>}</div>)}</section>}
          {data.approval && <section className="di-approval" data-destructive={data.approval.destructive || undefined} aria-label="DI tool approval"><h3>{toolLabels[data.approval.name] || data.approval.name}{data.approval.destructive && <span className="di-danger-tag">Destructive</span>}</h3><pre>{data.approval.name === "run_command" ? String(data.approval.arguments?.command ?? "") : JSON.stringify(data.approval.arguments, null, 2)}</pre><p>{data.approval.name === "run_command" ? `Run this command in your project with your own account's permissions?${data.approval.reason ? ` Stopped for review: ${data.approval.reason}` : ""}` : data.approval.name === "search_web" ? "Send this query to Bing? Results will be sent to your configured model provider." : data.approval.name === "fetch_webpage" ? "Request this public URL, following public redirects? Extracted page content will be sent to your configured model provider. No login cookies or provider credentials are sent to the website." : data.approval.name === "propose_file" ? "Queue this proposal for a separate editor review? No file will be written." : "Allow this workspace data to be sent to the configured provider?"}</p><div className="di-actions"><button disabled={busy} onClick={() => perform(() => action({ action: "approve", id: data.approval.id, approved: false }))}><X size={14} />Deny</button><button disabled={busy} onClick={() => perform(() => action({ action: "approve", id: data.approval.id, approved: true }))}><Check size={14} />Allow once</button></div></section>}
          {data.proposals.map(proposal => <div className="di-proposal" key={proposal.id}><span title={proposal.path}>{proposal.path}</span>{proposal.status === "pending" ? <><button disabled={busy} onClick={() => compare(proposal)}>Review</button><IconButton label={`Reject ${proposal.path}`} icon={X} disabled={busy} onClick={() => perform(async () => { await action({ action: "resolve", id: proposal.id, status: "rejected" }); if (review?.proposal.id === proposal.id) setReview(null); })} /></> : <small>{proposal.status}</small>}</div>)}
        </div>
        {review && !historyOpen && <section className="di-review" aria-label="DI proposal review"><div className="di-toolbar"><span title={review.proposal.path}>{review.proposal.path}</span>{!review.saved && <button disabled={busy} onClick={apply}><Check size={14} />Apply to editor</button>}<IconButton label="Close DI comparison" icon={X} onClick={() => setReview(null)} /></div><ProposalDiff proposal={review.proposal} /></section>}
        <form className="di-composer" hidden={historyOpen} onSubmit={send}>
          {attachment && <div className="di-attachment"><Paperclip size={13} aria-hidden="true" /><span title={attachment.path}>{attachment.path}</span><IconButton label="Remove DI attachment" icon={X} onClick={() => setAttachment(null)} /></div>}
          <textarea ref={composer} aria-label="Message DI" placeholder="Ask Di..." rows={3} maxLength={32768} value={prompt} onChange={event => setPrompt(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (!busy && !running && prompt.trim()) event.currentTarget.form.requestSubmit(); } }} disabled={busy || running} />
            <div className="di-composer-tools"><select aria-label="DI mode" title="Agent saves files; Edit previews proposals; Ask is read-only" value={layout.readOnly ? "ask" : layout.agent ? "agent" : "edit"} disabled={running || busy} onChange={event => onLayout({ ...layout, readOnly: event.target.value === "ask", agent: event.target.value === "agent" })}><option value="agent">Agent</option><option value="ask">Ask</option><option value="edit">Edit</option></select>
            <div className="di-model-picker" ref={modelPicker} onKeyDown={event => { if (event.key === "Enter" && event.target.tagName === "INPUT") event.preventDefault(); if (event.key === "Escape") { event.preventDefault(); setModelPickerOpen(false); modelPicker.current.querySelector("button").focus(); } }}>
              <button type="button" className="di-model" aria-label="Select DI model" aria-expanded={modelPickerOpen} aria-haspopup="dialog" title={provider?.config?.model || "Select model"} disabled={busy || running} onClick={() => { setModelPickerOpen(!modelPickerOpen); if (!modelPickerOpen) void loadModels(); }}><span>{provider?.config?.model || "Select model"}</span><ChevronDown size={12} aria-hidden="true" /></button>
              {modelPickerOpen && <section className="di-model-menu" role="dialog" aria-label="DI model selection"><div className="di-model-search"><span className="di-model-menu-title">Model</span><IconButton label="Refresh DI models" title="Load model catalogue" icon={RefreshCw} disabled={busy} onClick={() => loadModels(true)} /><IconButton label="Manage DI models" icon={Settings} onClick={openSettings} /><IconButton label="Close model list" icon={X} onClick={() => setModelPickerOpen(false)} /></div>{busy && <p role="status">Loading models...</p>}{error && <p className="di-error" role="alert">{error}</p>}<div className="di-model-list">{!!savedModels.length && <h3>Saved connections</h3>}{savedModels.map(item => <button type="button" key={item.id} aria-label={`Use connection ${item.name}`} aria-pressed={item.id === provider.activeProfile} disabled={busy || running} onClick={() => useConnection(item)}><span><strong>{item.name}</strong><small>{item.provider} / {item.config.model || "No model selected"}</small></span>{item.id === provider.activeProfile && <Check size={14} />}</button>)}{!!filteredModels.length && !!savedModels.length && <h3>Provider catalogue</h3>}{filteredModels.map(model => <button type="button" key={model.id} aria-label={`Use model ${model.id}`} aria-pressed={model.id === provider?.config?.model} disabled={busy || running} onClick={() => selectModel(model.id)}><span><strong>{model.name}</strong>{model.name !== model.id && <small>{model.id}</small>}</span>{model.id === provider?.config?.model && <Check size={14} />}</button>)}</div>{!busy && !filteredModels.length && !savedModels.length && <p>No models available</p>}</section>}
            </div><div className="di-composer-actions"><input ref={filePicker} type="file" hidden accept=".txt,.md,.json,.csv,.tsv,.log,.yml,.yaml,.xml,.html,.css,.sql,.js,.mjs,.cjs,.ts,.jsx,.tsx,.niral,.nrs,.py,.rb,.go,.sh,.pdf,.png,.jpg,.jpeg,.gif,.webp,text/*,image/*,application/pdf,application/json" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void attachFile(file); }} /><IconButton label="Attach a file" icon={Paperclip} disabled={busy || running} onClick={() => filePicker.current?.click()} /><IconButton label="Attach current editor snapshot" icon={FileCode2} disabled={busy || running} onClick={() => perform(async () => { const context = getContext(); if (new TextEncoder().encode(context.content).length > 24576) throw new Error("Editor attachment exceeds 24 KiB."); setAttachment(context); })} />{running ? <IconButton label="Stop DI" icon={Square} disabled={busy} onClick={() => perform(() => action({ action: "cancel" }))} /> : <button type="submit" aria-label="Send to DI" title="Send to DI" className="workbench-icon di-send" disabled={busy || !prompt.trim()}><ArrowUp size={16} /></button>}</div></div>
        </form>
        {!historyOpen && !!data.messages.length && <details className="di-context"><summary><Database size={12} aria-hidden="true" /><span>{data.context?.messages || 0} / {data.context?.maxMessages || 240} messages in context</span></summary><dl><dt>Context size</dt><dd>{((data.context?.bytes || 0) / 1024).toFixed(0)} / {((data.context?.maxBytes || 786432) / 1024).toFixed(0)} KiB</dd><dt>Local transcript</dt><dd>{data.messages.length} messages</dd><dt>Editor snapshot</dt><dd>{attachment?.path || "Not attached"}</dd><dt>Runs recorded</dt><dd>{data.runLog?.length || 0}</dd></dl>{!!data.runLog?.length && <CopyText label="Copy run log" getText={() => JSON.stringify(data.runLog, null, 2)} />}</details>}
      </div>
    </aside>
    <dialog ref={settings} className="di-settings" aria-label="DI settings" onCancel={() => setCredentials(emptyCredentials)} onClose={() => setCredentials(emptyCredentials)}><form onSubmit={saveSettings} onInvalid={event => { const details = event.target.closest("details"); if (details) details.open = true; }}>
      <header className="di-heading"><DiMark /><h2>DI Settings</h2><IconButton label="Reload DI settings" icon={RefreshCw} disabled={busy} onClick={openSettings} /><IconButton label="Close DI settings" icon={X} onClick={closeSettings} /></header>
      <div className="di-settings-tabs" role="tablist" aria-label="DI settings sections" onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? "models" : event.key === "End" ? "panel" : settingsTab === "models" ? "panel" : "models";
        setSettingsTab(next); event.currentTarget.querySelector(`[data-tab="${next}"]`).focus();
      }}>{["models", "panel"].map(tab => <button type="button" role="tab" key={tab} data-tab={tab} id={`${viewId}-settings-${tab}-tab`} aria-label={`DI settings ${tab}`} aria-selected={settingsTab === tab} aria-controls={`${viewId}-settings-${tab}`} tabIndex={settingsTab === tab ? 0 : -1} onClick={() => setSettingsTab(tab)}>{tab === "models" ? "Models" : "Panel"}</button>)}</div>
      <div className="di-settings-body">
        <section className="di-connections" role="tabpanel" id={`${viewId}-settings-models`} aria-labelledby={`${viewId}-settings-models-tab`} hidden={settingsTab !== "models"}>
          <nav className="di-connection-nav" aria-label="Saved DI connections"><div className="di-connection-heading"><h3>Connections</h3><IconButton label="Add DI connection" icon={Plus} disabled={busy || running} onClick={addConnection} /></div>
            <div className="di-connection-list">{(provider?.profiles || []).map(item => <div className="di-connection-row" key={item.id} data-selected={!newConnection && item.id === profileId}>
              <button type="button" className="di-connection-select" aria-label={`Edit connection ${item.name}`} aria-pressed={!newConnection && item.id === profileId} disabled={busy || running} onClick={() => editConnection(item)}><span><strong>{item.name}</strong><small>{item.provider}</small></span>{item.id === provider.activeProfile && <Check size={14} aria-label="Active connection" />}</button>
              <IconButton label={`Remove connection ${item.name}`} icon={Trash2} disabled={busy || running || item.id === provider.activeProfile} onClick={() => removeConnection(item)} />
            </div>)}{newConnection && <div className="di-connection-draft"><Plus size={14} />New connection</div>}{!newConnection && !provider?.profiles?.length && <p>No saved connections</p>}</div>
          </nav>
          <fieldset className="di-connection-editor" disabled={busy || running || settingsTab !== "models"}><legend>{newConnection ? "New connection" : "Connection"}</legend>
            <div className="di-connection-fields">
              <label>Name<input aria-label="DI connection name" maxLength={80} placeholder={config.model || "Connection name"} value={profileName} onChange={event => setProfileName(event.target.value)} /></label>
              <label>Provider<select aria-label="DI provider" value={providerChoice} onChange={event => chooseProvider(event.target.value)}>{(provider?.presets || [{ id: "custom", name: "Custom" }]).map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}</select></label>
              <label className="di-field-wide">Exact model or deployment<input aria-label="DI model ID" value={config.model} onChange={event => setConfig({ ...config, model: event.target.value })} /></label>
              {providerChoice === "bedrock" ? <label className="di-field-wide">AWS region<input required aria-label="AWS region" placeholder="us-east-1" value={config.region} onChange={event => setConfig({ ...config, region: event.target.value })} /></label> : !["openai", "anthropic"].includes(providerChoice) && <label className="di-field-wide">{providerChoice === "azure" ? "Azure endpoint or API URL" : "API base URL"}<input required aria-label="DI API base URL" type="url" value={config.baseURL} onChange={event => setConfig({ ...config, baseURL: event.target.value })} /></label>}
              {config.auth !== "none" && <><label className="di-field-wide">Credentials<select aria-label="DI credential source" value={credentialMode} onChange={event => { setCredentialMode(event.target.value); setCredentials(emptyCredentials); }}><option value="local">Save on this device</option><option value="environment">Environment variables</option></select></label>
                {credentialMode === "local" ? providerChoice === "bedrock" ? <><label>AWS access key ID<input aria-label="AWS access key ID" required={!savedCredential || !!credentials.secretAccessKey || !!credentials.sessionToken} autoComplete="off" value={credentials.accessKeyId} placeholder={savedCredential ? "Saved locally" : ""} onChange={event => setCredentials({ ...credentials, accessKeyId: event.target.value })} /></label><label>AWS secret access key<input aria-label="AWS secret access key" type="password" required={!savedCredential || !!credentials.accessKeyId || !!credentials.sessionToken} autoComplete="new-password" value={credentials.secretAccessKey} placeholder={savedCredential ? "Saved locally" : ""} onChange={event => setCredentials({ ...credentials, secretAccessKey: event.target.value })} /></label><label className="di-field-wide">AWS session token (optional)<input aria-label="AWS session token" type="password" autoComplete="new-password" value={credentials.sessionToken} onChange={event => setCredentials({ ...credentials, sessionToken: event.target.value })} /></label></> : <label className="di-field-wide">API key<input aria-label="DI API key" type="password" required={!savedCredential} autoComplete="new-password" value={credentials.apiKey} placeholder={savedCredential ? "Saved locally" : ""} onChange={event => setCredentials({ ...credentials, apiKey: event.target.value })} /></label> : providerChoice === "bedrock" ? <p className="di-field-wide">AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN (optional)</p> : <label className="di-field-wide">Credential environment variable name<input required autoComplete="off" pattern="[A-Za-z_][A-Za-z0-9_]*" value={config.keyEnv} onChange={event => setConfig({ ...config, keyEnv: event.target.value })} /></label>}
              </>}
            </div>
            <details className="di-advanced"><summary>Advanced</summary><div className="di-connection-fields">
              {["custom", "azure"].includes(providerChoice) && <label>Protocol<select aria-label="DI protocol" value={config.protocol} onChange={event => setConfig({ ...config, protocol: event.target.value })}><option value="responses">Responses</option><option value="chat-completions">Chat Completions</option>{providerChoice === "custom" && <option value="anthropic">Anthropic Messages</option>}</select></label>}
              <label>Output token budget<input aria-label="DI output token budget" type="number" min="1" step="1" placeholder={config.protocol === "anthropic" ? "4096 (Anthropic fallback)" : "Provider default"} value={config.maxOutputTokens} onChange={event => setConfig({ ...config, maxOutputTokens: event.target.value })} /></label>
              {providerChoice === "custom" && <label>Authentication<select aria-label="DI authentication" value={config.auth} onChange={event => setConfig({ ...config, auth: event.target.value })}>{["bearer", "api-key", "x-api-key", "none"].map(auth => <option key={auth} value={auth}>{auth}</option>)}</select></label>}
              {["custom", "azure"].includes(providerChoice) && <label>API version<input aria-label="DI API version" value={config.apiVersion} onChange={event => setConfig({ ...config, apiVersion: event.target.value })} /></label>}
              {["openai", "anthropic"].includes(providerChoice) && <label className="di-field-wide">API base URL<input aria-label="DI API base URL" type="url" readOnly value={config.baseURL} /></label>}
            </div>{savedCredential && <button type="button" className="di-remove-credential" onClick={() => perform(async () => { if (!window.confirm("Remove the locally saved credentials and matching copies in saved models? Environment credentials, if present, remain available.")) return; const current = await request(`${endpoint}/di/settings`, { action: "clear-credentials", ...(profileId ? { profileId } : {}), revision: provider.revision }); if (alive.current) { setProvider(current); setCredentials(emptyCredentials); } })}><Trash2 size={14} />Remove saved credentials</button>}</details>
          </fieldset>
        </section>
        <section className="di-panel-preferences" role="tabpanel" id={`${viewId}-settings-panel`} aria-labelledby={`${viewId}-settings-panel-tab`} hidden={settingsTab !== "panel"}><fieldset disabled={busy || running}><legend>Panel preferences</legend><label>Panel state<select aria-label="DI panel state" value={layout.mode} onChange={event => onLayout({ ...layout, mode: event.target.value })}><option value="collapsed">Collapsed</option><option value="docked">Docked</option><option value="expanded">Expanded</option></select></label><label>Width <output>{layout.width}px</output><input aria-label="DI panel width" type="range" min="360" max="900" step="20" value={layout.width} onChange={event => onLayout({ ...layout, width: Number(event.target.value) })} /></label><label className="di-checkbox"><input type="checkbox" checked={layout.readOnly} onChange={event => onLayout({ ...layout, readOnly: event.target.checked })} />Read-only by default</label></fieldset></section>
      </div>
      {error && <p className="di-error" role="alert">{error}</p>}
      <footer className="di-settings-footer"><small role="status">{busy ? "Updating..." : settingsTab === "panel" ? "Saved automatically" : savedCredential ? "Credentials saved locally" : "Private local storage"}</small><button type="button" onClick={closeSettings}>{settingsTab === "panel" ? "Done" : "Cancel"}</button><button type="submit" className="di-save-connection" hidden={settingsTab !== "models"} disabled={busy || running || !provider}><Check size={14} />Save and use</button></footer>
    </form></dialog>
  </>;
}
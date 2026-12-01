import { useEffect, useEffectEvent, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createEditor, createDocument, expandDocumentStyles, createLanguageClient, observeProblems, applyEditorSettings } from "./monaco-editor.js";
import { WorkspaceSearch, Problems, EditorSettings } from "./workspace-tools.jsx";
import { editorSettingsKey, normalizeEditorSettings, readEditorSettings } from "./editor-settings.js";
import { language } from "./monaco-language.js";
import { ChevronDown, ChevronRight, CodeXml, Command, Download, ExternalLink, FileCode2, FilePlus2, Files, Folder, FolderCode, FolderOpen, FolderPlus, LayoutGrid, LoaderCircle, PanelBottom, PanelLeft, Play, Redo2, RefreshCw, RotateCw, Save, SaveAll, Search, Square, Terminal, Undo2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TerminalPanel } from "./terminal-panel";
import { GitBranch, MoreHorizontal, Pencil, Trash2, CircleAlert, TriangleAlert, Settings } from "lucide-react";
import { SourceControl, GitDiff } from "./source-control";
import { Workbench, workbenchViews } from "./workbench.jsx";
import { DIPanel, DiMark, diSettingsKey, normalizeDISettings, readDISettings } from "./di-panel.jsx";

const filename = path => path.split("/").pop();
const parentPath = path => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

function Tool({ label, icon: Icon, activity = false, ...props }) {
  return <Button type="button" variant="ghost" size="icon" className="size-8 min-h-0 shrink-0 rounded-sm border-transparent bg-transparent p-0 shadow-none" title={label} aria-label={label} {...props}><Icon className={activity ? "size-6" : "size-4"} aria-hidden="true" /></Button>;
}

function ResizeHandle({ axis, root, hidden = false }) {
  const column = axis === "column";
  const [value, setValue] = useState(column ? 260 : 220);
  const dragging = useRef(false);
  function resize(next) {
    const bounds = root.current.getBoundingClientRect();
    const maximum = column ? Math.min(480, bounds.width * 0.55) : bounds.height * 0.55;
    const size = Math.round(Math.max(column ? 180 : 100, Math.min(maximum, next)));
    root.current.style.setProperty(column ? "--ide-explorer-width" : "--ide-output-height", `${size}px`);
    setValue(size);
  }
  return <div className={`ide-resize ide-resize-${axis}`} hidden={hidden} role="separator" tabIndex={0}
    aria-label={column ? "Explorer width" : "Output height"} aria-orientation={column ? "vertical" : "horizontal"}
    aria-valuenow={value} aria-valuemin={column ? 180 : 100}
    onPointerDown={event => { dragging.current = true; event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault(); }}
    onPointerMove={event => {
      if (!dragging.current) return;
      const bounds = root.current.getBoundingClientRect();
      resize(column ? event.clientX - bounds.left - 48 : bounds.bottom - event.clientY - 66);
    }}
    onPointerUp={event => { dragging.current = false; event.currentTarget.releasePointerCapture(event.pointerId); }}
    onLostPointerCapture={() => { dragging.current = false; }}
    onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      resize(value + (["ArrowRight", "ArrowUp"].includes(event.key) ? 20 : -20));
    }} />;
}

function FileList({ path, folders, expanded, selectedFolder, active, onFolder, onFile, onMenu }) {
  const folder = folders[path];
  if (!folder) return <p className="ide-tree-note">Loading...</p>;
  return <ul className="ide-file-list">
    {folder.entries.map(entry => <li key={entry.path}>
      <div className="flex min-w-0 items-center"><button type="button" className={`ide-file-row min-w-0 flex-1 ${entry.path === active || entry.kind === "directory" && selectedFolder === entry.path ? "is-selected" : ""}`}
        title={entry.path} aria-label={entry.path} aria-expanded={entry.kind === "directory" ? !!expanded[entry.path] : undefined}
        onContextMenu={event => { event.preventDefault(); onMenu(entry); }}
        onKeyDown={event => { if (event.key === "ContextMenu" || event.shiftKey && event.key === "F10") { event.preventDefault(); onMenu(entry); } }}
        onClick={() => entry.kind === "directory" ? onFolder(entry.path) : onFile(entry.path)}>
        {entry.kind === "directory" ? <>{expanded[entry.path] ? <ChevronDown /> : <ChevronRight />}{expanded[entry.path] ? <FolderOpen className="ide-folder-icon" /> : <Folder className="ide-folder-icon" />}</> : <><span className="ide-tree-spacer" /><FileCode2 className="ide-file-icon" /></>}
        <span>{entry.name}</span>
      </button><Tool label={`Actions for ${entry.path}`} icon={MoreHorizontal} onClick={() => onMenu(entry)} /></div>
      {entry.kind === "directory" && expanded[entry.path] && <FileList {...{ folders, expanded, selectedFolder, active, onFolder, onFile, onMenu }} path={entry.path} />}
    </li>)}
    {!folder.entries.length && <li className="ide-tree-note">Empty folder</li>}
    {folder.truncated && <li className="ide-tree-note">First 1,000 entries</li>}
  </ul>;
}

function Workspace({ project, busy, request, onAction, onDirtyChange }) {
  const workspace = useRef(null);
  const palette = useRef(null);
  const paletteInput = useRef(null);
  const paletteResults = useRef(null);
  const paletteAction = useRef(null);
  const saveAllRef = useRef(null);
  const documents = useRef(new Map());
  const editorHost = useRef(null);
  const editor = useRef(null);
  const languageClient = useRef(null);
  const settingsDialog = useRef(null);
  const [settings, setSettings] = useState(() => readEditorSettings());
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [settingsError, setSettingsError] = useState("");
  const [diSettings, setDISettings] = useState(readDISettings);
  const [diSettingsSignal, setDISettingsSignal] = useState(0);
  const [elementSignal, setElementSignal] = useState(null);
  const diSettingsRef = useRef(null);
  if (diSettingsRef.current === null) diSettingsRef.current = diSettings;
  const [languageStatus, setLanguageStatus] = useState({ label: "Niral", detail: "" });
  const [navigation, setNavigation] = useState(null);
  const [openProblems, setProblems] = useState([]);
  const [workspaceProblems, setWorkspaceProblems] = useState({ files: [], checked: 0, total: 0, checking: true });
  const [diskStatus, setDiskStatus] = useState("");
  const activeRef = useRef(null);
  const saveRef = useRef(null);
  const alive = useRef(true);
  const loading = useRef(new Set());
  const dialog = useRef(null);
  const closeDialog = useRef(null);
  const fileMenu = useRef(null);
  const mutationDialog = useRef(null);
  const [menuEntry, setMenuEntry] = useState(null);
  const [mutation, setMutation] = useState(null);
  const [destination, setDestination] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [mutating, setMutating] = useState(false);
  const [mutationError, setMutationError] = useState("");
  const gitLock = useRef(false);
  const diffSequence = useRef(0);
  const draftPrefix = `niral.ide.draft.${project.id}.`;
  const [recovery] = useState(() => {
    const files = new Map();
    const versions = new Map();
    let error = "";
    try {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key?.startsWith(draftPrefix)) continue;
        try {
          const serialized = localStorage.getItem(key);
          const draft = JSON.parse(serialized);
          if (draft?.version !== 1 || typeof draft.path !== "string" || !draft.path ||
            key !== `${draftPrefix}${encodeURIComponent(draft.path)}` ||
            ![draft.content, draft.saved, draft.revision].every(value => typeof value === "string")) throw new Error("Invalid draft");
          files.set(draft.path, draft);
          versions.set(draft.path, serialized);
        } catch { error = "Some saved drafts could not be read. Their browser copies were retained."; }
      }
    } catch { error = "Draft recovery is unavailable in this browser. Save your files before leaving."; }
    return { files, versions, error };
  });
  const drafts = useRef(recovery.files);
  const draftVersions = useRef(recovery.versions);
  const [draftError, setDraftError] = useState(recovery.error);
  const viewStorageKey = `niral.ide.views.${project.id}`;
  const [rememberedViews] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(viewStorageKey));
      if (value?.version === 1) return value;
    } catch {}
    return {};
  });
  const [sidebar, setSidebar] = useState(["git", "search"].includes(rememberedViews.sidebar) ? rememberedViews.sidebar : "files");
  const [toolView, setToolView] = useState(workbenchViews.some(view => view.id === rememberedViews.toolView) ? rememberedViews.toolView : null);
  const [diff, setDiff] = useState(null);
  const [closingPath, setClosingPath] = useState(null);
  const [closeError, setCloseError] = useState("");
  const tabStorageKey = `niral.ide.tabs.${project.id}`;
  const [remembered] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(tabStorageKey));
      if (value?.version === 1 && Array.isArray(value.tabs)) {
        return { tabs: [...new Set(value.tabs.filter(path => typeof path === "string" && path.length > 0))], active: value.active };
      }
    } catch {}
    return { tabs: [], active: null };
  });
  const [restored, setRestored] = useState(false);
  const [tabs, setTabs] = useState([]);
  const [active, setActive] = useState(null);
  const [, setVersion] = useState(0);
  const [folders, setFolders] = useState({});
  const [expanded, setExpanded] = useState({});
  const [selectedFolder, setSelectedFolder] = useState("");
  const [explorer, setExplorer] = useState(rememberedViews.explorer !== false);
  const [logs, setLogs] = useState(rememberedViews.logs === true);
  const [panelView, setPanelView] = useState(["output", "problems"].includes(rememberedViews.panelView) ? rememberedViews.panelView : "terminal");
  const [panelMaximized, setPanelMaximized] = useState(rememberedViews.panelMaximized === true);
  const [terminalSignal, setTerminalSignal] = useState(0);
  const [error, setError] = useState("");
  const [kind, setKind] = useState("file");
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [creationError, setCreationError] = useState("");
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteSelection, setPaletteSelection] = useState(0);
  const [fileIndex, setFileIndex] = useState([]);
  const [indexing, setIndexing] = useState(false);
  const [indexError, setIndexError] = useState("");
  const endpoint = `/api/projects/${project.id}`;
  const current = documents.current.get(active);
  const problems = [...openProblems, ...workspaceProblems.files.filter(file => !documents.current.has(file.path)).flatMap(file => file.diagnostics)];
  const dirty = [...documents.current.values()].some(file => file.dirty);
  const running = project.status === "running";
  const working = busy || ["starting", "stopping"].includes(project.status);
  const refresh = () => { if (alive.current) setVersion(value => value + 1); };

  function persistDraft(path, file) {
    const key = `${draftPrefix}${encodeURIComponent(path)}`;
    try {
      if (localStorage.getItem(key) !== (draftVersions.current.get(path) ?? null)) {
        if (alive.current) setDraftError(`The draft for ${path} changed in another IDE window. This window's edits are not being backed up; save or download them before leaving.`);
        return false;
      }
      if (file?.dirty) {
        const draft = { version: 1, path, content: file.model.getValue(undefined, true), saved: file.saved, revision: file.revision };
        drafts.current.set(path, draft);
        const serialized = JSON.stringify(draft);
        localStorage.setItem(key, serialized);
        draftVersions.current.set(path, serialized);
      } else {
        drafts.current.delete(path);
        localStorage.removeItem(key);
        draftVersions.current.delete(path);
      }
      return true;
    } catch { if (alive.current) setDraftError("Draft recovery could not be updated. Save your files before leaving; older browser copies may remain."); return false; }
  }

  function newTerminal() { setPanelView("terminal"); setLogs(true); setTerminalSignal(value => value + 1); }
  function toggleTerminal() { setPanelView("terminal"); setLogs(value => !value || panelView !== "terminal"); }
  function toggleOutput() { setPanelView("output"); setLogs(value => !value || panelView !== "output"); }
  function showSourceControl() { setSidebar("git"); setExplorer(true); }
  function showSearch() { setSidebar("search"); setExplorer(true); }
  function showProblems() { setPanelView("problems"); setLogs(true); }
  function showSettings() { if (!settingsDialog.current.open) settingsDialog.current.showModal(); }
  function changeDISettings(value) {
    const next = normalizeDISettings(value);
    diSettingsRef.current = next;
    setDISettings(next);
    try { localStorage.setItem(diSettingsKey, JSON.stringify(next)); }
    catch { setError("DI panel preferences could not be saved in this browser."); }
  }
  function showDI() { changeDISettings({ ...diSettings, mode: diSettings.mode === "collapsed" ? "docked" : "collapsed" }); }
  function getDIContext(path = activeRef.current) {
    const file = documents.current.get(path);
    if (!file || file.model.isDisposed()) throw new Error("Open a file before attaching an editor snapshot.");
    return { path, content: file.model.getValue(undefined, true) };
  }
  async function getDITarget(proposal) {
    if (proposal.revision === null) {
      if (documents.current.has(proposal.path) || drafts.current.has(proposal.path)) throw new Error("A local editor or recovered draft already uses this path.");
      return null;
    }
    const target = await getHistoryTarget(proposal.path);
    if (target.revision !== proposal.revision || target.base !== proposal.base) throw new Error("This file has changed or contains unsaved edits. Save your work and ask DI for a fresh proposal.");
    return target;
  }
  async function applyDIProposal(proposal, target) {
    if (proposal.revision === null) {
      if (!alive.current || gitLock.current || documents.current.has(proposal.path) || drafts.current.has(proposal.path)) throw new Error("The workspace changed. Review the proposal again.");
      await request(`${endpoint}/files/create`, { path: proposal.path, kind: "file" });
      await refreshFiles();
      target = await getHistoryTarget(proposal.path);
      if (target.base !== "") throw new Error("The new file is no longer empty. Its current contents were kept.");
    }
    await applyHistory({ ...target, content: proposal.content });
  }
  async function applyDIAgentEdit(change, commit, undo = false) {
    const path = change.path;
    const file = documents.current.get(path);
    const version = file?.model.getVersionId();
    const expected = undo ? change.hash : change.revision;
    const content = undo ? change.base : change.content;
    const removing = undo && change.revision === null;
    const guard = () => {
      if (!alive.current || gitLock.current || loading.current.has(path) || documents.current.get(path) !== file || file && (file.dirty || file.saving || file.conflict || file.model.isDisposed() || file.model.getVersionId() !== version)) throw new Error(`Agent stopped: ${path} has unsaved edits or an active file operation. Your editor contents were kept.`);
      if (drafts.current.has(path) || localStorage.getItem(`${draftPrefix}${encodeURIComponent(path)}`) !== null) throw new Error(`Agent stopped: ${path} has a recovered draft or edits in another window. Save or resolve them first.`);
      if (expected === null && file) throw new Error(`Agent stopped: an editor already uses ${path}.`);
    };
    guard();
    if (expected !== null) {
      const disk = await request(`${endpoint}/file?path=${encodeURIComponent(path)}`);
      guard();
      if (disk.revision !== expected || file && (file.revision !== expected || file.model.getValue(undefined, true) !== disk.content)) throw new Error(`Agent stopped: ${path} changed since it was read. Its newer contents were kept.`);
      if (file && disk.content.startsWith("\uFEFF") !== content.startsWith("\uFEFF")) throw new Error("Agent stopped: changing the editor's byte-order mark is not supported.");
    }
    gitLock.current = true;
    editor.current.updateOptions({ readOnly: true });
    try {
      const result = await commit();
      if (!alive.current) return;
      if (file && (file.model.isDisposed() || file.model.getVersionId() !== version)) throw new Error(`The disk operation completed, but ${path} changed in the editor. Its editor contents were kept; reload or reconcile them before saving.`);
      if (!removing) {
        const saved = { content, revision: undo ? change.revision : result.hash };
        if (file) {
          file.saved = saved.content; file.revision = saved.revision;
          replaceModelContent(file, content);
          file.dirty = false; file.conflict = false; file.recoveryIssue = ""; file.recovered = false;
          persistDraft(path, file);
        } else {
          documents.current.set(path, makeDocument(path, saved, undefined, false));
          setTabs(previous => previous.includes(path) ? previous : [...previous, path]);
        }
        closeDiff(); setActive(path); setSelectedFolder(parentPath(path)); setSidebar("files"); setExplorer(true);
      }
    } finally {
      gitLock.current = false;
      if (alive.current) { editor.current.updateOptions({ readOnly: false }); refresh(); }
    }
    if (!alive.current) return;
    if (removing && file) discardFile(path);
    const parents = path.split("/").slice(0, -1).map((part, index, parts) => parts.slice(0, index + 1).join("/"));
    setExpanded(previous => ({ ...previous, ...Object.fromEntries(parents.map(parent => [parent, true])) }));
    await refreshFiles();
    for (const parent of parents) await loadFolder(parent);
    languageClient.current?.checkWorkspace?.();
  }
  function showTool(view) { setToolView(view); setPanelMaximized(false); }
  async function askDIAboutElement(element) {
    await openWorkbenchSource(element);
    if (!alive.current || !documents.current.has(element.path)) return;
    if (diSettingsRef.current.mode === "collapsed") changeDISettings({ ...diSettingsRef.current, mode: "docked" });
    setElementSignal({ element });
  }
  async function openWorkbenchSource({ path, line = 1, column = 1 }) {
    if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\\") || path.includes(":") || path.split("/").some(part => !part || part === "." || part === "..") || !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) return;
    if (documents.current.get(path)?.dirty) { setError("Save or reload this file before navigating to its running source location."); return; }
    try {
      const disk = await request(`${endpoint}/file?path=${encodeURIComponent(path)}`);
      await openLocation(path, { startLineNumber: line, startColumn: column, endLineNumber: line, endColumn: column }, { revision: disk.revision });
      closeDiff();
    } catch (failure) { if (alive.current) setError(failure.message); }
  }
  async function getHistoryTarget(path) {
    if (gitLock.current) throw new Error("Wait for the Git operation to finish.");
    await openFile(path);
    const file = documents.current.get(path);
    if (!alive.current || !file || file.saving || file.model.isDisposed()) throw new Error("Open an available file before comparing history.");
    return { path, base: file.model.getValue(undefined, true), content: file.model.getValue(undefined, true), version: file.model.getVersionId(), revision: file.revision, model: file.model.id };
  }
  async function applyHistory({ path, base, version, revision, model, content }) {
    const file = documents.current.get(path);
    const unchanged = () => alive.current && !gitLock.current && file && documents.current.get(path) === file && !file.saving && !file.model.isDisposed() && file.model.id === model && file.model.getVersionId() === version && file.revision === revision && file.model.getValue(undefined, true) === base;
    if (!unchanged()) throw new Error("The editor changed. Select the history version again before restoring.");
    const disk = await request(`${endpoint}/file?path=${encodeURIComponent(path)}`);
    if (!unchanged() || disk.revision !== revision) throw new Error("The file changed. Refresh the comparison before restoring.");
    if (base.startsWith("\uFEFF") !== content.startsWith("\uFEFF")) throw new Error("The history version has a different byte-order mark. Restore its encoding outside the editor.");
    replaceModelContent(file, content);
    closeDiff(); setActive(path); refresh();
  }
  function replaceModelContent(file, content) {
    const eol = content.match(/\r\n|\n/);
    file.model.pushStackElement();
    if (eol) file.model.pushEOL(eol[0] === "\r\n" ? 1 : 0);
    file.model.pushEditOperations(null, [{ range: file.model.getFullModelRange(), text: content.startsWith("\uFEFF") ? content.slice(1) : content }], () => null);
    file.model.pushStackElement();
  }
  function changeSettings(value) {
    const next = normalizeEditorSettings(value);
    setSettings(next);
    try { localStorage.setItem(editorSettingsKey, JSON.stringify({ version: 1, settings: next })); setSettingsError(""); }
    catch { setSettingsError("Settings could not be saved in this browser. Changes apply for this session only."); }
  }
  async function openLocation(path, selection, expected = {}) {
    if (gitLock.current) return;
    try {
      if (expected.revision) {
        const disk = await request(`${endpoint}/file?path=${encodeURIComponent(path)}`);
        if (!alive.current) return;
        if (disk.revision !== expected.revision) throw new Error(expected.diagnostic ? "This diagnostic changed on disk. Refresh project problems before jumping." : "Search result changed on disk. Refresh search before jumping.");
      }
      await openFile(path);
      const file = documents.current.get(path);
      if (!alive.current || !file || gitLock.current) return;
      if (expected.revision && (file.dirty || file.revision !== expected.revision)) throw new Error(expected.diagnostic ? "This diagnostic refers to a saved file. Wait for the live editor check before jumping." : "Search results refer to saved files. Save or reload this editor, then refresh search before jumping.");
      if (expected.version !== undefined && file.model.getVersionId() !== expected.version) throw new Error("This diagnostic is out of date. Wait for the next language check.");
      setNavigation({ path, selection });
    } catch (failure) { if (alive.current) setError(failure.message); }
  }
  function closeDiff() { diffSequence.current++; setDiff(null); }
  async function openDiff(path, staged) {
    const sequence = ++diffSequence.current;
    setDiff({ path, staged, loading: true });
    if (matchMedia("(max-width: 700px)").matches) setExplorer(false);
    try {
      const result = await request(`${endpoint}/git/diff?path=${encodeURIComponent(path)}&staged=${staged}`);
      if (alive.current && sequence === diffSequence.current) setDiff(result);
    } catch (failure) { if (alive.current && sequence === diffSequence.current) setDiff({ path, staged, error: failure.message }); }
  }
  async function gitAction(action, input) {
    if (gitLock.current || creating || loading.current.size) throw new Error("Wait for current file operations to finish.");
    if ([...documents.current.values()].some(file => file.dirty || file.saving)) throw new Error("Save all editor changes before using Git actions.");
    gitLock.current = true;
    editor.current.updateOptions({ readOnly: true });
    try {
      if (action === "clone") return await request("/api/projects/clone", input);
      const result = await request(`${endpoint}/git/${action}`, input);
      if (!alive.current) return result;
      closeDiff();
      if (["switch", "branch", "pull", "discard"].includes(action)) {
        for (const [path, file] of documents.current) {
          if (action === "discard" && path !== input.path) continue;
          const version = file.model.getVersionId();
          try {
            const disk = await request(`${endpoint}/file?path=${encodeURIComponent(path)}`);
            if (!alive.current || documents.current.get(path) !== file || file.dirty || file.model.getVersionId() !== version) continue;
            file.saved = disk.content; file.revision = disk.revision; file.conflict = false;
            file.model.setValue(disk.content); file.dirty = false;
          } catch (failure) {
            if (alive.current && documents.current.get(path) === file) {
              file.dirty = true; file.conflict = true;
              persistDraft(path, file);
              setError(`Git completed, but ${path} could not be reloaded. The editor copy was retained: ${failure.message}`);
            }
          }
        }
        if (alive.current) { refreshFiles(); refresh(); }
      }
      return result;
    } finally { gitLock.current = false; if (alive.current) editor.current.updateOptions({ readOnly: false }); }
  }
  useEffect(() => {
    const root = workspace.current;
    const owner = root.ownerDocument;
    const dismissOutside = event => {
      const path = event.composedPath();
      for (const menu of root.querySelectorAll(".ide-menu[open]")) {
        if (!path.includes(menu)) menu.open = false;
      }
    };
    const dismissEscape = event => {
      if (event.key !== "Escape") return;
      const menus = root.querySelectorAll(".ide-menu[open]");
      if (!menus.length) return;
      for (const menu of menus) menu.open = false;
      menus[0].querySelector("summary").focus();
      event.preventDefault();
      event.stopPropagation();
    };
    owner.addEventListener("pointerdown", dismissOutside, true);
    owner.addEventListener("focusin", dismissOutside, true);
    owner.addEventListener("keydown", dismissEscape, true);
    return () => {
      owner.removeEventListener("pointerdown", dismissOutside, true);
      owner.removeEventListener("focusin", dismissOutside, true);
      owner.removeEventListener("keydown", dismissEscape, true);
    };
  }, []);
  useEffect(() => {
    const shortcut = event => {
      if (!event.ctrlKey || event.code !== "Backquote") return;
      event.preventDefault();
      setPanelView("terminal");
      if (event.shiftKey) { setLogs(true); setTerminalSignal(value => value + 1); }
      else setLogs(value => !value);
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  async function loadFolder(path) {
    const result = await request(`${endpoint}/files?path=${encodeURIComponent(path)}`);
    if (alive.current) setFolders(previous => ({ ...previous, [path]: result }));
  }

  useEffect(() => {
    alive.current = true;
    loadFolder("").catch(failure => setError(failure.message));
    editor.current = createEditor(editorHost.current, {
      save: () => saveRef.current(), saveAll: () => saveAllRef.current(),
      openFiles: () => paletteAction.current(false), openCommands: () => paletteAction.current(true),
      onCursor: refresh,
    });
    applyEditorSettings(editor.current, [], settingsRef.current);
    languageClient.current = createLanguageClient({ projectId: project.id, request, onStatus: setLanguageStatus, onWorkspace: setWorkspaceProblems,
      openDocument: async (path, selection) => { await openFile(path); if (alive.current) setNavigation({ path, selection }); },
    });
    const problemObserver = observeProblems(project.id, setProblems);
    async function restoreTabs() {
      for (const path of new Set([...remembered.tabs, ...drafts.current.keys()])) {
        if (!alive.current) return;
        await openFile(path, false);
      }
      if (!alive.current) return;
      setTabs(previous => [...remembered.tabs.filter(path => documents.current.has(path)), ...previous.filter(path => !remembered.tabs.includes(path))]);
      setActive(selected => selected || (documents.current.has(remembered.active) ? remembered.active : documents.current.keys().next().value) || null);
      setRestored(true);
    }
    restoreTabs();
    function preventLoss(event) {
      if (gitLock.current || [...documents.current.values()].some(file => file.dirty)) { event.preventDefault(); event.returnValue = ""; }
    }
    window.addEventListener("beforeunload", preventLoss);
    function shortcut(event) {
      if (event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "p") {
        event.preventDefault(); paletteAction.current(event.shiftKey);
      } else if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault(); saveAllRef.current();
      } else if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault(); showSearch();
      } else if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "m") {
        event.preventDefault(); showProblems();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => {
      alive.current = false;
      problemObserver.dispose();
      languageClient.current.dispose();
      editor.current.dispose();
      for (const file of documents.current.values()) { file.listener.dispose(); file.model.dispose(); }
      documents.current.clear();
      window.removeEventListener("beforeunload", preventLoss); window.removeEventListener("keydown", shortcut);
    };
  }, []);

  const checkDisk = useEffectEvent(async () => {
    if (gitLock.current) return;
    const entries = [...documents.current].filter(([, file]) => !file.saving).map(([path, file]) => ({ path, file, revision: file.revision, version: file.model.getVersionId() }));
    for (let offset = 0; offset < entries.length; offset += 16) {
      if (!alive.current || gitLock.current) return;
      const batch = entries.slice(offset, offset + 16);
      const result = await request(`${endpoint}/files/changes`, { files: batch.map(({ path, revision }) => ({ path, revision })) });
      if (!alive.current || gitLock.current) return;
      for (const change of result.files) {
        const original = batch.find(entry => entry.path === change.path);
        if (!original) continue;
        const { path, file, revision, version } = original;
        if (documents.current.get(path) !== file || file.saving || file.model.isDisposed() || file.revision !== revision || file.model.getVersionId() !== version || change.state === "unchanged") continue;
        if (change.state === "changed" && !file.dirty) {
          const view = activeRef.current === path ? editor.current.saveViewState() : null;
          file.saved = change.content; file.revision = change.revision;
          file.conflict = false; file.recoveryIssue = ""; file.recovered = false;
          file.model.setValue(change.content); file.dirty = false;
          persistDraft(path, file);
          if (view) editor.current.restoreViewState(view);
        } else {
          file.conflict = true; file.dirty = true;
          file.recoveryIssue = change.state === "changed" ? `${path} changed on disk. Editor changes were retained. Save is blocked until you reload the disk copy; retain any draft text you need first.` : `${path} is unavailable on disk. The editor copy was retained: ${change.message}`;
          persistDraft(path, file);
        }
      }
    }
    if (alive.current) { setDiskStatus(""); refresh(); }
  });
  useEffect(() => {
    if (editor.current) applyEditorSettings(editor.current, [...documents.current.values()].map(file => file.model), settings);
  }, [settings]);
  useEffect(() => {
    const update = event => { if (event.key === editorSettingsKey || event.key === null) setSettings(readEditorSettings()); };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, []);
  const refreshOnFocus = useEffectEvent(() => { if (!gitLock.current) { refreshFiles(); languageClient.current?.checkWorkspace?.(); } });
  useEffect(() => {
    let pending = false;
    let disposed = false;
    const check = async () => {
      if (pending || disposed || document.visibilityState === "hidden") return;
      pending = true;
      try { await checkDisk(); }
      catch (failure) { if (!disposed) setDiskStatus(`Disk checks unavailable: ${failure.message}`); }
      finally { pending = false; }
    };
    const focus = () => { check(); refreshOnFocus(); };
    const timer = setInterval(check, 3000);
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", check);
    return () => { disposed = true; clearInterval(timer); window.removeEventListener("focus", focus); document.removeEventListener("visibilitychange", check); };
  }, []);

  useEffect(() => {
    if (!restored) return;
    try { localStorage.setItem(tabStorageKey, JSON.stringify({ version: 1, tabs, active })); } catch {}
  }, [restored, tabs, active, tabStorageKey]);
  useEffect(() => {
    try { localStorage.setItem(viewStorageKey, JSON.stringify({ version: 1, sidebar, explorer, logs, panelView, panelMaximized, toolView })); } catch {}
  }, [viewStorageKey, sidebar, explorer, logs, panelView, panelMaximized, toolView]);
  useEffect(() => {
    if (closingPath && !closeDialog.current.open) closeDialog.current.showModal();
  }, [closingPath]);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => { paletteResults.current?.children[paletteSelection]?.scrollIntoView({ block: "nearest" }); }, [paletteSelection]);
  useEffect(() => {
    const previous = documents.current.get(activeRef.current);
    if (previous) previous.viewState = editor.current.saveViewState();
    activeRef.current = active;
    const file = documents.current.get(active);
    editor.current.setModel(file?.model || null);
    if (!file) return;
    editor.current.updateOptions({ ariaLabel: `Editor for ${active}` });
    if (file.viewState) editor.current.restoreViewState(file.viewState);
    editor.current.focus();
    refresh();
  }, [active]);

  useEffect(() => {
    if (!navigation?.selection || active !== navigation.path) return;
    const selection = navigation.selection.startLineNumber ? navigation.selection : { startLineNumber: navigation.selection.lineNumber, endLineNumber: navigation.selection.lineNumber, startColumn: navigation.selection.column, endColumn: navigation.selection.column };
    editor.current.setSelection(selection);
    editor.current.revealRangeInCenter(selection);
  }, [active, navigation]);

  function expandStyles(file) {
    if (!settingsRef.current.formatCssOnOpen) return;
    expandDocumentStyles(file.model).catch(failure => {
      if (alive.current && !file.model.isDisposed()) setError(`Could not expand CSS: ${failure.message}`);
    });
  }

  function makeDocument(path, result, readError, format = true) {
    const draft = drafts.current.get(path);
    const recovered = draft && draft.content !== result?.content;
    const baseline = recovered ? draft : result;
    const recoveryIssue = recovered && (!result ? `Draft recovered, but ${path} could not be read: ${readError}` : result.revision !== draft.revision ? `Draft recovered for ${path}, but the file changed on disk. Save is blocked until you reload the disk copy; retain any draft text you need first.` : "");
    const model = createDocument(project.id, path, recovered ? draft.content : result.content, language(path).id, settingsRef.current);
    const file = { model, saved: recovered ? draft.saved : baseline.content, revision: baseline.revision, dirty: !!recovered, recovered: !!recovered, recoveryIssue, conflict: !!recoveryIssue };
    bindDocument(path, file);
    if (draft && !recovered) persistDraft(path, file);
    if (!recovered && format) expandStyles(file);
    return file;
  }

  function bindDocument(path, file) {
    languageClient.current?.attach(file.model);
    file.listener = file.model.onDidChangeContent(() => {
      file.dirty = !!file.recoveryIssue || file.model.getValue(undefined, true) !== file.saved;
      persistDraft(path, file);
      refresh();
    });
  }

  async function openFile(path, activate = true) {
    if (gitLock.current) return;
    if (activate) closeDiff();
    setError("");
    if (documents.current.has(path)) { if (activate) setActive(path); return; }
    if (loading.current.has(path)) return;
    loading.current.add(path);
    refresh();
    try {
      let result;
      let readError;
      try { result = await request(`${endpoint}/file?path=${encodeURIComponent(path)}`); }
      catch (failure) {
        if (!drafts.current.has(path)) throw failure;
        readError = failure.message;
      }
      if (!alive.current) return;
      documents.current.set(path, makeDocument(path, result, readError));
      setTabs(previous => [...previous, path]);
      if (activate) {
        setSelectedFolder(parentPath(path));
        setActive(path);
        if (matchMedia("(max-width: 700px)").matches) setExplorer(false);
      }
    } catch (failure) { if (alive.current) setError(failure.message); }
    finally { loading.current.delete(path); refresh(); }
  }

  async function saveFile(path = activeRef.current) {
    if (gitLock.current) return false;
    const file = documents.current.get(path);
    if (file?.saving) return false;
    if (!file || !file.dirty) return true;
    if (file.recoveryIssue) { setError(file.recoveryIssue); setCloseError(file.recoveryIssue); return false; }
    file.saving = true;
    refresh();
    try {
      if (settingsRef.current.formatCssOnSave) await expandDocumentStyles(file.model);
      if (!alive.current || file.model.isDisposed()) return false;
      const result = await request(`${endpoint}/file/save`, { path, content: file.model.getValue(undefined, true), revision: file.revision });
      if (!alive.current || file.model.isDisposed()) return false;
      file.saved = result.content;
      file.revision = result.revision;
      file.dirty = file.model.getValue(undefined, true) !== file.saved;
      file.conflict = false;
      file.recovered = file.dirty && file.recovered;
      persistDraft(path, file);
      setError(result.historyWarning || "");
      return true;
    } catch (failure) {
      file.conflict = failure.status === 409;
      if (alive.current) setError(failure.message);
      if (alive.current && closingPath === path) setCloseError(failure.message);
      return false;
    } finally { file.saving = false; refresh(); }
  }
  saveRef.current = saveFile;

  async function saveAllFiles() {
    for (const path of documents.current.keys()) if (!await saveFile(path)) break;
  }
  saveAllRef.current = saveAllFiles;

  async function openPalette(commands = false) {
    setPaletteQuery(commands ? ">" : "");
    setPaletteSelection(0);
    setIndexError("");
    if (!palette.current.open) palette.current.showModal();
    paletteInput.current.focus();
    setIndexing(true);
    try {
      const result = await request(`${endpoint}/file-index`);
      if (alive.current) { setFileIndex(result.paths); if (result.truncated) setIndexError("File index limit reached. Other files remain available in Explorer."); }
    } catch (failure) { if (alive.current) setIndexError(failure.message); }
    finally { if (alive.current) setIndexing(false); }
  }
  paletteAction.current = openPalette;

  async function reloadFile() {
    if (gitLock.current) return;
    const file = documents.current.get(active);
    if (!file || file.saving || file.dirty && !confirm(`Discard unsaved changes to ${filename(active)} and reload from disk?`)) return;
    const original = file.model.getVersionId();
    try {
      const result = await request(`${endpoint}/file?path=${encodeURIComponent(active)}`);
      if (!alive.current || file.model.isDisposed()) return;
      if (file.model.getVersionId() !== original) throw new Error("The editor changed during reload. Try again.");
      file.model.setValue(result.content);
      file.saved = result.content;
      file.revision = result.revision;
      file.dirty = false;
      file.conflict = false;
      file.recoveryIssue = "";
      file.recovered = false;
      persistDraft(active, file);
      setError("");
      expandStyles(file);
      refresh();
    } catch (failure) { setError(failure.message); }
  }

  function closeFile(path) {
    if (gitLock.current) return;
    const file = documents.current.get(path);
    if (!file || file.saving) return;
    if (file.dirty) { setCloseError(""); setClosingPath(path); return; }
    discardFile(path);
  }

  function discardFile(path) {
    if (gitLock.current) return;
    const file = documents.current.get(path);
    if (!file || file.saving) return;
    const remaining = tabs.filter(tab => tab !== path);
    persistDraft(path, null);
    if (activeRef.current === path) editor.current.setModel(null);
    file.listener.dispose();
    file.model.dispose();
    documents.current.delete(path);
    setTabs(previous => previous.filter(tab => tab !== path));
    if (active === path) setActive(remaining[Math.max(0, tabs.indexOf(path) - 1)] || null);
    cancelClose();
  }

  function cancelClose() {
    closeDialog.current.close();
    setClosingPath(null);
    setCloseError("");
  }

  async function saveAndClose() {
    const path = closingPath;
    setCloseError("");
    if (!await saveFile(path) || !alive.current) return;
    if (documents.current.get(path)?.dirty) {
      setCloseError("The file changed while saving. Save again to include the latest changes.");
      return;
    }
    discardFile(path);
  }

  async function toggleFolder(path) {
    setSelectedFolder(path);
    setExpanded(previous => ({ ...previous, [path]: !previous[path] }));
    if (!folders[path]) try { await loadFolder(path); } catch (failure) { setError(failure.message); setExpanded(previous => ({ ...previous, [path]: false })); }
  }

  async function refreshFiles() {
    try { await Promise.all(["", ...Object.keys(expanded).filter(path => expanded[path])].map(loadFolder)); }
    catch (failure) { setError(failure.message); }
  }

  function newEntry(nextKind) {
    if (gitLock.current) return;
    setKind(nextKind); setName(""); setCreationError(""); dialog.current.showModal();
  }

  async function createEntry(event) {
    if (gitLock.current) { event.preventDefault(); return; }
    event.preventDefault();
    if (!name.trim() || /[\/\\]/.test(name)) { setCreationError("Enter a single file or folder name."); return; }
    const path = selectedFolder ? `${selectedFolder}/${name.trim()}` : name.trim();
    setCreating(true);
    try {
      await request(`${endpoint}/files/create`, { path, kind });
      if (kind === "file") setFileIndex(previous => [...new Set([...previous, path])]);
      await loadFolder(selectedFolder);
      if (selectedFolder) setExpanded(previous => ({ ...previous, [selectedFolder]: true }));
      dialog.current.close();
      if (kind === "file") await openFile(path);
    } catch (failure) { setCreationError(failure.message); }
    finally { setCreating(false); }
  }

  function showFileMenu(entry) {
    if (gitLock.current || creating) return;
    setMenuEntry(entry);
    setSelectedFolder(entry.kind === "directory" ? entry.path : parentPath(entry.path));
    fileMenu.current.showModal();
  }

  async function beginMutation(action) {
    fileMenu.current.close();
    if (gitLock.current || creating || loading.current.size || [...documents.current.values()].some(file => file.saving)) {
      setError("Wait for current file operations to finish."); return;
    }
    gitLock.current = true;
    editor.current.updateOptions({ readOnly: true });
    setMutation({ ...menuEntry, action });
    setDestination(menuEntry.path);
    setConfirmation("");
    setMutationError("");
    setMutating(true);
    mutationDialog.current.showModal();
    try {
      const selection = await request(`${endpoint}/files/inspect?path=${encodeURIComponent(menuEntry.path)}`);
      if (alive.current) setMutation({ ...selection, action });
    } catch (failure) { if (alive.current) setMutationError(failure.message); }
    finally { if (alive.current) setMutating(false); }
  }

  function cancelMutation() {
    if (mutating) return;
    mutationDialog.current.close();
    setMutation(null);
    gitLock.current = false;
    editor.current.updateOptions({ readOnly: false });
  }

  async function mutateEntry(event) {
    event.preventDefault();
    if (mutating || !mutation?.revision) return;
    const contains = path => path === mutation.path || path.startsWith(`${mutation.path}/`);
    const affected = [...documents.current].filter(([path]) => contains(path));
    const movedPath = path => destination + path.slice(mutation.path.length);
    setMutating(true);
    setMutationError("");
    try {
      if (mutation.action === "move") {
        for (const [path] of affected) {
          const next = movedPath(path);
          if (documents.current.has(next) || localStorage.getItem(`${draftPrefix}${encodeURIComponent(next)}`) !== null) throw new Error(`An open file or recovered draft already uses ${next}. Close or save it first.`);
          if (localStorage.getItem(`${draftPrefix}${encodeURIComponent(path)}`) !== (draftVersions.current.get(path) ?? null)) throw new Error(`The draft for ${path} changed in another window. Save or download your edits before moving it.`);
        }
      }
      await request(`${endpoint}/files/${mutation.action}`, { path: mutation.path, revision: mutation.revision, destination, confirmation });
      if (!alive.current) return;
      closeDiff();
      const closed = new Set();
      for (const [path, file] of affected) {
        if (mutation.action === "move") {
          const next = movedPath(path);
          const model = createDocument(project.id, next, file.model.getValue(undefined, true), language(next).id, settingsRef.current);
          if (activeRef.current === path) { file.viewState = editor.current.saveViewState(); editor.current.setModel(null); }
          file.listener.dispose(); file.model.dispose();
          file.model = model;
          documents.current.delete(path);
          documents.current.set(next, file);
          bindDocument(next, file);
          if (persistDraft(next, file)) persistDraft(path, null);
        } else if (file.dirty) {
          file.recoveryIssue = `${path} was deleted from disk. Its unsaved text is retained; download it before closing.`;
          file.conflict = true; file.recovered = true;
          persistDraft(path, file);
        } else {
          if (activeRef.current === path) editor.current.setModel(null);
          file.listener.dispose(); file.model.dispose();
          documents.current.delete(path); persistDraft(path, null); closed.add(path);
        }
      }
      const nextTabs = tabs.filter(path => !closed.has(path)).map(path => mutation.action === "move" && contains(path) ? movedPath(path) : path);
      setTabs(nextTabs);
      setActive(previous => closed.has(previous) ? nextTabs[0] || null : mutation.action === "move" && previous && contains(previous) ? movedPath(previous) : previous);
      setSelectedFolder(mutation.action === "move" ? parentPath(destination) : parentPath(mutation.path));
      setFileIndex([]); setExpanded({}); setFolders({});
      mutationDialog.current.close(); setMutation(null);
      gitLock.current = false; editor.current.updateOptions({ readOnly: false });
      await loadFolder("");
    } catch (failure) {
      if (alive.current) { setMutationError(failure.message); setError(failure.message); }
    } finally { if (alive.current) { setMutating(false); refresh(); } }
  }

  function downloadDraft() {
    const url = URL.createObjectURL(new Blob([current.model.getValue(undefined, true)], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = filename(active); link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const cursor = current ? editor.current?.getPosition() : null;
  function editorAction(action) { if (gitLock.current || diff) return; editor.current.focus(); editor.current.trigger("niral", action, null); }
  const canFormatStyles = active && language(active).id === "niral";
  async function formatStyles() {
    if (gitLock.current || diff) return;
    try {
      editor.current.focus();
      await editor.current.getAction("niral.formatStyles").run();
    } catch (failure) { setError(`Could not format CSS: ${failure.message}`); }
  }
  const commands = [
    { label: "View: Source Control", run: showSourceControl },
    { label: "View: Workspace search", run: showSearch },
    { label: "View: Problems", run: showProblems },
    { label: "Editor: Settings", run: showSettings },
    { label: "View: DI panel", run: showDI },
    { label: "DI: Settings", run: () => setDISettingsSignal(value => value + 1) },
    { label: "File: New file", run: () => newEntry("file") },
    { label: "File: New folder", run: () => newEntry("directory") },
    { label: "File: Save all", run: saveAllFiles },
    { label: "Editor: Format CSS blocks", run: formatStyles, disabled: !canFormatStyles },
    { label: "View: Toggle explorer", run: () => setExplorer(!explorer) },
    ...workbenchViews.map(view => ({ label: `View: ${view.label}`, run: () => showTool(view.id) })),
    { label: "View: Toggle output", run: toggleOutput },
    { label: "Terminal: Toggle terminal", run: toggleTerminal },
    { label: "Terminal: New terminal", run: newTerminal },
    { label: "Project: Run", run: () => onAction(project.id, "start"), disabled: working || running },
    { label: "Project: Stop", run: () => onAction(project.id, "stop"), disabled: working || !running },
    { label: "Project: Restart", run: () => onAction(project.id, "restart"), disabled: working || !running },
  ];
  const commandMode = paletteQuery.startsWith(">");
  const query = paletteQuery.replace(/^>/, "").trim().toLowerCase();
  const choices = (commandMode ? commands.filter(command => !command.disabled) : [...new Set([...tabs, ...fileIndex])].map(path => ({ label: path, run: () => openFile(path) })))
    .filter(choice => choice.label.toLowerCase().includes(query)).slice(0, 80);
  function choose(entry) { if (!entry) return; palette.current.close(); entry.run(); }
  function menuAction(event) { const button = event.target.closest("button"); if (button && !button.disabled) event.currentTarget.open = false; }
  return <div ref={workspace} className="niral-ide" data-explorer={explorer} data-logs={logs} data-panel-maximized={panelMaximized}>
    <header className="ide-header">
      <div className="ide-identity"><a className="ide-brand" href="/dashboard" title="Back to Studio"><img src="/logo.png" alt="Niral" width="60" height="22" /></a>
      <nav className="ide-menus" aria-label="Application menus">
        <details className="ide-menu" name="ide-menu" onClick={menuAction}><summary>File</summary><div className="ide-menu-panel">
          <button onClick={() => newEntry("file")}><FilePlus2 />New file</button><button onClick={() => newEntry("directory")}><FolderPlus />New folder</button>
          <button onClick={() => openPalette()}><Search />Open file</button><hr />
          <button disabled={!current?.dirty || current?.saving} onClick={() => saveFile()}><Save />Save</button><button disabled={!dirty} onClick={saveAllFiles}><SaveAll />Save all</button>
          <button disabled={!active} onClick={() => closeFile(active)}><X />Close file</button>
        </div></details>
        <details className="ide-menu" name="ide-menu" onClick={menuAction}><summary>Edit</summary><div className="ide-menu-panel">
          <button disabled={!active} onClick={() => editorAction("undo")}><Undo2 />Undo</button><button disabled={!active} onClick={() => editorAction("redo")}><Redo2 />Redo</button><hr />
          <button disabled={!active} onClick={() => editorAction("editor.action.startFindReplaceAction")}><Search />Find and replace</button>
          <button disabled={!canFormatStyles} onClick={formatStyles}><CodeXml />Format CSS blocks</button>
        </div></details>
        <details className="ide-menu" name="ide-menu" onClick={menuAction}><summary>View</summary><div className="ide-menu-panel">
          <button onClick={showSourceControl}><GitBranch />Source Control</button>
          <button onClick={showSearch}><Search />Workspace search</button><button onClick={showProblems}><CodeXml />Problems</button>
          {workbenchViews.map(view => <button key={view.id} onClick={() => showTool(view.id)}><view.icon />{view.label}</button>)}
          <button onClick={() => setExplorer(!explorer)}><PanelLeft />{explorer ? "Hide" : "Show"} explorer</button><button onClick={toggleOutput}><PanelBottom />Process output</button><button onClick={toggleTerminal}><Terminal />Terminal</button><button onClick={newTerminal}><Terminal />New terminal</button><hr />
          <button onClick={() => openPalette(true)}><Command />Command palette</button>
          <button onClick={showSettings}><Settings />Editor settings</button>
          <button onClick={showDI}><DiMark />DI panel</button><button onClick={() => setDISettingsSignal(value => value + 1)}><Settings />DI settings</button>
        </div></details>
      </nav></div>
      <button type="button" className="ide-command-trigger" onClick={() => openPalette()} title="Open file"><Search size={14} /><span>{project.name}</span></button>
      <div className="ide-run-actions">
        <div className="ide-layout-actions">
        <Tool label="Toggle explorer" icon={PanelLeft} aria-pressed={explorer} onClick={() => setExplorer(!explorer)} />
        <Tool label="Toggle panel" icon={PanelBottom} aria-pressed={logs} onClick={() => setLogs(!logs)} />
        </div>
        <Tool label="Restart server" icon={RotateCw} disabled={working || !running} onClick={() => onAction(project.id, "restart")} />
        {running && <a className="ide-preview" href={`http://127.0.0.1:${project.port}`} target="_blank" rel="noopener noreferrer" title="Open preview" aria-label="Open preview"><ExternalLink size={16} /></a>}
        <Button className="h-7 min-h-0 gap-2 rounded-sm px-2 text-xs shadow-none" variant={running ? "outline" : "default"} disabled={working} onClick={() => onAction(project.id, running ? "stop" : "start")}>
          {working ? <LoaderCircle className="size-3.5 animate-spin" /> : running ? <Square className="size-3.5" /> : <Play className="size-3.5" />}{running ? "Stop" : "Run"}
        </Button>
      </div>
    </header>
    {(error || draftError || current?.recoveryIssue) && <div className="ide-error" role="alert"><span>{[...new Set([draftError, current?.recoveryIssue, error].filter(Boolean))].join(" ")}</span>{current?.conflict && <Button variant="outline" className="h-7 min-h-0 px-2 text-xs" onClick={reloadFile}>Reload from disk</Button>}{current?.dirty && <Tool label="Download unsaved copy" icon={Download} onClick={downloadDraft} />}{error && <Tool label="Dismiss error" icon={X} onClick={() => setError("")} />}</div>}
    <div className="ide-body">
      <nav className="ide-activity" aria-label="IDE views">
        <Tool activity label="Toggle explorer" icon={Files} aria-pressed={explorer && sidebar === "files"} onClick={() => { setSidebar("files"); setExplorer(!explorer || sidebar !== "files"); }} />
        <Tool activity label="Source Control" icon={GitBranch} aria-pressed={explorer && sidebar === "git"} onClick={showSourceControl} />
        <Tool activity label="Workspace search" icon={Search} aria-pressed={explorer && sidebar === "search"} onClick={showSearch} />
        {workbenchViews.map(view => <Tool activity key={view.id} label={view.label} icon={view.icon} aria-pressed={toolView === view.id} onClick={() => showTool(toolView === view.id ? null : view.id)} />)}
        <Tool activity label="Command palette" icon={Command} onClick={() => openPalette(true)} />
        <Tool activity label="Toggle terminal" icon={Terminal} aria-pressed={logs && panelView === "terminal"} onClick={toggleTerminal} />
        <Tool activity label="Toggle DI panel" icon={DiMark} aria-pressed={diSettings.mode !== "collapsed"} onClick={showDI} />
        <div className="ide-activity-bottom"><Tool activity label="Editor settings" icon={Settings} onClick={showSettings} /><a href={`/projects/${project.id}`} title="Project details" aria-label="Project details"><FolderCode size={20} /></a><a href="/dashboard" title="Back to Studio" aria-label="Back to Studio"><LayoutGrid size={20} /></a></div>
      </nav>
      <aside className="ide-explorer" aria-label={sidebar === "git" ? "Source Control sidebar" : sidebar === "search" ? "Search sidebar" : "File explorer"} hidden={!explorer}>
        <WorkspaceSearch {...{ endpoint, request }} visible={explorer && sidebar === "search"} onOpen={openLocation} />
        {sidebar === "git" ? <SourceControl {...{ project, endpoint, request }} visible={explorer} onAction={gitAction} onDiff={openDiff} onOpen={openFile} /> : sidebar === "files" && <>
        <div className="ide-explorer-heading"><h2>Explorer</h2><div className="ide-tool-group"><Tool label="New file" icon={FilePlus2} onClick={() => newEntry("file")} /><Tool label="New folder" icon={FolderPlus} onClick={() => newEntry("directory")} /><Tool label="Refresh explorer" icon={RefreshCw} onClick={refreshFiles} /></div></div>
        <div className="ide-tree-scroll"><button type="button" className={`ide-root-folder ${selectedFolder === "" ? "is-selected" : ""}`} title={project.path} onClick={() => setSelectedFolder("")}><FolderOpen size={15} /><span>{project.name}</span></button><FileList path="" {...{ folders, expanded, selectedFolder, active }} onFolder={toggleFolder} onFile={openFile} onMenu={showFileMenu} /></div>
        <div className="ide-explorer-location" title={selectedFolder || "/"}><Folder size={13} /><span>{selectedFolder || "/"}</span></div>
        </>}
      </aside>
      <ResizeHandle axis="column" root={workspace} hidden={!explorer} />
      <div className="ide-main" data-di-mode={diSettings.mode} style={{ "--di-width": `${diSettings.width}px` }}>
      <div className="ide-workbench">
        <div className="ide-editor-header">
        <div className="ide-tabs" aria-label="Open files">
          {tabs.map(path => <div key={path} className={`ide-tab ${active === path && !diff ? "is-active" : ""}`}><button type="button" className="ide-tab-select" title={path} aria-pressed={active === path && !diff} onClick={() => { closeDiff(); setActive(path); }}><FileCode2 size={14} /><span>{filename(path)}</span>{documents.current.get(path)?.dirty && <span className="ide-dirty-dot" aria-label="Unsaved" />}</button><Tool label={`Close ${path}`} icon={X} disabled={documents.current.get(path)?.saving} onClick={() => closeFile(path)} /></div>)}
        </div>
        <div className="ide-editor-actions" role="toolbar" aria-label="Editor actions" hidden={!!diff}>
          <Tool label="Find in file" icon={Search} disabled={!active} onClick={() => editorAction("actions.find")} />
          <Tool label="Format CSS blocks" icon={CodeXml} disabled={!canFormatStyles} onClick={formatStyles} />
          <div className="ide-editor-secondary-actions">
          <Tool label="Reload file from disk" icon={RefreshCw} disabled={!active || current?.saving} onClick={reloadFile} />
          <Tool label="Save all files" icon={SaveAll} disabled={!dirty} onClick={saveAllFiles} />
          </div>
          <Tool label="Save file" icon={Save} disabled={!current?.dirty || current?.saving} onClick={() => saveFile()} />
        </div>
        </div>
        <div className="ide-file-breadcrumb"><span className="ide-breadcrumb-path" title={active || project.path}><FolderCode size={13} /><span>{project.name}</span>{active && <><ChevronRight size={12} /><span>{active}</span></>}</span><span className="ide-save-state" role="status">{current?.saving ? "Saving..." : current?.dirty ? current.recovered ? "Recovered / Modified" : "Modified" : current ? "Saved" : loading.current.size ? "Opening..." : ""}</span></div>
        <div className="ide-editor-split" data-tools={!!toolView}><div className="ide-editor-area">
          <div ref={editorHost} className="ide-editor" hidden={!active || !!diff} />
          {diff && <GitDiff diff={diff} onClose={closeDiff} />}
          {!active && !diff && <div className="ide-empty"><img src="/logo.png" alt="Niral" width="148" height="56" /><h2>{project.name}</h2><span>No file open</span></div>}
        </div>{toolView && <Workbench {...{ project, request, endpoint, active, onAction, getHistoryTarget, applyHistory }} view={toolView} onView={showTool} onSource={openWorkbenchSource} onElement={askDIAboutElement} />}</div>
        {logs && !panelMaximized && <ResizeHandle axis="row" root={workspace} />}
        <TerminalPanel {...{ project, request }} problems={<Problems problems={problems} workspace={workspaceProblems} onRefresh={() => languageClient.current?.checkWorkspace?.()} onOpen={openLocation} />} problemCount={problems.length} visible={logs} view={panelView} onView={setPanelView} onClose={() => setLogs(false)} maximized={panelMaximized} onMaximize={() => setPanelMaximized(value => !value)} createSignal={terminalSignal} />
      </div>
      <DIPanel {...{ endpoint, request }} layout={diSettings} onLayout={changeDISettings} settingsSignal={diSettingsSignal} elementSignal={elementSignal} getContext={getDIContext} getTarget={getDITarget} applyProposal={applyDIProposal} applyAgentEdit={applyDIAgentEdit} />
      </div>
    </div>
    <footer className="ide-statusbar"><span className="ide-runtime" data-running={running}>{project.status}</span><span>{tabs.length} open{dirty ? " / Modified" : ""}</span><button type="button" onClick={showProblems} title="Project problems" aria-label={`${problems.filter(problem => problem.severity === 8).length} errors, ${problems.filter(problem => problem.severity === 4).length} warnings`}><CircleAlert size={12} />{problems.filter(problem => problem.severity === 8).length}<TriangleAlert size={12} />{problems.filter(problem => problem.severity === 4).length}</button>{diskStatus && <span title={diskStatus} role="status">Disk checks paused</span>}<span className="ide-language-status" title={languageStatus.detail} role="status">{languageStatus.label}</span><span className="ide-cursor">{cursor ? `Ln ${cursor.lineNumber}, Col ${cursor.column}` : ""}</span><span className="ide-encoding">UTF-8</span><span className="ide-file-language"><CodeXml size={13} />{active ? language(active).name : "Niral IDE"}</span></footer>
    <EditorSettings dialogRef={settingsDialog} settings={settings} onChange={changeSettings} error={settingsError} />
    <dialog ref={palette} className="ide-palette" aria-label={commandMode ? "Command palette" : "Open file"}>
      <form onSubmit={event => { event.preventDefault(); choose(choices[paletteSelection]); }}>
        <div className="ide-palette-input"><Search size={18} /><input ref={paletteInput} autoFocus autoComplete="off" spellCheck={false} role="combobox" aria-expanded="true" aria-controls="ide-palette-results" aria-activedescendant={choices[paletteSelection] ? `ide-palette-option-${paletteSelection}` : undefined} aria-label="Search files or commands" placeholder="Search files or commands" value={paletteQuery}
          onChange={event => { setPaletteQuery(event.target.value); setPaletteSelection(0); }}
          onKeyDown={event => { if (["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); setPaletteSelection(previous => Math.max(0, Math.min(choices.length - 1, previous + (event.key === "ArrowDown" ? 1 : -1)))); } }} />
          <Tool label="Close palette" icon={X} onClick={() => palette.current.close()} />
        </div>
        <div ref={paletteResults} id="ide-palette-results" className="ide-palette-results" role="listbox" aria-label="Matches">{choices.map((entry, index) => <button type="button" key={entry.label} id={`ide-palette-option-${index}`} role="option" aria-selected={index === paletteSelection} className={index === paletteSelection ? "is-selected" : ""} onClick={() => choose(entry)} onFocus={() => setPaletteSelection(index)}>
          {commandMode ? <Command size={16} /> : <FileCode2 size={16} />}<span>{commandMode ? entry.label : filename(entry.label)}{!commandMode && <small>{parentPath(entry.label) || "/"}</small>}</span><ChevronRight size={14} />
        </button>)}{!choices.length && <p>{indexing ? "Indexing files..." : "No matches"}</p>}</div>
        {indexError && <p className="ide-palette-notice" role="status">{indexError}</p>}
      </form>
    </dialog>
    <dialog ref={dialog} className="ide-create-dialog" aria-labelledby="ide-create-title" onCancel={event => { if (creating) event.preventDefault(); }}>
      <form onSubmit={createEntry}><div className="dialog-header"><h2 id="ide-create-title">New {kind === "directory" ? "folder" : "file"}</h2><Tool label="Cancel creation" icon={X} disabled={creating} onClick={() => dialog.current.close()} /></div>
        <div className="dialog-body"><p className="ide-create-parent">{project.name}/{selectedFolder}</p><label>Name<Input name="name" autoFocus required autoComplete="off" spellCheck={false} value={name} onChange={event => setName(event.target.value)} disabled={creating} /></label>{creationError && <p className="error-text" role="alert">{creationError}</p>}</div>
        <div className="dialog-footer"><Button type="button" variant="outline" disabled={creating} onClick={() => dialog.current.close()}>Cancel</Button><Button type="submit" disabled={creating}>{creating ? "Creating..." : "Create"}</Button></div>
      </form>
    </dialog>
    <dialog ref={fileMenu} className="ide-create-dialog" aria-label="File actions">
      <div className="dialog-header"><h2 className="min-w-0 break-all">{menuEntry?.path}</h2><Tool label="Close file actions" icon={X} onClick={() => fileMenu.current.close()} /></div>
      <div className="dialog-body flex flex-col gap-2">
        <Button variant="outline" onClick={() => { fileMenu.current.close(); if (menuEntry.kind === "directory") toggleFolder(menuEntry.path); else openFile(menuEntry.path); }}><FolderOpen />Open</Button>
        {menuEntry?.kind === "directory" && <><Button variant="outline" onClick={() => { fileMenu.current.close(); newEntry("file"); }}><FilePlus2 />New file</Button><Button variant="outline" onClick={() => { fileMenu.current.close(); newEntry("directory"); }}><FolderPlus />New folder</Button></>}
        <Button variant="outline" onClick={() => beginMutation("move")}><Pencil />Rename or move</Button>
        <Button variant="outline" onClick={() => beginMutation("delete")}><Trash2 />Delete</Button>
      </div>
    </dialog>
    <dialog ref={mutationDialog} className="ide-create-dialog" aria-labelledby="ide-mutation-title" onCancel={event => { event.preventDefault(); cancelMutation(); }}>
      <form onSubmit={mutateEntry}><div className="dialog-header"><h2 id="ide-mutation-title">{mutation?.action === "delete" ? "Delete from disk?" : "Rename or move"}</h2></div>
        <div className="dialog-body"><p className="break-all">{mutation?.path}</p>
          {mutation?.action === "delete" ? <><p>This permanently deletes the selection{mutation.kind === "directory" ? " and its contents" : ""}. Unsaved files remain open as recovery drafts.</p><label>Confirm path<Input autoFocus required value={confirmation} onChange={event => setConfirmation(event.target.value)} disabled={mutating} /></label></> : <label>Destination path<Input autoFocus required autoComplete="off" spellCheck={false} value={destination} onChange={event => setDestination(event.target.value)} disabled={mutating} /></label>}
          {mutationError && <p role="alert" className="error-text">{mutationError}</p>}
        </div><div className="dialog-footer"><Button type="button" variant="outline" disabled={mutating} onClick={cancelMutation}>Cancel</Button><Button type="submit" disabled={mutating || !mutation?.revision || mutation.action === "delete" && confirmation !== mutation.path}>{mutating ? "Working..." : mutation?.action === "delete" ? "Delete" : "Move"}</Button></div>
      </form>
    </dialog>
    <dialog ref={closeDialog} className="ide-create-dialog" aria-labelledby="ide-close-title" aria-describedby="ide-close-description"
      onCancel={event => { event.preventDefault(); if (!documents.current.get(closingPath)?.saving) cancelClose(); }}>
      <div className="dialog-header"><h2 id="ide-close-title">Save changes?</h2></div>
      <div className="dialog-body"><p id="ide-close-description">Save changes to {closingPath ? filename(closingPath) : "this file"} before closing? Unsaved changes will be lost.</p>{closeError && <p className="error-text" role="alert">{closeError}</p>}</div>
      <div className="dialog-footer">
        <Button type="button" variant="outline" autoFocus disabled={documents.current.get(closingPath)?.saving} onClick={cancelClose}>Cancel</Button>
        <Button type="button" variant="outline" disabled={documents.current.get(closingPath)?.saving} onClick={() => discardFile(closingPath)}>Don't Save</Button>
        <Button type="button" disabled={documents.current.get(closingPath)?.saving} onClick={saveAndClose}>{documents.current.get(closingPath)?.saving ? "Saving..." : "Save"}</Button>
      </div>
    </dialog>
  </div>;
}

let root;
export function mountIDE(element, props) {
  root ??= createRoot(element);
  root.render(props.project ? <Workspace key={props.project.id} {...props} /> : <div className="detail-missing"><h1>Project not found</h1><a href="/dashboard">Back to dashboard</a></div>);
}
export function disposeIDE() { root?.unmount(); root = null; }
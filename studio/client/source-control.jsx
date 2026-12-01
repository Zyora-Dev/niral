import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, Download, FileCode2, FolderGit2, GitBranch, GitBranchPlus, Minus, Plus, RefreshCw, Undo2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createDiffEditor } from "./monaco-editor.js";
import { language } from "./monaco-language.js";

function IconButton({ label, icon: Icon, ...props }) {
  return <Button type="button" variant="ghost" size="icon" className="size-7 min-h-0 shrink-0 rounded-sm border-transparent bg-transparent p-0 shadow-none" aria-label={label} title={label} {...props}><Icon className="size-3.5" aria-hidden="true" /></Button>;
}

export function SourceControl({ project, endpoint, request, onAction, onDiff, onOpen, visible }) {
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [message, setMessage] = useState("");
  const [discard, setDiscard] = useState(null);
  const [operation, setOperation] = useState(null);
  const [selectedRemote, setSelectedRemote] = useState("");
  const [cloned, setCloned] = useState(null);
  const dialog = useRef(null);
  const operationDialog = useRef(null);
  const generation = useRef(0);
  const pending = useRef(false);
  const alive = useRef(true);

  async function refresh() {
    if (pending.current) return;
    const sequence = ++generation.current;
    setRefreshing(true);
    try {
      const result = await request(`${endpoint}/git`);
      if (alive.current && sequence === generation.current) setState(result);
    } catch (failure) { if (alive.current && sequence === generation.current) setError(failure.message); }
    finally { if (alive.current && sequence === generation.current) setRefreshing(false); }
  }
  useEffect(() => {
    alive.current = true;
    let interval;
    if (visible) {
      refresh();
      interval = setInterval(refresh, 15000);
      window.addEventListener("focus", refresh);
    }
    return () => { alive.current = false; generation.current++; clearInterval(interval); window.removeEventListener("focus", refresh); };
  }, [visible, endpoint]);
  useEffect(() => { if (discard && !dialog.current.open) dialog.current.showModal(); }, [discard]);
  useEffect(() => { if (operation && !operationDialog.current.open) operationDialog.current.showModal(); }, [operation]);

  function cancelDiscard() { dialog.current.close(); setDiscard(null); }
  function cancelOperation() { operationDialog.current.close(); setOperation(null); }
  const remote = state?.remotes?.includes(selectedRemote) ? selectedRemote : state?.remotes?.[0] || "";
  const titles = { init: "Initialize Repository", clone: "Clone Repository", branch: "Create Branch", remote: "Add Remote", pull: "Pull Changes", push: "Push Changes" };
  function begin(action) {
    if (pending.current) return;
    setError("");
    setOperation({ action, revision: state?.revision, remote: action === "remote" ? "origin" : remote, branch: action === "branch" ? "" : state?.branch || "", url: "", parent: "", name: "" });
  }
  async function run(action, input = {}) {
    if (pending.current) return;
    pending.current = true;
    generation.current++;
    setBusy(true); setRefreshing(false); setError("");
    try {
      const result = await onAction(action, { revision: state?.revision, ...input });
      if (!alive.current) return;
      if (action === "clone") { setCloned(result); cancelOperation(); return; }
      setState(result);
      if (action === "commit") setMessage("");
      if (action === "discard") cancelDiscard();
      if (operation) cancelOperation();
    } catch (failure) { if (alive.current) setError(failure.message); }
    finally {
      pending.current = false;
      if (alive.current) { setBusy(false); refresh(); }
    }
  }
  const staged = state?.entries.filter(entry => ![" ", "?"].includes(entry.index)) || [];
  const changes = state?.entries.filter(entry => entry.worktree !== " ") || [];
  const conflicts = state?.entries.some(entry => entry.conflict);
  return <section className="ide-source-control" aria-label="Source Control" aria-busy={busy || refreshing}>
    <div className="ide-explorer-heading"><h2>Source Control</h2><IconButton label="Clone Repository" icon={FolderGit2} disabled={busy || refreshing} onClick={() => begin("clone")} /><IconButton label="Refresh Source Control" icon={RefreshCw} disabled={busy || refreshing} onClick={() => { setError(""); refresh(); }} /></div>
    {error && !discard && !operation && <p className="ide-git-error" role="alert">{error}</p>}
    {cloned && <p className="ide-git-result" role="status"><a href={`/projects/${encodeURIComponent(cloned.id)}/ide`}>Open {cloned.name}</a></p>}
    {!state && <p className="ide-tree-note">{refreshing ? "Loading changes..." : "Source control unavailable"}</p>}
    {state && !state.available && <div className="ide-git-setup"><p className="ide-tree-note">No Git repository</p><Button type="button" aria-label="Initialize Repository" disabled={busy || refreshing} onClick={() => begin("init")}><GitBranchPlus className="size-4" />Initialize Repository</Button></div>}
    {state?.available && <>
      <div className="ide-git-branch"><GitBranch size={14} /><select aria-label="Current Git branch" value={state.branch} disabled={busy || !state.branches.length} onChange={event => run("switch", { branch: event.target.value })}>
        {!state.branches.includes(state.branch) && <option value={state.branch}>{state.branch || `Detached ${state.head.slice(0, 7)}`}</option>}
        {state.branches.map(branch => <option key={branch} value={branch}>{branch}</option>)}
      </select><IconButton label="Create Branch" icon={GitBranchPlus} disabled={busy || refreshing || !state.head || conflicts} onClick={() => begin("branch")} /></div>
      <div className="ide-git-branch"><select aria-label="Git remote" value={remote} disabled={busy || !state.remotes?.length} onChange={event => setSelectedRemote(event.target.value)}>
        {!state.remotes?.length && <option value="">No remotes</option>}
        {state.remotes?.map(name => <option key={name} value={name}>{name}</option>)}
      </select><IconButton label="Add Remote" icon={Plus} disabled={busy || refreshing} onClick={() => begin("remote")} /></div>
      <div className="ide-git-toolbar" role="toolbar" aria-label="Remote actions">
        <IconButton label="Fetch" icon={Download} disabled={busy || refreshing || !remote || conflicts} onClick={() => run("fetch", { remote })} />
        <IconButton label="Pull Changes" icon={ArrowDown} disabled={busy || refreshing || !remote || !state.head || !state.branch || !!state.entries.length} onClick={() => begin("pull")} />
        <IconButton label="Push Changes" icon={ArrowUp} disabled={busy || refreshing || !remote || !state.head || !state.branch || conflicts} onClick={() => begin("push")} />
      </div>
      <form className="ide-git-commit" onSubmit={event => { event.preventDefault(); run("commit", { message }); }}>
        <textarea aria-label="Commit message" placeholder="Commit message" rows={3} maxLength={4096} value={message} disabled={busy} onChange={event => setMessage(event.target.value)} />
        <Button type="submit" className="h-8 min-h-0 gap-2 rounded-sm px-2 text-xs shadow-none" disabled={busy || conflicts || !staged.length || !message.trim()}><Check className="size-4" />{busy ? "Working..." : "Commit staged"}</Button>
      </form>
      <div className="ide-git-changes">{[["Staged Changes", staged, true], ["Changes", changes, false]].map(([title, entries, isStaged]) => <section key={title} aria-label={title}>
        <h3>{title}<span>{entries.length}</span></h3>
        {entries.map(entry => <div className="ide-git-row" key={entry.path}>
          <button type="button" className="ide-git-file" title={entry.blocked || entry.path} aria-label={`Compare ${isStaged ? "staged" : "unstaged"} ${entry.path}`} disabled={busy || entry.conflict || !!entry.blocked} onClick={() => onDiff(entry.path, isStaged)}><span>{entry.path}</span><b data-status={entry.conflict ? "U" : isStaged ? entry.index : entry.worktree}>{entry.conflict ? "!" : isStaged ? entry.index : entry.worktree}</b></button>
          <IconButton label={`Open ${entry.path}`} icon={FileCode2} disabled={busy || !!entry.blocked || entry.worktree === "D"} onClick={() => onOpen(entry.path)} />
          {!isStaged && entry.index !== "?" && <IconButton label={`Discard ${entry.path}`} icon={Undo2} disabled={busy || entry.conflict || !!entry.blocked} onClick={() => { setError(""); setDiscard({ path: entry.path, revision: state.revision }); }} />}
          <IconButton label={`${isStaged ? "Unstage" : "Stage"} ${entry.path}`} icon={isStaged ? Minus : Plus} disabled={busy || conflicts || !!entry.blocked} onClick={() => run(isStaged ? "unstage" : "stage", { path: entry.path })} />
        </div>)}
      </section>)}{!state.entries.length && <p className="ide-tree-note">Working tree clean</p>}</div>
    </>}
    <dialog ref={operationDialog} className="ide-create-dialog" aria-labelledby="ide-git-operation-title" onCancel={event => { event.preventDefault(); if (!busy) cancelOperation(); }}>
      <form onSubmit={event => {
        event.preventDefault();
        if (!operation) return;
        const confirmation = operation.action === "init" ? project.path : operation.action === "clone" ? operation.name : `${operation.remote}/${operation.branch}`;
        run(operation.action, { ...operation, confirmation });
      }}>
        <div className="dialog-header"><h2 id="ide-git-operation-title">{titles[operation?.action] || "Git"}</h2></div>
        <div className="dialog-body ide-git-fields">
          {operation?.action === "init" && <p>Initialize Git in <strong>{project.path}</strong>? Existing files will not be staged or committed.</p>}
          {operation?.action === "branch" && <label>Branch name<Input aria-label="New branch name" required maxLength={200} value={operation.branch} disabled={busy} onChange={event => setOperation({ ...operation, branch: event.target.value })} /></label>}
          {operation?.action === "remote" && <label>Remote name<Input aria-label="Remote name" required maxLength={64} value={operation.remote} disabled={busy} onChange={event => setOperation({ ...operation, remote: event.target.value })} /></label>}
          {["remote", "clone"].includes(operation?.action) && <label>Repository URL<Input aria-label="Repository URL" required maxLength={2048} autoComplete="off" spellCheck={false} value={operation.url} disabled={busy} onChange={event => setOperation({ ...operation, url: event.target.value })} /></label>}
          {operation?.action === "clone" && <>
            <label>Parent folder<Input aria-label="Clone parent folder" required value={operation.parent} disabled={busy} onChange={event => setOperation({ ...operation, parent: event.target.value })} /></label>
            <label>New folder name<Input aria-label="Clone folder name" required maxLength={64} value={operation.name} disabled={busy} onChange={event => setOperation({ ...operation, name: event.target.value })} /></label>
          </>}
          {operation?.action === "pull" && <p>Fast-forward <strong>{operation.branch}</strong> from <strong>{operation.remote}</strong>? Divergent history will not be merged.</p>}
          {operation?.action === "push" && <p>Publish committed changes from <strong>{operation.branch}</strong> to <strong>{operation.remote}</strong>? Remote history will not be force-overwritten.</p>}
          {error && <p className="ide-git-error" role="alert">{error}</p>}
        </div>
        <div className="dialog-footer"><Button type="button" variant="outline" autoFocus disabled={busy} onClick={cancelOperation}>Cancel</Button><Button type="submit" disabled={busy}><Check className="size-4" />{busy ? "Working..." : titles[operation?.action]}</Button></div>
      </form>
    </dialog>
    <dialog ref={dialog} className="ide-create-dialog" aria-labelledby="ide-discard-title" aria-describedby="ide-discard-description" onCancel={event => { event.preventDefault(); if (!busy) cancelDiscard(); }}>
      <div className="dialog-header"><h2 id="ide-discard-title">Discard changes?</h2></div>
      <div className="dialog-body"><p id="ide-discard-description">Discard unstaged changes to {discard?.path}? This cannot be undone. Staged changes will be kept.</p>{error && <p className="error-text" role="alert">{error}</p>}</div>
      <div className="dialog-footer"><Button type="button" variant="outline" autoFocus disabled={busy} onClick={cancelDiscard}>Cancel</Button><Button type="button" disabled={busy} onClick={() => run("discard", { ...discard, confirmation: discard.path })}>Discard changes</Button></div>
    </dialog>
  </section>;
}

export function GitDiff({ diff, onClose }) {
  const host = useRef(null);
  useEffect(() => {
    if (diff.loading || diff.error) return;
    const editor = createDiffEditor(host.current, diff.original, diff.modified, language(diff.path).id);
    return () => editor.dispose();
  }, [diff]);
  return <section className="ide-git-diff" aria-label={`Diff for ${diff.path}`}>
    <header><span title={diff.path}>{diff.path} ({diff.staged ? "HEAD / Staged" : "Index / Working Tree"})</span><IconButton label="Close diff" icon={X} onClick={onClose} /></header>
    {diff.loading ? <p className="ide-tree-note" role="status">Loading diff...</p> : diff.error ? <p className="ide-git-error" role="alert">{diff.error}</p> : <div className="ide-git-diff-editor" ref={host} />}
  </section>;
}
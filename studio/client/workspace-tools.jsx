import { useEffect, useState } from "react";
import { CaseSensitive, WholeWord, RefreshCw, X, CircleAlert, TriangleAlert, Info, RotateCcw } from "lucide-react";
import { defaultEditorSettings } from "./editor-settings.js";

export function EditorSettings({ dialogRef, settings, onChange, error }) {
  const update = (key, value) => onChange({ ...settings, [key]: value });
  return <dialog ref={dialogRef} className="ide-create-dialog ide-editor-settings" aria-labelledby="ide-settings-title">
    <div className="dialog-header"><h2 id="ide-settings-title">Editor settings</h2><Toggle label="Close editor settings" icon={X} onClick={() => dialogRef.current.close()} /></div>
    <div className="dialog-body">
      <label className="ide-setting-range">Font size <output>{settings.fontSize} px</output><input aria-label="Font size" type="range" min="10" max="32" step="1" value={settings.fontSize} onChange={event => update("fontSize", Number(event.target.value))} /></label>
      <label>Tab size<select aria-label="Tab size" value={settings.tabSize} onChange={event => update("tabSize", Number(event.target.value))}>{[1, 2, 3, 4, 5, 6, 7, 8].map(size => <option key={size} value={size}>{size}</option>)}</select></label>
      <label>Indentation<select aria-label="Indentation" value={settings.insertSpaces ? "spaces" : "tabs"} onChange={event => update("insertSpaces", event.target.value === "spaces")}><option value="spaces">Spaces</option><option value="tabs">Tabs</option></select></label>
      {[["detectIndentation", "Detect indentation from file"], ["wordWrap", "Word wrap"], ["formatOnPaste", "Format on paste"], ["formatOnType", "Format on type"], ["formatCssOnOpen", "Format Niral CSS on open"], ["formatCssOnSave", "Format Niral CSS on save"]].map(([key, label]) => <label className="ide-setting-toggle" key={key}><input type="checkbox" checked={settings[key]} onChange={event => update(key, event.target.checked)} />{label}</label>)}
      {error && <p role="alert" className="error-text">{error}</p>}
    </div>
    <div className="dialog-footer"><span>This browser</span><Toggle label="Reset editor settings" icon={RotateCcw} onClick={() => onChange({ ...defaultEditorSettings })} /></div>
  </dialog>;
}

function Toggle({ label, icon: Icon, ...props }) {
  return <button type="button" className="ide-search-toggle" title={label} aria-label={label} {...props}><Icon size={16} /></button>;
}

export function WorkspaceSearch({ endpoint, request, onOpen, visible }) {
  const [query, setQuery] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [pathFilter, setPathFilter] = useState("");
  const [generation, setGeneration] = useState(0);
  const [result, setResult] = useState(null);
  const key = JSON.stringify([query, matchCase, wholeWord, pathFilter, generation]);
  useEffect(() => {
    if (!query || !visible) return;
    let disposed = false;
    const timer = setTimeout(async () => {
      try {
        const response = await request(`${endpoint}/search?${new URLSearchParams({ query, matchCase, wholeWord, pathFilter })}`);
        if (!disposed) setResult({ key, ...response });
      } catch (failure) { if (!disposed) setResult({ key, error: failure.message }); }
    }, 250);
    return () => { disposed = true; clearTimeout(timer); };
  }, [endpoint, key, visible]);
  const current = result?.key === key ? result : null;
  return <section className="ide-workspace-search" hidden={!visible} aria-label="Workspace search">
    <div className="ide-explorer-heading"><h2>Search</h2><Toggle label="Refresh search" icon={RefreshCw} disabled={!query} onClick={() => setGeneration(value => value + 1)} /></div>
    <form className="ide-search-controls" onSubmit={event => { event.preventDefault(); setGeneration(value => value + 1); }}>
      <input aria-label="Search saved files" placeholder="Search saved files" maxLength={256} value={query} onChange={event => setQuery(event.target.value)} />
      <div className="ide-search-options"><Toggle label="Match case" icon={CaseSensitive} aria-pressed={matchCase} onClick={() => setMatchCase(value => !value)} /><Toggle label="Match whole word" icon={WholeWord} aria-pressed={wholeWord} onClick={() => setWholeWord(value => !value)} /><Toggle label="Clear search" icon={X} disabled={!query} onClick={() => setQuery("")} /></div>
      <input aria-label="Path contains" placeholder="Path contains" maxLength={256} value={pathFilter} onChange={event => setPathFilter(event.target.value)} />
    </form>
    <div className="ide-result-scroll">
      <p className="ide-tree-note" role="status">{!query ? "No search" : !current ? "Searching..." : current.error || `${current.count} matches in ${current.results.length} files`}</p>
      {current?.truncated && <p className="ide-tree-note">Result limit reached</p>}
      {!!current?.skipped && <p className="ide-tree-note">{current.skipped} unreadable or non-text files skipped</p>}
      {current?.results?.map(file => <details open key={file.path} className="ide-result-group"><summary title={file.path}>{file.path} ({file.matches.length})</summary>
        {file.matches.map((match, index) => {
          const start = match.column - 1 - match.previewStart;
          const end = start + match.endColumn - match.column;
          return <button type="button" className="ide-result" key={index} title={`${file.path}:${match.line}:${match.column}`} onClick={() => onOpen(file.path, { startLineNumber: match.line, endLineNumber: match.line, startColumn: match.column, endColumn: match.endColumn }, { revision: file.revision })}><span className="ide-result-location">{match.line}</span><code>{match.previewStart > 0 ? "..." : ""}{match.text.slice(0, start)}<mark>{match.text.slice(start, end)}</mark>{match.text.slice(end)}</code></button>;
        })}
      </details>)}
    </div>
  </section>;
}

export function Problems({ problems, onOpen, workspace, onRefresh }) {
  const [filter, setFilter] = useState("");
  const [severity, setSeverity] = useState("all");
  const selected = problems.filter(problem => (severity === "all" || problem.severity === Number(severity)) && `${problem.path} ${problem.message}`.toLowerCase().includes(filter.toLowerCase()));
  const groups = Map.groupBy(selected, problem => problem.path);
  return <section className="ide-problems" aria-label="Project problems">
    <div className="ide-problems-controls"><input aria-label="Filter problems" placeholder="Filter problems" value={filter} onChange={event => setFilter(event.target.value)} /><select aria-label="Problem severity" value={severity} onChange={event => setSeverity(event.target.value)}><option value="all">All severities</option><option value="8">Errors</option><option value="4">Warnings</option><option value="2">Information</option><option value="1">Hints</option></select><span role="status">{selected.length} / {problems.length}</span></div>
    {workspace && <div className="ide-problems-controls"><Toggle label="Refresh project problems" icon={RefreshCw} disabled={workspace.checking} onClick={onRefresh} /><span role="status">{workspace.error ? `Project check failed: ${workspace.error}` : `${workspace.checking ? "Checking" : "Checked"} ${workspace.checked} / ${workspace.total} Niral files`}{workspace.truncated ? " (partial results)" : ""}{workspace.skipped ? `; ${workspace.skipped} skipped` : ""}</span></div>}
    <div className="ide-result-scroll">{!selected.length && <p className="ide-tree-note">{problems.length ? "No matching problems" : workspace?.checking ? "Project check in progress" : "No reported problems"}</p>}
      {[...groups].map(([path, entries]) => <details open className="ide-result-group" key={path}><summary>{path} ({entries.length})</summary>{entries.map((problem, index) => {
        const Icon = problem.severity === 8 ? CircleAlert : problem.severity === 4 ? TriangleAlert : Info;
        return <button type="button" className="ide-result ide-problem" key={index} onClick={() => onOpen(path, problem, { version: problem.version, revision: problem.revision, diagnostic: true })}><Icon size={14} data-severity={problem.severity} /><span>{problem.message}<small>{problem.source}{problem.code ? ` (${problem.code})` : ""} [{problem.startLineNumber}:{problem.startColumn}]</small></span></button>;
      })}</details>)}
    </div>
  </section>;
}
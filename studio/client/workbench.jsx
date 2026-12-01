import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Monitor, Smartphone, Tablet, MousePointer2, ExternalLink, RefreshCw, Play, Square, Trash2, X, History, Activity, FlaskConical, RotateCcw, FileCode2 } from "lucide-react";
import { createDiffEditor } from "./monaco-editor.js";
import { language } from "./monaco-language.js";
import { restoreHunks } from "./history-restore.js";

export const workbenchViews = [
  { id: "preview", label: "Live preview", icon: Monitor },
  { id: "inspector", label: "Server inspector", icon: Activity },
  { id: "history", label: "Local history", icon: History },
  { id: "tests", label: "Tests", icon: FlaskConical },
];

function IconButton({ label, icon: Icon, ...props }) {
  return <button type="button" className="workbench-icon" aria-label={label} title={label} {...props}><Icon size={16} aria-hidden="true" /></button>;
}

function useSnapshot(request, url, interval = 3000) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const fetchSnapshot = useEffectEvent(() => request(url));
  useEffect(() => {
    let alive = true;
    let timer;
    async function poll() {
      try { const value = await fetchSnapshot(); if (alive) { setData(value); setError(""); } }
      catch (failure) { if (alive) setError(failure.message); }
      if (alive && interval) timer = setTimeout(poll, interval);
    }
    poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [url, interval, refresh]);
  return { data, error, reload: () => setRefresh(value => value + 1) };
}

export function LivePreview({ project, onAction, onSource, onElement, request, endpoint }) {
  const frame = useRef(null);
  const [channel] = useState(() => crypto.randomUUID());
  const [path, setPath] = useState("/");
  const [address, setAddress] = useState("/");
  const [size, setSize] = useState("fit");
  const [inspecting, setInspecting] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [state, setState] = useState("Loading preview...");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [element, setElement] = useState(null);
  const origin = project.port ? `http://localhost:${project.port}` : null;
  const running = project.status === "running" && origin;
  const source = useEffectEvent(onSource);
  function connect() { if (origin) frame.current?.contentWindow?.postMessage({ type: "niral-studio", channel, inspect: inspecting }, origin); }
  const reconnect = useEffectEvent(connect);
  useEffect(() => { connect(); }, [inspecting]);
  async function toggleInspect() {
    const next = !inspecting;
    setBusy(true); setError("");
    try {
      // Source marks are emitted by the compiler, so the dev server must be
      // told before the iframe reloads and re-requests its modules.
      await request(`${endpoint}/inspector`, { inspect: next });
      setInspecting(next);
      if (!next) setElement(null);
      setGeneration(value => value + 1);
    } catch (failure) { setError(`Inspection could not be enabled: ${failure.message}`); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    if (!running) return;
    let connected = false;
    setState("Loading preview...");
    function receive(event) {
      if (event.source !== frame.current?.contentWindow || event.origin !== origin || event.data?.type !== "niral-studio" || event.data.channel !== channel) return;
      if (event.data.ready) { connected = true; setState("Connected"); if (typeof event.data.pathname === "string") setAddress(event.data.pathname); }
      if (event.data.inspect === false) setInspecting(false);
      const location = event.data.location;
      if (location && typeof location.path === "string" && location.path.length <= 1024 && Number.isSafeInteger(location.line) && location.line > 0 && Number.isSafeInteger(location.column) && location.column > 0) {
        setElement({ ...location, tag: typeof event.data.tag === "string" && /^[a-zA-Z][a-zA-Z0-9-]{0,63}$/.test(event.data.tag) ? event.data.tag : null });
        source(location);
      }
    }
    window.addEventListener("message", receive);
    const timer = setTimeout(() => setState(previous => previous === "Connected" ? previous : "Preview bridge unavailable. The app may be loading, blocked by its frame policy, or using an older framework."), 8000);
    const heartbeat = setInterval(() => { if (!connected) reconnect(); }, 1500);
    return () => { clearTimeout(timer); clearInterval(heartbeat); window.removeEventListener("message", receive); };
  }, [origin, running, generation, path, channel]);
  function navigate(event) {
    event.preventDefault();
    try {
      if (!address.startsWith("/") || address.startsWith("//") || address.includes("\\")) throw new Error("Enter a project-relative URL starting with /.");
      const url = new URL(address, origin);
      if (url.origin !== origin) throw new Error("Preview is restricted to this project.");
      setError(""); setPath(url.pathname + url.search + url.hash); setGeneration(value => value + 1);
    } catch (failure) { setError(failure.message); }
  }
  return <section className="workbench-view" aria-label="Live preview">
    <div className="workbench-toolbar">
      <form className="preview-address" onSubmit={navigate}><input aria-label="Preview path" value={address} onChange={event => setAddress(event.target.value)} disabled={!running} /><IconButton label="Navigate preview" icon={Play} disabled={!running} type="submit" /></form>
      <IconButton label="Reload preview" icon={RefreshCw} disabled={!running} onClick={() => setGeneration(value => value + 1)} />
      {running && <a className="workbench-icon" aria-label="Open preview externally" title="Open preview externally" href={origin + path} target="_blank" rel="noopener noreferrer"><ExternalLink size={16} /></a>}
    </div>
    <div className="workbench-toolbar">
      {[{ id: "fit", icon: Monitor, label: "Responsive viewport" }, { id: "768", icon: Tablet, label: "Tablet viewport" }, { id: "390", icon: Smartphone, label: "Phone viewport" }].map(item => <IconButton key={item.id} icon={item.icon} label={item.label} aria-pressed={size === item.id} onClick={() => setSize(item.id)} />)}
      <select aria-label="Preview width" value={size} onChange={event => setSize(event.target.value)}><option value="fit">Fit</option>{[320, 390, 768, 1024, 1440].map(width => <option key={width} value={width}>{width} px</option>)}</select>
      <IconButton label="Inspect component" icon={MousePointer2} disabled={!running || busy} aria-pressed={inspecting} onClick={toggleInspect} />
      <span className="workbench-status" role="status">{running ? state : project.status}</span>
    </div>
    {error && <p role="alert" className="workbench-error">{error}</p>}
    {element && <div className="preview-selection"><FileCode2 size={13} aria-hidden="true" /><span title={`${element.path}:${element.line}:${element.column}`}>{element.tag ? `<${element.tag}> ` : ""}{element.path}:{element.line}</span>
      <button type="button" onClick={() => onElement?.(element)}>Ask DI about this</button>
      <IconButton label="Clear selected element" icon={X} onClick={() => setElement(null)} /></div>}
    {running ? <div className="preview-stage"><iframe ref={frame} key={`${origin}:${generation}:${path}`} title="Project preview" src={origin + path} sandbox="allow-scripts allow-same-origin allow-forms" referrerPolicy="no-referrer" style={{ width: size === "fit" ? "100%" : `${size}px` }} onLoad={connect} /></div>
      : <div className="workbench-empty"><Monitor size={32} /><span>Project {project.status}</span><button type="button" disabled={project.status === "starting"} onClick={() => onAction(project.id, "start")}><Play size={16} />Start project</button></div>}
  </section>;
}

function ServerInspector({ request, endpoint, onSource }) {
  const [paused, setPaused] = useState(false);
  const { data, error, reload } = useSnapshot(request, `${endpoint}/inspector`, paused ? 0 : 2000);
  const [selected, setSelected] = useState(null);
  const [filter, setFilter] = useState("all");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmCapture, setConfirmCapture] = useState(false);
  async function configure(options) {
    setBusy(true); setFailure("");
    try { await request(`${endpoint}/inspector`, options); setConfirmCapture(false); reload(); }
    catch (error) { setFailure(error.message); }
    finally { setBusy(false); }
  }
  const traces = (data?.traces || []).filter(trace => filter === "all" || filter === "failed" ? filter !== "failed" || trace.failure || trace.status >= 400 : trace.kind === filter).slice().reverse();
  const trace = traces.find(item => item.requestId === selected);
  return <section className="workbench-view" aria-label="Server and RPC inspector">
    <div className="workbench-toolbar"><select aria-label="Request filter" value={filter} onChange={event => setFilter(event.target.value)}><option value="all">All requests</option><option value="route">Routes</option><option value="rpc">RPC</option><option value="failed">Failures</option></select>
      <IconButton label={paused ? "Resume traces" : "Pause traces"} icon={paused ? Play : Square} aria-pressed={paused} onClick={() => setPaused(value => !value)} />
      <IconButton label="Refresh traces" icon={RefreshCw} onClick={reload} /><IconButton label="Clear traces" icon={Trash2} disabled={busy} onClick={() => configure({ clear: true })} />
      <label className="workbench-check"><input type="checkbox" checked={data?.capture === true} disabled={busy} onChange={event => event.target.checked ? setConfirmCapture(true) : configure({ capture: false })} />Payloads</label>
    </div>
    {confirmCapture && <div className="workbench-warning" role="alert"><p>Capture payloads for 10 minutes? Known secret keys are redacted, but other values may contain sensitive data. Enabling or disabling capture clears existing traces.</p><button disabled={busy} onClick={() => configure({ capture: true })}>Enable capture</button><button disabled={busy} onClick={() => setConfirmCapture(false)}>Cancel</button></div>}
    {(failure || error) && <p role="alert" className="workbench-error">{failure || error}</p>}
    <div className="workbench-split-list"><div className="workbench-list" aria-label="Requests">{traces.map(item => <button key={item.requestId} className="workbench-row" aria-pressed={selected === item.requestId} onClick={() => setSelected(item.requestId)}><span data-status={item.failure || item.status >= 400 ? "failed" : "passed"}>{item.status}</span><span>{item.fn || item.route}<small>{item.method} · {item.kind}</small></span><span>{item.duration} ms</span></button>)}{!traces.length && <p className="workbench-note">No requests recorded</p>}</div>
      {trace && <div className="workbench-detail"><h3>{trace.fn || trace.route}</h3><p>{trace.time} · {trace.duration} ms</p>{trace.failure && <p className="workbench-error">{trace.failure}</p>}
        {trace.module && <button className="workbench-source" onClick={() => onSource({ path: trace.module, line: 1, column: 1 })}><FileCode2 size={14} />{trace.module}</button>}
        {trace.loads?.map((load, index) => <div key={index}><button className="workbench-source" onClick={() => onSource({ path: load.module, line: 1, column: 1 })}>{load.module} · {load.duration} ms{load.failed ? " · Failed" : ""}</button>{load.response !== undefined && <pre>{JSON.stringify(load.response, null, 2)}</pre>}</div>)}
        {[["Input", trace.input], ["Response", trace.response]].map(([label, value]) => value === undefined ? null : <div key={label}><h4>{label}</h4><pre>{JSON.stringify(value, null, 2)}</pre></div>)}
      </div>}
    </div>
  </section>;
}

function TestRunner({ request, endpoint, onSource }) {
  const { data, error, reload } = useSnapshot(request, `${endpoint}/tests`, 1000);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(null);
  const [filter, setFilter] = useState("");
  const running = data?.status === "running";
  async function act(options) {
    setBusy(true); setFailure("");
    try { await request(`${endpoint}/tests`, options); reload(); }
    catch (error) { setFailure(error.message); }
    finally { setBusy(false); }
  }
  const item = data?.tests?.find(item => item.id === selected);
  function source(item) {
    const escaped = item.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const location = item.error?.match(new RegExp(`${escaped}:(\\d+):(\\d+)`));
    onSource({ path: item.path, line: Number(location?.[1] || 1), column: Number(location?.[2] || 1) });
  }
  return <section className="workbench-view" aria-label="Project tests"><div className="workbench-toolbar">
    <IconButton label="Discover tests" icon={RefreshCw} disabled={busy || running} onClick={() => act({ action: "discover" })} />
    <IconButton label="Run all tests" icon={Play} disabled={busy || running} onClick={() => act({ action: "run" })} />
    <IconButton label="Stop tests" icon={Square} disabled={busy || !running && !data?.watch} onClick={() => act({ action: "stop" })} />
    <label className="workbench-check"><input type="checkbox" checked={data?.watch === true} disabled={busy} onChange={event => act({ action: "watch", enabled: event.target.checked })} />Watch</label>
    <span className="workbench-status" role="status">{data?.status || "Loading..."} · {data?.tests?.filter(item => item.status === "passed").length || 0} passed · {data?.tests?.filter(item => item.status === "failed").length || 0} failed</span>
  </div><input className="workbench-filter" aria-label="Filter tests" value={filter} onChange={event => setFilter(event.target.value)} placeholder="Filter tests" />
    {(failure || error || data?.error) && <p role="alert" className="workbench-error">{failure || error || data.error}</p>}
    <div className="workbench-split-list"><div className="workbench-list">{data?.tests?.filter(item => `${item.name} ${item.path}`.toLowerCase().includes(filter.toLowerCase())).map(item => <div className="workbench-test-row" key={item.id}><button className="workbench-row" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}><span data-status={item.status}>{item.status}</span><span>{item.name}<small>{item.path}</small></span><span>{item.duration === undefined ? "" : `${Math.round(item.duration)} ms`}</span></button><IconButton label={`Run test ${item.name}`} icon={Play} disabled={busy || running} onClick={() => act({ action: "run", file: item.path.slice(6), testId: item.id })} /></div>)}{!data?.tests?.length && <p className="workbench-note">No tests discovered</p>}</div>
      {item && <div className="workbench-detail"><h3>{item.name}</h3><div className="workbench-toolbar"><button className="workbench-source" onClick={() => source(item)}><FileCode2 size={14} />{item.path}</button><IconButton label={`Run file ${item.path}`} icon={Play} disabled={busy || running} onClick={() => act({ action: "run", file: item.path.slice(6) })} /></div>{item.error && <pre>{item.error}</pre>}</div>}
      {data?.output && <details className="workbench-output" open={data.status === "failed"}><summary>Test output</summary><pre>{data.output}</pre></details>}
    </div>
  </section>;
}

function HistoryDiff({ baseline, snapshot, onChanges }) {
  const host = useRef(null);
  useEffect(() => {
    const diff = createDiffEditor(host.current, baseline.content, snapshot.content, language(snapshot.path).id, { originalLabel: "Current editor", modifiedLabel: "History version", onChanges });
    return () => diff.dispose();
  }, [baseline, snapshot]);
  return <div className="history-diff" ref={host} aria-label="Current editor compared with history" />;
}

function LocalHistory({ request, endpoint, active, getHistoryTarget, applyHistory }) {
  const [allFiles, setAllFiles] = useState(false);
  const { data, error, reload } = useSnapshot(request, `${endpoint}/history${!allFiles && active ? `?path=${encodeURIComponent(active)}` : ""}`, 5000);
  const [comparison, setComparison] = useState(null);
  const [changes, setChanges] = useState([]);
  const [selected, setSelected] = useState([]);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [restore, setRestore] = useState(null);
  const sequence = useRef(0);
  const confirmation = useRef(null);
  useEffect(() => () => { sequence.current++; }, []);
  useEffect(() => { if (restore !== null) confirmation.current?.showModal(); }, [restore]);
  async function compare(entry) {
    const current = ++sequence.current;
    setBusy(true); setFailure(""); setComparison(null); setSelected([]); setChanges([]);
    try {
      const snapshot = await request(`${endpoint}/history?snapshot=${encodeURIComponent(entry.id)}`);
      const baseline = await getHistoryTarget(snapshot.path);
      if (current === sequence.current) setComparison({ snapshot, baseline });
    } catch (error) { if (current === sequence.current) setFailure(error.message); }
    finally { if (current === sequence.current) setBusy(false); }
  }
  async function confirm() {
    setBusy(true); setFailure("");
    try { await applyHistory({ ...comparison.baseline, content: restore }); setComparison(null); confirmation.current.close(); setRestore(null); reload(); }
    catch (error) { setFailure(error.message); confirmation.current.close(); setRestore(null); }
    finally { setBusy(false); }
  }
  return <section className="workbench-view" aria-label="Local history"><div className="workbench-toolbar"><label className="workbench-check"><input type="checkbox" checked={allFiles} onChange={event => setAllFiles(event.target.checked)} />All files</label><IconButton label="Refresh history" icon={RefreshCw} onClick={reload} /><span className="workbench-status">{allFiles ? "Project" : active || "Project"}</span></div>
    {(error || failure) && <p className="workbench-error" role="alert">{failure || error}</p>}
    <div className="history-timeline workbench-list">{data?.map(entry => <button className="workbench-row" aria-pressed={comparison?.snapshot.id === entry.id} key={entry.id} disabled={busy} onClick={() => compare(entry)}><History size={14} /><span>{new Date(entry.time).toLocaleString()}<small>{entry.path}</small></span><span>{entry.revision.slice(0, 7)}</span></button>)}{!data?.length && <p className="workbench-note">No saved checkpoints</p>}</div>
    {comparison && <><div className="workbench-toolbar"><span className="workbench-status">Editor / {new Date(comparison.snapshot.time).toLocaleTimeString()}</span><IconButton label="Restore entire version" icon={RotateCcw} disabled={busy} onClick={() => setRestore(comparison.snapshot.content)} /><button disabled={busy || !selected.length} onClick={() => setRestore(restoreHunks(comparison.baseline.content, comparison.snapshot.content, selected.map(index => changes[index])))}>Restore selected ({selected.length})</button></div>
      <div className="history-hunks">{changes.map((change, index) => <label className="workbench-check" key={index}><input type="checkbox" checked={selected.includes(index)} onChange={event => setSelected(previous => event.target.checked ? [...previous, index] : previous.filter(item => item !== index))} />Change {index + 1}: line {change.originalStartLineNumber || 1}</label>)}</div>
      <HistoryDiff {...comparison} onChanges={value => { setChanges(value); setSelected([]); }} />
    </>}
    <dialog ref={confirmation} className="ide-create-dialog" aria-label="Restore history into editor" onCancel={event => { if (busy) event.preventDefault(); else setRestore(null); }}><div className="dialog-header"><h2>Restore into editor?</h2></div><div className="dialog-body"><p>{comparison?.snapshot.path}</p><p>The disk file is unchanged until you save. This edit can be undone.</p></div><div className="dialog-footer"><button disabled={busy} onClick={() => { confirmation.current.close(); setRestore(null); }}>Cancel</button><button disabled={busy} onClick={confirm}>Restore</button></div></dialog>
  </section>;
}

export function Workbench({ view, onView, ...props }) {
  return <aside className="ide-tools" aria-label="Developer workbench"><header className="workbench-tabs" role="tablist" aria-label="Developer tools">{workbenchViews.map(item => <button type="button" role="tab" aria-selected={view === item.id} title={item.label} aria-label={item.label} key={item.id} onClick={() => onView(item.id)}><item.icon size={16} /><span>{view === item.id ? item.label : ""}</span></button>)}<IconButton label="Close developer tools" icon={X} onClick={() => onView(null)} /></header>
    {view === "preview" && <LivePreview {...props} />}{view === "inspector" && <ServerInspector {...props} />}{view === "tests" && <TestRunner {...props} />}{view === "history" && <LocalHistory {...props} />}
  </aside>;
}
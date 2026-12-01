import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Check, Eraser, LoaderCircle, Maximize2, Minimize2, Pencil, Plus, Terminal as TerminalIcon, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ProcessOutput } from "./project-details";
import "@xterm/xterm/css/xterm.css";
import "./terminal.css";

function TerminalTool({ label, icon: Icon, ...props }) {
  return <Button type="button" variant="ghost" size="icon" className="size-7 min-h-0 shrink-0 rounded-sm border-transparent bg-transparent p-0 shadow-none" title={label} aria-label={label} {...props}><Icon className="size-3.5" aria-hidden="true" /></Button>;
}

function TerminalSurface({ session, endpoint, visible, request, controls, onState, onClose, onError }) {
  const host = useRef(null);
  const instance = useRef(null);
  const fitting = useRef(null);
  const visibleRef = useRef(visible);
  const [connection, setConnection] = useState("Connecting...");
  const report = useEffectEvent(onError);
  const update = useEffectEvent(onState);
  const closed = useEffectEvent(onClose);
  const send = useEffectEvent((action, input) => request(`${endpoint}/${session.id}/${action}`, input));
  const reconcile = useEffectEvent(async () => {
    try {
      const sessions = await request(endpoint);
      if (!sessions.some(item => item.id === session.id)) closed(session.id);
    } catch (failure) { report(failure.message); }
  });
  visibleRef.current = visible;

  useEffect(() => {
    const shadow = host.current.attachShadow({ mode: "open" });
    const stylesheet = document.createElement("link");
    stylesheet.rel = "stylesheet";
    stylesheet.href = "/ide.css";
    const screen = document.createElement("div");
    screen.className = "studio-terminal-screen";
    shadow.append(stylesheet, screen);
    const terminal = new Terminal({
      fontFamily: "Menlo, Monaco, Consolas, monospace", fontSize: 13, lineHeight: 1.35,
      cursorBlink: true, cursorStyle: "block", scrollback: 5000, screenReaderMode: true,
      disableStdin: true, allowTransparency: false,
      theme: {
        background: "#1e1e1e", foreground: "#e4e4e7", cursor: "#f2b544", cursorAccent: "#1e1e1e",
        selectionBackground: "#3d536b", black: "#181818", red: "#f28b82", green: "#7dd3a0",
        yellow: "#e8c576", blue: "#91b7ee", magenta: "#d7a5e8", cyan: "#7dd3d8", white: "#d5d9dd",
        brightBlack: "#a1a1aa", brightRed: "#ffaaa3", brightGreen: "#a4e6bd", brightYellow: "#ffe09a",
        brightBlue: "#b7d5ff", brightMagenta: "#edc1fb", brightCyan: "#a3e9ee", brightWhite: "#ffffff",
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(screen);
    instance.current = terminal;
    controls.current.set(session.id, terminal);
    let disposed = false;
    let pending = "";
    let sending = false;
    let inputTimer;
    let resizeTimer;
    let frame;
    async function flush() {
      if (sending || disposed) return;
      sending = true;
      try {
        while (pending && !disposed) {
          const data = pending.slice(0, 4096);
          pending = pending.slice(data.length);
          await send("write", { data });
        }
      } catch (failure) { pending = ""; if (!disposed) report(failure.message); }
      finally { sending = false; }
    }
    const input = terminal.onData(data => {
      if (pending.length + data.length > 262144) { report("Terminal input is too large. Paste a smaller selection."); return; }
      pending += data;
      clearTimeout(inputTimer);
      inputTimer = setTimeout(flush, 8);
    });
    const resize = terminal.onResize(({ cols, rows }) => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => send("resize", { cols, rows }).catch(failure => { if (!disposed) report(failure.message); }), 100);
    });
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (disposed || !visibleRef.current || !host.current?.clientWidth || !host.current?.clientHeight) return;
        const dimensions = fit.proposeDimensions();
        if (dimensions) terminal.resize(Math.max(2, Math.min(500, dimensions.cols)), Math.max(2, Math.min(500, dimensions.rows)));
      });
    };
    fitting.current = measure;
    stylesheet.onload = measure;
    const observer = new ResizeObserver(measure);
    observer.observe(host.current);
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type !== "keydown") return true;
      const clipboardKey = event.metaKey || event.ctrlKey && event.shiftKey;
      if (clipboardKey && event.code === "KeyC" && terminal.hasSelection()) {
        event.preventDefault();
        navigator.clipboard.writeText(terminal.getSelection()).catch(failure => report(failure.message));
        return false;
      }
      if (event.ctrlKey && event.shiftKey && event.code === "KeyV") {
        event.preventDefault();
        navigator.clipboard.readText().then(text => { if (!disposed) terminal.paste(text); }).catch(failure => report(failure.message));
        return false;
      }
      if (event.ctrlKey && event.code === "Backquote") return false;
      return true;
    });
    return () => {
      disposed = true;
      observer.disconnect();
      clearTimeout(inputTimer);
      clearTimeout(resizeTimer);
      cancelAnimationFrame(frame);
      input.dispose();
      resize.dispose();
      controls.current.delete(session.id);
      terminal.dispose();
      shadow.replaceChildren();
    };
  }, [endpoint, session.id]);

  useEffect(() => {
    if (!visible) return;
    const terminal = instance.current;
    terminal.options.disableStdin = true;
    setConnection("Connecting...");
    fitting.current();
    const events = new EventSource(`${endpoint}/${session.id}/events`);
    events.onmessage = message => {
      const event = JSON.parse(message.data);
      if (event.type === "snapshot") {
        terminal.reset();
        terminal.write(event.data);
        terminal.options.disableStdin = event.status !== "running";
        update(event);
        setConnection(event.status === "exited" ? `Exited (${event.exitCode})` : "");
        fitting.current();
        terminal.focus();
      } else if (event.type === "data") terminal.write(event.data);
      else if (event.type === "state") update(event);
      else if (event.type === "exit") {
        terminal.options.disableStdin = true;
        setConnection(`Exited (${event.exitCode})`);
        update(event);
      } else if (event.type === "closed") { events.close(); closed(session.id); }
    };
    events.onerror = () => {
      terminal.options.disableStdin = true;
      setConnection("Reconnecting...");
      reconcile();
    };
    return () => { events.close(); terminal.options.disableStdin = true; };
  }, [visible, endpoint, session.id]);

  return <div className="ide-terminal-surface" hidden={!visible} role="tabpanel" id={`terminal-${session.id}`} aria-labelledby={`terminal-tab-${session.id}`}>
    <div ref={host} className="ide-terminal-host" />
    {connection && <span className="ide-terminal-connection" role="status">{connection}</span>}
  </div>;
}

export function TerminalPanel({ project, request, visible, view, onView, onClose, maximized, onMaximize, createSignal, problems, problemCount = 0 }) {
  const [sessions, setSessions] = useState([]);
  const storageKey = `niral.ide.terminal.${project.id}`;
  const [active, setActive] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey));
      if (value?.version === 1 && typeof value.active === "string") return value.active;
    } catch {}
    return null;
  });
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [renaming, setRenaming] = useState(null);
  const [name, setName] = useState("");
  const controls = useRef(new Map());
  const creating = useRef(false);
  const mounted = useRef(true);
  const initialized = useRef(false);
  const lastSignal = useRef(0);
  const endpoint = `/api/projects/${project.id}/terminals`;
  const current = sessions.find(session => session.id === active);
  useEffect(() => {
    mounted.current = true;
    request(endpoint).then(result => {
      if (!mounted.current) return;
      setSessions(result);
      setActive(selected => result.some(session => session.id === selected) ? selected : result[0]?.id || null);
      if (result.length) initialized.current = true;
    }).catch(failure => { if (mounted.current) { initialized.current = true; setError(failure.message); } })
      .finally(() => { if (mounted.current) setLoaded(true); });
    const keepalive = setInterval(async () => {
      if (creating.current) return;
      try {
        const result = await request(endpoint);
        if (!mounted.current || creating.current) return;
        setSessions(result);
        setActive(selected => result.some(session => session.id === selected) ? selected : result[0]?.id || null);
      } catch (failure) { if (mounted.current) setError(failure.message); }
    }, 30000);
    return () => { mounted.current = false; clearInterval(keepalive); };
  }, [endpoint]);
  useEffect(() => {
    if (!loaded) return;
    try { localStorage.setItem(storageKey, JSON.stringify({ version: 1, active })); } catch {}
  }, [storageKey, loaded, active]);
  async function create() {
    if (creating.current) return;
    creating.current = true;
    initialized.current = true;
    setBusy(true);
    setError("");
    try {
      const session = await request(`${endpoint}/create`, {});
      if (!mounted.current) return;
      setSessions(previous => [...previous, session]);
      setActive(session.id);
      onView("terminal");
    } catch (failure) { if (mounted.current) setError(failure.message); }
    finally { creating.current = false; if (mounted.current) setBusy(false); }
  }
  const createFromSignal = useEffectEvent(create);
  useEffect(() => {
    if (!loaded || !visible || view !== "terminal") return;
    if (createSignal !== lastSignal.current || !initialized.current) {
      lastSignal.current = createSignal;
      createFromSignal();
    }
  }, [loaded, visible, view, createSignal]);
  function forget(id) {
    setSessions(previous => previous.filter(session => session.id !== id));
    setActive(selected => selected === id ? sessions.find(session => session.id !== id)?.id || null : selected);
  }
  async function close(id) {
    try { await request(`${endpoint}/${id}/close`, {}); if (mounted.current) forget(id); }
    catch (failure) { if (mounted.current) setError(failure.message); }
  }
  function update(value) { setSessions(previous => previous.map(session => session.id === value.id ? { ...session, name: value.name, status: value.status, exitCode: value.exitCode } : session)); }
  async function rename(event) {
    event.preventDefault();
    try {
      const result = await request(`${endpoint}/${renaming}/rename`, { name });
      if (mounted.current) { update(result); setRenaming(null); }
    } catch (failure) { if (mounted.current) setError(failure.message); }
  }
  function beginRename(session) { setActive(session.id); setRenaming(session.id); setName(session.name); }
  function moveTab(event, index) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? sessions.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + sessions.length) % sessions.length;
    setActive(sessions[next].id);
    document.getElementById(`terminal-tab-${sessions[next].id}`)?.focus();
  }
  return <section className="ide-terminal-panel" hidden={!visible} data-maximized={maximized} aria-label="Terminal, output and problems">
    <header className="ide-terminal-toolbar">
      <div className="ide-panel-views" role="tablist" aria-label="Panel views">
        <button type="button" role="tab" aria-selected={view === "terminal"} aria-controls="ide-terminals" onClick={() => onView("terminal")}>Terminal</button>
        <button type="button" role="tab" aria-selected={view === "output"} aria-controls="ide-output" onClick={() => onView("output")}>Output</button>
        <button type="button" role="tab" id="ide-problems-tab" aria-selected={view === "problems"} aria-controls="ide-problems" onClick={() => onView("problems")}>Problems ({problemCount})</button>
      </div>
      <div className="ide-terminal-tools">
        {view === "terminal" && <>
          <TerminalTool label="New terminal" icon={busy ? LoaderCircle : Plus} disabled={!loaded || busy || sessions.length >= 8} onClick={create} />
          <TerminalTool label="Rename terminal" icon={Pencil} disabled={!current} onClick={() => beginRename(current)} />
          <TerminalTool label="Clear terminal" icon={Eraser} disabled={!current} onClick={() => { controls.current.get(active)?.clear(); controls.current.get(active)?.focus(); }} />
          <TerminalTool label="Kill terminal" icon={Trash2} disabled={!current} onClick={() => close(active)} />
        </>}
        <TerminalTool label={maximized ? "Restore panel" : "Maximize panel"} icon={maximized ? Minimize2 : Maximize2} onClick={onMaximize} />
        <TerminalTool label="Hide panel" icon={X} onClick={onClose} />
      </div>
    </header>
    {error && <div className="ide-terminal-error" role="alert"><span>{error}</span><TerminalTool label="Dismiss terminal error" icon={X} onClick={() => setError("")} /></div>}
    <div id="ide-terminals" className="ide-terminals" hidden={view !== "terminal"}>
      {!!sessions.length && <div className="ide-terminal-tabs" role="tablist" aria-label="Terminal sessions">
        {sessions.map((session, index) => <div key={session.id} className="ide-terminal-tab" data-active={session.id === active}>
          {renaming === session.id ? <form className="ide-terminal-rename" onSubmit={rename}><input autoFocus aria-label="Terminal name" maxLength={64} value={name} onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === "Escape") setRenaming(null); }} /><TerminalTool label="Save terminal name" icon={Check} type="submit" /><TerminalTool label="Cancel rename" icon={X} onClick={() => setRenaming(null)} /></form>
            : <><button type="button" role="tab" id={`terminal-tab-${session.id}`} aria-controls={`terminal-${session.id}`} aria-selected={session.id === active} tabIndex={session.id === active ? 0 : -1} title={`${session.name} (${session.status})`} onClick={() => setActive(session.id)} onDoubleClick={() => beginRename(session)} onKeyDown={event => moveTab(event, index)}><TerminalIcon size={14} /><span>{index + 1}: {session.name}</span><i className="ide-terminal-dot" data-running={session.status === "running"} aria-label={session.status} /></button><TerminalTool label={`Close terminal ${index + 1}: ${session.name}`} icon={X} onClick={() => close(session.id)} /></>}
        </div>)}
      </div>}
      <div className="ide-terminal-content">
        {sessions.map(session => <TerminalSurface key={session.id} {...{ session, endpoint, request, controls }} visible={visible && view === "terminal" && active === session.id} onState={update} onClose={forget} onError={setError} />)}
        {!sessions.length && <div className="ide-terminal-empty">{!loaded || busy ? <LoaderCircle size={18} className="animate-spin" aria-label="Opening terminal" /> : <Button variant="outline" className="h-8 min-h-0 gap-2 rounded-sm px-3 text-xs" onClick={create}><Plus size={14} />New terminal</Button>}</div>}
      </div>
    </div>
    <div id="ide-output" className="ide-terminal-output" hidden={view !== "output"}><ProcessOutput project={project} /></div>
    <div id="ide-problems" className="ide-problems-view" hidden={view !== "problems"} role="tabpanel" aria-labelledby="ide-problems-tab">{problems}</div>
  </section>;
}
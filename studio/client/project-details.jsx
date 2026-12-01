import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowDownToLine, ArrowLeft, Check, ChevronRight, CodeXml, Copy, Download, ExternalLink, FolderCode, LoaderCircle, Play, RotateCw, ScrollText, Server, Square, Terminal, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { languages, servers, statusStyles } from "./project-cards";

function DetailAction({ project, action, children, icon: Icon, disabled, variant = "outline" }) {
  return <Button type="button" variant={variant} className="h-9 gap-2 px-3 text-sm shadow-none"
    data-action={action} data-id={project.id} disabled={disabled}>
    <Icon className="size-4" aria-hidden="true" />{children}
  </Button>;
}

function CopyValue({ value, label, onError }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try { await navigator.clipboard.writeText(value); setCopied(true); }
    catch { onError(`Could not copy ${label.toLowerCase()}.`); }
  }
  return <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0 border-transparent p-0"
    aria-label={copied ? `${label} copied` : `Copy ${label.toLowerCase()}`} title={copied ? "Copied" : `Copy ${label.toLowerCase()}`} onClick={copy}>
    {copied ? <Check className="size-4 text-green-700" /> : <Copy className="size-4" />}
  </Button>;
}

export function ProcessOutput({ project, onClose }) {
  const output = useRef(null);
  const [follow, setFollow] = useState(true);
  const logs = (project.logs || "").replace(/\x1b\[[0-9;]*m/g, "");
  useEffect(() => {
    if (follow && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [logs, follow]);
  function download() {
    const url = URL.createObjectURL(new Blob([logs], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${project.name}.log`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <section className="detail-console" aria-labelledby="process-output-title">
    <header className="detail-console-toolbar">
      <h2 id="process-output-title"><ScrollText size={17} aria-hidden="true" />Process output</h2>
      <div className="detail-console-actions">
        <Button type="button" variant="ghost" size="icon" className="size-8 border-transparent p-0"
          aria-label="Follow output" title="Follow output" aria-pressed={follow} onClick={() => setFollow(!follow)}>
          <ArrowDownToLine className="size-4" />
        </Button>
        <Button type="button" variant="ghost" size="icon" className="size-8 border-transparent p-0"
          aria-label="Download logs" title="Download logs" onClick={download} disabled={!logs}>
          <Download className="size-4" />
        </Button>
        {onClose && <Button type="button" variant="ghost" size="icon" className="size-8 border-transparent p-0"
          aria-label="Close output" title="Close output" onClick={onClose}>
          <X className="size-4" />
        </Button>}
      </div>
    </header>
    <pre ref={output} className="detail-output" tabIndex={0} aria-label="Process output"
      onScroll={event => {
        const element = event.currentTarget;
        if (element.scrollHeight - element.scrollTop - element.clientHeight > 40) setFollow(false);
      }}>{logs || "No process output yet."}</pre>
  </section>;
}

function ProjectDetails({ project, busy, port, onPortChange, onAutoStartChange, onError }) {
  if (!project) return <div className="project-detail-view detail-missing">
    <FolderCode size={32} aria-hidden="true" />
    <h1>Project not found</h1>
    <p>This project is no longer in this workspace.</p>
    <Button asChild variant="outline"><a href="/dashboard"><ArrowLeft />Back to dashboard</a></Button>
  </div>;
  const running = project.status === "running";
  const working = busy || ["starting", "stopping"].includes(project.status);
  const language = languages[project.language];
  const status = project.status[0].toUpperCase() + project.status.slice(1);
  const address = running ? `http://127.0.0.1:${project.port}` : null;
  const RunIcon = working ? LoaderCircle : running ? Square : Play;
  return <div className="project-detail-view" data-language={project.language}>
    <nav className="project-breadcrumb" aria-label="Breadcrumb">
      <a href="/dashboard">Dashboard</a><ChevronRight size={14} aria-hidden="true" /><span aria-current="page">Project details</span>
    </nav>
    <header className="detail-header">
      <div className="detail-heading">
        <span className="detail-project-mark" aria-hidden="true"><FolderCode size={26} /></span>
        <div><div className="detail-heading-line"><h1>{project.name}</h1>
          <Badge variant="outline" className={`shrink-0 rounded-md px-2 py-1 text-xs font-medium ${statusStyles[project.status] || "border-border bg-muted text-muted-foreground"}`}>{status}</Badge>
        </div><p>{language?.name || "Existing project"}<span aria-hidden="true"> / </span>{servers[project.serverLanguage] || "Node.js"}</p></div>
      </div>
      <div className="detail-header-actions">
        <Button asChild className="h-9 gap-2 px-3 text-sm shadow-none"><a href={`/projects/${project.id}/ide`} target="_blank" rel="noopener noreferrer"><CodeXml className="size-4" />Open in Niral IDE</a></Button>
        <DetailAction project={project} action="vscode" icon={CodeXml} disabled={working}>VS Code</DetailAction>
        <DetailAction project={project} action="terminal" icon={Terminal} disabled={working}>Terminal</DetailAction>
      </div>
    </header>

    <div className="detail-layout">
    <section className="detail-section detail-overview" aria-labelledby="project-overview-title">
      <h2 id="project-overview-title">Project information</h2>
      <dl className="detail-facts">
        <div className="detail-fact-wide"><dt>Project directory</dt><dd className="detail-copy-value"><code>{project.path}</code><CopyValue value={project.path} label="Project directory" onError={onError} /></dd></div>
        <div><dt>Component language</dt><dd><CodeXml size={16} aria-hidden="true" />{language?.name || "Not detected"}</dd></div>
        <div><dt>Server runtime</dt><dd><Server size={16} aria-hidden="true" />{servers[project.serverLanguage] || "Node.js"}</dd></div>
        <div className="detail-fact-wide"><dt>Project ID</dt><dd className="detail-copy-value"><code>{project.id}</code><CopyValue value={project.id} label="Project ID" onError={onError} /></dd></div>
      </dl>
    </section>

    <div className="detail-workbench">
    <section className="detail-section detail-server" aria-labelledby="development-server-title">
      <div className="detail-section-heading"><h2 id="development-server-title">Development server</h2>
        <span className="detail-server-state" role="status">{working ? "Updating server..." : running ? "Listening locally" : status}</span>
      </div>
      <div className="detail-server-controls">
        <div className="detail-port-field"><Label htmlFor="detail-port" className="text-sm">Port</Label>
          <Input id="detail-port" type="number" min="1024" max="65535" step="1" placeholder="Automatic"
            className="h-9 w-32 bg-background text-sm md:text-sm" value={port} onChange={event => onPortChange(event.target.value)} disabled={working || running} />
        </div>
        <Button type="button" variant={running ? "outline" : "default"} className="h-9 min-w-28 gap-2 px-3 text-sm shadow-none"
          data-action={running ? "stop" : "start"} data-id={project.id} disabled={working} aria-busy={working}>
          <RunIcon className={`size-4 ${working ? "animate-spin" : ""}`} aria-hidden="true" />{running ? "Stop server" : "Run project"}
        </Button>
        <DetailAction project={project} action="restart" icon={RotateCw} disabled={working || !running}>Restart</DetailAction>
      </div>
      <label className="mt-4 flex flex-row items-center gap-2 text-sm" title="Resume this project if it was running when Studio closed. Stop keeps it stopped next time.">
        <input type="checkbox" className="size-4 min-h-0 w-4 shrink-0 accent-[#b77a13]" checked={project.autoStart !== false} disabled={working || project.autoStart === undefined}
          onChange={event => onAutoStartChange(event.target.checked)} aria-label={`Start ${project.name} with Studio`} />
        Start with Studio
      </label>
      <dl className="detail-facts detail-network">
        <div><dt>Local address</dt><dd>{address ? <a href={address} target="_blank" rel="noopener noreferrer">{address}<ExternalLink size={14} aria-hidden="true" /></a> : "Not running"}</dd></div>
        <div><dt>Active port</dt><dd>{running ? project.port : "Not assigned"}</dd></div>
      </dl>
    </section>

    <ProcessOutput key={project.id} project={project} />
    </div>
    </div>

    <details className="detail-section detail-management">
      <summary><span>Project management</span><ChevronRight size={18} aria-hidden="true" /></summary>
      <div className="detail-management-row"><div><h3>Remove from workspace</h3><p>Stops the server. Files stay on disk.</p></div>
        <DetailAction project={project} action="remove" icon={X} disabled={working}>Remove project</DetailAction>
      </div>
      <div className="detail-management-row"><div><h3>Delete project from disk</h3><p>Permanently deletes the project folder and its contents.</p></div>
        <Button type="button" variant="outline" className="h-9 gap-2 border-destructive/40 px-3 text-sm text-destructive shadow-none hover:bg-destructive/10 hover:text-destructive"
          data-action="delete" data-id={project.id} disabled={working}><Trash2 className="size-4" />Delete project</Button>
      </div>
    </details>
  </div>;
}

let root;
export function mountProjectDetails(element, props) {
  root ??= createRoot(element);
  root.render(<ProjectDetails {...props} />);
}
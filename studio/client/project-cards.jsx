import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { CodeXml, Ellipsis, ExternalLink, FolderCode, LoaderCircle, Play, RotateCw, ScrollText, Server, Square, Terminal, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export const languages = {
  javascript: { name: "JavaScript", mark: "JS" },
  typescript: { name: "TypeScript", mark: "TS" },
  niralscript: { name: "NiralScript", mark: "NS" },
};
export const servers = { javascript: "Node.js", python: "Python", ruby: "Ruby", go: "Go" };
export const statusStyles = {
  running: "border-[#395e47] bg-[#203b2c] text-[#7dd3a0]",
  starting: "border-[#71562d] bg-[#3c3220] text-[#f2cd82]",
  stopping: "border-[#71562d] bg-[#3c3220] text-[#f2cd82]",
  error: "border-[#754044] bg-[#402426] text-[#f28b82]",
};

function ProjectAction({ project, action, label, icon: Icon, disabled }) {
  return <Button type="button" variant="ghost" size="icon-sm"
    className="project-action size-7 min-h-0 border-transparent bg-transparent p-0 text-muted-foreground hover:bg-secondary hover:text-foreground"
    data-action={action} data-id={project.id} aria-label={label} title={label} disabled={disabled}>
    <Icon className="size-4" aria-hidden="true" />
  </Button>;
}

export function ProjectCards({ projects, ports, pending, onPortChange, onAutoStartChange }) {
  useEffect(() => {
    function closeMenus(event) {
      if (event.type === "keydown" && event.key !== "Escape") return;
      document.querySelectorAll(".project-menu[open]").forEach(menu => {
        if (event.type === "keydown" || !menu.contains(event.target) || event.target.closest("[data-action]")) {
          menu.open = false;
          if (event.type === "keydown") menu.querySelector("summary").focus();
        }
      });
    }
    document.addEventListener("click", closeMenus);
    document.addEventListener("keydown", closeMenus);
    return () => {
      document.removeEventListener("click", closeMenus);
      document.removeEventListener("keydown", closeMenus);
    };
  }, []);
  return projects.map(project => {
    const running = project.status === "running";
    const busy = pending.has(project.id) || ["starting", "stopping"].includes(project.status);
    const language = languages[project.language];
    const status = project.status[0].toUpperCase() + project.status.slice(1);
    const RunIcon = busy ? LoaderCircle : running ? Square : Play;
    return <Card key={project.id} role="article" aria-label={project.name}
      className="studio-project min-w-0 gap-0 rounded-lg border-border border-t-2 border-t-[var(--project-accent)] bg-background py-0 text-foreground shadow-[0_2px_8px_#0002] hover:shadow-[0_5px_16px_#0003]"
      data-language={project.language} data-status={project.status}>
      <CardHeader className="project-heading block px-4 pt-4 pb-3 compact:pt-3 compact:pb-2">
        <div className="project-identity">
          <span className="project-language-mark" aria-hidden="true">{language?.mark || <FolderCode size={20} />}</span>
          <div className="project-title">
            <h2 title={project.name}><a className="project-title-link" href={`/projects/${project.id}`}>{project.name}</a></h2>
            <p className="project-location" title={project.path}>{project.path}</p>
          </div>
          <Badge variant="outline" className={`project-state gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${statusStyles[project.status] || "border-border bg-muted text-muted-foreground"}`}>
            <span className="status-dot" />{status}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="project-details flex items-center justify-between gap-2 px-4 pt-0 pb-3 compact:pb-2">
        <div className="project-stack">
          <Badge variant="outline" className="rounded-sm border-border bg-background px-1.5 py-0.5 text-xs font-medium">{language?.name || "Existing project"}</Badge>
          <span className="project-server"><Server size={12} aria-hidden="true" />{servers[project.serverLanguage] || "Node.js"}</span>
        </div>
          <label className="project-port">Port<Input type="number" min="1024" max="65535" step="1" placeholder="Auto"
            className="h-7 w-[66px] rounded-sm border-border bg-background px-1.5 py-0.5 text-xs shadow-none md:text-xs"
            value={ports.get(project.id) ?? (project.requestedPort || "")}
            onChange={event => onPortChange(project.id, event.target.value)}
            aria-label={`Port for ${project.name}`} disabled={busy || running} /></label>
      </CardContent>
      <CardFooter className="project-controls mt-auto gap-2 rounded-b-lg border-t border-border bg-muted px-3 py-2 [.border-t]:pt-2 compact:[.border-t]:pt-1.5 compact:pb-1.5">
        <Button type="button" size="sm" variant={running ? "outline" : "default"}
          className={`min-h-0 h-8 w-[68px] gap-1.5 px-2 text-xs ${running ? "border-border shadow-none" : "border-transparent hover:bg-[#ffd17a]"}`}
          data-action={running ? "stop" : "start"} data-id={project.id} disabled={busy} aria-busy={busy}>
          <RunIcon className={busy ? "animate-spin size-3.5" : "size-3.5"} aria-hidden="true" />{running ? "Stop" : "Run"}
        </Button>
        <span className="project-endpoint">
          {running && <a className="project-address" href={`http://127.0.0.1:${project.port}`} target="_blank" rel="noopener noreferrer" title={`Open 127.0.0.1:${project.port}`} aria-label={`Open 127.0.0.1:${project.port}`}>
            :{project.port}<ExternalLink size={11} aria-hidden="true" />
          </a>}
        </span>
        <div className="project-tools" role="group" aria-label={`Actions for ${project.name}`}>
          <ProjectAction project={project} action="restart" label="Restart" icon={RotateCw} disabled={busy || !running} />
          <ProjectAction project={project} action="logs" label="View logs" icon={ScrollText} disabled={busy} />
          <ProjectAction project={project} action="vscode" label="Open in VS Code" icon={CodeXml} disabled={busy} />
          <details className="project-menu" name="project-actions">
            <Button asChild variant="ghost" size="icon-sm" className="project-action size-7 min-h-0 border-transparent bg-transparent p-0 text-muted-foreground hover:bg-secondary hover:text-foreground">
              <summary role="button" aria-label="More project actions" title="More project actions"><Ellipsis className="size-3.5" aria-hidden="true" /></summary>
            </Button>
            <div className="project-menu-panel">
              <Button asChild variant="ghost"><a href={`/projects/${project.id}/ide`} target="_blank" rel="noopener noreferrer"><CodeXml />Open in Niral IDE</a></Button>
              <Button asChild variant="ghost"><a href={`/projects/${project.id}`}><FolderCode />View details</a></Button>
              <Button type="button" variant="ghost" data-action="terminal" data-id={project.id} disabled={busy}><Terminal />Open in terminal</Button>
              <label className="flex min-h-9 flex-row items-center gap-2 px-2 py-1.5 text-[13px] font-medium" title="Resume this project if it was running when Studio closed. Stop keeps it stopped next time.">
                <input type="checkbox" className="size-4 min-h-0 w-4 shrink-0 accent-[#b77a13]" checked={project.autoStart !== false} disabled={busy || project.autoStart === undefined}
                  onChange={event => onAutoStartChange(project.id, event.target.checked)} aria-label={`Start ${project.name} with Studio`} />
                Start with Studio
              </label>
              <div className="project-menu-divider" />
              <Button type="button" variant="ghost" data-action="remove" data-id={project.id} disabled={busy}><X />Remove from workspace</Button>
              <Button type="button" variant="ghost" className="text-destructive hover:bg-destructive/10 hover:text-destructive" data-action="delete" data-id={project.id} disabled={busy}><Trash2 />Delete project from disk</Button>
            </div>
          </details>
        </div>
      </CardFooter>
    </Card>;
  });
}

let root;
export function mountProjectCards(element, props) {
  root ??= createRoot(element);
  root.render(<ProjectCards {...props} />);
}
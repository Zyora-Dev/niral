import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowLeft, ArrowUp, Check, ChevronRight, Folder, FolderOpen, LoaderCircle, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

async function request(path, value) {
  const response = await fetch(path, value === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
  const data = await response.json();
  if (response.status === 401) location.assign("/login?next=%2Fprojects%2Fnew");
  if (!response.ok) throw new Error(data.error || "Request failed.");
  return data;
}

function NewProject({ home, serverLanguages = ["javascript"] }) {
  const [name, setName] = useState("");
  const [parent, setParent] = useState(home);
  const [language, setLanguage] = useState("javascript");
  const [serverLanguage, setServerLanguage] = useState("javascript");
  const [directory, setDirectory] = useState(null);
  const [browsing, setBrowsing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function browse(path) {
    setBrowsing(true);
    setError("");
    try { setDirectory(await request(`/api/directories?path=${encodeURIComponent(path)}`)); }
    catch (failure) { setError(failure.message); }
    finally { setBrowsing(false); }
  }

  async function submit(event) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await request("/api/projects/create", { name, parent, language, serverLanguage });
      location.assign("/dashboard");
    } catch (failure) { setError(failure.message); setPending(false); }
  }

  return (
    <form onSubmit={submit} className="max-w-xl" aria-label="Create project">
      <fieldset disabled={pending} className="m-0 min-w-0 space-y-5 border-0 p-0">
        <div className="space-y-2">
          <Label htmlFor="new-project-name" className="text-xs font-medium">Project name</Label>
          <Input id="new-project-name" name="name" value={name} onChange={event => setName(event.target.value)} placeholder="my-project" autoComplete="off" maxLength={64} pattern="[a-zA-Z0-9][a-zA-Z0-9_\-]*" required className="bg-background text-sm" />
        </div>
        <div className="space-y-2">
          <Label htmlFor="new-project-parent" className="text-xs font-medium">Location</Label>
          <div className="flex gap-2">
            <Input id="new-project-parent" name="parent" value={parent} onChange={event => setParent(event.target.value)} spellCheck={false} required className="min-w-0 bg-background text-sm" />
            <Button type="button" variant="outline" size="icon" title="Browse folders" aria-label="Browse folders" aria-expanded={!!directory} aria-controls="new-project-directories" disabled={browsing} onClick={() => browse(parent || home)} className="min-h-0 border-input">
              {browsing ? <LoaderCircle className="animate-spin" /> : <FolderOpen />}
            </Button>
          </div>
          {directory && (
            <div id="new-project-directories" className="overflow-hidden rounded-md border border-border bg-background" aria-label="Directory browser" aria-busy={browsing}>
              <div className="flex items-center gap-2 border-b border-border px-2 py-1.5">
                <Button type="button" variant="ghost" size="icon-sm" title="Parent directory" aria-label="Parent directory" disabled={browsing || directory.path === directory.parent} onClick={() => browse(directory.parent)} className="min-h-0 border-transparent bg-transparent"><ArrowUp /></Button>
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={directory.path}>{directory.path}</span>
                <Button type="button" variant="ghost" size="icon-sm" title="Close folder browser" aria-label="Close folder browser" onClick={() => setDirectory(null)} className="min-h-0 border-transparent bg-transparent"><X /></Button>
              </div>
              <div className="max-h-48 overflow-y-auto p-1">
                {directory.directories.map(entry => (
                  <Button key={entry.path} type="button" variant="ghost" disabled={browsing} onClick={() => browse(entry.path)} className="h-8 min-h-0 w-full justify-start border-transparent bg-transparent px-2 text-xs font-normal">
                    <Folder className="text-muted-foreground" /><span className="min-w-0 flex-1 truncate text-left">{entry.name}</span><ChevronRight />
                  </Button>
                ))}
                {!directory.directories.length && <p className="m-0 px-3 py-4 text-xs text-muted-foreground">No subdirectories</p>}
              </div>
              <div className="flex justify-end border-t border-border p-2">
                <Button type="button" variant="outline" size="sm" disabled={browsing} onClick={() => { setParent(directory.path); setDirectory(null); }} className="min-h-0 border-input text-xs"><Check />Select folder</Button>
              </div>
            </div>
          )}
        </div>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="new-project-language" className="text-xs font-medium">Component language</Label>
            <NativeSelect id="new-project-language" name="language" value={language} onChange={event => setLanguage(event.target.value)} disabled={pending} className="min-h-0 bg-background font-normal">
              <NativeSelectOption value="javascript">JavaScript</NativeSelectOption>
              <NativeSelectOption value="typescript">TypeScript</NativeSelectOption>
              <NativeSelectOption value="niralscript">NiralScript</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="space-y-2">
            <Label htmlFor="new-project-server-language" className="text-xs font-medium">Server language</Label>
            <NativeSelect id="new-project-server-language" name="serverLanguage" value={serverLanguage} onChange={event => setServerLanguage(event.target.value)} disabled={pending} className="min-h-0 bg-background font-normal">
              {serverLanguages.map(value => <NativeSelectOption key={value} value={value}>{({ javascript: "JavaScript", python: "Python", ruby: "Ruby", go: "Go" })[value]}</NativeSelectOption>)}
            </NativeSelect>
          </div>
        </div>
        {error && <p id="new-project-error" role="alert" className="m-0 text-sm text-destructive">{error}</p>}
        <div className="flex items-center justify-between gap-3 border-t border-border pt-5">
          <Button type="button" variant="ghost" onClick={() => location.assign("/dashboard")} className="min-h-0 border-transparent bg-transparent px-0 text-xs text-muted-foreground"><ArrowLeft />Cancel</Button>
          <Button type="submit" className="min-h-0 border-transparent text-xs hover:bg-[#ffd17a]">
            {pending ? <LoaderCircle className="animate-spin" /> : <Plus />}{pending ? "Creating..." : "Create project"}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

let root;
export function mountNewProject(element, props) {
  root ??= createRoot(element);
  root.render(<NewProject {...props} />);
}

export { mountProjectCards } from "./project-cards";
export { mountProjectDetails } from "./project-details";
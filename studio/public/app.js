const select = selector => document.querySelector(selector);
const icon = name => `<img src="/icons/${name}.svg" alt="">`;
const escape = value => String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
const ports = new Map();
const pending = new Set();
const protectedRoutes = ["/dashboard", "/settings", "/projects/new"];
const isProtectedRoute = path => protectedRoutes.includes(path) || /^\/projects\/[0-9a-f-]{36}(?:\/ide)?$/.test(path);
let drawProjectCards = () => {};
let drawProjectDetails = () => {};
let drawIDE = () => {};
let disposeIDE = () => {};
let ideActive = false;
let ideDirty = false;
const setIDEDirty = value => { ideDirty = value; };
let selectedProjectId;
let projects = [];
let state;
let events;
let directory;
let logProject;
let removeProject;
let deleteProject;
let signature = "";
let toastTimer;
let token = sessionStorage.getItem("setup");

function readSetupLink() {
  const incoming = new URLSearchParams(location.hash.slice(1)).get("setup");
  if (!incoming) return false;
  token = incoming;
  sessionStorage.setItem("setup", token);
  return true;
}

readSetupLink();
window.addEventListener("hashchange", () => {
  if (readSetupLink()) errorAt("#auth-error", null);
});

async function api(path, value) {
  const response = await fetch(path, value === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) await initialize();
    const error = new Error(data.error || "Request failed.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function errorAt(selector, error) {
  const element = select(selector);
  element.hidden = !error;
  element.textContent = error?.message || "";
}

function toast(message) {
  clearTimeout(toastTimer);
  select("#toast").textContent = message;
  select("#toast").hidden = false;
  toastTimer = setTimeout(() => { select("#toast").hidden = true; }, 6000);
}

async function initialize() {
  events?.close();
  state = await api("/api/status");
  select("#loading").hidden = true;
  select("#auth-view").hidden = !!state.user;
  select("#workspace").hidden = !state.user;
  if (!state.user) {
    disposeIDE();
    ideDirty = false;
    const authPath = state.needsSetup ? "/setup" : "/login";
    const destination = isProtectedRoute(location.pathname) ? location.pathname : new URLSearchParams(location.search).get("next");
    const next = isProtectedRoute(destination) ? `?next=${encodeURIComponent(destination)}` : "";
    history.replaceState(null, "", authPath + next + location.hash);
    document.title = `${state.needsSetup ? "Setup" : "Log in"} | Niral Studio`;
    document.querySelectorAll("dialog[open]").forEach(dialog => dialog.close());
    select("#auth-title").textContent = state.needsSetup ? "Create administrator" : "Welcome back";
    select("#auth-submit-label").textContent = state.needsSetup ? "Create administrator" : "Log in";
    select("#confirm-label").hidden = !state.needsSetup;
    const form = select("#auth-form");
    form.elements.confirmation.required = state.needsSetup;
    form.elements.password.minLength = state.needsSetup ? 12 : 1;
    form.elements.password.autocomplete = state.needsSetup ? "new-password" : "current-password";
    errorAt("#auth-error", state.needsSetup && !token ? new Error("Open the setup link printed by the Studio command.") : null);
    return;
  }
  token = null;
  sessionStorage.removeItem("setup");
  const destination = isProtectedRoute(location.pathname) ? location.pathname : new URLSearchParams(location.search).get("next");
  const route = isProtectedRoute(destination) ? destination : "/dashboard";
  history.replaceState(null, "", route);
  const settings = route === "/settings";
  const newProject = route === "/projects/new";
  ideActive = route.endsWith("/ide");
  selectedProjectId = !newProject && route.startsWith("/projects/") ? route.split("/")[2] : null;
  select("#dashboard-page").hidden = settings || newProject || !!selectedProjectId;
  select("#settings-page").hidden = !settings;
  select("#new-project-page").hidden = !newProject;
  select("#project-details-page").hidden = !selectedProjectId || ideActive;
  select("#ide-page").hidden = !ideActive;
  select("#workspace").classList.toggle("ide-mode", ideActive);
  document.title = `${selectedProjectId ? "Project details" : newProject ? "New project" : settings ? "Settings" : "Dashboard"} | Niral Studio`;
  document.querySelectorAll("[data-page]").forEach(link => {
    if (link.dataset.page === route) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  select("#username").textContent = state.user.username;
  select("#avatar").textContent = state.user.username.slice(0, 1).toUpperCase();
  select("#platform-label").textContent = { darwin: "macOS", linux: "Linux", win32: "Windows" }[state.platform] || state.platform;
  select("#studio-address").textContent = location.host;
  select("#settings-username").textContent = state.user.username;
  select("#settings-platform").textContent = select("#platform-label").textContent;
  select("#settings-home").textContent = state.home;
  select("#settings-address").textContent = location.origin;
  let compact = false;
  try { compact = localStorage.getItem("studio.compact") === "true"; } catch {}
  select("#compact-projects").checked = compact;
  select("#workspace").classList.toggle("compact", compact);
  if (newProject) await loadProjectForm(state.home, state.serverLanguages);
  if (ideActive) ({ mountIDE: drawIDE, disposeIDE } = await import("/ide.js"));
  else if (selectedProjectId) await loadProjectDetails();
  else if (!settings && !newProject) await loadProjectCards();
  projects = await api("/api/projects");
  renderProjects(true);
  events = new EventSource("/api/events");
  events.onmessage = event => {
    projects = JSON.parse(event.data);
    renderProjects();
    select("#connection-label").textContent = "Connected locally";
    errorAt("#connection-error", null);
  };
  events.onerror = () => {
    select("#connection-label").textContent = "Reconnecting";
    errorAt("#connection-error", new Error("Connection interrupted. Reconnecting to Studio..."));
    fetch("/api/status").then(response => response.json()).then(status => { if (!status.user) initialize().catch(() => {}); }).catch(() => {});
  };
}

async function loadProjectCards() {
  ({ mountProjectCards: drawProjectCards } = await import("/new-project.js"));
}

async function loadProjectDetails() {
  ({ mountProjectDetails: drawProjectDetails } = await import("/new-project.js"));
}

function renderProjects(force = false) {
  if (selectedProjectId) {
    const project = projects.find(record => record.id === selectedProjectId);
    document.title = `${project?.name || "Project not found"} | ${ideActive ? "Niral IDE" : "Niral Studio"}`;
    if (ideActive) drawIDE(select("#ide-root"), { project, busy: pending.has(selectedProjectId), request: api, onAction: projectAction, onDirtyChange: setIDEDirty });
    else drawProjectDetails(select("#project-details-root"), {
      project,
      busy: pending.has(selectedProjectId),
      port: ports.get(selectedProjectId) ?? (project?.requestedPort || ""),
      onPortChange: value => { ports.set(selectedProjectId, value); renderProjects(true); },
      onAutoStartChange: enabled => projectAction(selectedProjectId, "auto-start", { enabled }),
      onError: toast,
    });
  }
  const query = select("#search").value.toLowerCase();
  const current = JSON.stringify([query, projects.map(({ logs, ...project }) => project), [...pending]]);
  select("#project-count").textContent = projects.length;
  select("#total-label").textContent = `${projects.length} project${projects.length === 1 ? "" : "s"}`;
  select("#running-count").textContent = `${projects.filter(project => project.status === "running").length} running`;
  select("#empty-state").hidden = projects.length > 0;
  const visible = projects.filter(project => `${project.name} ${project.path}`.toLowerCase().includes(query));
  select("#no-results").hidden = !projects.length || !!visible.length;
  if (force || current !== signature) {
    signature = current;
    drawProjectCards(select("#project-grid"), {
      projects: visible,
      ports: new Map(ports),
      pending: new Set(pending),
      onPortChange: (id, value) => { ports.set(id, value); renderProjects(true); },
      onAutoStartChange: (id, enabled) => projectAction(id, "auto-start", { enabled }),
    });
  }
  if (logProject) {
    const project = projects.find(project => project.id === logProject);
    const output = select("#logs-output");
    const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
    const text = (project?.logs || "No process output yet.").replace(/\x1b\[[0-9;]*m/g, "");
    if (output.textContent !== text) { output.textContent = text; if (atBottom) output.scrollTop = output.scrollHeight; }
  }
}

select("#auth-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('[type="submit"]');
  button.disabled = true;
  errorAt("#auth-error", null);
  try {
    readSetupLink();
    if (state.needsSetup && form.elements.password.value !== form.elements.confirmation.value) throw new Error("Passwords do not match.");
    await api(state.needsSetup ? "/api/setup" : "/api/login", { username: form.elements.username.value, password: form.elements.password.value, token });
    form.reset();
    await initialize();
  } catch (error) { errorAt("#auth-error", error); }
  finally { button.disabled = false; }
});

select("#toggle-password").addEventListener("click", event => {
  const input = select('#auth-form [name="password"]');
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  event.currentTarget.innerHTML = icon(show ? "eye-off" : "eye");
  event.currentTarget.title = event.currentTarget.ariaLabel = show ? "Hide password" : "Show password";
});
select("#logout").addEventListener("click", async () => { if (ideDirty && !confirm("Discard unsaved changes and log out?")) return; try { await api("/api/logout", {}); await initialize(); } catch (error) { toast(error.message); } });
select("#compact-projects").addEventListener("change", event => {
  const compact = event.currentTarget.checked;
  select("#workspace").classList.toggle("compact", compact);
  try { localStorage.setItem("studio.compact", String(compact)); }
  catch { toast("This browser could not save the appearance preference."); }
});
select("#search").addEventListener("input", () => renderProjects());
document.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", () => select(`#${button.dataset.close}`).close()));

async function loadProjectForm(home, serverLanguages) {
  const { mountNewProject } = await import("/new-project.js");
  mountNewProject(select("#new-project-root"), { home, serverLanguages });
}

function projectDialog() {
  const form = select("#project-form");
  form.reset();
  form.elements.path.value = state.home;
  errorAt("#project-error", null);
  select("#project-dialog").showModal();
  form.elements.path.focus();
}
select("#new-project").addEventListener("click", () => location.assign("/projects/new"));
select("#empty-create").addEventListener("click", () => location.assign("/projects/new"));
select("#open-project").addEventListener("click", projectDialog);

select("#project-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = select("#project-submit");
  const previous = button.textContent;
  button.disabled = true;
  button.textContent = "Opening...";
  errorAt("#project-error", null);
  try {
    await api("/api/projects/open", { path: form.elements.path.value });
    select("#project-dialog").close();
    projects = await api("/api/projects");
    renderProjects(true);
    toast("Project opened");
  } catch (error) { errorAt("#project-error", error); }
  finally { button.disabled = false; button.textContent = previous; }
});

async function browse(path) {
  errorAt("#directory-error", null);
  select("#select-directory").disabled = true;
  try {
    directory = await api(`/api/directories?path=${encodeURIComponent(path)}`);
    select("#directory-path").value = directory.path;
    select("#directory-up").disabled = directory.path === directory.parent;
    select("#directory-list").innerHTML = directory.directories.map(entry => `<button data-path="${escape(entry.path)}">${icon("folder")}<span>${escape(entry.name)}</span>${icon("chevron-right")}</button>`).join("") || "<p>No subdirectories</p>";
    select("#select-directory").disabled = false;
  } catch (error) { errorAt("#directory-error", error); }
}
select("#browse-project").addEventListener("click", () => { select("#directory-dialog").showModal(); browse(select("#project-form").elements.path.value || state.home); });
select("#directory-form").addEventListener("submit", event => { event.preventDefault(); browse(select("#directory-path").value); });
select("#directory-up").addEventListener("click", () => { if (directory) browse(directory.parent); });
select("#directory-list").addEventListener("click", event => { const button = event.target.closest("[data-path]"); if (button) browse(button.dataset.path); });
select("#select-directory").addEventListener("click", () => { select("#project-form").elements.path.value = directory.path; select("#directory-dialog").close(); });
select("#project-grid").addEventListener("input", event => { if (event.target.dataset.port) ports.set(event.target.dataset.port, event.target.value); });

async function projectAction(id, action, input) {
  if (pending.has(id)) return;
  const port = ports.get(id);
  if (["start", "restart"].includes(action) && port !== undefined && port !== "" && (!Number.isInteger(Number(port)) || Number(port) < 1024 || Number(port) > 65535)) { toast("Choose a port from 1024 to 65535, or leave it empty for Automatic."); return; }
  pending.add(id);
  renderProjects(true);
  try {
    await api(`/api/projects/${id}/${action}`, input ?? (port === undefined ? {} : { port: port === "" ? 0 : Number(port) }));
    if (["start", "restart"].includes(action)) ports.delete(id);
    projects = await api("/api/projects");
    if (["vscode", "terminal"].includes(action)) toast(action === "vscode" ? "VS Code launch requested" : "Terminal launch requested");
  } catch (error) { toast(error.message); }
  finally { pending.delete(id); renderProjects(true); }
}
function handleProjectClick(event) {
  const button = event.target.closest("[data-action]");
  if (!button || button.disabled) return;
  const { id, action } = button.dataset;
  const project = projects.find(project => project.id === id);
  if (!project || pending.has(id)) return;
  if (action === "logs") {
    logProject = id;
    select("#logs-title").textContent = project.name;
    select("#logs-dialog").showModal();
    renderProjects();
    select("#logs-output").scrollTop = select("#logs-output").scrollHeight;
  } else if (action === "remove") {
    removeProject = id;
    select("#remove-name").textContent = project.name;
    select("#remove-dialog").showModal();
  } else if (action === "delete") {
    deleteProject = { id, name: project.name, path: project.path };
    select("#delete-form").reset();
    select("#delete-name").textContent = project.name;
    select("#delete-path").textContent = project.path;
    select("#confirm-delete").disabled = true;
    errorAt("#delete-error", null);
    select("#delete-dialog").showModal();
    select("#delete-confirmation").focus();
  } else projectAction(id, action);
}
select("#project-grid").addEventListener("click", handleProjectClick);
select("#project-details-root").addEventListener("click", handleProjectClick);
select("#confirm-remove").addEventListener("click", async () => { select("#remove-dialog").close(); await projectAction(removeProject, "remove"); });
select("#delete-confirmation").addEventListener("input", event => {
  select("#confirm-delete").disabled = !deleteProject || pending.has(deleteProject.id) || event.currentTarget.value !== deleteProject.name;
});
select("#delete-form").addEventListener("submit", async event => {
  event.preventDefault();
  const project = deleteProject;
  const confirmation = select("#delete-confirmation").value;
  if (!project || pending.has(project.id) || confirmation !== project.name) return;
  const form = event.currentTarget;
  const button = select("#confirm-delete");
  pending.add(project.id);
  form.querySelectorAll("button, input").forEach(control => { control.disabled = true; });
  button.textContent = "Deleting...";
  select("#delete-dialog").setAttribute("aria-busy", "true");
  errorAt("#delete-error", null);
  renderProjects(true);
  try {
    await api(`/api/projects/${project.id}/delete`, { confirmation, path: project.path });
    projects = projects.filter(record => record.id !== project.id);
    ports.delete(project.id);
    select("#delete-dialog").close();
    toast("Project deleted from disk");
  } catch (error) { errorAt("#delete-error", error); }
  finally {
    pending.delete(project.id);
    form.querySelectorAll("button, input").forEach(control => { control.disabled = false; });
    button.textContent = "Delete permanently";
    button.disabled = !deleteProject || select("#delete-confirmation").value !== deleteProject.name;
    select("#delete-dialog").removeAttribute("aria-busy");
    renderProjects(true);
  }
});
select("#delete-dialog").addEventListener("cancel", event => {
  if (deleteProject && pending.has(deleteProject.id)) event.preventDefault();
});
select("#delete-dialog").addEventListener("close", () => {
  deleteProject = null;
  select("#delete-form").reset();
  select("#confirm-delete").disabled = true;
});
select("#logs-dialog").addEventListener("close", () => { logProject = null; });
initialize().catch(error => { select("#loading").textContent = `Cannot connect to Studio: ${error.message}`; });
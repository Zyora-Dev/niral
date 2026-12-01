import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, existsSync, realpathSync, readFileSync, writeFileSync, symlinkSync, linkSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createProjects, browseDirectories, serverLanguages } from "../projects.js";
import { launchSpec } from "../platform.js";
import { frameworkRoot } from "../framework.js";

const { serverInfo } = await import(pathToFileURL(join(frameworkRoot, "src/server/polyglot.js")));

test("IDE files stay inside the project and reject stale saves and non-text files", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-files-")));
  mkdirSync(join(root, "state"));
  const projects = createProjects(join(root, "state"));
  try {
    mkdirSync(join(root, "app", "routes"), { recursive: true });
    const project = projects.open(join(root, "app"));
    const files = projects.files;
    files.create(project.id, { path: "routes/index.niral", kind: "file" });
    const initial = files.read(project.id, "routes/index.niral");
    const saved = files.save(project.id, { ...initial, content: "<h1>Hello</h1>" });
    assert.equal(readFileSync(join(project.path, initial.path), "utf8"), saved.content);
    assert.throws(() => files.save(project.id, { ...initial, content: "stale" }), /changed on disk/);
    writeFileSync(join(project.path, initial.path), "external change");
    assert.throws(() => files.save(project.id, { ...saved, content: "overwrite" }), /changed on disk/);
    files.create(project.id, { path: "components", kind: "directory" });
    assert.deepEqual(files.index(project.id), { paths: ["routes/index.niral"], truncated: false });
    assert.equal(files.list(project.id).entries[0].kind, "directory");
    assert.throws(() => files.create(project.id, { path: initial.path, kind: "file" }), /EEXIST/);
    for (const path of ["../outside", "/etc/passwd", "routes/../../outside", "routes\\outside", ".git/config", "node_modules/code", "routes/../index", "routes/name.", "routes/test:stream"]) {
      assert.throws(() => files.read(project.id, path));
      assert.throws(() => files.create(project.id, { path, kind: "file" }));
    }
    writeFileSync(join(root, "outside"), "private");
    symlinkSync(join(root, "outside"), join(project.path, "linked"));
    assert.throws(() => files.read(project.id, "linked"), /Symbolic/);
    linkSync(join(root, "outside"), join(project.path, "hardlink"));
    assert.throws(() => files.read(project.id, "hardlink"), /Hard-linked/);
    writeFileSync(join(project.path, "binary"), Buffer.from([0, 255]));
    assert.throws(() => files.read(project.id, "binary"), /UTF-8/);
    writeFileSync(join(project.path, "large"), Buffer.alloc(1024 * 1024 + 1));
    assert.throws(() => files.read(project.id, "large"), /1 MiB/);
    mkdirSync(join(project.path, "node_modules"));
    writeFileSync(join(project.path, "node_modules", "excluded.js"), "private");
    const indexed = files.index(project.id);
    assert.ok(!indexed.paths.includes("linked"));
    assert.ok(!indexed.paths.includes("node_modules/excluded.js"));
    assert.throws(() => files.index("missing"), /Project not found/);
    assert.equal(readFileSync(join(root, "outside"), "utf8"), "private");
    assert.throws(() => files.read("missing", initial.path), /Project not found/);
  } finally { await projects.close(); rmSync(root, { recursive: true, force: true }); }
});

test("workspace search is literal, bounded and scoped, and disk checks retain revisions", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-search-")));
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "app/routes"), { recursive: true });
  const projects = createProjects(join(root, "state"));
  try {
    const project = projects.open(join(root, "app"));
    const files = projects.files;
    const path = "routes/example.nrs";
    writeFileSync(join(project.path, path), "\uFEFFCount count counter\r\nvalue.* Count");
    const original = files.read(project.id, path);
    assert.equal(files.search(project.id, { query: "count" }).count, 4);
    const words = files.search(project.id, { query: "count", wholeWord: true, matchCase: true });
    assert.equal(words.count, 1);
    assert.equal(words.results[0].matches[0].column, 7);
    assert.equal(files.search(project.id, { query: ".*" }).count, 1);
    assert.equal(files.search(project.id, { query: "Count", pathFilter: "missing" }).count, 0);
    assert.throws(() => files.search(project.id, { query: "" }));
    assert.throws(() => files.search(project.id, { query: "first\nsecond" }));
    mkdirSync(join(project.path, "node_modules"));
    writeFileSync(join(project.path, "node_modules/secret"), "private");
    writeFileSync(join(root, "outside"), "private");
    symlinkSync(join(root, "outside"), join(project.path, "linked"));
    linkSync(join(root, "outside"), join(project.path, "hardlink"));
    writeFileSync(join(project.path, "binary"), Buffer.from([0, 255]));
    assert.equal(files.search(project.id, { query: "private" }).count, 0);
    assert.equal(files.changes(project.id, { files: [original] }).files[0].state, "unchanged");
    writeFileSync(join(project.path, path), "external");
    const changed = files.changes(project.id, { files: [original] }).files[0];
    assert.equal(changed.state, "changed");
    assert.equal(changed.content, "external");
    assert.notEqual(changed.revision, original.revision);
    rmSync(join(project.path, path));
    assert.equal(files.changes(project.id, { files: [original] }).files[0].state, "unavailable");
    assert.equal(files.changes(project.id, { files: [{ path: "../outside", revision: "" }] }).files[0].state, "unavailable");
    assert.throws(() => files.changes(project.id, { files: Array(17).fill(original) }));
    writeFileSync(join(project.path, "many.txt"), "match\n".repeat(600));
    const limited = files.search(project.id, { query: "match" });
    assert.equal(limited.count, 500);
    assert.equal(limited.truncated, true);
  } finally { await projects.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Explorer mutations reject stale trees, collisions, links and protected paths", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-explorer-")));
  mkdirSync(join(root, "state"));
  const projects = createProjects(join(root, "state"));
  try {
    mkdirSync(join(root, "app/routes"), { recursive: true });
    const project = projects.open(join(root, "app"));
    const files = projects.files;
    files.create(project.id, { path: "routes/nested", kind: "directory" });
    files.create(project.id, { path: "routes/nested/first.nrs", kind: "file" });
    const selection = files.inspect(project.id, "routes/nested");
    writeFileSync(join(project.path, "routes/nested/first.nrs"), "state value = 1;");
    assert.throws(() => files.move(project.id, { ...selection, destination: "renamed" }), /changed on disk/);
    const fresh = files.inspect(project.id, selection.path);
    assert.throws(() => files.move(project.id, { ...fresh, destination: "routes" }), /already exists/);
    assert.throws(() => files.move(project.id, { ...fresh, destination: "routes/nested/child" }), /outside/);
    files.move(project.id, { ...fresh, destination: "renamed" });
    assert.equal(readFileSync(join(project.path, "renamed/first.nrs"), "utf8"), "state value = 1;");
    const deletion = files.inspect(project.id, "renamed");
    assert.throws(() => files.remove(project.id, { ...deletion, confirmation: "wrong" }), /exact path/);
    writeFileSync(join(project.path, "renamed/new.bin"), Buffer.from([0, 255]));
    assert.throws(() => files.remove(project.id, { ...deletion, confirmation: "renamed" }), /changed on disk/);
    for (const path of ["", "../app", ".git", "routes/../renamed"]) assert.throws(() => files.inspect(project.id, path));
    symlinkSync(root, join(project.path, "renamed/link"));
    assert.throws(() => files.inspect(project.id, "renamed"), /Symbolic/);
    rmSync(join(project.path, "renamed/link"));
    linkSync(join(project.path, "renamed/first.nrs"), join(project.path, "hardlink"));
    assert.throws(() => files.inspect(project.id, "renamed"), /without links/);
    rmSync(join(project.path, "hardlink"));
    files.remove(project.id, { ...files.inspect(project.id, "renamed"), confirmation: "renamed" });
    assert.equal(existsSync(join(project.path, "renamed")), false);
    assert.ok(existsSync(join(project.path, "routes")));
    mkdirSync(join(project.path, "parent/nested/routes"), { recursive: true });
    const nested = projects.open(join(project.path, "parent/nested"));
    assert.throws(() => files.inspect(project.id, "parent"), /registered project/);
    assert.throws(() => files.inspect(project.id, "parent/nested"), /registered project/);
    await projects.remove(nested.id);
    assert.equal(files.inspect(project.id, "parent").kind, "directory");
  } finally { await projects.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project create/open, real dev server, port conflict, stop and persistence", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-project-")));
  const data = join(root, "state");
  mkdirSync(data);
  let projects = createProjects(data);
  try {
    assert.equal(browseDirectories(root).path, root);
    await assert.rejects(projects.create({ parent: root, name: "../escape" }));
    const project = await projects.create({ parent: root, name: "sample", language: "niralscript" });
    assert.equal(projects.open(project.path).id, project.id);
    await assert.rejects(projects.create({ parent: root, name: "sample" }), /not empty/);
    const running = await projects.start(project.id, 0);
    assert.equal(running.status, "running");
    assert.equal(running.requestedPort, running.port);
    const response = await fetch(`http://127.0.0.1:${running.port}`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /It works\./);
    await assert.rejects(projects.start(project.id), /already running/);
    await projects.stop(project.id);
    assert.equal(projects.get(project.id).status, "stopped");
    const restarted = await projects.start(project.id, 0);
    assert.equal(restarted.port, running.port);
    assert.equal(restarted.requestedPort, running.port);
    await projects.close();
    const saved = JSON.parse(readFileSync(join(data, "projects.json"), "utf8"));
    assert.equal(saved[0].requestedPort, running.port);
    saved[0].requestedPort = 0;
    writeFileSync(join(data, "projects.json"), JSON.stringify(saved));
    projects = createProjects(data);
    assert.equal(projects.get(project.id).lastPort, running.port);
    assert.equal(projects.get(project.id).requestedPort, running.port);
    const remembered = createServer();
    await new Promise(resolve => remembered.listen(running.port, "127.0.0.1", resolve));
    try { await assert.rejects(projects.start(project.id), /occupied/); }
    finally { await new Promise(resolve => remembered.close(resolve)); }
    assert.equal(projects.get(project.id).lastPort, running.port);
    assert.equal((await projects.start(project.id)).port, running.port);
    await projects.stop(project.id);
    const occupied = createServer();
    await new Promise(resolve => occupied.listen(0, "127.0.0.1", resolve));
    const fixedPort = occupied.address().port;
    try { await assert.rejects(projects.start(project.id, fixedPort), /occupied/); }
    finally { await new Promise(resolve => occupied.close(resolve)); }
    assert.equal((await projects.start(project.id)).port, fixedPort);
    await projects.close();
    projects = createProjects(data);
    assert.equal((await projects.start(project.id)).port, fixedPort);
    await projects.stop(project.id);
    const reopened = createProjects(data);
    assert.equal(reopened.get(project.id).path, project.path);
    assert.equal(reopened.get(project.id).status, "stopped");
    await projects.remove(project.id);
    assert.ok(existsSync(project.path));
    assert.equal(projects.list().length, 0);
  } finally { await projects.close(); rmSync(root, { recursive: true, force: true }); }
});

test("projects resume on their fixed ports while respecting Stop, opt-out and startup errors", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-resume-")));
  const data = join(root, "state");
  mkdirSync(data);
  let projects = createProjects(data);
  const occupied = createServer();
  try {
    const project = await projects.create({ parent: root, name: "resume" });
    assert.equal(project.autoStart, true);
    await projects.resume();
    assert.equal(projects.get(project.id).status, "stopped");
    assert.throws(() => projects.setAutoStart(project.id, "false"), /true or false/);
    const running = await projects.start(project.id);
    await projects.close();
    projects = createProjects(data);
    await projects.resume();
    assert.equal(projects.get(project.id).status, "running");
    assert.equal(projects.get(project.id).port, running.port);
    await projects.resume();
    assert.equal(projects.get(project.id).port, running.port);
    await projects.stop(project.id);
    await projects.close();
    projects = createProjects(data);
    await projects.resume();
    assert.equal(projects.get(project.id).status, "stopped");
    await projects.start(project.id);
    projects.setAutoStart(project.id, false);
    await projects.close();
    projects = createProjects(data);
    assert.equal(projects.get(project.id).autoStart, false);
    await projects.resume();
    assert.equal(projects.get(project.id).status, "stopped");
    projects.setAutoStart(project.id, true);
    await new Promise(resolve => occupied.listen(running.port, "127.0.0.1", resolve));
    await projects.resume();
    assert.equal(projects.get(project.id).status, "error");
    assert.equal(projects.get(project.id).requestedPort, running.port);
    assert.match(projects.get(project.id).logs, /occupied/);
    await new Promise(resolve => occupied.close(resolve));
    await projects.close();
    projects = createProjects(data);
    await projects.resume();
    assert.equal(projects.get(project.id).port, running.port);
    const healthy = await projects.create({ parent: root, name: "healthy" });
    const healthyRunning = await projects.start(healthy.id);
    await projects.close();
    renameSync(project.path, join(root, "moved"));
    projects = createProjects(data);
    await projects.resume();
    assert.equal(projects.get(project.id).status, "error");
    assert.match(projects.get(project.id).logs, /ENOENT/);
    assert.equal(projects.get(healthy.id).status, "running");
    assert.equal(projects.get(healthy.id).port, healthyRunning.port);
  } finally {
    if (occupied.listening) await new Promise(resolve => occupied.close(resolve));
    await projects.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("disk deletion requires exact confirmation, stops the project and preserves linked files", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-delete-")));
  const data = join(root, "state");
  mkdirSync(data);
  const projects = createProjects(data);
  try {
    const project = await projects.create({ parent: root, name: "delete-me" });
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(project.path, "linked"), process.platform === "win32" ? "junction" : "dir");
    for (const confirmation of [undefined, null, "", "DELETE", "delete-me "]) {
      await assert.rejects(projects.deleteFromDisk(project.id, confirmation, project.path), /exact project name/);
      assert.ok(existsSync(project.path));
    }
    await assert.rejects(projects.deleteFromDisk(project.id, project.name, outside), /current path/);
    const running = await projects.start(project.id);
    const deletion = projects.deleteFromDisk(project.id, project.name, project.path);
    await assert.rejects(projects.start(project.id), /deletion is in progress/);
    await assert.rejects(projects.remove(project.id), /deletion is in progress/);
    await assert.rejects(projects.deleteFromDisk(project.id, project.name, project.path), /deletion is in progress/);
    assert.throws(() => projects.open(project.path), /deletion is in progress/);
    await assert.rejects(projects.create({ parent: project.path, name: "new-child" }), /deletion is in progress/);
    await deletion;
    assert.equal(existsSync(project.path), false);
    assert.ok(existsSync(outside));
    assert.equal(projects.list().length, 0);
    assert.equal(createProjects(data).list().length, 0);
    await assert.rejects(fetch(`http://127.0.0.1:${running.port}`, { signal: AbortSignal.timeout(2000) }));
  } finally { await projects.close(); rmSync(root, { recursive: true, force: true }); }
});

test("disk deletion rejects protected folders, nested projects and changed paths", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-delete-guards-")));
  const data = join(root, "state");
  mkdirSync(data);
  mkdirSync(join(root, "routes"));
  const projects = createProjects(data);
  try {
    const protectedProject = projects.open(root);
    await assert.rejects(projects.deleteFromDisk(protectedProject.id, protectedProject.name, root), /protected/);
    const parent = await projects.create({ parent: root, name: "parent" });
    const child = await projects.create({ parent: parent.path, name: "child" });
    await assert.rejects(projects.deleteFromDisk(parent.id, parent.name, parent.path), /another project/);
    assert.ok(existsSync(child.path));
    assert.equal(projects.get(parent.id).path, parent.path);
    const moved = join(root, "moved");
    renameSync(child.path, moved);
    symlinkSync(moved, child.path, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(projects.deleteFromDisk(child.id, child.name, child.path), /path has changed/);
    assert.ok(existsSync(join(moved, "routes/index.niral")));
    assert.equal(projects.get(child.id).path, child.path);
    rmSync(child.path);
    await assert.rejects(projects.deleteFromDisk(child.id, child.name, child.path), /ENOENT/);
    assert.equal(projects.get(child.id).path, child.path);
  } finally { await projects.close(); rmSync(root, { recursive: true, force: true }); }
});

test("disk deletion rechecks folder identity after stopping", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-delete-race-")));
  const data = join(root, "state");
  mkdirSync(data);
  const projects = createProjects(data);
  try {
    const project = await projects.create({ parent: root, name: "original" });
    await projects.start(project.id);
    const deletion = projects.deleteFromDisk(project.id, project.name, project.path);
    const moved = join(root, "moved");
    renameSync(project.path, moved);
    mkdirSync(join(project.path, "routes"), { recursive: true });
    await assert.rejects(deletion, /folder changed/);
    assert.ok(existsSync(join(moved, "routes/index.niral")));
    assert.ok(existsSync(join(project.path, "routes")));
    assert.equal(projects.get(project.id).status, "stopped");
  } finally { await projects.close(); rmSync(root, { recursive: true, force: true }); }
});

test("server language selection is independent, validated and persisted", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-languages-")));
  const data = join(root, "state");
  mkdirSync(data);
  const projects = createProjects(data);
  try {
    for (const serverLanguage of ["rust", "typescript", "niralscript", null, "__proto__"]) {
      await assert.rejects(projects.create({ parent: root, name: "invalid", serverLanguage }), /Unsupported server language/);
      assert.equal(existsSync(join(root, "invalid")), false);
    }
    const legacy = await projects.create({ parent: root, name: "default" });
    const defaultSource = readFileSync(join(legacy.path, "routes/index.niral"), "utf8");
    const presentation = source => source.slice(source.indexOf("<head>"));
    for (const language of ["javascript", "niralscript"]) {
      for (const serverLanguage of serverLanguages) {
        const project = await projects.create({ parent: root, name: `${language}-${serverLanguage}`, language, serverLanguage });
        const source = readFileSync(join(project.path, "routes/index.niral"), "utf8");
        assert.equal(presentation(source), presentation(defaultSource));
        assert.ok(source.includes(serverLanguage === "javascript" ? "<server>" : `<server lang="${serverLanguage}">`));
        assert.ok(source.includes(language === "niralscript" ? '<script lang="niralscript">' : "<script>"));
        const info = serverInfo(join(project.path, "routes/index.niral"));
        assert.equal(info.lang, serverLanguage === "javascript" ? "js" : serverLanguage);
        assert.ok(info.exports.includes("load"));
        assert.ok(info.exports.includes("hello"));
        assert.equal(createProjects(data).get(project.id).serverLanguage, serverLanguage);
        assert.equal(projects.open(project.path).serverLanguage, serverLanguage);
      }
    }
    assert.equal(legacy.serverLanguage, "javascript");
    assert.match(readFileSync(join(legacy.path, "routes/index.niral"), "utf8"), /export async function hello/);
  } finally { await projects.close(); rmSync(root, { recursive: true, force: true }); }
});

for (const [serverLanguage, command, args] of [["python", "python3", ["--version"]], ["ruby", "ruby", ["--version"]], ["go", "go", ["version"]]]) {
  test(`${serverLanguage} starter serves a real request`, async context => {
    if (spawnSync(command, args, { stdio: "ignore" }).status !== 0) return context.skip(`${command} is not installed`);
    const root = realpathSync(mkdtempSync(join(tmpdir(), `studio-${serverLanguage}-`)));
    const data = join(root, "state");
    mkdirSync(data);
    const projects = createProjects(data);
    try {
      const project = await projects.create({ parent: root, name: "runtime-check", language: "niralscript", serverLanguage });
      const running = await projects.start(project.id);
      const response = await fetch(`http://127.0.0.1:${running.port}`, { signal: AbortSignal.timeout(30000) });
      const html = await response.text();
      assert.equal(response.status, 200, html);
      assert.match(html, /It works\./);
      assert.match(html, /Make it count\./);
      assert.match(html, /Say hello\./);
      assert.match(html, /read the code in routes\/index\.niral/);
    } finally { await projects.close(); rmSync(root, { recursive: true, force: true }); }
  });
}

test("OS launch plans preserve paths as data, not shell commands", () => {
  const path = "/tmp/a folder ' ; $(echo test)";
  assert.deepEqual(launchSpec("vscode", path, "darwin").args, ["-a", "Visual Studio Code", path]);
  assert.deepEqual(launchSpec("vscode", path, "linux").args, [path]);
  const windows = launchSpec("terminal", path, "win32", {});
  assert.equal(windows.env.NIRAL_STUDIO_TARGET, path);
  assert.equal(windows.args.join(" ").includes(path), false);
  assert.equal(launchSpec("terminal", path, "linux", { SHELL: "/bin/zsh" }).cwd, path);
});
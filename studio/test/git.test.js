import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, rmSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createProjectGit } from "../git.js";
import { startStudio } from "../server.js";

function initialize(root) {
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "Studio Test"],
    ["config", "user.email", "studio@example.invalid"],
    ["config", "commit.gpgSign", "false"],
    ["config", "core.autocrlf", "false"],
    ["config", "core.hooksPath", join(root, ".git", "disabled-test-hooks")],
  ]) execFileSync("git", ["-C", root, ...args]);
}

test("Git stages literal paths, compares both versions, commits, guards discard and switches clean branches", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-git-")));
  const run = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const source = createProjectGit(id => ({ path: id === "nested" ? join(root, "nested") : root }));
  const action = async (name, input = {}) => source.action("project", name, { revision: (await source.status("project")).revision, ...input });
  try {
    assert.equal((await source.status("project")).available, false);
    writeFileSync(join(root, "existing.txt"), "Keep this file\n");
    await assert.rejects(action("init"), /Confirm the project path/);
    const initialized = await action("init", { confirmation: root });
    assert.equal(initialized.available, true);
    assert.equal(initialized.branch, "main");
    assert.equal(readFileSync(join(root, "existing.txt"), "utf8"), "Keep this file\n");
    await assert.rejects(action("init", { confirmation: root }), /already has/);
    rmSync(join(root, "existing.txt"));
    initialize(root);
    const path = "[special] file.txt";
    writeFileSync(join(root, path), "first\n");
    assert.equal((await source.diff("project", path)).modified, "first\n");
    await action("stage", { path });
    assert.equal((await source.diff("project", path, true)).original, "");
    await action("unstage", { path });
    assert.equal(readFileSync(join(root, path), "utf8"), "first\n");
    await action("stage", { path });
    await action("commit", { message: "Initial" });
    run("branch", "other");
    writeFileSync(join(root, path), "second\n");
    assert.equal((await source.diff("project", path)).original, "first\n");
    await action("stage", { path });
    writeFileSync(join(root, path), "third\n");
    assert.equal((await source.diff("project", path)).original, "second\n");
    assert.equal((await source.diff("project", path, true)).modified, "second\n");
    await assert.rejects(action("discard", { path }), /Confirm/);
    const stale = await source.status("project");
    writeFileSync(join(root, path), "fourth\n");
    await assert.rejects(source.action("project", "discard", { path, confirmation: path, revision: stale.revision }), /Repository changed/);
    await action("discard", { path, confirmation: path });
    assert.equal(readFileSync(join(root, path), "utf8"), "second\n");
    await assert.rejects(action("switch", { branch: "other" }), /Commit or stash/);
    await action("commit", { message: "Update" });
    await action("switch", { branch: "other" });
    assert.equal((await source.status("project")).branch, "other");
    assert.equal(readFileSync(join(root, path), "utf8"), "first\n");
    mkdirSync(join(root, "nested"));
    await assert.rejects(source.status("nested"), /repository root/);
    await assert.rejects(source.action("nested", "init", { confirmation: join(root, "nested") }), /repository root/);
    await assert.rejects(source.diff("project", "../outside"), /unavailable/);
    writeFileSync(join(root, "untracked.txt"), "keep");
    await assert.rejects(action("discard", { path: "untracked.txt", confirmation: "untracked.txt" }), /Confirm/);
    assert.equal(readFileSync(join(root, "untracked.txt"), "utf8"), "keep");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Git setup, branch and remote controls safely clone, fetch, pull and push local repositories", async () => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "studio-git-network-")));
  const root = join(parent, "project");
  const remote = join(parent, "remote.git");
  mkdirSync(join(root, "routes"), { recursive: true });
  const run = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const source = createProjectGit(() => ({ path: root }));
  const action = async (name, input = {}) => source.action("project", name, { revision: (await source.status("project")).revision, ...input });
  try {
    initialize(root);
    writeFileSync(join(root, "routes/index.niral"), "<h1>First</h1>");
    await assert.rejects(action("branch", { branch: "topic" }), /first commit/);
    await action("stage", { path: "routes/index.niral" });
    await action("commit", { message: "Initial" });
    execFileSync("git", ["init", "--bare", "-b", "main", remote], { stdio: "pipe" });
    for (const url of ["ext::sh -c bad", "https://token@example.invalid/repo", "ssh://git:secret@example.invalid/repo", "-bad", "https://example.invalid/repo?token=secret"]) {
      await assert.rejects(action("remote", { remote: "origin", url }));
    }
    await assert.rejects(action("remote", { remote: "--bad", url: remote }), /remote name/);
    await action("remote", { remote: "origin", url: remote });
    assert.deepEqual((await source.status("project")).remotes, ["origin"]);
    await assert.rejects(action("push", { remote: "origin" }), /Confirm/);
    await action("push", { remote: "origin", confirmation: "origin/main" });
    assert.equal(run("rev-parse", "@{upstream}"), run("rev-parse", "HEAD"));
    const destination = join(parent, "cloned");
    await assert.rejects(source.clone({ url: remote, parent, name: "cloned" }), /Confirm/);
    assert.equal(await source.clone({ url: remote, parent, name: "cloned", confirmation: "cloned" }), destination);
    assert.equal(readFileSync(join(destination, "routes/index.niral"), "utf8"), "<h1>First</h1>");
    await assert.rejects(source.clone({ url: remote, parent, name: "cloned", confirmation: "cloned" }), /EEXIST/);
    initialize(destination);
    const other = createProjectGit(() => ({ path: destination }));
    const otherAction = async (name, input) => other.action("clone", name, { revision: (await other.status("clone")).revision, ...input });
    writeFileSync(join(destination, "routes/index.niral"), "<h1>Remote</h1>");
    await otherAction("stage", { path: "routes/index.niral" });
    await otherAction("commit", { message: "Remote update" });
    await otherAction("push", { remote: "origin", confirmation: "origin/main" });
    await action("fetch", { remote: "origin" });
    assert.equal(readFileSync(join(root, "routes/index.niral"), "utf8"), "<h1>First</h1>");
    writeFileSync(join(root, "untracked"), "keep");
    await assert.rejects(action("pull", { remote: "origin", confirmation: "origin/main" }), /Commit or stash/);
    await assert.rejects(action("branch", { branch: "topic" }), /Commit or stash/);
    rmSync(join(root, "untracked"));
    await action("pull", { remote: "origin", confirmation: "origin/main" });
    assert.equal(readFileSync(join(root, "routes/index.niral"), "utf8"), "<h1>Remote</h1>");
    await assert.rejects(action("branch", { branch: "--bad" }), /branch name/);
    assert.equal((await action("branch", { branch: "feature/test" })).branch, "feature/test");
    await action("switch", { branch: "main" });
    const stale = await source.status("project");
    run("remote", "set-url", "origin", destination);
    await assert.rejects(source.action("project", "push", { remote: "origin", confirmation: "origin/main", revision: stale.revision }), /Repository changed/);
    run("remote", "set-url", "origin", remote);
    writeFileSync(join(root, "local.txt"), "local");
    await action("stage", { path: "local.txt" });
    await action("commit", { message: "Local divergence" });
    writeFileSync(join(destination, "remote.txt"), "remote");
    await otherAction("stage", { path: "remote.txt" });
    await otherAction("commit", { message: "Remote divergence" });
    await otherAction("push", { remote: "origin", confirmation: "origin/main" });
    const before = run("rev-parse", "HEAD");
    await assert.rejects(action("push", { remote: "origin", confirmation: "origin/main" }), /never overwrites/);
    await assert.rejects(action("pull", { remote: "origin", confirmation: "origin/main" }), /fast-forward/);
    assert.equal(run("rev-parse", "HEAD"), before);
    assert.equal(readFileSync(join(root, "local.txt"), "utf8"), "local");
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test("Git HTTP endpoints require authentication, same origin and current repository state", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-git-http-")));
  const projectRoot = join(root, "project");
  mkdirSync(join(projectRoot, "routes"), { recursive: true });
  writeFileSync(join(projectRoot, "routes", "index.niral"), "<h1>Fixture</h1>");
  const studio = await startStudio({ dataDir: join(root, "state"), port: 0 });
  let cookie = "";
  const post = (path, value, origin = studio.origin) => fetch(studio.origin + path, { method: "POST", headers: { "content-type": "application/json", origin, cookie }, body: JSON.stringify(value) });
  try {
    const project = studio.projects.open(projectRoot);
    const endpoint = `/api/projects/${project.id}/git`;
    assert.equal((await fetch(studio.origin + endpoint)).status, 401);
    for (const action of ["init", "branch", "remote", "fetch", "pull", "push", "stage"]) assert.equal((await post(`${endpoint}/${action}`, {})).status, 401);
    assert.equal((await post("/api/projects/clone", {})).status, 401);
    const token = new URLSearchParams(new URL(studio.url).hash.slice(1)).get("setup");
    const setup = await post("/api/setup", { token, username: "admin", password: "git-test-password-long" });
    cookie = setup.headers.get("set-cookie").split(";")[0];
    for (const action of ["init", "branch", "remote", "fetch", "pull", "push", "stage"]) assert.equal((await post(`${endpoint}/${action}`, {}, "https://evil.example")).status, 403);
    assert.equal((await post("/api/projects/clone", {}, "https://evil.example")).status, 403);
    assert.equal((await post(endpoint + "/init", { confirmation: project.path })).status, 200);
    const state = await (await fetch(studio.origin + endpoint, { headers: { cookie } })).json();
    assert.equal(state.branch, "main");
    assert.equal((await post(endpoint + "/stage", { path: "routes/index.niral", revision: state.revision }, "https://evil.example")).status, 403);
    assert.equal((await post(endpoint + "/stage", { path: "routes/index.niral", revision: "stale" })).status, 409);
    assert.equal((await post(endpoint + "/stage", { path: "routes/index.niral", revision: state.revision })).status, 200);
    const diff = await (await fetch(studio.origin + endpoint + "/diff?path=routes%2Findex.niral&staged=true", { headers: { cookie } })).json();
    assert.equal(diff.original, "");
    assert.equal(diff.modified, "<h1>Fixture</h1>");
    initialize(projectRoot);
    execFileSync("git", ["-C", projectRoot, "commit", "-m", "HTTP fixture"], { stdio: "pipe" });
    const cloned = await post("/api/projects/clone", { url: projectRoot, parent: root, name: "cloned", confirmation: "cloned" });
    assert.equal(cloned.status, 201);
    const imported = await cloned.json();
    assert.equal(imported.path, join(root, "cloned"));
    assert.equal(studio.projects.get(imported.id).status, "stopped");
    assert.equal(readFileSync(join(imported.path, "routes/index.niral"), "utf8"), "<h1>Fixture</h1>");
  } finally { await studio.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Git handles deletions, renames, binary files and conflicts without losing work", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-git-files-")));
  const run = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" });
  const source = createProjectGit(() => ({ path: root }));
  const action = async (name, input = {}) => source.action("project", name, { revision: (await source.status("project")).revision, ...input });
  try {
    initialize(root);
    writeFileSync(join(root, "tracked.nrs"), "initial\n");
    writeFileSync(join(root, "binary.bin"), Buffer.from([0, 1, 2]));
    await action("stage", { path: "tracked.nrs" });
    await action("stage", { path: "binary.bin" });
    await action("commit", { message: "Initial" });
    rmSync(join(root, "tracked.nrs"));
    assert.equal((await source.diff("project", "tracked.nrs")).modified, "");
    await action("stage", { path: "tracked.nrs" });
    assert.equal((await source.diff("project", "tracked.nrs", true)).original, "initial\n");
    await action("unstage", { path: "tracked.nrs" });
    await action("discard", { path: "tracked.nrs", confirmation: "tracked.nrs" });
    assert.equal(readFileSync(join(root, "tracked.nrs"), "utf8"), "initial\n");
    renameSync(join(root, "tracked.nrs"), join(root, "renamed.nrs"));
    const renamed = await source.status("project");
    assert.equal(renamed.entries.find(entry => entry.path === "tracked.nrs").worktree, "D");
    assert.equal(renamed.entries.find(entry => entry.path === "renamed.nrs").index, "?");
    await action("stage", { path: "tracked.nrs" });
    await action("stage", { path: "renamed.nrs" });
    await action("commit", { message: "Rename" });
    writeFileSync(join(root, "binary.bin"), Buffer.from([0, 2, 3]));
    await assert.rejects(source.diff("project", "binary.bin"), /Binary files/);
    await action("stage", { path: "binary.bin" });
    await action("commit", { message: "Binary update" });
    symlinkSync(join(root, "renamed.nrs"), join(root, "link"));
    assert.match((await source.status("project")).entries.find(entry => entry.path === "link").blocked, /symbolic links/);
    await assert.rejects(action("stage", { path: "link" }), /symbolic links/);
    rmSync(join(root, "link"));
    run("branch", "other");
    writeFileSync(join(root, "renamed.nrs"), "main change\n");
    await action("stage", { path: "renamed.nrs" });
    await action("commit", { message: "Main change" });
    await action("switch", { branch: "other" });
    writeFileSync(join(root, "renamed.nrs"), "other change\n");
    await action("stage", { path: "renamed.nrs" });
    await action("commit", { message: "Other change" });
    assert.throws(() => run("merge", "main"));
    assert.equal((await source.status("project")).entries[0].conflict, true);
    await assert.rejects(action("stage", { path: "renamed.nrs" }), /Resolve merge conflicts/);
    await assert.rejects(action("commit", { message: "Unresolved" }), /Resolve merge conflicts/);
    assert.match(readFileSync(join(root, "renamed.nrs"), "utf8"), /<<<<<<< HEAD/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
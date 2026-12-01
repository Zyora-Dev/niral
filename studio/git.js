import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isUtf8 } from "node:buffer";
import { createProjectFiles } from "./files.js";

const execute = promisify(execFile);

export function createProjectGit(getProject) {
  const pending = new Set();
  const files = createProjectFiles(id => getProject(id).path);
  async function git(root, args, allowed = [0], maxBuffer = 4 * 1024 * 1024, timeout = 20000) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0" });
    try { return (await execute("git", ["-C", root, "--no-pager", ...args], { env, timeout, maxBuffer, encoding: "buffer" })).stdout; }
    catch (error) {
      if (allowed.includes(error.code)) return error.stdout || Buffer.alloc(0);
      if (error.code === "ENOENT") throw new Error("Git is not installed or is not on Studio's PATH.");
      throw new Error(error.killed ? "Git timed out. Check repository hooks and locks in the terminal." : error.stderr?.toString().trim() || error.message);
    }
  }
  function remoteAddress(value) {
    if (typeof value !== "string" || !value || value.length > 2048 || /[\x00-\x1f\x7f]/.test(value)) throw new Error("Enter a valid repository URL or absolute local repository path.");
    if (isAbsolute(value)) {
      if (!lstatSync(realpathSync(value)).isDirectory()) throw new Error("Choose a local repository directory.");
      return value;
    }
    if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9._/-]+$/.test(value)) return value;
    let url;
    try { url = new URL(value); } catch { throw new Error("Use an HTTPS or SSH repository URL, or an absolute local path."); }
    if (!["https:", "ssh:"].includes(url.protocol) || !url.hostname || url.password || url.search || url.hash || url.protocol === "https:" && url.username) throw new Error("Use HTTPS or SSH without embedded credentials, query parameters or fragments.");
    return value;
  }
  async function network(root, args) {
    try {
      return await git(root, ["-c", "credential.interactive=false", "-c", "core.sshCommand=ssh -oBatchMode=yes -oStrictHostKeyChecking=yes",
        "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always", "-c", "protocol.file.allow=always", ...args], [0], 4 * 1024 * 1024, 90000);
    } catch {
      throw new Error("Git network operation failed or timed out. Check access, SSH host trust, credentials and network in the terminal. Pull requires a fast-forward; push never overwrites remote history.");
    }
  }
  async function rootFor(id) {
    const root = getProject(id).path;
    if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) throw new Error("Project directory has changed. Remove and reopen it.");
    const top = (await git(root, ["rev-parse", "--show-toplevel"], [0, 128])).toString().trim();
    if (!top) return null;
    if (realpathSync(top) !== root) throw new Error("Open the Git repository root as a Studio project to manage source control.");
    return root;
  }
  function safePath(root, path) {
    if (typeof path !== "string" || !path || isAbsolute(path) || /[\\\x00-\x1f:]/.test(path)) throw new Error("Choose a relative file path.");
    const parts = path.split("/");
    if (parts.some(part => !part || [".", "..", ".git"].includes(part))) throw new Error("This Git path is unavailable.");
    let target = root;
    for (const part of parts) {
      target = join(target, part);
      try { if (lstatSync(target).isSymbolicLink()) throw new Error("Manage symbolic links in the terminal."); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  async function snapshot(root) {
    const raw = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"]);
    if (!isUtf8(raw)) throw new Error("Manage non-UTF-8 file names in the terminal.");
    const entries = raw.toString().split("\0").filter(Boolean).map(record => ({ path: record.slice(3), index: record[0], worktree: record[1], conflict: ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(record.slice(0, 2)) }));
    const head = (await git(root, ["rev-parse", "--verify", "HEAD"], [0, 128])).toString().trim();
    const branch = (await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], [0, 1])).toString().trim();
    const branches = (await git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"])).toString().trim().split("\n").filter(Boolean);
    const index = await git(root, ["ls-files", "--stage", "-z"]);
    const remotes = (await git(root, ["remote"])).toString().trim().split("\n").filter(Boolean);
    const config = await git(root, ["config", "--null", "--get-regexp", "^(remote|branch)\\."], [0, 1]);
    const refs = await git(root, ["show-ref"], [0, 1]);
    const hash = createHash("sha256").update(raw).update(head).update(branch).update(index).update(config).update(refs);
    for (const entry of entries) {
      try { safePath(root, entry.path); }
      catch (error) { entry.blocked = error.message; continue; }
      try {
        const info = lstatSync(join(root, entry.path), { bigint: true });
        if (!info.isFile()) entry.blocked = "Manage submodules and special files in the terminal.";
        hash.update(`${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`);
      } catch (error) { if (error.code !== "ENOENT") throw error; hash.update("missing"); }
    }
    return { available: true, entries, head, branch, branches, remotes, revision: hash.digest("hex") };
  }
  async function blob(root, path, source) {
    const listing = (await git(root, source === "index" ? ["ls-files", "--stage", "-z", "--", path] : ["ls-tree", "-z", "HEAD", "--", path])).toString();
    if (!listing) return "";
    const match = listing.match(/^(100644|100755) (?:blob )?([0-9a-f]+)(?: 0)?\t/);
    if (!match) throw new Error("Only regular, non-conflicted text files can be compared in Studio.");
    const data = await git(root, ["cat-file", "blob", match[2]], [0], 1024 * 1024);
    if (data.includes(0) || !isUtf8(data)) throw new Error("Binary files cannot be compared in Studio.");
    return data.toString();
  }
  return {
    async clone(input) {
      const url = remoteAddress(input.url);
      if (typeof input.parent !== "string" || !isAbsolute(input.parent)) throw new Error("Choose an absolute parent folder path.");
      if (typeof input.name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(input.name)) throw new Error("Choose a new folder name using letters, numbers, dots, underscores or hyphens.");
      const parent = realpathSync(input.parent);
      if (!lstatSync(parent).isDirectory()) throw new Error("Choose a parent directory.");
      const destination = join(parent, input.name);
      if (input.confirmation !== input.name) throw new Error("Confirm the new clone folder name.");
      mkdirSync(destination);
      try { await network(parent, ["clone", "--no-local", "--no-recurse-submodules", "--", url, destination]); }
      catch (error) { throw new Error(`${error.message} Any remaining clone folder was left at ${destination}.`); }
      return destination;
    },
    async status(id) {
      const root = await rootFor(id);
      return root ? snapshot(root) : { available: false, entries: [], branches: [], remotes: [], branch: "" };
    },
    async diff(id, path, staged = false) {
      const root = await rootFor(id);
      if (!root) throw new Error("No Git repository.");
      safePath(root, path);
      const state = await snapshot(root);
      const entry = state.entries.find(entry => entry.path === path);
      if (!entry || entry.conflict) throw new Error("Refresh Source Control or resolve this conflict in the terminal.");
      const original = staged ? state.head ? await blob(root, path, "head") : "" : entry.index === "?" ? "" : await blob(root, path, "index");
      let modified = "";
      if (staged) modified = await blob(root, path, "index");
      else if (entry.worktree !== "D") modified = files.read(id, path).content;
      return { path, staged, original, modified, revision: state.revision };
    },
    /** Unified diff of uncommitted work, for review rather than display. */
    async unifiedDiff(id, { path, staged = false } = {}) {
      const root = await rootFor(id);
      if (!root) throw new Error("No Git repository.");
      if (path) safePath(root, path);
      const args = ["--no-pager", "diff", "--no-color", "--no-ext-diff", "-U3"];
      if (staged) args.push("--cached");
      if (path) args.push("--", path);
      const text = (await git(root, args)).toString();
      // Untracked files have no diff, so name them separately.
      const untracked = path ? [] : (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).toString().split("\0").filter(Boolean).slice(0, 50);
      return { diff: text, untracked };
    },
    /** Recent commits, newest first. */
    async log(id, limit = 15) {
      const root = await rootFor(id);
      if (!root) throw new Error("No Git repository.");
      const count = Math.max(1, Math.min(50, Number(limit) || 15));
      const raw = (await git(root, ["--no-pager", "log", `-${count}`, "--no-color", "--date=short", "--format=%h%x1f%ad%x1f%an%x1f%s"], [0, 128])).toString();
      return raw.split("\n").filter(Boolean).slice(0, count).map(line => {
        const [hash, date, author, subject] = line.split("\x1f");
        return { hash, date, author, subject };
      });
    },
    async action(id, action, input) {
      const existing = await rootFor(id);
      if (!existing && action !== "init") throw new Error("No Git repository.");
      const root = existing || getProject(id).path;
      if (pending.has(root)) throw new Error("Another Git operation is in progress.");
      pending.add(root);
      try {
        if (action === "init") {
          if (existing) throw new Error("This project already has a Git repository.");
          if (input.confirmation !== root) throw new Error("Confirm the project path before initializing Git.");
          try {
            lstatSync(join(root, ".git"));
            throw new Error("Git metadata already exists. Check it in the terminal.");
          } catch (error) { if (error.code !== "ENOENT") throw error; }
          await git(root, ["init", "-b", "main"]);
          return snapshot(root);
        }
        const state = await snapshot(root);
        if (input.revision !== state.revision) throw Object.assign(new Error("Repository changed. Refresh Source Control and try again."), { status: 409 });
        if (state.entries.some(entry => entry.conflict)) throw new Error("Resolve merge conflicts in the terminal first.");
        if (["stage", "unstage", "discard"].includes(action)) {
          const entry = state.entries.find(entry => entry.path === input.path);
          if (!entry) throw new Error("Choose a changed file.");
          if (entry.blocked) throw new Error(entry.blocked);
          safePath(root, entry.path);
          if (action === "stage") await git(root, ["add", "--", entry.path]);
          else if (action === "unstage") {
            if ([" ", "?"].includes(entry.index)) throw new Error("This file is not staged.");
            await git(root, state.head ? ["restore", "--staged", "--", entry.path] : ["rm", "--cached", "-f", "--", entry.path]);
          } else {
            if (input.confirmation !== entry.path || entry.index === "?" || entry.worktree === " ") throw new Error("Confirm the tracked file path to discard its unstaged changes.");
            await git(root, ["restore", "--worktree", "--", entry.path]);
          }
        } else if (action === "commit") {
          if (typeof input.message !== "string" || !input.message.trim() || input.message.length > 4096 || input.message.includes("\0")) throw new Error("Enter a commit message up to 4,096 characters.");
          if (!state.entries.some(entry => ![" ", "?"].includes(entry.index))) throw new Error("Stage changes before committing.");
          await git(root, ["commit", "-m", input.message.trim()]);
        } else if (action === "switch") {
          if (state.entries.length) throw new Error("Commit or stash all changes before switching branches.");
          if (!state.branches.includes(input.branch)) throw new Error("Choose an existing local branch.");
          await git(root, ["switch", "--no-guess", input.branch]);
        } else if (action === "branch") {
          if (!state.head) throw new Error("Create the first commit before creating another branch.");
          if (state.entries.length) throw new Error("Commit or stash all changes before creating a branch.");
          if (typeof input.branch !== "string" || !input.branch || input.branch.length > 200 || input.branch.startsWith("-") || input.branch.includes("\0")) throw new Error("Enter a valid new branch name.");
          const checked = (await git(root, ["check-ref-format", "--branch", input.branch])).toString().trim();
          if (checked !== input.branch) throw new Error("Enter a literal new branch name.");
          await git(root, ["switch", "-c", input.branch]);
        } else if (action === "remote") {
          if (typeof input.remote !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(input.remote)) throw new Error("Enter a remote name using letters, numbers, underscores or hyphens.");
          await git(root, ["remote", "add", input.remote, remoteAddress(input.url)]);
        } else if (["fetch", "pull", "push"].includes(action)) {
          if (!state.remotes.includes(input.remote)) throw new Error("Choose an existing remote.");
          const addresses = (await git(root, ["remote", "get-url", ...(action === "push" ? ["--push"] : []), "--all", input.remote])).toString().trim().split("\n");
          if (addresses.length !== 1) throw new Error("Manage remotes with multiple URLs in the terminal.");
          addresses.forEach(remoteAddress);
          if (action === "fetch") await network(root, ["fetch", "--no-recurse-submodules", "--", input.remote]);
          else {
            if (!state.head || !state.branch) throw new Error("Commit on a local branch before pulling or pushing.");
            if (input.confirmation !== `${input.remote}/${state.branch}`) throw new Error("Confirm the remote and current branch.");
            if (action === "pull") {
              if (state.entries.length) throw new Error("Commit or stash all changes before pulling.");
              await network(root, ["pull", "--ff-only", "--no-rebase", "--no-autostash", "--no-recurse-submodules", "--", input.remote, state.branch]);
            } else await network(root, ["-c", `remote.${input.remote}.mirror=false`, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--set-upstream", "--", input.remote, `HEAD:refs/heads/${state.branch}`]);
          }
        } else throw new Error("Unknown Git action.");
        return snapshot(root);
      } finally { pending.delete(root); }
    },
  };
}
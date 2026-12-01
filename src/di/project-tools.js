import { spawn } from "node:child_process";

/**
 * Project-aware DI tools that need no host services: they shell out to the
 * framework's own commands and compilers.
 *
 * Studio supplies richer equivalents backed by its running language server,
 * test runner and Git service. These are the standalone versions so the CLI
 * — and any other host — gets the same capabilities without Studio.
 */

const MAX_OUTPUT = 24 * 1024;

/** Run a program with fixed arguments. Never a shell: no interpolation. */
function run(command, args, { cwd, timeoutMs = 120000, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); resolve(value); };
    const fail = error => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(error); };
    const abort = () => { child.kill("SIGKILL"); fail(new Error("DI: the command was cancelled")); };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ timedOut: true, code: null, stdout, stderr }); }, timeoutMs);
    child.stdout.on("data", chunk => { if (stdout.length < MAX_OUTPUT) stdout += chunk; });
    child.stderr.on("data", chunk => { if (stderr.length < MAX_OUTPUT) stderr += chunk; });
    child.on("error", error => fail(new Error(error.code === "ENOENT" ? `DI: ${command} was not found` : `DI: ${command} failed to start (${error.message})`)));
    child.on("close", code => finish({ timedOut: false, code, stdout: stdout.slice(0, MAX_OUTPUT), stderr: stderr.slice(0, MAX_OUTPUT) }));
    signal?.addEventListener("abort", abort, { once: true });
  });
}

const noArguments = {
  parameters: { type: "object", additionalProperties: false, required: [], properties: {} },
  validationIssue: args => (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length ? "fields" : null),
};

/** Parse `niral test` output into per-test results. */
function parseTests(text) {
  const failures = [];
  let passed = 0;
  for (const line of text.split("\n")) {
    if (/^\s*[✓✔]\s/.test(line)) passed++;
    else if (/^\s*[✗✖×]\s/.test(line)) failures.push({ name: line.replace(/^\s*[✗✖×]\s*/, "").trim().slice(0, 200) });
  }
  const summary = text.match(/(\d+)\s+passed,\s*(\d+)\s+failed/);
  return {
    passed: summary ? Number(summary[1]) : passed,
    failed: summary ? Number(summary[2]) : failures.length,
    failures: failures.slice(0, 20),
  };
}

/**
 * Tools that work in any project directory.
 * `cliPath` is the framework's bin/niral.js; omit to skip the tools that need it.
 */
export function createProjectTools({ root, cliPath, readOnly = false }) {
  const tools = [];

  if (cliPath) tools.push({
    name: "run_tests",
    description: "Run the project's test suite and report which tests passed or failed. Run this after changing behaviour and fix real failures before replying. A passing suite does not prove untested code is correct.",
    ...noArguments,
    validate(args) { return this.validationIssue(args) === null; },
    async execute(_args, { signal } = {}) {
      signal?.throwIfAborted();
      const result = await run(process.execPath, [cliPath, "test"], { cwd: root, timeoutMs: 180000, signal });
      if (result.timedOut) return { status: "timed-out", message: "The suite did not finish within three minutes." };
      const parsed = parseTests(`${result.stdout}\n${result.stderr}`);
      return { status: result.code === 0 ? "passed" : "failed", ...parsed, ...(parsed.failed ? {} : { output: result.stdout.slice(-2000) }) };
    },
  }, {
    name: "security_check",
    description: "Run the framework's project health and security review: secrets hygiene, session and cookie configuration, exposed endpoints and deployment safety. Run this after adding authentication, environment variables or routes that handle user data. Report real findings; do not claim a project is secure because this passes.",
    ...noArguments,
    validate(args) { return this.validationIssue(args) === null; },
    async execute(_args, { signal } = {}) {
      signal?.throwIfAborted();
      const result = await run(process.execPath, [cliPath, "doctor", "--security"], { cwd: root, timeoutMs: 60000, signal });
      const lines = `${result.stdout}\n${result.stderr}`.split("\n").map(line => line.trim()).filter(Boolean);
      return {
        ok: result.code === 0,
        failures: lines.filter(line => /^(?:fail|✗|✖)/i.test(line)).slice(0, 25),
        warnings: lines.filter(line => /^(?:warn|⚠)/i.test(line)).slice(0, 25),
      };
    },
  });

  // Git, read-only. Writing to history is the user's decision, never DI's.
  tools.push({
    name: "git_status",
    description: "Report the project's uncommitted changes and current branch. Use this to see what work is already in progress before editing. Read-only: it never stages, commits or discards anything.",
    ...noArguments,
    validate(args) { return this.validationIssue(args) === null; },
    async execute(_args, { signal } = {}) {
      signal?.throwIfAborted();
      const branch = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, timeoutMs: 15000, signal });
      if (branch.code !== 0) return { repository: false, message: "This project is not a Git repository." };
      const status = await run("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: root, timeoutMs: 20000, signal });
      const changes = status.stdout.split("\n").filter(Boolean).slice(0, 100).map(line => ({
        staged: line[0], worktree: line[1], path: line.slice(3),
      }));
      return { repository: true, branch: branch.stdout.trim(), changes };
    },
  }, {
    name: "git_diff",
    description: "Show the actual uncommitted changes as a unified diff, optionally for one file. Use this to review your own work before replying. Read-only.",
    parameters: {
      type: "object", additionalProperties: false, required: [],
      properties: {
        path: { type: "string", maxLength: 1024, description: "Optional project-relative file. Omit for every change." },
        staged: { type: "boolean", description: "Optional: show staged changes instead of working-tree changes." },
      },
    },
    validationIssue(args) {
      if (!args || typeof args !== "object" || Array.isArray(args)) return "fields";
      if (Object.keys(args).some(key => !["path", "staged"].includes(key))) return "fields";
      if (args.path !== undefined && (typeof args.path !== "string" || !args.path || args.path.length > 1024 || args.path.startsWith("-"))) return "fields";
      if (args.staged !== undefined && typeof args.staged !== "boolean") return "fields";
      return null;
    },
    validate(args) { return this.validationIssue(args) === null; },
    async execute({ path, staged = false }, { signal } = {}) {
      signal?.throwIfAborted();
      const args = ["--no-pager", "diff", "--no-color", "--no-ext-diff", "-U3"];
      if (staged) args.push("--cached");
      if (path) args.push("--", path);
      const result = await run("git", args, { cwd: root, timeoutMs: 20000, signal });
      if (result.code !== 0) return { error: result.stderr.trim().slice(0, 200) || "No Git repository." };
      const limit = 24000;
      const truncated = result.stdout.length > limit;
      return {
        diff: truncated ? `${result.stdout.slice(0, limit)}\n[diff truncated; request a single path for the rest]` : result.stdout,
        truncated,
        ...(result.stdout ? {} : { message: "No uncommitted changes." }),
      };
    },
  }, {
    name: "git_log",
    description: "List recent commits, newest first, with hash, date, author and subject. Use this to match the project's commit style. Read-only.",
    parameters: { type: "object", additionalProperties: false, required: [], properties: { limit: { type: "integer", minimum: 1, maximum: 50, description: "How many commits to return; 15 by default." } } },
    validationIssue(args) {
      if (!args || typeof args !== "object" || Array.isArray(args)) return "fields";
      if (Object.keys(args).some(key => key !== "limit")) return "fields";
      if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 50)) return "fields";
      return null;
    },
    validate(args) { return this.validationIssue(args) === null; },
    async execute({ limit }, { signal } = {}) {
      signal?.throwIfAborted();
      const count = Math.max(1, Math.min(50, limit ?? 15));
      const result = await run("git", ["--no-pager", "log", `-${count}`, "--no-color", "--date=short", "--format=%h%x1f%ad%x1f%an%x1f%s"], { cwd: root, timeoutMs: 20000, signal });
      if (result.code !== 0) return { error: "No Git repository." };
      return {
        commits: result.stdout.split("\n").filter(Boolean).map(line => {
          const [hash, date, author, subject] = line.split("\x1f");
          return { hash, date, author, subject };
        }),
      };
    },
  });

  return readOnly ? tools.filter(tool => tool.name !== "run_tests") : tools;
}

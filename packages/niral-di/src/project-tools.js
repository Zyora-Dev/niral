import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";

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
 * Delegate one research question to a bounded helper agent with READ-ONLY
 * tools. It explores on its own so the caller does not spend its turns, and it
 * cannot change the project even if the model asks it to.
 */
export function createDelegateTool({ provider, runAgent, readTools, system, state = {}, maxDelegations = 4 }) {
  return {
    name: "delegate",
    description: "Hand one self-contained research or review question to a helper that explores the project on its own and reports back. Use it when answering would take many reads — tracing how a feature works, reviewing files for a problem, or surveying conventions. The helper is read-only: it cannot change files or run commands, and it does not see this conversation, so state the question completely.",
    parameters: {
      type: "object", additionalProperties: false, required: ["task"],
      properties: { task: { type: "string", minLength: 20, maxLength: 2000, description: "The complete question, including any context the helper needs. It starts with no knowledge of this conversation." } },
    },
    validationIssue(args) {
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 1) return "fields";
      if (typeof args.task !== "string" || args.task.trim().length < 20 || args.task.length > 2000) return "fields";
      return null;
    },
    validate(args) { return this.validationIssue(args) === null; },
    async execute({ task }, { signal } = {}) {
      signal?.throwIfAborted();
      state.delegations = (state.delegations || 0) + 1;
      if (state.delegations > maxDelegations) return { error: "Delegation limit reached for this run. Answer with what you already know." };
      try {
        const result = await runAgent({
          provider, prompt: task, tools: readTools, authorize: () => !signal?.aborted,
          system, maxTurns: 8, maxToolCalls: 24, timeoutMs: 120000, signal, maxProviderRetries: 1,
        });
        const answer = String(result.messages.findLast(message => message.role === "assistant")?.content ?? "").slice(0, 8000);
        return answer ? { task, answer } : { task, error: "The helper returned no findings." };
      } catch (failure) {
        return { task, error: `Delegation failed: ${String(failure.message ?? "").slice(0, 200)}` };
      }
    },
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

  // Diagnostics and runtime errors come from the framework's own commands, so
  // a host without a running language server still gets them.
  tools.push({
    name: "get_diagnostics",
    description: "Report errors and warnings for up to eight .niral or .nrs files, including problems a plain compile does not surface. Run this after editing and fix what it reports.",
    parameters: {
      type: "object", additionalProperties: false, required: ["paths"],
      properties: { paths: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1, maxLength: 1024 }, description: "Project-relative .niral or .nrs paths." } },
    },
    validationIssue(args) {
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 1) return "fields";
      if (!Array.isArray(args.paths) || !args.paths.length || args.paths.length > 8) return "fields";
      if (args.paths.some(path => typeof path !== "string" || !path || path.length > 1024)) return "fields";
      if (args.paths.some(path => !/\.(?:niral|nrs)$/.test(path))) return "file_type";
      return null;
    },
    validate(args) { return this.validationIssue(args) === null; },
    async execute({ paths }, { signal } = {}) {
      signal?.throwIfAborted();
      // The analyser runs in-process and needs no project TypeScript install,
      // so diagnostics work in any project.
      const { validate: analyse } = await import("./lsp/analysis.js");
      const severities = { 1: "error", 2: "warning", 3: "information", 4: "hint" };
      const files = [];
      const skipped = [];
      for (const path of [...new Set(paths)]) {
        const target = resolve(root, path);
        if (!target.startsWith(resolve(root) + sep)) { skipped.push({ path, message: "Outside the project." }); continue; }
        let content;
        try { content = readFileSync(target, "utf8"); }
        catch (failure) { skipped.push({ path, message: String(failure.code === "ENOENT" ? "File not found." : failure.message).slice(0, 120) }); continue; }
        let found = [];
        try { found = analyse(content, path) || []; }
        catch (failure) { skipped.push({ path, message: String(failure.message ?? "").slice(0, 120) }); continue; }
        files.push({
          path,
          diagnostics: found.slice(0, 40).map(item => ({
            severity: severities[item.severity] || "error",
            code: item.code ?? null,
            message: String(item.message ?? "").split("\n")[0].slice(0, 300),
            line: (item.range?.start?.line ?? 0) + 1,
            column: (item.range?.start?.character ?? 0) + 1,
          })),
        });
      }
      return { files, skipped };
    },
  });

  tools.push({
    name: "get_runtime_errors",
    description: "Report recent failing requests from a running development server: route, status, and which loader or RPC failed. Use this to debug a page that is broken at runtime rather than guessing. Niral projects only: the project must be running with \`niral dev\`. In a project that does not use Niral, this tool returns nothing useful.",
    parameters: { type: "object", additionalProperties: false, required: [], properties: { port: { type: "integer", minimum: 1, maximum: 65535, description: "The dev server's port; 5199 by default." } } },
    validationIssue(args) {
      if (!args || typeof args !== "object" || Array.isArray(args)) return "fields";
      if (Object.keys(args).some(key => key !== "port")) return "fields";
      if (args.port !== undefined && (!Number.isSafeInteger(args.port) || args.port < 1 || args.port > 65535)) return "fields";
      return null;
    },
    validate(args) { return this.validationIssue(args) === null; },
    async execute({ port = 5199 }, { signal } = {}) {
      signal?.throwIfAborted();
      let data;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/@niral/devtools`, {
          headers: { "x-niral-devtools": "1" }, redirect: "error", signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) return { available: false, message: `The dev server on port ${port} did not return traces.` };
        data = await response.json();
      } catch {
        return { available: false, message: `No dev server is reachable on port ${port}. If this is a Niral project, ask the user to run \`niral dev\`; otherwise this tool does not apply.` };
      }
      const traces = (data.traces || []).filter(trace => trace.failure || trace.status >= 400);
      return {
        available: true, failing: traces.length,
        traces: traces.slice(-12).map(trace => ({
          route: trace.route, method: trace.method, status: trace.status, kind: trace.kind,
          failure: trace.failure, fn: trace.fn, durationMs: trace.duration,
          failedModules: (trace.loads || []).filter(load => load.failed).map(load => load.module),
        })),
        ...(traces.length ? {} : { message: "No failing requests recorded. Load the page, then check again." }),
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

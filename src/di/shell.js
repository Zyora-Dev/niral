import { spawn } from "node:child_process";
import { isAbsolute, resolve, relative } from "node:path";

/**
 * Shell access for DI.
 *
 * Shared by Studio, the CLI and the VS Code extension: each host decides how
 * approval is presented, but the command parsing and classification are here
 * so one review covers every surface.
 *
 * Commands are never passed to a shell interpreter: they are tokenised here and
 * executed with `shell: false`, so there is no globbing, no redirection, no
 * command substitution and no chaining. A command is therefore exactly one
 * program and its literal arguments.
 *
 * Approval is decided in three bands:
 *   • DESTRUCTIVE — always asks, and is reported as destructive to the user.
 *   • SAFE        — a reviewed allowlist that runs without a prompt.
 *   • everything else, including anything unrecognised — asks first.
 */

const MAX_OUTPUT = 32 * 1024;
const DEFAULT_TIMEOUT = 120_000;

/** Programs whose named subcommands are read-only or additive enough to run unprompted. */
const SAFE = new Map([
  ["npm", new Set(["install", "i", "ci", "ls", "list", "view", "outdated", "why", "run", "test"])],
  ["npx", null],
  ["niral", new Set(["add", "check", "doctor", "test", "build", "--version", "-v"])],
  ["node", new Set(["--version", "-v"])],
  ["git", new Set(["status", "diff", "log", "show", "branch", "remote", "ls-files", "clone"])],
  ["ls", null], ["cat", null], ["head", null], ["tail", null], ["wc", null],
  ["pwd", null], ["which", null], ["echo", null], ["grep", null], ["find", null],
]);

/** npx and npm run execute package-authored code, so they stay behind approval. */
const SAFE_NEEDS_REVIEW = new Set(["npx"]);

/** Patterns that are always surfaced for explicit approval, never auto-run. */
const DESTRUCTIVE = [
  { test: (p, a) => p === "rm" && a.some(arg => /^-[a-zA-Z]*[rf]/.test(arg)), why: "recursive or forced delete" },
  { test: (p) => ["sudo", "su", "doas", "chown", "chmod", "mkfs", "dd", "shutdown", "reboot", "killall", "pkill"].includes(p), why: "privileged or system-level command" },
  { test: (p, a) => p === "git" && a.some(arg => ["commit", "push", "merge", "rebase", "cherry-pick", "revert", "stash", "tag", "am", "apply"].includes(arg)), why: "writes to Git history, which only the user should do" },
  { test: (p, a) => p === "git" && (a.includes("reset") && a.includes("--hard") || a.includes("clean")), why: "discards uncommitted work" },
  { test: (p, a) => ["curl", "wget"].includes(p) && a.some(arg => /^-{1,2}(o|O|output)$/.test(arg)), why: "downloads a file to disk" },
  { test: (p, a) => p === "npm" && a.includes("publish"), why: "publishes a package" },
  { test: (p, a) => p === "rm" || (p === "mv" && a.length > 1), why: "deletes or moves files" },
];

/** Split a command line into argv without shell interpretation. Quotes group; nothing expands. */
export function tokenize(command) {
  const tokens = [];
  let current = "";
  let quote = null;
  let started = false;
  for (const character of command) {
    if (quote) {
      if (character === quote) quote = null;
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") { quote = character; started = true; continue; }
    if (/\s/.test(character)) {
      if (started || current) { tokens.push(current); current = ""; started = false; }
      continue;
    }
    current += character;
  }
  if (quote) throw new Error("DI: the command has an unterminated quote");
  if (started || current) tokens.push(current);
  return tokens;
}

/**
 * Does this argument point outside the workspace?
 *
 * Read-only is not the same as in bounds: `cat /etc/hosts` changes nothing and
 * still reads a file the project has no business reading. An argument that
 * looks like a path must resolve inside the workspace, or the command stops
 * for the user regardless of how safe the program itself is.
 */
function escapesWorkspace(argument, root) {
  if (!root || typeof argument !== "string" || !argument) return false;
  // Options are not paths: -la is not a file, and --prefix=/x is caught below.
  if (argument.startsWith("-") && !argument.includes("/")) return false;
  const candidate = argument.includes("=") ? argument.slice(argument.indexOf("=") + 1) : argument;
  // No shell expands `~` here, so it would be read as a directory of that
  // name. Treat it as the escape it was meant to be rather than as safe.
  if (candidate === "~" || candidate.startsWith("~/")) return true;
  if (!candidate || (!isAbsolute(candidate) && !candidate.includes("/") && candidate !== "..")) return false;
  const target = resolve(root, candidate);
  const step = relative(root, target);
  return step === ".." || step.startsWith(`..${"/"}`) || isAbsolute(step);
}

/**
 * Decide whether a command may run unprompted, and why not when it may not.
 *
 * `root` is the workspace directory. Pass it so arguments that reach outside
 * it stop for approval; without it only the program itself is judged.
 */
export function classify(command, { root = null } = {}) {
  if (typeof command !== "string" || !command.trim()) throw new Error("DI: a command is required");
  if (/[;&|><`$\n\r]/.test(command)) {
    return { allowed: false, approval: "required", destructive: false, reason: "Shell operators are not supported; run one plain command at a time." };
  }
  const [program, ...args] = tokenize(command);
  if (!program) throw new Error("DI: a command is required");
  if (program.includes("/") || program.includes("\\")) {
    return { program, args, allowed: false, approval: "required", destructive: false, reason: "Runs a program by path rather than by name." };
  }
  const destructive = DESTRUCTIVE.find(rule => rule.test(program, args));
  if (destructive) return { program, args, allowed: false, approval: "required", destructive: true, reason: destructive.why };
  if (!SAFE.has(program)) return { program, args, allowed: false, approval: "required", destructive: false, reason: `${program} is not on the reviewed safe list.` };
  if (SAFE_NEEDS_REVIEW.has(program)) return { program, args, allowed: false, approval: "required", destructive: false, reason: `${program} executes package-authored code.` };
  const subcommands = SAFE.get(program);
  const subcommand = args.find(arg => !arg.startsWith("-"));
  if (subcommands && !(subcommand ? subcommands.has(subcommand) : subcommands.has(args[0] ?? ""))) {
    return { program, args, allowed: false, approval: "required", destructive: false, reason: `${program} ${subcommand ?? ""}`.trim() + " is not on the reviewed safe list." };
  }
  if (program === "npm" && subcommand === "run" && !args.includes("--")) {
    return { program, args, allowed: false, approval: "required", destructive: false, reason: "npm run executes a project-defined script." };
  }
  const outside = args.find(argument => escapesWorkspace(argument, root));
  if (outside) {
    return { program, args, allowed: false, approval: "required", destructive: false,
      reason: `${outside} is outside the workspace.` };
  }
  return { program, args, allowed: true, approval: "none", destructive: false, reason: null };
}

export function createShellTool({ cwd, spawnImpl = spawn, timeoutMs = DEFAULT_TIMEOUT }) {
  return {
    name: "run_command",
    description: "Run one command in the project directory, for example installing a dependency or checking a tool version. Commands run without a shell: no pipes, redirection, globbing, chaining or command substitution. Routine read-only and install commands run directly; anything else, including destructive commands, requires the user's explicit approval first. Never use this to delete or move the user's files.",
    parameters: {
      type: "object", additionalProperties: false, required: ["command"],
      properties: {
        command: { type: "string", minLength: 1, maxLength: 500, description: "One program and its arguments, such as 'npm install zod' or 'git status'. No shell operators." },
      },
    },
    validationIssue: (args) => {
      if (!args || typeof args !== "object" || Array.isArray(args)) return "fields";
      if (Object.keys(args).length !== 1 || typeof args.command !== "string") return "fields";
      if (!args.command.trim() || args.command.length > 500 || args.command.includes("\0")) return "content";
      return null;
    },
    validate(args) { return this.validationIssue(args) === null; },
    classify,
    execute({ command }, { signal } = {}) {
      signal?.throwIfAborted();
      const plan = classify(command, { root: cwd });
      if (!plan.program) throw new Error("DI: a command is required");
      return new Promise((resolveRun, rejectRun) => {
        const child = spawnImpl(plan.program, plan.args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, npm_config_yes: "true" } });
        let stdout = "";
        let stderr = "";
        let settled = false;
        const finish = value => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); resolveRun(value); };
        const fail = error => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); rejectRun(error); };
        const abort = () => { child.kill("SIGKILL"); fail(new Error("DI: the command was cancelled")); };
        const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ command, timedOut: true, exitCode: null, stdout: stdout.slice(0, MAX_OUTPUT), stderr: stderr.slice(0, MAX_OUTPUT) }); }, timeoutMs);
        child.stdout.on("data", chunk => { if (stdout.length < MAX_OUTPUT) stdout += chunk; });
        child.stderr.on("data", chunk => { if (stderr.length < MAX_OUTPUT) stderr += chunk; });
        child.on("error", error => fail(new Error(`DI: the command could not start (${error.code === "ENOENT" ? `${plan.program} was not found` : error.message})`)));
        child.on("close", code => finish({
          command, exitCode: code, timedOut: false,
          stdout: stdout.slice(0, MAX_OUTPUT), stderr: stderr.slice(0, MAX_OUTPUT),
          truncated: stdout.length > MAX_OUTPUT || stderr.length > MAX_OUTPUT,
        }));
        signal?.addEventListener("abort", abort, { once: true });
      });
    },
  };
}

/**
 * Long-running processes, started and stopped by DI.
 *
 * A dev server never exits, so run_command waits on it until the timeout kills
 * it: the user sees two minutes of nothing, then a failure, with the server
 * dead. These tools start it detached, wait for its port to answer, and keep a
 * handle so it can be stopped again.
 *
 * Only processes started here can be stopped here. `kill`, `pkill` and
 * `killall` stay blocked, so DI can never reach a process it did not launch —
 * a database, an editor, or the user's own work.
 */
const RUNNING = new Map();

/** Is something answering on this port? */
async function portAnswers(port, signal) {
  const { connect } = await import("node:net");
  return new Promise(resolve => {
    const socket = connect({ port, host: "127.0.0.1" });
    const done = answered => { socket.destroy(); resolve(answered); };
    socket.setTimeout(1000);
    socket.on("connect", () => done(true));
    socket.on("timeout", () => done(false));
    socket.on("error", () => done(false));
    signal?.addEventListener("abort", () => done(false), { once: true });
  });
}

export function createServerTools({ cwd, spawnImpl = spawn, startTimeoutMs = 90_000 }) {
  return [{
    name: "start_server",
    description: "Start a long-running process such as a development server, and leave it running. Use this instead of run_command for anything that does not exit on its own: run_command waits for the process to finish and kills it at its timeout. Returns once the port answers, with the first output so a startup failure is visible. Only one server at a time per port.",
    parameters: {
      type: "object", additionalProperties: false, required: ["command", "port"],
      properties: {
        command: { type: "string", minLength: 1, maxLength: 500, description: "The command that starts it, such as 'npm run dev'. No shell operators." },
        port: { type: "integer", minimum: 1, maximum: 65535, description: "The port it listens on, so DI can tell when it is ready." },
      },
    },
    validationIssue(args) {
      if (!args || typeof args !== "object" || Array.isArray(args)) return "fields";
      if (Object.keys(args).some(key => !["command", "port"].includes(key))) return "fields";
      if (typeof args.command !== "string" || !args.command.trim() || args.command.length > 500 || args.command.includes("\0")) return "content";
      if (!Number.isSafeInteger(args.port) || args.port < 1 || args.port > 65535) return "fields";
      return null;
    },
    validate(args) { return this.validationIssue(args) === null; },
    async execute({ command, port }, { signal } = {}) {
      signal?.throwIfAborted();
      if (RUNNING.has(port)) return { port, alreadyRunning: true, command: RUNNING.get(port).command, note: "A server DI started is already on this port. Stop it first to replace it." };
      if (await portAnswers(port, signal)) return { port, alreadyRunning: true, startedByDi: false, note: "Something is already listening on this port. DI did not start it and cannot stop it." };

      const plan = classify(command, { root: cwd });
      if (!plan.program) throw new Error("DI: a command is required");
      if (plan.destructive) throw new Error(`DI: ${plan.reason}`);

      const child = spawnImpl(plan.program, plan.args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, npm_config_yes: "true" } });
      let output = "";
      child.stdout?.on("data", chunk => { if (output.length < MAX_OUTPUT) output += chunk; });
      child.stderr?.on("data", chunk => { if (output.length < MAX_OUTPUT) output += chunk; });

      let exited = null;
      child.on("close", code => { exited = code; RUNNING.delete(port); });
      child.on("error", () => { exited = -1; RUNNING.delete(port); });

      const deadline = Date.now() + startTimeoutMs;
      while (Date.now() < deadline) {
        if (signal?.aborted) { child.kill("SIGTERM"); signal.throwIfAborted(); }
        if (exited !== null) return { port, started: false, exitCode: exited, output: output.slice(0, MAX_OUTPUT), note: "The process exited instead of serving. Read the output for the reason." };
        if (await portAnswers(port, signal)) {
          RUNNING.set(port, { child, command, pid: child.pid });
          return { port, started: true, pid: child.pid, url: `http://localhost:${port}`, output: output.slice(0, 4000) };
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      // Still silent at the deadline: leave it running rather than killing work
      // that may simply be slow to compile, and say so plainly.
      RUNNING.set(port, { child, command, pid: child.pid });
      return { port, started: false, stillStarting: true, pid: child.pid, output: output.slice(0, MAX_OUTPUT), note: "The port did not answer in time. The process is still running; it may still be compiling." };
    },
  }, {
    name: "stop_server",
    description: "Stop a server that DI started with start_server. DI cannot stop a process it did not start: anything else, including a server the user started in their own terminal, has to be stopped there.",
    parameters: {
      type: "object", additionalProperties: false, required: ["port"],
      properties: { port: { type: "integer", minimum: 1, maximum: 65535, description: "The port given to start_server." } },
    },
    validationIssue(args) {
      if (!args || typeof args !== "object" || Array.isArray(args)) return "fields";
      if (Object.keys(args).some(key => key !== "port")) return "fields";
      if (!Number.isSafeInteger(args.port) || args.port < 1 || args.port > 65535) return "fields";
      return null;
    },
    validate(args) { return this.validationIssue(args) === null; },
    async execute({ port }) {
      const running = RUNNING.get(port);
      if (!running) {
        const busy = await portAnswers(port);
        return { port, stopped: false, note: busy
          ? "Something is listening on this port, but DI did not start it and cannot stop it. Stop it where it was started, usually with Ctrl+C in that terminal."
          : "Nothing is running on this port." };
      }
      running.child.kill("SIGTERM");
      // SIGTERM lets a dev server clean up; SIGKILL only if it ignores that.
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (!running.child.killed && running.child.exitCode === null) running.child.kill("SIGKILL");
      RUNNING.delete(port);
      return { port, stopped: true, command: running.command };
    },
  }];
}

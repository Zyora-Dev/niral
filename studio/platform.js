import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function defaultDataDir(platform = process.platform, env = process.env) {
  if (platform === "win32") return join(env.LOCALAPPDATA || homedir(), "NiralStudio");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "Niral Studio");
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "niral-studio");
}

export function launchSpec(kind, target, platform = process.platform, env = process.env) {
  if (kind === "browser") {
    if (platform === "darwin") return { command: "open", args: [target] };
    if (platform === "win32") return { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:NIRAL_STUDIO_TARGET"], env: { ...env, NIRAL_STUDIO_TARGET: target } };
    return { command: "xdg-open", args: [target] };
  }
  if (!["vscode", "terminal"].includes(kind)) throw new Error("Unknown launcher.");
  if (platform === "darwin") return { command: "open", args: ["-a", kind === "vscode" ? "Visual Studio Code" : "Terminal", target] };
  if (platform === "win32") {
    if (kind === "terminal") return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", "Start-Process powershell.exe -WorkingDirectory $env:NIRAL_STUDIO_TARGET"],
      env: { ...env, NIRAL_STUDIO_TARGET: target },
    };
    const candidates = [join(env.LOCALAPPDATA || "", "Programs", "Microsoft VS Code", "Code.exe"), join(env.ProgramFiles || "C:\\Program Files", "Microsoft VS Code", "Code.exe")];
    const command = candidates.find(candidate => existsSync(candidate));
    if (!command) throw new Error("VS Code was not found in its standard installation directories.");
    return { command, args: [target] };
  }
  return kind === "vscode" ? { command: "code", args: [target] }
    : { command: "x-terminal-emulator", args: ["-e", env.SHELL || "/bin/sh", "-l"], cwd: target };
}

export function launch(kind, target) {
  const spec = launchSpec(kind, target);
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: "ignore", detached: true, shell: false });
    let settled = false;
    const done = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else { child.unref(); resolve(); }
    };
    const timer = setTimeout(() => done(), 500);
    child.once("error", error => done(new Error(`Cannot open ${kind}: ${error.message}. Check that its launcher is installed.`)));
    child.once("exit", code => done(code === 0 ? null : new Error(`${kind} launcher exited with code ${code}.`)));
  });
}
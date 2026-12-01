#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { startStudio, acquireLock } from "./server.js";
import { createAuth } from "./auth.js";
import { launch, defaultDataDir } from "./platform.js";

/** Read one line from the terminal without echoing it or storing it in history. */
function prompt(question, hidden = false) {
  return new Promise((resolveAnswer, reject) => {
    if (hidden && !process.stdin.isTTY) return reject(new Error("A terminal is required to enter a password."));
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = text => { if (!text.startsWith(question)) return; rl.output.write(question); };
    rl.question(question, answer => { rl.close(); if (hidden) process.stdout.write("\n"); resolveAnswer(answer); });
  });
}

const args = process.argv.slice(2);
let dataDir = defaultDataDir();
let port = 5188;
let open = true;
let reset = false;
let resetPassword = false;
try {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help") {
      console.log("niral-studio [--port 5188] [--data-dir PATH] [--no-open]\nniral-studio reset-password [--data-dir PATH]\nniral-studio reset-admin [--data-dir PATH]\nStop Studio first. reset-password keeps the username and all data; reset-admin\ndiscards the administrator entirely. Project files are preserved by both.");
      process.exit(0);
    } else if (arg === "--no-open") open = false;
    else if (arg === "reset-admin") reset = true;
    else if (arg === "reset-password") resetPassword = true;
    else if (["--port", "--data-dir"].includes(arg)) {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      if (arg === "--port") port = Number(value);
      else dataDir = resolve(value);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (resetPassword) {
    const lock = acquireLock(dataDir);
    try {
      const auth = createAuth(dataDir);
      if (!auth.username) throw new Error("No administrator exists yet. Start Studio to create one.");
      console.log(`Resetting the password for "${auth.username}". The username and saved data are unchanged.`);
      const password = await prompt("New password (at least 12 characters): ", true);
      if (await prompt("Confirm password: ", true) !== password) throw new Error("The passwords did not match. Nothing was changed.");
      auth.setPassword(password);
      console.log(`Password updated for "${auth.username}". All existing sessions were signed out. Start Studio and log in.`);
    } finally { lock.release(); }
  } else if (reset) {
    const lock = acquireLock(dataDir);
    try { createAuth(dataDir).reset(); console.log("Administrator reset. Start Studio to create a new administrator. Projects are unchanged."); }
    finally { lock.release(); }
  } else {
    let existing;
    try {
      const info = JSON.parse(readFileSync(join(dataDir, "studio.lock"), "utf8"));
      if (Number.isInteger(info.pid) && info.pid > 0) {
        process.kill(info.pid, 0);
        const url = new URL(info.url);
        if (url.hostname === "127.0.0.1" && url.protocol === "http:") existing = info.url;
      }
    } catch {}
    if (existing) {
      console.log(`Niral Studio is already running: ${existing}`);
      if (open) await launch("browser", existing);
    } else {
      const studio = await startStudio({ dataDir, port });
      console.log(`Niral Studio: ${studio.url}\nData: ${dataDir}\nPress Ctrl+C to stop Studio and its managed projects.`);
      for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => studio.close().then(() => process.exit(0)));
      if (open) await launch("browser", studio.url).catch(error => console.error(`${error.message}\nOpen the Studio URL above.`));
    }
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
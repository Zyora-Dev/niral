/**
 * Which secrets does this application need?
 *
 * The compiler already refuses to let client code read process.env
 * (NIRAL044), so every secret an app uses is named in a place the build can
 * see: `env("KEY")` inside a <server> block, or process.env.KEY in server-only
 * modules. Collecting those names turns a question people answer by deploying
 * and watching it fail into one the build can answer first.
 *
 * Names only. A value is never read, never written and never logged: knowing
 * an app wants STRIPE_KEY is useful, printing it is a leak.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, extname } from "node:path";

const SOURCE = new Set([".niral", ".nrs", ".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx"]);
const SKIP = /^(?:node_modules|dist|build|coverage|\.git|data|deploy)$/;

/** A name that could plausibly be an environment variable. */
const NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Names that are the platform's, not the application's.
 *
 * Reporting NODE_ENV as a missing secret trains people to ignore the report,
 * which costs more than the one real name it would have surfaced.
 */
const AMBIENT = new Set([
  "NODE_ENV", "PORT", "HOST", "HOME", "PATH", "PWD", "TMPDIR", "USER", "SHELL",
  "CI", "DEBUG", "TZ", "LANG", "TERM", "npm_lifecycle_event",
]);

/** Does the name suggest a credential rather than a setting? */
function looksSensitive(name) {
  return /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE|SALT|SIGNING|CERT|DSN|URL|URI|CONNECTION)(?:_|$)/.test(name);
}

/**
 * Every environment variable one file asks for.
 *
 * Both spellings are collected: `env("KEY")` is the ambient a <server> block
 * uses, and process.env.KEY is what a plain server module writes. Dynamic
 * access — env(name), process.env[key] — cannot be resolved at build time and
 * is reported separately rather than silently missed.
 */
export function scanSource(text) {
  const names = new Set();
  let dynamic = 0;

  for (const match of text.matchAll(/\benv\(\s*(["'`])([^"'`]+)\1/g)) {
    if (NAME.test(match[2])) names.add(match[2]);
  }
  for (const match of text.matchAll(/\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (NAME.test(match[1])) names.add(match[1]);
  }
  for (const match of text.matchAll(/\bprocess\.env\[\s*(["'`])([^"'`]+)\1\s*\]/g)) {
    if (NAME.test(match[2])) names.add(match[2]);
  }
  // Anything whose key is computed: counted, not named.
  for (const _ of text.matchAll(/\benv\(\s*[^"'`\s)]/g)) dynamic += 1;
  for (const _ of text.matchAll(/\bprocess\.env\[\s*[^"'`\]]/g)) dynamic += 1;

  return { names: [...names], dynamic };
}

/** Walk a project's source files, skipping what is not the user's code. */
function* sourceFiles(root, dir = root) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP.test(entry.name)) continue;
      yield* sourceFiles(root, full);
    } else if (entry.isFile() && SOURCE.has(extname(entry.name).toLowerCase())) {
      yield full;
    }
  }
}

/**
 * The secrets an application needs, and which of them are missing.
 *
 * `env` is the environment to check against, so a caller can test a
 * deployment's variables rather than the current process's.
 */
export function collectSecrets(root, env = process.env) {
  const required = new Map();
  let dynamic = 0;
  let scanned = 0;

  for (const file of sourceFiles(root)) {
    let text;
    try {
      if (statSync(file).size > 1024 * 1024) continue;
      text = readFileSync(file, "utf8");
    } catch { continue; }
    scanned += 1;
    const found = scanSource(text);
    dynamic += found.dynamic;
    for (const name of found.names) {
      if (AMBIENT.has(name)) continue;
      const where = required.get(name) ?? [];
      const location = relative(root, file);
      if (!where.includes(location)) where.push(location);
      required.set(name, where);
    }
  }

  const secrets = [...required.entries()]
    .map(([name, files]) => ({
      name,
      sensitive: looksSensitive(name),
      set: Object.hasOwn(env, name) && env[name] !== "",
      files: files.slice(0, 5),
    }))
    .sort((a, b) => Number(a.set) - Number(b.set) || a.name.localeCompare(b.name));

  return {
    scanned,
    secrets,
    missing: secrets.filter(secret => !secret.set).map(secret => secret.name),
    dynamic,
  };
}

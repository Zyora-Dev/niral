/**
 * niral doctor — diagnose the common "why won't it start / deploy" problems.
 *
 * Read-only apart from one probe file in data/ (written + deleted). Levels:
 *   ok    all good
 *   warn  works, but you'll regret it later (fix before production)
 *   fail  broken now — exit code 1
 */

import { existsSync, mkdirSync, writeFileSync, unlinkSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadHooks, checkRequiredEnv } from "./server/hooks.js";
import { migrationStatus } from "./server/migrate.js";

export async function runDoctor({ root, security = false } = {}) {
  const checks = [];
  const add = (level, name, detail = "") => checks.push({ level, name, detail });

  // Node version — node:sqlite + modern http APIs need 22+
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 22) add("ok", `node ${process.versions.node}`);
  else add("fail", `node ${process.versions.node}`, "niral needs Node 22+ (node:sqlite, http drain APIs) — upgrade node");

  // project structure
  if (existsSync(join(root, "routes"))) add("ok", "routes/ found");
  else {
    add("fail", "routes/ missing", "not a niral project? `niral create <name>` scaffolds one, or cd into your app");
    return finish(checks); // everything below assumes a project
  }

  // hooks.js loads cleanly (a syntax error here breaks EVERY request)
  if (existsSync(join(root, "hooks.js"))) {
    try {
      await loadHooks(root);
      add("ok", "hooks.js loads");
    } catch (e) {
      add("fail", "hooks.js is broken", `${e.message} — every request runs it, fix before starting`);
    }
  }

  // jobs.js loads cleanly (a broken one silently kills queue + cron)
  if (existsSync(join(root, "jobs.js"))) {
    try {
      await import("node:url").then(({ pathToFileURL }) => import(pathToFileURL(join(root, "jobs.js")).href));
      add("ok", "jobs.js loads");
    } catch (e) {
      add("fail", "jobs.js is broken", `${e.message} — queue + cron will not run`);
    }
  }

  // declared env vars (hooks.js `export const env = [...]`)
  const { missing, declared } = await checkRequiredEnv(root);
  if (declared > 0) {
    if (missing.length === 0) add("ok", `env: all ${declared} declared variable(s) set`);
    else add("warn", `env: missing ${missing.join(", ")}`, "declared in hooks.js — production refuses to boot without them");
  }

  // secrets hygiene — .gitignore must keep env files out of git
  const gi = join(root, ".gitignore");
  if (existsSync(gi) && /(^|\n)\s*\*?\.env/.test(readFileSync(gi, "utf8"))) add("ok", ".gitignore covers env files");
  else add("warn", ".gitignore does not cover .env", "add `.env` + `*.env` so secrets never enter git");

  // session secret — without it every restart logs everyone out
  if (process.env.NIRAL_SECRET) add("ok", "NIRAL_SECRET set");
  else add("warn", "NIRAL_SECRET not set", "sessions sign with a random secret — every restart logs everyone out; required in production");

  // data/ must be writable (sessions, jobs, sqlite live here)
  try {
    mkdirSync(join(root, "data"), { recursive: true });
    const probe = join(root, "data", ".niral-doctor");
    writeFileSync(probe, "ok");
    unlinkSync(probe);
    add("ok", "data/ writable");
  } catch (e) {
    add("fail", "data/ not writable", `${e.message} — sessions, jobs and sqlite need it`);
  }

  // pending migrations — prod applies them at boot, but surprises are bad
  if (existsSync(join(root, "migrations"))) {
    try {
      const st = migrationStatus({ projectDir: root });
      const pending = st.files.length - st.applied.length;
      if (pending === 0) add("ok", `migrations: ${st.applied.length}/${st.files.length} applied`);
      else add("warn", `migrations: ${pending} pending`, "`niral migrate` applies them now (they also auto-run at boot)");
    } catch (e) {
      add("fail", "migrations broken", e.message);
    }
  }

  // production release present?
  const current = join(root, "dist", "current");
  if (existsSync(current)) {
    try {
      const manifest = JSON.parse(readFileSync(join(current, "manifest.json"), "utf8"));
      add("ok", `production release ${manifest.hash}`);
    } catch {
      add("fail", "dist/current has no readable manifest", "re-run `niral build`");
    }
  } else if (readdirSync(root).includes("dist")) {
    add("warn", "dist/ exists but no current release", "run `niral build`");
  }

  // The secrets this app asks for, and whether they are here. The compiler
  // already refuses to let client code read process.env, so every secret is
  // named somewhere the build can see — which makes "it worked locally" a
  // question answerable before deploying rather than after.
  try {
    const { collectSecrets } = await import("./secrets.js");
    const found = collectSecrets(root);
    if (found.secrets.length === 0) {
      add("ok", "no environment variables required");
    } else if (found.missing.length === 0) {
      add("ok", `${found.secrets.length} environment variable${found.secrets.length === 1 ? "" : "s"} required, all set`);
    } else {
      // Names only. Knowing the app wants STRIPE_KEY is useful; printing its
      // value into a terminal, a CI log or a screenshot is a leak.
      add("fail", `${found.missing.length} required environment variable${found.missing.length === 1 ? "" : "s"} not set`,
        `${found.missing.join(", ")} — set ${found.missing.length === 1 ? "it" : "them"} before starting`);
    }
    if (found.dynamic > 0) {
      add("warn", `${found.dynamic} environment variable${found.dynamic === 1 ? "" : "s"} read by a computed name`,
        "those cannot be checked ahead of time; a missing one will surface at runtime");
    }
  } catch { /* a project that cannot be scanned is not a failing doctor run */ }

  // deeper security audit — `niral doctor --security`
  if (security) {
    // Shield on?
    if (process.env.NIRAL_SHIELD === "off") add("warn", "Shield is disabled (NIRAL_SHIELD=off)", "intrusion detection + bans are off");
    else add("ok", "Shield enabled (intrusion detection + bans active in production)");

    // behind a proxy without trust-proxy → bans would target the proxy's IP
    if (process.env.NIRAL_TRUST_PROXY === "loopback") {
      add("ok", "NIRAL_TRUST_PROXY=loopback (only local proxy headers trusted)", "nginx must overwrite X-Forwarded-For with a verified visitor IP");
    } else if (process.env.NIRAL_TRUST_PROXY === "1") {
      add("warn", "NIRAL_TRUST_PROXY=1 trusts every peer", "prefer loopback behind local nginx; untrusted clients must not reach an app that trusts their forwarding headers");
    } else {
      add("warn", "NIRAL_TRUST_PROXY not configured", "behind local nginx use NIRAL_TRUST_PROXY=loopback and overwrite X-Forwarded-For with a verified visitor IP so bans do not target the shared proxy");
    }

    // secure cookies in production
    if (process.env.NIRAL_SECURE !== "1") add("warn", "NIRAL_SECURE not set", "set NIRAL_SECURE=1 behind HTTPS so session cookies are Secure");
    else add("ok", "NIRAL_SECURE=1 (session cookies marked Secure)");

    // owner alerting
    if (!process.env.NIRAL_ALERT_TO || !process.env.NIRAL_SMTP_URL) {
      add("warn", "no security alerts configured", "set NIRAL_SMTP_URL + NIRAL_ALERT_TO to be mailed on bans / lockdown / tampering");
    } else add("ok", "security alerts wired (mail on ban / lockdown / tampering)");

    // integrity manifest present in the current release
    if (existsSync(current) && !existsSync(join(current, "integrity.json"))) {
      add("warn", "release has no integrity manifest", "rebuild with this version so tamper detection works");
    } else if (existsSync(current)) add("ok", "release carries an integrity manifest (tamper detection on)");

    // auto-rollback
    if (process.env.NIRAL_AUTO_ROLLBACK !== "1") add("warn", "auto-rollback off", "set NIRAL_AUTO_ROLLBACK=1 to auto-revert a tampered release");
    else add("ok", "NIRAL_AUTO_ROLLBACK=1 (tampered release auto-reverts)");

    // audit chain intact
    try {
      const { verifyAuditChain } = await import("./server/shield.js");
      const v = verifyAuditChain(join(root, "data"));
      if (v.ok) add("ok", `Shield audit log intact (${v.entries} event(s), tamper-evident)`);
      else add("fail", `Shield audit log BROKEN at entry ${v.brokenAt}`, "the security log was altered — investigate");
    } catch { /* shield module unavailable */ }
  }

  return finish(checks);
}

function finish(checks) {
  return { checks, ok: !checks.some((c) => c.level === "fail") };
}

const GLYPH = { ok: "✓", warn: "!", fail: "✗" };

export function formatDoctor({ checks, ok }, root) {
  const lines = [`niral doctor · ${root}`, ""];
  for (const c of checks) {
    lines.push(`  ${GLYPH[c.level]} ${c.name}${c.detail ? `\n      ${c.detail}` : ""}`);
  }
  const warns = checks.filter((c) => c.level === "warn").length;
  const fails = checks.filter((c) => c.level === "fail").length;
  lines.push("", ok ? `healthy${warns ? ` — ${warns} warning(s) to fix before production` : ""}` : `${fails} problem(s) found`);
  return lines.join("\n");
}

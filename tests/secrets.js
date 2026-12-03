import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The secrets an application needs, found before it is deployed.
 *
 * The value of this is entirely in precision: a report that names PORT as a
 * missing secret gets ignored, and an ignored report is worse than none.
 */
export function registerSecretsTests(test) {
  test("secrets: every spelling of an environment read is found", async () => {
    const { scanSource } = await import("../src/secrets.js");
    const found = scanSource(`
      const a = env("STRIPE_KEY");
      const b = process.env.SESSION_SECRET;
      const c = process.env["SMTP_PASSWORD"];
      const d = env('DATABASE_URL');
    `);
    assert.deepEqual(found.names.sort(), ["DATABASE_URL", "SESSION_SECRET", "SMTP_PASSWORD", "STRIPE_KEY"]);
    assert.equal(found.dynamic, 0);
  });

  test("secrets: a computed name is counted, not guessed at", async () => {
    const { scanSource } = await import("../src/secrets.js");
    const found = scanSource('const a = env(name); const b = process.env[key]; const c = env("REAL_KEY");');
    assert.deepEqual(found.names, ["REAL_KEY"]);
    assert.equal(found.dynamic, 2, "both dynamic reads are reported as unresolvable");
  });

  test("secrets: the platform's own variables are not the application's", async () => {
    const { collectSecrets } = await import("../src/secrets.js");
    const dir = mkdtempSync(join(tmpdir(), "niral-secrets-"));
    writeFileSync(join(dir, "server.js"), 'env("PORT"); env("NODE_ENV"); env("STRIPE_KEY");');
    const found = collectSecrets(dir, {});
    assert.deepEqual(found.secrets.map((s) => s.name), ["STRIPE_KEY"]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("secrets: what is set and what is missing are distinguished", async () => {
    const { collectSecrets } = await import("../src/secrets.js");
    const dir = mkdtempSync(join(tmpdir(), "niral-secrets-"));
    writeFileSync(join(dir, "a.js"), 'env("PRESENT_KEY"); env("ABSENT_KEY");');
    const found = collectSecrets(dir, { PRESENT_KEY: "value" });
    assert.deepEqual(found.missing, ["ABSENT_KEY"]);
    assert.equal(found.secrets.find((s) => s.name === "PRESENT_KEY").set, true);
    // An empty string is not a value: it is the shape of a forgotten variable.
    assert.deepEqual(collectSecrets(dir, { PRESENT_KEY: "", ABSENT_KEY: "x" }).missing, ["PRESENT_KEY"]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("secrets: a credential reads differently from a setting", async () => {
    const { collectSecrets } = await import("../src/secrets.js");
    const dir = mkdtempSync(join(tmpdir(), "niral-secrets-"));
    writeFileSync(join(dir, "a.js"), 'env("STRIPE_SECRET_KEY"); env("DATABASE_URL"); env("FEATURE_FLAGS");');
    const byName = Object.fromEntries(collectSecrets(dir, {}).secrets.map((s) => [s.name, s.sensitive]));
    assert.equal(byName.STRIPE_SECRET_KEY, true);
    assert.equal(byName.DATABASE_URL, true);
    assert.equal(byName.FEATURE_FLAGS, false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("secrets: no value is ever read or reported", async () => {
    const { collectSecrets } = await import("../src/secrets.js");
    const dir = mkdtempSync(join(tmpdir(), "niral-secrets-"));
    writeFileSync(join(dir, "a.js"), 'env("STRIPE_KEY");');
    const found = collectSecrets(dir, { STRIPE_KEY: "sk-live-do-not-print-this" });
    assert.equal(JSON.stringify(found).includes("sk-live-do-not-print-this"), false,
      "a report that carries the value is a leak, not a check");
    rmSync(dir, { recursive: true, force: true });
  });

  test("secrets: build output and dependencies are not the user's code", async () => {
    const { collectSecrets } = await import("../src/secrets.js");
    const dir = mkdtempSync(join(tmpdir(), "niral-secrets-"));
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "dep.js"), 'env("DEP_KEY");');
    writeFileSync(join(dir, "dist", "bundle.js"), 'env("BUILT_KEY");');
    writeFileSync(join(dir, "app.js"), 'env("APP_KEY");');
    assert.deepEqual(collectSecrets(dir, {}).secrets.map((s) => s.name), ["APP_KEY"]);
    rmSync(dir, { recursive: true, force: true });
  });
}

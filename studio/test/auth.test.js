import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuth } from "../auth.js";

test("password reset keeps the username and account data but signs every session out", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-auth-password-"));
  try {
    const auth = createAuth(dir);
    assert.throws(() => auth.setPassword("long-enough-password"), /No administrator exists/);
    const cookie = auth.setup(auth.setupToken, "vasanth", "first-password-1");
    assert.equal(auth.username, "vasanth");

    assert.throws(() => auth.setPassword("short"), /at least 12 characters/);
    assert.ok(auth.user(cookie), "a rejected reset must not sign anyone out");

    assert.equal(auth.setPassword("second-password-1"), "vasanth");
    assert.equal(auth.username, "vasanth", "the username is kept so per-account data stays reachable");
    assert.equal(auth.user(cookie), null, "existing sessions are revoked");
    assert.throws(() => auth.login("vasanth", "first-password-1"));
    assert.ok(auth.user(auth.login("vasanth", "second-password-1")));
    assert.equal(readFileSync(join(dir, "auth.json"), "utf8").includes("second-password-1"), false);

    // Unlike reset-admin, the signing secret survives, so setup stays closed.
    const reopened = createAuth(dir);
    assert.equal(reopened.needsSetup, false);
    assert.equal(reopened.username, "vasanth");
    assert.ok(reopened.user(reopened.login("vasanth", "second-password-1")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("one-time setup, persistent login, revocation and recovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-auth-"));
  try {
    const auth = createAuth(dir);
    assert.equal(auth.needsSetup, true);
    assert.throws(() => auth.setup("wrong", "admin", "long-password-123"));
    assert.throws(() => auth.setup(auth.setupToken, "admin", "short"));
    const token = auth.setupToken;
    const cookie = auth.setup(token, "admin", "long-password-123");
    assert.deepEqual(auth.user(cookie), { username: "admin" });
    assert.equal(auth.setupToken, null);
    assert.throws(() => auth.setup(token, "other", "long-password-123"));
    assert.equal(readFileSync(join(dir, "auth.json"), "utf8").includes("long-password-123"), false);
    const reopened = createAuth(dir);
    assert.deepEqual(reopened.user(cookie), { username: "admin" });
    assert.equal(reopened.user(cookie + "tampered"), null);
    reopened.logout(cookie);
    assert.equal(reopened.user(cookie), null);
    assert.throws(() => reopened.login("admin", "incorrect-password"));
    const session = reopened.login("admin", "long-password-123");
    assert.ok(reopened.user(session));
    reopened.reset();
    assert.equal(reopened.user(session), null);
    assert.equal(reopened.needsSetup, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("login attempts are throttled", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-auth-"));
  try {
    const auth = createAuth(dir);
    auth.setup(auth.setupToken, "admin", "long-password-123");
    for (let attempt = 0; attempt < 5; attempt++) assert.throws(() => auth.login("admin", "bad"));
    assert.throws(() => auth.login("admin", "long-password-123"), /Too many attempts/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { hashPassword, verifyPassword, signSession, verifySession } from "./framework.js";

const digest = value => createHash("sha256").update(value).digest("hex");
const equal = (left, right) => typeof left === "string" && typeof right === "string"
  && timingSafeEqual(Buffer.from(digest(left)), Buffer.from(digest(right)));

export function privateWrite(file, value) {
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}

export function createAuth(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, "auth.json");
  let state;
  try { state = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    state = { secret: randomBytes(32).toString("hex"), admin: null, sessions: {} };
  }
  const setupToken = randomBytes(32).toString("base64url");
  const save = () => privateWrite(file, state);
  let failures = 0;
  let blockedUntil = 0;

  function issue() {
    const id = randomBytes(32).toString("base64url");
    const now = Date.now();
    state.sessions = Object.fromEntries(Object.entries(state.sessions).filter(([, expiry]) => expiry > now));
    const entries = Object.keys(state.sessions);
    if (entries.length >= 32) delete state.sessions[entries[0]];
    state.sessions[digest(id)] = now + 7 * 86400_000;
    save();
    return signSession({ id }, state.secret);
  }

  return {
    get needsSetup() { return !state.admin; },
    get setupToken() { return state.admin ? null : setupToken; },
    setup(token, username, password) {
      if (state.admin || !equal(token, setupToken)) throw new Error("Setup is unavailable or the setup token is invalid.");
      if (typeof username !== "string" || !/^[a-zA-Z0-9_.-]{1,64}$/.test(username)) throw new Error("Use 1-64 letters, numbers, dots, underscores or hyphens for the username.");
      if (typeof password !== "string" || password.length < 12) throw new Error("Use a password with at least 12 characters.");
      state.admin = { username, passwordHash: hashPassword(password) };
      return issue();
    },
    login(username, password) {
      if (Date.now() < blockedUntil) throw new Error("Too many attempts. Try again in one minute.");
      const valid = state.admin && verifyPassword(password, state.admin.passwordHash) && equal(username, state.admin.username);
      if (!valid) {
        failures++;
        if (failures >= 5) { blockedUntil = Date.now() + 60_000; failures = 0; }
        throw new Error("Invalid username or password.");
      }
      failures = 0;
      return issue();
    },
    user(value) {
      const session = verifySession(value, state.secret);
      if (!session?.id || !state.admin || !(state.sessions[digest(session.id)] > Date.now())) return null;
      return { username: state.admin.username };
    },
    logout(value) {
      const session = verifySession(value, state.secret);
      if (session?.id) { delete state.sessions[digest(session.id)]; save(); }
    },
    get username() { return state.admin?.username ?? null; },
    setPassword(password) {
      if (!state.admin) throw new Error("No administrator exists yet. Start Studio to create one.");
      if (typeof password !== "string" || password.length < 12) throw new Error("Use a password with at least 12 characters.");
      // Keep the username so per-account data stays reachable, but revoke every
      // existing session: a forgotten password may mean a borrowed browser.
      state.admin = { ...state.admin, passwordHash: hashPassword(password) };
      state.sessions = {};
      save();
      return state.admin.username;
    },
    reset() {
      state = { secret: randomBytes(32).toString("hex"), admin: null, sessions: {} };
      save();
    },
  };
}
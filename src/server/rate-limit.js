/**
 * Niral server — per-caller request limits.
 *
 *   limit("login", 5, 60)        // five attempts a minute, per caller
 *   limit("api", 100, 60, user.id)
 *
 * Throws when the caller is over, so a route reads as a guard at the top
 * rather than a branch wrapped around the work. The error carries how long
 * to wait, which is what a client needs to back off rather than hammer.
 *
 * Shield already bans the obviously hostile. This is the other half: an
 * honest caller looping too fast, a form submitted twice, a script with no
 * delay. Those should be slowed, not banned.
 *
 * Counters live in this process and reset when it does. A limit that
 * survives a restart needs a datastore, and a datastore on the hot path of
 * every request is a worse trade than a window occasionally starting over.
 */

const MAX_KEYS = 20_000;

/** key → { count, resetAt } */
const windows = new Map();

/** An error a route can let through: the server turns it into a 429. */
export class RateLimited extends Error {
  constructor(bucket, retryAfterSeconds) {
    super(`Too many requests. Try again in ${retryAfterSeconds}s.`);
    this.name = "RateLimited";
    this.status = 429;
    this.bucket = bucket;
    this.retryAfter = retryAfterSeconds;
  }
}

/** Drop windows that have closed, oldest first if the map is over its bound. */
function evict(now) {
  for (const [key, window] of windows) {
    if (window.resetAt <= now) windows.delete(key);
  }
  while (windows.size > MAX_KEYS) {
    const oldest = windows.keys().next();
    if (oldest.done) break;
    windows.delete(oldest.value);
  }
}

/**
 * Count one request against a bucket, and throw if it is over.
 *
 * `who` identifies the caller: a user id when there is one, otherwise the
 * address. Leaving it out limits the bucket globally, which is right for
 * something like an outbound API that has its own quota.
 */
export function limit(bucket, max, seconds, who = "") {
  if (typeof bucket !== "string" || !bucket) throw new Error("limit: a bucket name is required");
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("limit: max must be a positive whole number");
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("limit: seconds must be greater than zero");

  const now = Date.now();
  const key = `${bucket}:${who}`;
  const window = windows.get(key);

  if (!window || window.resetAt <= now) {
    windows.set(key, { count: 1, resetAt: now + seconds * 1000 });
    if (windows.size > MAX_KEYS) evict(now);
    return { bucket, remaining: max - 1, resetAt: now + seconds * 1000 };
  }

  if (window.count >= max) {
    throw new RateLimited(bucket, Math.max(1, Math.ceil((window.resetAt - now) / 1000)));
  }

  window.count += 1;
  return { bucket, remaining: max - window.count, resetAt: window.resetAt };
}

/**
 * Ask without counting.
 *
 * For showing someone how many attempts they have left without spending one
 * of them.
 */
limit.check = function check(bucket, max, seconds, who = "") {
  const now = Date.now();
  const window = windows.get(`${bucket}:${who}`);
  if (!window || window.resetAt <= now) return { allowed: true, remaining: max, resetAt: now + seconds * 1000 };
  return {
    allowed: window.count < max,
    remaining: Math.max(0, max - window.count),
    resetAt: window.resetAt,
  };
};

/**
 * Forget a caller's count.
 *
 * A successful login should clear the failed-attempt counter, or the person
 * who finally got their password right is still locked out.
 */
limit.reset = function reset(bucket, who = "") {
  windows.delete(`${bucket}:${who}`);
};

/** What is being tracked. For doctor and tests. */
limit.stats = function stats() {
  const now = Date.now();
  let active = 0;
  for (const window of windows.values()) if (window.resetAt > now) active += 1;
  return { tracked: windows.size, active };
};

/** Empty every window. Tests use this between cases. */
limit.clear = function clear() {
  windows.clear();
};

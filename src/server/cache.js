/**
 * Niral server — caching, in memory and across a cluster.
 *
 *   const posts = await cache("home:posts", 60, () => sql`select ...`)
 *
 * The signature is deliberate: a key, how long it stays fresh, and the work
 * to do when it is not. Caching that needs three calls to express gets
 * skipped on the paths that most need it.
 *
 * Entries live in this process. A cluster shares invalidation over the
 * backplane, so `cache.clear(key)` on one node clears every node — the
 * alternative is a stale page served by whichever machine answered.
 *
 * Nothing persists across a restart. A cache that survives one is a database
 * nobody is maintaining.
 */

const DEFAULT_MAX = 5000;

const entries = new Map();
let maxEntries = DEFAULT_MAX;

/**
 * The cluster backplane, when one is running.
 *
 * It is handed in by the server rather than imported, because a cache that
 * opened its own database connection would be a second, invisible pool.
 */
let backplane = null;

/** Remove what has expired, and the oldest if the cache is over its limit. */
function evict(now) {
  for (const [key, entry] of entries) {
    if (entry.expires <= now) entries.delete(key);
  }
  // Map preserves insertion order, so the front is the least recently set.
  while (entries.size > maxEntries) {
    const oldest = entries.keys().next();
    if (oldest.done) break;
    entries.delete(oldest.value);
  }
}

/** Clear here, without telling anyone else: used when a peer tells us to. */
function clearLocal(key) {
  if (key === undefined) { entries.clear(); return; }
  if (typeof key === "string" && key.endsWith("*")) {
    const prefix = key.slice(0, -1);
    for (const existing of entries.keys()) {
      if (existing.startsWith(prefix)) entries.delete(existing);
    }
    return;
  }
  entries.delete(key);
}

/**
 * Join a cluster, so clearing on one node clears on all of them.
 *
 * Called once by the server when the backplane is up. Without it the cache
 * still works; it simply does not coordinate, which is correct for one node.
 */
export function attachCacheBackplane(channel) {
  backplane = channel ?? null;
}

/** Apply a clear that arrived from another node. */
export function applyRemoteClear(key) {
  clearLocal(key);
}

/**
 * Read through the cache.
 *
 * `seconds` of 0 computes every time, which is how a caller turns caching off
 * without removing the call. A rejected `compute` is never stored: an error
 * cached for a minute is a minute of errors.
 *
 * Concurrent callers for a cold key share one computation rather than each
 * starting their own, because the moment a popular key expires is exactly
 * when the work must not be done a hundred times at once.
 */
export async function cache(key, seconds, compute) {
  if (typeof key !== "string" || !key) throw new Error("cache: a string key is required");
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error("cache: seconds must be zero or more");
  if (typeof compute !== "function") throw new Error("cache: a function to compute the value is required");

  const now = Date.now();
  const existing = entries.get(key);

  if (existing && existing.expires > now) {
    // A value still being computed is awaited rather than recomputed.
    return existing.pending ?? existing.value;
  }

  if (seconds === 0) return compute();

  const pending = Promise.resolve().then(compute);
  entries.set(key, { pending, value: undefined, expires: now + seconds * 1000 });

  try {
    const value = await pending;
    const entry = entries.get(key);
    // A clear during the computation wins: the caller asked for it after the
    // work started, so the result is already known to be stale.
    if (entry?.pending === pending) entries.set(key, { pending: null, value, expires: now + seconds * 1000 });
    evict(Date.now());
    return value;
  } catch (error) {
    const entry = entries.get(key);
    if (entry?.pending === pending) entries.delete(key);
    throw error;
  }
}

/**
 * Forget a key, a prefix (`"user:*"`), or everything.
 *
 * Every node in a cluster forgets it too. A write that invalidates on one
 * machine and not the others is worse than no cache at all, because the
 * staleness depends on which node answered.
 */
cache.clear = function clear(key) {
  clearLocal(key);
  // Tell the other nodes. A write that invalidates here and nowhere else
  // leaves the staleness depending on which machine answered the next request.
  try { backplane?.publish({ kind: "cache:clear", key }); }
  catch { /* a backplane that is down must not fail the write that cleared */ }
};

/** What is held right now. For `niral doctor` and tests, not for hot paths. */
cache.stats = function stats() {
  const now = Date.now();
  let live = 0;
  for (const entry of entries.values()) if (entry.expires > now) live += 1;
  return { entries: entries.size, live, maxEntries };
};

/** Bound the cache. A process that caches without a ceiling eventually dies. */
cache.configure = function configure({ max } = {}) {
  if (Number.isSafeInteger(max) && max > 0) maxEntries = max;
  evict(Date.now());
};

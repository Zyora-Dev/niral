import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";

/**
 * Caching, search, storage and rate limiting.
 *
 * Each of these fails quietly when it is wrong: a cache that never expires, a
 * search that silently finds nothing, a signed URL carrying the secret, a
 * limit that counts every caller together. The tests assert the failure mode
 * rather than only the happy path.
 */
export function registerCapabilityTests(test) {
  test("cache: a value is computed once and then reused", async () => {
    const { cache } = await import("../src/server/cache.js");
    cache.clear();
    let computed = 0;
    const work = () => { computed += 1; return "value"; };
    assert.equal(await cache("k", 60, work), "value");
    assert.equal(await cache("k", 60, work), "value");
    assert.equal(computed, 1, "the second read must not recompute");
  });

  test("cache: concurrent readers of a cold key share one computation", async () => {
    const { cache } = await import("../src/server/cache.js");
    cache.clear();
    let computed = 0;
    const slow = async () => { computed += 1; await new Promise(r => setTimeout(r, 20)); return "once"; };
    const all = await Promise.all([cache("hot", 60, slow), cache("hot", 60, slow), cache("hot", 60, slow)]);
    assert.deepEqual(all, ["once", "once", "once"]);
    assert.equal(computed, 1, "the moment a popular key expires must not start three computations");
  });

  test("cache: a failed computation is not cached", async () => {
    const { cache } = await import("../src/server/cache.js");
    cache.clear();
    await assert.rejects(cache("bad", 60, () => { throw new Error("boom"); }));
    assert.equal(await cache("bad", 60, () => "recovered"), "recovered",
      "an error cached for a minute is a minute of errors");
  });

  test("cache: clearing forgets a key, a prefix, or everything", async () => {
    const { cache } = await import("../src/server/cache.js");
    cache.clear();
    await cache("user:1", 60, () => "a");
    await cache("user:2", 60, () => "b");
    await cache("post:1", 60, () => "c");
    cache.clear("user:*");
    assert.equal(cache.stats().live, 1, "only the post should remain");
    cache.clear();
    assert.equal(cache.stats().live, 0);
  });

  test("cache: zero seconds computes every time", async () => {
    const { cache } = await import("../src/server/cache.js");
    cache.clear();
    let computed = 0;
    await cache("off", 0, () => { computed += 1; });
    await cache("off", 0, () => { computed += 1; });
    assert.equal(computed, 2);
  });

  test("search: words are found, and absent words are not", async () => {
    const { search } = await import("../src/server/search.js");
    const dir = mkdtempSync(join(tmpdir(), "niral-search-"));
    search.configure({ path: join(dir, "test.db") });
    await search.index("docs", { id: 1, title: "The compiler", body: "Compiler-first components." });
    await search.index("docs", { id: 2, title: "Deployment", body: "Deploy to your own server." });

    assert.equal((await search("docs", "compiler")).length, 1);
    assert.equal((await search("docs", "deploy")).length, 1);
    assert.equal((await search("docs", "nothing here at all")).length, 0);
    rmSync(dir, { recursive: true, force: true });
  });

  test("search: every word must appear, not any of them", async () => {
    const { search } = await import("../src/server/search.js");
    const dir = mkdtempSync(join(tmpdir(), "niral-search-"));
    search.configure({ path: join(dir, "test.db") });
    await search.index("docs", { id: 1, title: "A", body: "compiler and reactivity" });
    await search.index("docs", { id: 2, title: "B", body: "compiler only" });
    // Searching two words and getting back documents with either is rarely
    // what was meant.
    assert.equal((await search("docs", "compiler reactivity")).length, 1);
    rmSync(dir, { recursive: true, force: true });
  });

  test("search: indexing the same id twice replaces rather than duplicates", async () => {
    const { search } = await import("../src/server/search.js");
    const dir = mkdtempSync(join(tmpdir(), "niral-search-"));
    search.configure({ path: join(dir, "test.db") });
    await search.index("docs", { id: 7, title: "First", body: "original text" });
    await search.index("docs", { id: 7, title: "Second", body: "original text" });
    assert.equal(search.stats("docs").documents, 1);
    assert.equal((await search("docs", "original"))[0].title, "Second");
    rmSync(dir, { recursive: true, force: true });
  });

  test("search: a query full of operators is a query, not a syntax error", async () => {
    const { search } = await import("../src/server/search.js");
    const dir = mkdtempSync(join(tmpdir(), "niral-search-"));
    search.configure({ path: join(dir, "test.db") });
    await search.index("docs", { id: 1, title: "C++ guide", body: "about c++ and other things" });
    for (const query of ['"unclosed', "AND OR NOT", "* ( )", ""]) {
      assert.doesNotReject(search("docs", query), `threw on: ${query}`);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("storage: a signed URL carries a signature and never the secret", async () => {
    const { signedUrl, storageConfigured } = await import("../src/server/storage.js");
    const env = {
      NIRAL_STORAGE_BUCKET: "bucket", NIRAL_STORAGE_ENDPOINT: "https://s3.example.com",
      NIRAL_STORAGE_KEY: "AKIAEXAMPLE", NIRAL_STORAGE_SECRET: "the-secret-value", NIRAL_STORAGE_REGION: "us-east-1",
    };
    const url = signedUrl("avatars/1.png", 300, { env });
    assert.match(url, /X-Amz-Signature=[a-f0-9]{64}/);
    assert.match(url, /X-Amz-Expires=300/);
    assert.equal(url.includes("the-secret-value"), false, "a URL that carries the secret is not a signed URL");
    assert.equal(storageConfigured(env), true);
    assert.equal(storageConfigured({}), false);
  });

  test("storage: a key cannot escape the bucket", async () => {
    const { signedUrl } = await import("../src/server/storage.js");
    const env = {
      NIRAL_STORAGE_BUCKET: "bucket", NIRAL_STORAGE_ENDPOINT: "https://s3.example.com",
      NIRAL_STORAGE_KEY: "k", NIRAL_STORAGE_SECRET: "s",
    };
    for (const key of ["../other-bucket/file", "a/../../escape", ""]) {
      assert.throws(() => signedUrl(key, 60, { env }), /invalid object key/);
    }
  });

  test("storage: an unconfigured call says what is missing", async () => {
    const { signedUrl } = await import("../src/server/storage.js");
    assert.throws(() => signedUrl("a.png", 60, { env: {} }), /NIRAL_STORAGE_BUCKET/);
  });

  test("limit: a caller over the line is refused, others are not", async () => {
    const { limit, RateLimited } = await import("../src/server/rate-limit.js");
    limit.clear();
    for (let attempt = 0; attempt < 3; attempt += 1) limit("login", 3, 60, "caller-a");
    assert.throws(() => limit("login", 3, 60, "caller-a"), RateLimited);
    assert.doesNotThrow(() => limit("login", 3, 60, "caller-b"),
      "limiting one caller must not limit everyone");
  });

  test("limit: the error says how long to wait", async () => {
    const { limit } = await import("../src/server/rate-limit.js");
    limit.clear();
    limit("api", 1, 60, "x");
    try {
      limit("api", 1, 60, "x");
      assert.fail("expected a refusal");
    } catch (error) {
      assert.equal(error.status, 429);
      assert.equal(error.retryAfter > 0 && error.retryAfter <= 60, true);
    }
  });

  test("limit: checking does not spend an attempt", async () => {
    const { limit } = await import("../src/server/rate-limit.js");
    limit.clear();
    limit("x", 2, 60, "me");
    assert.equal(limit.check("x", 2, 60, "me").remaining, 1);
    assert.equal(limit.check("x", 2, 60, "me").remaining, 1, "checking twice must not count twice");
  });

  test("limit: a reset clears the counter, so a success forgives the failures", async () => {
    const { limit } = await import("../src/server/rate-limit.js");
    limit.clear();
    limit("login", 1, 60, "user");
    assert.throws(() => limit("login", 1, 60, "user"));
    limit.reset("login", "user");
    assert.doesNotThrow(() => limit("login", 1, 60, "user"));
  });

  test("limit: a window that has closed starts again", async () => {
    const { limit } = await import("../src/server/rate-limit.js");
    limit.clear();
    limit("short", 1, 0.05, "me");
    assert.throws(() => limit("short", 1, 0.05, "me"));
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.doesNotThrow(() => limit("short", 1, 0.05, "me"));
  });
}

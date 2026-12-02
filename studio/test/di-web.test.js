import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { extractStructured } from "../di-web.js";
import { extractDocument } from "../../src/di/html.js";
import { createWebTools } from "../di-web.js";

function fixture(pages, lookupImpl = async () => [{ address: "93.184.216.34", family: 4 }]) {
  const requests = [];
  const tools = createWebTools({ lookupImpl, requestImpl(url, options, callback) {
    requests.push({ url: url.href, options });
    options.lookup(url.hostname, {}, (error, address) => { assert.equal(error, null); assert.equal(address, "93.184.216.34"); });
    const request = new EventEmitter();
    request.end = () => queueMicrotask(() => {
      const page = pages.shift();
      assert.ok(page, "unexpected web request");
      const response = new PassThrough();
      response.statusCode = page.status || 200;
      response.headers = { "content-type": "text/html", ...page.headers };
      callback(response);
      response.end(page.body || "");
    });
    return request;
  } });
  return { search: tools[0], page: tools[1], requests };
}

test("web fetch extracts text and image sources without scripts or credentials", async () => {
  const { page, requests } = fixture([{ body: '<title>Photos</title><script>privateScript()</script><nav>Navigation</nav><main><h1>Photo</h1><p>Credit &amp; license</p><a href="/license">License</a><img src="https://images.unsplash.com/photo-example" alt="Mountains"><img src="http://127.0.0.1/private"><form>Private form</form></main>' }]);
  const result = await page.execute({ url: "https://example.com/photos" });
  assert.equal(result.untrusted, true);
  assert.equal(result.title, "Photos");
  assert.match(result.text, /Credit & license/);
  assert.doesNotMatch(result.text, /privateScript|Navigation|Private form/);
  assert.equal(result.links[0].url, "https://example.com/license");
  assert.deepEqual(result.images, [{ url: "https://images.unsplash.com/photo-example", alt: "Mountains", sourcePage: "https://example.com/photos" }]);
  assert.deepEqual(Object.keys(requests[0].options.headers).sort(), ["accept", "accept-encoding", "user-agent"]);
});

test("web tools block private IPs, encoded addresses, credentials, ports and mixed DNS", async () => {
  const { page, requests } = fixture([]);
  for (const url of ["http://localhost/", "http://127.1/", "http://2130706433/", "http://169.254.169.254/", "http://10.0.0.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[2002:7f00:1::]/", "https://example.com:8443/", "https://user:secret@example.com/", "file:///etc/passwd"]) {
    assert.match((await page.execute({ url })).error, /Only public/, url);
  }
  assert.equal(requests.length, 0);
  const mixed = fixture([], async () => [{ address: "93.184.216.34", family: 4 }, { address: "192.168.1.1", family: 4 }]);
  assert.match((await mixed.page.execute({ url: "https://example.com/" })).error, /Only public/);
  assert.equal(mixed.requests.length, 0);
});

test("web redirects revalidate DNS, reject private targets and stop redirect loops", async () => {
  const safe = fixture([{ status: 302, headers: { location: "/next" } }, { body: "<p>Destination</p>" }]);
  assert.equal((await safe.page.execute({ url: "https://example.com/" })).url, "https://example.com/next");
  const blocked = fixture([{ status: 302, headers: { location: "http://169.254.169.254/latest" } }]);
  assert.match((await blocked.page.execute({ url: "https://example.com/" })).error, /Only public/);
  assert.equal(blocked.requests.length, 1);
  let lookups = 0;
  const rebound = fixture([{ status: 302, headers: { location: "/next" } }], async () => [{ address: ++lookups === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }]);
  assert.match((await rebound.page.execute({ url: "https://example.com/" })).error, /Only public/);
  assert.equal(rebound.requests.length, 1);
  const loop = fixture(Array.from({ length: 4 }, () => ({ status: 302, headers: { location: "/next" } })));
  assert.match((await loop.page.execute({ url: "https://example.com/" })).error, /redirect limit/);
  assert.equal(loop.requests.length, 4);
});

test("web tools enforce size, MIME, status, cancellation and result bounds", async () => {
  for (const page of [{ body: "x".repeat(1048577) }, { headers: { "content-length": "1048577" } }]) {
    assert.match((await fixture([page]).page.execute({ url: "https://example.com/" })).error, /1 MiB/);
  }
  assert.match((await fixture([{ headers: { "content-type": "image/jpeg" } }]).page.execute({ url: "https://example.com/photo.jpg" })).error, /binary images/);
  assert.match((await fixture([{ status: 403 }]).page.execute({ url: "https://example.com/" })).error, /refused/);
  const controller = new AbortController();
  controller.abort();
  const cancelled = fixture([]);
  await assert.rejects(cancelled.page.execute({ url: "https://example.com/" }, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(cancelled.requests.length, 0);
  const large = await fixture([{ body: `<p>${"\u{1f600}".repeat(30000)}</p>` }]).page.execute({ url: "https://example.com/" });
  assert.equal(large.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(large)) <= 48000);
});

test("web search returns bounded cited results and reports CAPTCHA instead of inventing results", async () => {
  const { search, requests } = fixture([{ headers: { "content-type": "text/xml" }, body: '<rss><channel><item><title>Mountain photos</title><link>https://unsplash.com/s/photos/mountain</link><description>Free photos &amp; attribution</description></item><item><link>http://127.0.0.1/private</link></item></channel></rss>' }]);
  assert.equal(search.validate({ query: "mountain photos" }), true);
  assert.equal(search.validate({ query: "", extra: true }), false);
  const result = await search.execute({ query: "mountain photos" });
  assert.deepEqual(result.results, [{ title: "Mountain photos", url: "https://unsplash.com/s/photos/mountain", snippet: "Free photos & attribution" }]);
  assert.equal(new URL(requests[0].url).searchParams.get("q"), "mountain photos");
  assert.equal(new URL(requests[0].url).searchParams.get("format"), "rss");
  assert.equal(result.source, "Bing");
  assert.equal(result.untrusted, true);
  assert.match((await fixture([{ body: "<h1>CAPTCHA</h1>" }]).search.execute({ query: "photos" })).error, /CAPTCHA/);
  assert.deepEqual((await fixture([{ body: "<rss><channel /></rss>" }]).search.execute({ query: "photos" })).results, []);
  const items = Array.from({ length: 8 }, (_unused, index) => `<item><title>Photo ${index}</title><link>https://example.com/${index}</link></item>`).join("");
  assert.equal((await fixture([{ body: `<rss><channel>${items}</channel></rss>` }]).search.execute({ query: "photos" })).results.length, 5);
});

test("web cancellation interrupts pending DNS without starting an HTTP request", async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const { page, requests } = fixture([], () => { started(); return new Promise(() => {}); });
  const controller = new AbortController();
  const pending = page.execute({ url: "https://example.com/" }, { signal: controller.signal });
  await ready;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(requests.length, 0);
});
test("client-rendered pages yield their embedded data without running scripts", () => {
  const html = `<!doctype html><html><head><title>Dashboard</title>
    <meta name="description" content="Realtime sales dashboard">
    <meta property="og:site_name" content="Acme Analytics">
    <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"heading":"Q4 Revenue","items":[{"name":"Acme","total":4200}]}},"buildId":"abc123","apiToken":"SECRET-VALUE","_internal":"x"}</script>
    <script type="application/ld+json">{"@type":"Organization","name":"Acme"}</script>
    </head><body><div id="root"></div></body></html>`;
  const result = extractStructured(extractDocument(html));

  // The page body is empty, yet the content it shipped is still recovered.
  assert.equal(result.meta.description, "Realtime sales dashboard");
  assert.equal(result.meta.siteName, "Acme Analytics");
  assert.deepEqual(result.data.map(entry => entry.source).sort(), ["__NEXT_DATA__", "json-ld"]);
  const next = result.data.find(entry => entry.source === "__NEXT_DATA__").content;
  assert.equal(next.props.pageProps.heading, "Q4 Revenue");
  assert.equal(next.props.pageProps.items[0].total, 4200);

  // Build noise and anything credential-shaped is dropped, not forwarded.
  const serialized = JSON.stringify(result);
  for (const secret of ["abc123", "SECRET-VALUE", "_internal"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }

  // Malformed or absent payloads degrade quietly rather than throwing.
  assert.deepEqual(extractStructured(extractDocument("<html><body>plain</body></html>")), { data: [], meta: {} });
  assert.deepEqual(extractStructured(extractDocument('<script type="application/ld+json">{broken</script>')).data, []);
});

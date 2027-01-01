import assert from "node:assert/strict";
import { test } from "node:test";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PAGES, GROUPS } from "../apps/docs/lib/content.js";
import { handle } from "../apps/docs/hooks.js";
import { createDevServer } from "../src/dev/server.js";
import { compileClient } from "../src/compiler/codegen.js";
import { compileNiralScript } from "../niralscript/compile.js";
import { preparePlayground } from "../apps/docs/prepare.server.js";
import { build } from "../src/build/build.js";
import { createProdServer } from "../src/server/prod.js";

const source = new URL("../apps/docs/", import.meta.url);
const decode = value => value.replace(/&(amp|quot|#39|lt|gt);/g, (entity, name) => ({ amp: "&", quot: '"', "#39": "'", lt: "<", gt: ">" })[name]);

test("every guide has a unique authored title and complete search description", () => {
  assert.deepEqual(new Set(GROUPS.flatMap(group => group.slugs)), new Set(Object.keys(PAGES)));
  for (const field of ["seoTitle", "description"]) assert.equal(new Set(Object.values(PAGES).map(page => page[field])).size, Object.keys(PAGES).length);
  for (const page of Object.values(PAGES)) {
    assert.ok(page.seoTitle.length >= 20 && page.seoTitle.length <= 65);
    assert.ok(page.description.length >= 100 && page.description.length <= 160);
    assert.doesNotMatch(page.description, /`|\.{3}|…|------|\{description\}/);
    assert.match(page.description, /[.!?]$/);
  }
});

test("docs middleware rejects missing and inherited slugs and canonicalizes guide URLs", () => {
  const event = path => ({ path, method: "GET", redirect: (location, status) => ({ location, status }) });
  for (const path of ["/docs/missing", "/docs/__proto__", "/docs/constructor", "/docs/routing/extra", "/docs/%invalid"]) {
    const response = handle(event(path));
    assert.equal(response.status, 404);
    assert.equal(response.headers["x-robots-tag"], "noindex, follow");
    assert.ok(!response.body.includes("application/ld+json"));
  }
  assert.deepEqual(handle(event("/docs")), { location: "/docs/getting-started", status: 308 });
  assert.deepEqual(handle(event("/docs/routing/")), { location: "/docs/routing", status: 308 });
  for (const path of ["/", "/contact", "/di", "/docs/routing", "/styles/fonts.css"]) assert.equal(handle(event(path)), undefined);
  assert.equal(handle({ ...event("/contact"), method: "POST" }), undefined);
});

test("prepared playground compiler executes runtime contracts without dependencies", async () => {
  const directory = mkdtempSync(join(tmpdir(), "niral-contract-playground-"));
  try {
    const prepared = preparePlayground(directory);
    const compiler = await import(pathToFileURL(join(prepared.directory, "compile.js")).href);
    const output = compiler.compileNiralScript('function read(candidate: unknown) { return contract<{ amount: number }>(candidate) }');
    const module = await import("data:text/javascript;base64," + Buffer.from(output.code).toString("base64"));
    const instance = module.createInstance();
    assert.deepEqual(instance.values.read({ amount: 2 }), { amount: 2 });
    assert.throws(() => instance.values.read({ amount: "2" }), { code: "NRS081" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the playground gets every compiler file, in a folder of its own version", async () => {
  const directory = mkdtempSync(join(tmpdir(), "niral-playground-files-"));
  try {
    const { version, directory: compiled, files } = preparePlayground(directory);
    for (const file of files.filter(name => name !== "worker.js")) {
      assert.equal(readFileSync(join(compiled, file), "utf8"), readFileSync(new URL(`../niralscript/${file}`, import.meta.url), "utf8"), file);
    }
    assert.match(readFileSync(join(compiled, "worker.js"), "utf8"), /from "\.\/compile\.js"/);
    const { compilerWorker } = await import(pathToFileURL(join(directory, "lib/playground-compiler.js")).href);
    assert.equal(compilerWorker, `/playground/compiler/${version}/worker.js`);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("every example in the NiralScript guide compiles under strict checking", () => {
  const examples = [...PAGES.niralscript.body.matchAll(/```nrs\n([\s\S]*?)```/g)].map(([, source]) => source);
  assert.ok(examples.length >= 7);
  for (const source of examples) assert.doesNotThrow(() => compileNiralScript(source, "guide.nrs", { strictTypes: true, globals: ["Number"] }), source);
});

test("all sitemap pages expose complete SEO in initial HTML", async () => {
  const directory = mkdtempSync(join(tmpdir(), "niral-seo-"));
  const previousRoot = globalThis.__niralProjectRoot;
  const previousFetch = globalThis.fetch;
  let app;
  let browser;
  globalThis.fetch = (url, options) => String(url).startsWith("https://api.github.com/") ? Promise.resolve(new Response("Offline test", { status: 503 })) : previousFetch(url, options);
  try {
    for (const file of ["routes", "components", "lib", "styles", "playground", "hooks.js", "robots.txt", "sitemap.xml", "n.png", "niral-logo.svg"]) cpSync(new URL(file, source), join(directory, file), { recursive: true });
    preparePlayground(directory);
    if (process.env.NIRAL_SEO_PRODUCTION) build({ root: directory });
    app = process.env.NIRAL_SEO_PRODUCTION
      ? createProdServer({ dist: join(directory, "dist"), cwd: directory, port: 0 })
      : createDevServer({ root: directory, port: 0, watch: false });
    const port = await new Promise(accept => app.listen(accept));
    const base = `http://localhost:${port}`;
    const sitemap = await (await fetch(base + "/sitemap.xml")).text();
    const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
    assert.deepEqual(new Set(urls), new Set(["/", "/di", "/studio", "/contact", "/about", "/niralscript", "/changelog", ...Object.keys(PAGES).map(slug => "/docs/" + slug)].map(path => "https://niral.site" + path)));
    assert.equal(urls.length, new Set(urls).size);
    assert.match(await (await fetch(base + "/robots.txt")).text(), /Sitemap: https:\/\/niral.site\/sitemap.xml/);
    const titles = new Set();
    const descriptions = new Set();
    for (const url of urls) {
      const path = new URL(url).pathname;
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
      const html = await response.text();
      const head = html.match(/<head>([\s\S]*?)<\/head>/)[1];
      const title = head.match(/<title>([^<]+)<\/title>/)?.[1];
      const description = head.match(/<meta name="description" content="([^"]+)"/ )?.[1];
      assert.equal((head.match(/<title>/g) ?? []).length, 1, path);
      assert.equal((head.match(/name="description"/g) ?? []).length, 1, path);
      assert.equal((head.match(/rel="canonical"/g) ?? []).length, 1, path);
      assert.equal((html.match(/<h1(?:\s|>)/g) ?? []).length, 1, path);
      assert.ok(title && description && !/[{}]/.test(title + description), path);
      assert.ok(!titles.has(title) && !descriptions.has(description), path);
      titles.add(title);
      descriptions.add(description);
      assert.ok(head.includes(`rel="canonical" href="${url}"`), path);
      assert.ok(head.includes(`property="og:url" content="${url}"`), path);
      for (const channel of ["property=\"og", "name=\"twitter"]) {
        assert.ok(head.includes(`${channel}:title" content="${title}"`), path);
        assert.ok(head.includes(`${channel}:description" content="${description}"`), path);
      }
      assert.match(head, /name="robots" content="index, follow, max-image-preview:large"/);
      const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
      assert.equal(scripts.length, 1, path);
      const schema = JSON.parse(scripts[0][1]);
      const webpage = schema["@graph"].find(item => item["@id"] === url + "#webpage");
      assert.equal(webpage.name, decode(title), path);
      assert.equal(webpage.description, decode(description), path);
      if (path === "/about") {
        assert.equal(webpage["@type"], "AboutPage");
        assert.match(html, /flagship web framework developed at/);
        assert.match(html, /zHost is ZyoraLabs/);
      }
      if (path === "/niralscript") {
        assert.match(html, /An independent frontend language/);
        assert.match(html, /Experimental language/);
        assert.match(html, /state count: number = 0/);
        assert.match(html, /derive doubled: number = count \* 2/);
        assert.match(html, /do not establish a stable language release/);
        assert.match(html, /Statically named/);
        assert.match(html, /Microseconds per complete function call/);
        assert.match(html, /actions\/runs\/40311729249/);
        assert.match(html, /Hosted results predate the typed-array follow-up/);
        assert.match(html, /aria-current="page"[^>]*>NiralScript/);
        assert.match(html, /npx --package niralscript nrs --help/);
        assert.match(html, /Apache-2.0 licensed with a Runtime Library Exception/);
        assert.match(html, /id="installation"/);
        assert.match(html, /id="compiler-api"/);
        assert.doesNotMatch(html, /an updated extension has not been published/);
        const standaloneSource = decode(html.match(/aria-label="Standalone NiralScript source"[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>/)[1]);
        const standaloneOutput = compileNiralScript(standaloneSource, "counter.nrs", { strictTypes: true });
        const standaloneModule = await import("data:text/javascript;base64," + Buffer.from(standaloneOutput.code).toString("base64"));
        const counter = standaloneModule.createInstance({ initial: 2 });
        assert.equal(counter.values.count, 2);
        assert.equal(counter.values.increment(), 6);
        counter.updateInputs({ initial: 8 });
        assert.equal(counter.values.initial, 8);
        assert.equal(counter.values.count, 3);
        const contractSource = decode(html.match(/aria-label="Runtime contract example"[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>/)[1]);
        const contractOutput = compileNiralScript(contractSource, "orders.nrs", { strictTypes: true });
        const contractModule = await import("data:text/javascript;base64," + Buffer.from(contractOutput.code).toString("base64"));
        const contracts = contractModule.createInstance().values;
        assert.deepEqual(contracts.accepted, { quantity: 2 });
        assert.throws(() => contracts.readOrder({ quantity: "2" }), { code: "NRS081", path: "$.quantity" });
      }
      if (path.startsWith("/docs/")) {
        const guide = PAGES[path.slice(6)];
        assert.equal(decode(title), guide.seoTitle);
        assert.equal(decode(description), guide.description);
        assert.ok(schema["@graph"].some(item => item["@type"] === "TechArticle"));
        assert.ok(schema["@graph"].some(item => item["@type"] === "BreadcrumbList"));
      }
    }
    for (const path of ["/docs/does-not-exist", "/docs/__proto__"]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("x-robots-tag"), "noindex, follow");
    }
    const redirect = await fetch(base + "/docs/routing/", { redirect: "manual" });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get("location"), "/docs/routing");
    const imageResponse = await fetch(base + "/n.png");
    assert.equal(imageResponse.status, 200);
    const image = Buffer.from(await imageResponse.arrayBuffer());
    assert.equal(image.readUInt32BE(16), image.readUInt32BE(20));
    assert.ok(image.readUInt32BE(16) >= 144);
    if (process.env.NIRAL_SEO_BROWSER) {
      const { chromium } = await import("./browser/node_modules/playwright/index.mjs");
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(base + "/docs/routing");
      await page.locator('a[href="/docs/styling"]').first().click();
      await page.waitForURL(base + "/docs/styling");
      await page.waitForFunction(expected => document.title === expected, PAGES.styling.seoTitle);
      assert.equal(await page.locator('head meta[name="description"]').getAttribute("content"), PAGES.styling.description);
      assert.equal(await page.locator('head link[rel="canonical"]').count(), 1);
      assert.equal(await page.locator('head link[rel="canonical"]').getAttribute("href"), "https://niral.site/docs/styling");
      assert.equal(await page.locator('script[type="application/ld+json"]').count(), 1);
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: `/tmp/niral-seo-docs-${width}.png`, fullPage: false, animations: "disabled" });
      }
      await page.goto(base + "/niralscript");
      const sandboxResponse = await fetch(base + "/playground/sandbox");
      assert.equal(sandboxResponse.status, 200);
      assert.match(sandboxResponse.headers.get("content-security-policy"), /sandbox allow-scripts/);
      assert.match(sandboxResponse.headers.get("content-security-policy"), /connect-src 'none'/);
      const runSource = source => page.evaluate(async source => {
        const { createPlayground } = await import("/lib/playground.js");
        return new Promise(accept => {
          const results = {};
          const runner = createPlayground(result => {
            Object.assign(results, result);
            if (result.busy === false) accept(results);
          });
          runner.run(source);
        });
      }, source);
      const executed = await runSource('state count: number = 2\nderive doubled: number = count * 2\nexport function main(): number { count += 1; return doubled }');
      assert.equal(executed.output, "6");
      assert.match(executed.code, /createInstance/);
      assert.match((await runSource('state count: number = "wrong"')).output, /NRS080/);
      assert.match((await runSource('throw "runtime test"')).output, /runtime test/);
      assert.match((await runSource('function loop() { loop() }\nloop()')).output, /stack|recursion/i);
      const sandboxRun = code => page.evaluate(code => new Promise(accept => {
        const frame = document.createElement("iframe");
        frame.hidden = true;
        frame.sandbox = "allow-scripts";
        frame.src = "/playground/sandbox";
        const result = [];
        frame.onload = () => {
          const channel = new MessageChannel();
          channel.port1.onmessage = ({ data }) => {
            if (data.output) result.push(data.output);
            if (data.done || data.error) { channel.port1.close(); frame.remove(); accept({ result, error: data.error }); }
          };
          frame.contentWindow.postMessage({ type: "niralscript-run", code }, "*", [channel.port2]);
        };
        document.body.append(frame);
      }), code);
      const requests = [];
      page.on("request", request => { if (request.url().includes("network-probe")) requests.push(request.url()); });
      const isolated = await sandboxRun(`export function createInstance() { return { values: { async main() {
        const result = { origin: self.origin, document: typeof document };
        try { await fetch(${JSON.stringify(base + "/network-probe")}, { credentials: "include" }); } catch { result.network = "blocked"; }
        try { indexedDB.open("niral-playground-probe"); } catch { result.storage = "blocked"; }
        try { Function("return 1")(); } catch { result.eval = "blocked"; }
        return result;
      } } }; }`);
      assert.deepEqual(JSON.parse(isolated.result[0]), { origin: "null", document: "undefined", network: "blocked", storage: "blocked", eval: "blocked" });
      assert.deepEqual(requests, []);
      assert.match((await sandboxRun("export function createInstance() { for (;;) {} }")).error, /2 seconds/);
      assert.equal((await runSource("print(7)")).output, "7");
      const runButton = page.getByRole("button", { name: "Run", exact: true });
      await runButton.click();
      await page.waitForFunction(() => document.querySelector("#playground .status").textContent === "Completed");
      assert.equal(await page.locator("#playground-output").innerText(), "Count: 3\n6");
      await page.getByRole("tab", { name: "JavaScript", exact: true }).click();
      assert.match(await page.locator("#playground-code").innerText(), /createInstance/);
      await page.getByRole("tab", { name: "JavaScript", exact: true }).press("ArrowLeft");
      assert.equal(await page.getByRole("tab", { name: "Output", exact: true }).getAttribute("aria-selected"), "true");
      for (const [example, expected] of [["collections", "Doubled: [2,4,6,8]\n10"], ["async", "Resolved: 42\n42"], ["match", "6 3 is odd\n7 7 is odd\n8 quarter is 2"], ["types", "NRS080"]]) {
        await page.locator("#playground-example").selectOption(example);
        await runButton.click();
        await page.waitForFunction(() => ["Completed", "Error"].includes(document.querySelector("#playground .status").textContent));
        assert.ok((await page.locator("#playground-output").innerText()).includes(expected));
      }
      await page.getByLabel("NiralScript source", { exact: true }).fill('print("<img src=x onerror=alert(1)>")');
      await page.getByLabel("NiralScript source", { exact: true }).press("Control+Enter");
      await page.waitForFunction(() => document.querySelector("#playground .status").textContent === "Completed");
      assert.equal(await page.locator("#playground-output img").count(), 0);
      assert.match(await page.locator("#playground-output").innerText(), /<img/);
      let release;
      const delayed = new Promise(accept => { release = accept; });
      await page.route("**/playground/compiler/*/worker.js", async route => { await delayed; await route.continue().catch(() => {}); });
      await runButton.click();
      await page.getByRole("button", { name: "Stop execution" }).click();
      assert.equal(await page.locator("#playground .status").innerText(), "Stopped");
      release();
      await page.unroute("**/playground/compiler/*/worker.js");
      await page.locator("#playground-example").selectOption("counter");
      await page.getByRole("button", { name: "Reset example" }).click();
      assert.equal(await page.locator("#playground-output").innerText(), "");
      const embeddedExample = await page.getByLabel("NiralScript counter example", { exact: true }).innerText();
      assert.doesNotThrow(() => compileClient(embeddedExample));
      const mutationExample = await page.getByLabel("Typed array mutation example", { exact: true }).innerText();
      assert.throws(() => compileNiralScript(mutationExample), { code: "NRS080" });
      assert.doesNotThrow(() => compileNiralScript(mutationExample.replace('items.push("bad")', "items.push(5)")));
      const standaloneExample = await page.getByLabel("Standalone NiralScript source", { exact: true }).innerText();
      const generated = compileNiralScript(standaloneExample);
      const { createInstance } = await import("data:text/javascript;base64," + Buffer.from(generated.code).toString("base64"));
      assert.equal(createInstance({ initial: 2 }).values.increment(), 6);
      for (const width of [320, 390, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.equal(await page.locator("h1").innerText(), "NiralScript.");
        await page.screenshot({ path: `/tmp/niral-language-${width}.png`, fullPage: true, animations: "disabled" });
        await page.locator("#playground").scrollIntoViewIfNeeded();
        await page.screenshot({ path: `/tmp/niral-playground-${width}.png`, animations: "disabled" });
      }
      await page.setViewportSize({ width: 390, height: 900 });
      await page.getByLabel("Navigation menu", { exact: true }).click();
      assert.equal(await page.locator('.mobile-menu a[href="/niralscript"]').isVisible(), true);
      assert.deepEqual(errors, []);
    }
  } finally {
    await browser?.close();
    app?.close();
    globalThis.fetch = previousFetch;
    globalThis.__niralProjectRoot = previousRoot;
    rmSync(directory, { recursive: true, force: true });
  }
});
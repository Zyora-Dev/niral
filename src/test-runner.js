/**
 * niral test — run a PROJECT's tests (tests/*.test.js), zero setup.
 *
 * Test files use ambient helpers — no imports, no packages:
 *
 *   // tests/app.test.js
 *   test("home renders and the RPC works", async () => {
 *     const app = await startApp()
 *     const html = await (await fetch(app.url + "/")).text()
 *     ok(html.includes("<h1>"), "page rendered")
 *     app.close()
 *   })
 *
 * Ambient API:
 *   test(name, fn)             register a test
 *   ok(value, msg?)            assert truthy
 *   eq(actual, expected, msg?) assert deep-equal
 *   startApp()                 boot THIS project (real server, random port)
 *                              → { url, close() }
 *   renderRoute(file, props)   SSR one component → { html, contains() }
 */

import { readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const testRunnerProtocol = 1;

export async function runProjectTests({ projectDir, file, testId, listOnly = false, onEvent = () => {} }) {
  const root = resolve(projectDir);
  const dir = join(root, "tests");
  if (!existsSync(dir)) {
    console.log("niral · no tests/ directory — create tests/app.test.js and use the ambient test()/ok()/eq()/startApp() helpers");
    return { pass: 0, fail: 0, none: true };
  }
  if (file !== undefined && (typeof file !== "string" || !/^[^/\\]+\.test\.js$/.test(file))) throw new Error("Choose a test file in tests/.");
  const files = readdirSync(dir).filter((entry) => entry.endsWith(".test.js") && (!file || entry === file)).sort();
  if (!files.length) {
    console.log("niral · tests/ has no *.test.js files");
    return { pass: 0, fail: 0, none: true };
  }

  const queue = [];
  const opened = []; // auto-close servers a test forgot to close
  const previous = Object.fromEntries(["test", "ok", "eq", "startApp", "renderRoute"].map(key => [key, globalThis[key]]));
  let currentFile;
  let index;

  globalThis.test = (name, fn) => queue.push({ id: `${currentFile}:${index++}`, path: `tests/${currentFile}`, name: String(name), fn });
  globalThis.ok = (v, msg = "expected truthy") => {
    if (!v) throw new Error(msg);
  };
  globalThis.eq = (a, b, msg = "not equal") => {
    const ja = JSON.stringify(a);
    const jb = JSON.stringify(b);
    if (ja !== jb) throw new Error(`${msg}\n  actual:   ${ja}\n  expected: ${jb}`);
  };
  globalThis.startApp = async () => {
    const { createDevServer } = await import("./dev/server.js");
    const server = createDevServer({ root, port: 0, watch: false });
    const port = await new Promise((r) => server.listen(r));
    const app = { url: `http://localhost:${port}`, close: () => server.close() };
    opened.push(app);
    return app;
  };
  globalThis.renderRoute = async (file, props = {}) => {
    const { renderRoute } = await import("./testing.js");
    return renderRoute(join(root, file), props);
  };

  try {
    for (const entry of files) {
      currentFile = entry; index = 0;
      await import(pathToFileURL(join(dir, entry)).href);
    }
    onEvent({ type: "discovered", tests: queue.map(({ fn, ...entry }) => entry) });
    if (listOnly) return { pass: 0, fail: 0, tests: queue.map(({ fn, ...entry }) => entry) };
    if (testId && !queue.some(entry => entry.id === testId)) throw new Error("Test no longer exists. Refresh the test list.");
    let pass = 0;
    let fail = 0;
    for (const { id, path, name, fn } of queue) {
      if (testId && id !== testId) continue;
      const start = performance.now();
      onEvent({ type: "running", id, path, name });
      try {
        await fn();
        pass++;
        console.log(`  ✓ ${name}`);
        onEvent({ type: "result", id, path, name, status: "passed", duration: performance.now() - start });
      } catch (error) {
        fail++;
        console.error(`  ✗ ${name}\n    ${String(error?.message ?? error).split("\n").join("\n    ")}`);
        onEvent({ type: "result", id, path, name, status: "failed", duration: performance.now() - start, error: String(error?.stack || error) });
      }
    }
    console.log(`\n${pass} passed, ${fail} failed`);
    onEvent({ type: "complete", pass, fail });
    return { pass, fail };
  } finally {
    for (const app of opened) {
      try {
        app.close();
      } catch {
        /* already closed */
      }
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
}

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHttpTool, createDatabaseTool } from "../src/di/api-tools.js";
import { createWorkspaceTools } from "../src/di/workspace.js";

/**
 * Reaching a service, a database, an image or a PDF.
 *
 * Each of these is a way out of the workspace, so the tests are mostly about
 * what must not happen: a request reaching the machine DI runs on, a query
 * writing, a credential appearing in a result, a path escaping the project.
 */
export function registerApiToolTests(test) {
  test("http_request: local and private addresses are unreachable", async () => {
    const http = createHttpTool({ fetchImpl: async () => new Response("ok", { status: 200 }) });
    // The metadata endpoint is the one that matters: it hands out cloud
    // credentials to anything that can reach it.
    for (const url of [
      "http://localhost:8080/admin",
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://192.168.1.1/",
      "http://10.0.0.5/internal",
      "file:///etc/passwd",
    ]) {
      const result = await http.execute({ url });
      assert.equal(Boolean(result.error), true, `reached: ${url}`);
    }
  });

  test("http_request: a credential is named, never carried", async () => {
    let seen = null;
    const http = createHttpTool({
      fetchImpl: async (_url, options) => { seen = options.headers; return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); },
      env: { API_TOKEN: "secret-value-do-not-leak" },
    });

    // A raw token where a variable name belongs is a validation failure, so a
    // model cannot put a credential into a call that gets logged.
    assert.equal(http.validate({ url: "https://a.example/x", authEnv: "sk-live-abcdef" }), false);

    const result = await http.execute({ url: "https://a.example/x", authEnv: "API_TOKEN" });
    assert.equal(seen.authorization, "Bearer secret-value-do-not-leak");
    assert.equal(JSON.stringify(result).includes("secret-value-do-not-leak"), false,
      "a tool result that carries the token leaks it to the model and the transcript");
  });

  test("http_request: an unset variable says so instead of calling without auth", async () => {
    const http = createHttpTool({ fetchImpl: async () => new Response("{}"), env: {} });
    const result = await http.execute({ url: "https://a.example/x", authEnv: "MISSING_TOKEN" });
    assert.match(result.error, /MISSING_TOKEN/);
  });

  test("http_request: only safe headers pass through", async () => {
    let seen = null;
    const http = createHttpTool({ fetchImpl: async (_u, o) => { seen = o.headers; return new Response("{}"); } });
    await http.execute({
      url: "https://a.example/x",
      headers: { accept: "application/json", cookie: "session=abc", authorization: "Bearer injected" },
    });
    assert.equal(seen.accept, "application/json");
    assert.equal("cookie" in seen, false, "a model must not be able to set cookies");
    assert.equal(seen.authorization, undefined, "authorization comes from authEnv, not from the call");
  });

  test("http_request: JSON is parsed, and a large response is cut rather than dropped", async () => {
    const big = JSON.stringify({ text: "x".repeat(60_000) });
    const http = createHttpTool({
      fetchImpl: async () => new Response(big, { status: 200, headers: { "content-type": "application/json" } }),
    });
    const result = await http.execute({ url: "https://a.example/x" });
    assert.equal(result.truncated, true);
    assert.equal(result.body.length <= 48_000, true);

    const small = createHttpTool({
      fetchImpl: async () => new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }),
    });
    assert.deepEqual((await small.execute({ url: "https://a.example/x" })).json, { ok: true });
  });

  test("query_database: reads work, writes do not", async () => {
    const root = mkdtempSync(join(tmpdir(), "niral-db-"));
    mkdirSync(join(root, "data"), { recursive: true });
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(join(root, "data", "app.db"));
    db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, ref TEXT, paise INTEGER)");
    db.prepare("INSERT INTO orders (ref, paise) VALUES (?, ?)").run("ORD-1", 249900);
    db.close();

    const tool = createDatabaseTool({ root });
    // node:sqlite returns null-prototype rows, so compare the values rather
    // than the object identity.
    assert.deepEqual([...(await tool.execute({ sql: "SELECT ref FROM orders" })).rows].map(row => ({ ...row })), [{ ref: "ORD-1" }]);
    assert.deepEqual(
      [...(await tool.execute({ sql: "SELECT ref FROM orders WHERE paise > ?", params: [1000] })).rows].map(row => ({ ...row })),
      [{ ref: "ORD-1" }],
    );

    for (const sql of [
      "DELETE FROM orders",
      "UPDATE orders SET paise = 0",
      "DROP TABLE orders",
      "INSERT INTO orders (ref) VALUES ('x')",
      "ATTACH DATABASE '/tmp/other.db' AS other",
    ]) {
      assert.equal(Boolean((await tool.execute({ sql })).error), true, `allowed: ${sql}`);
    }

    // And the data is still there, which is the point of the refusals.
    assert.equal((await tool.execute({ sql: "SELECT count(*) AS n FROM orders" })).rows[0].n, 1);
    rmSync(root, { recursive: true, force: true });
  });

  test("query_database: a database name cannot escape the data directory", () => {
    const tool = createDatabaseTool({ root: "/tmp" });
    for (const database of ["../../etc/passwd", "sub/dir.db", "..\\windows.db"]) {
      assert.equal(tool.validate({ sql: "SELECT 1", database }), false, `accepted: ${database}`);
    }
  });

  test("read_image: an image is returned as an image, not described", async () => {
    const root = mkdtempSync(join(tmpdir(), "niral-img-"));
    writeFileSync(join(root, "shot.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    const tools = createWorkspaceTools({ root, home: join(root, ".home"), readOnly: true });
    const image = tools.find(tool => tool.name === "read_image");

    const result = await image.execute({ path: "shot.png" });
    assert.equal(result.mediaType, "image/png");
    assert.equal(typeof result.image, "string", "the model has to see the pixels, not the filename");
    assert.equal(Boolean((await image.execute({ path: "notes.txt" })).error), true);
    rmSync(root, { recursive: true, force: true });
  });

  test("read_image: a path outside the project is refused", async () => {
    const root = mkdtempSync(join(tmpdir(), "niral-img-"));
    const tools = createWorkspaceTools({ root, home: join(root, ".home"), readOnly: true });
    const image = tools.find(tool => tool.name === "read_image");
    for (const path of ["../outside.png", "/etc/shadow.png", "a/../../escape.png"]) {
      assert.equal(Boolean((await image.execute({ path })).error), true, `reached: ${path}`);
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("read_pdf: a file with no text layer says so rather than guessing", async () => {
    const root = mkdtempSync(join(tmpdir(), "niral-pdf-"));
    writeFileSync(join(root, "scan.pdf"), "%PDF-1.4\n%%EOF\n");
    const tools = createWorkspaceTools({ root, home: join(root, ".home"), readOnly: true });
    const pdf = tools.find(tool => tool.name === "read_pdf");

    const result = await pdf.execute({ path: "scan.pdf" });
    assert.equal(Boolean(result.note || result.error), true,
      "an empty extraction must be reported, not returned as an empty document");
    assert.equal(Boolean((await pdf.execute({ path: "notes.txt" })).error), true);
    rmSync(root, { recursive: true, force: true });
  });
}

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync, symlinkSync, linkSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { runDi, readConfig, writeConfig, diProviderPreset } from "../src/di/cli.js";
import { createProvider } from "../src/di/provider.js";
import { createWorkspaceTools } from "../src/di/workspace.js";
import { createProjectTools, createDelegateTool } from "../src/di/project-tools.js";

async function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), "niral-di-cli-"));
  const env = { NIRAL_HOME: join(root, "home"), DI_TEST_KEY: "not-a-real-secret" };
  let text = "";
  const output = { write: (value) => { text += value; } };
  const setup = ["setup", "--protocol", "responses", "--base-url", "https://provider.example/v1", "--model", "exact-deployment", "--auth", "api-key", "--key-env", "DI_TEST_KEY", "--api-version", "chosen-version"];
  try { await run({ root, env, output, text: () => text, setup }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

export function registerDiCliTests(test) {
  test("DI setup persists optional output budgets and rejects invalid values", async () => {
    await fixture(async ({ env, output, setup }) => {
      await runDi([...setup, "--max-output-tokens", "32768"], { env, output });
      const file = join(env.NIRAL_HOME, "di.json");
      assert.equal(readConfig(file).maxOutputTokens, 32768);
      for (const value of ["0", "-1", "1.5", "bad", "Infinity", "9007199254740992"]) {
        await assert.rejects(runDi([...setup, "--replace", "--max-output-tokens", value], { env, output }), /maxOutputTokens must be a positive integer/);
        assert.equal(readConfig(file).maxOutputTokens, 32768);
      }
      await runDi([...setup, "--replace"], { env, output });
      assert.equal(Object.hasOwn(readConfig(file), "maxOutputTokens"), false);
    });
  });

  test("DI hosts share validated configuration and support NiralScript files", async () => {
    await fixture(async ({ root, env }) => {
      const config = { protocol: "responses", baseURL: "http://localhost:9999/v1", model: "chosen", auth: "none" };
      writeConfig(env.NIRAL_HOME, config);
      assert.deepEqual(readConfig(join(env.NIRAL_HOME, "di.json")), config);
      assert.throws(() => writeConfig(env.NIRAL_HOME, { ...config, apiKey: "never-store" }), /invalid configuration/);
      writeFileSync(join(root, "sample.nrs"), "state total = 0;");
      const reader = createWorkspaceTools({ root, home: env.NIRAL_HOME, readOnly: true }).find(tool => tool.name === "read_file");
      assert.equal(reader.validate({ path: "sample.nrs" }), true);
      assert.equal(reader.execute({ path: "sample.nrs" }).content, "state total = 0;");
    });
  });
  test("DI setup readline handles terminal answers, Ctrl-C and EOF", async () => {
    for (const mode of ["answers", "interrupt", "eof"]) await fixture(async ({ env, output }) => {
      const input = new PassThrough();
      const error = new PassThrough();
      input.isTTY = true;
      error.isTTY = true;
      const replies = new Map([
        ["Provider (", "4"],
        ["Protocol (", "2"], ["API base URL (", "https://provider.example/v1"],
        ["Exact model", "chosen"], ["Authentication (", "4"], ["API version (", ""],
      ]);
      error.on("data", (chunk) => {
        for (const [prompt, value] of replies) if (chunk.toString().includes(prompt)) {
          replies.delete(prompt);
          queueMicrotask(() => {
            if (mode === "interrupt") input.write("\u0003");
            else if (mode === "eof") input.end();
            else input.write(value + "\n");
          });
        }
      });
      try {
        const code = await runDi(["setup"], { env, output, input, error });
        assert.equal(code, mode === "answers" ? 0 : 1);
        assert.equal(existsSync(join(env.NIRAL_HOME, "di.json")), mode === "answers");
      } finally { input.destroy(); error.destroy(); }
    });
  });

  test("DI bare setup prompts for exact settings and preserves config on cancellation", async () => {
    await fixture(async ({ env, output, text }) => {
      const file = join(env.NIRAL_HOME, "di.json");
      await assert.rejects(runDi(["setup"], { env, output, input: {}, error: {} }), /terminal for prompts/);
      assert.equal(existsSync(file), false);
      const answers = ["", "unknown", "4", "2", "https://provider.example/v1", "exact-deployment", "2", "DI_TEST_KEY", "chosen-version"];
      assert.equal(await runDi(["setup"], { env, output, question: async () => answers.shift() }), 0);
      const stored = readFileSync(file, "utf8");
      assert.deepEqual(JSON.parse(stored), { protocol: "responses", baseURL: "https://provider.example/v1", model: "exact-deployment", auth: "api-key", keyEnv: "DI_TEST_KEY", apiVersion: "chosen-version" });
      if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.ok(!stored.includes(env.DI_TEST_KEY));
      await assert.rejects(runDi(["setup"], { env, output, question: async () => assert.fail("must not prompt") }), /already configured/);
      assert.equal(await runDi(["setup", "--replace"], { env, output, question: async () => { process.emit("SIGINT"); return "responses"; } }), 1);
      assert.equal(readFileSync(file, "utf8"), stored);
      assert.match(text(), /cancelled/);
      const invalid = ["custom", "responses", "https://provider.example/v1", "exact", "bearer", "not a variable", ""];
      await assert.rejects(runDi(["setup", "--replace"], { env, output, question: async () => invalid.shift() }), /credential environment variable/);
      assert.equal(readFileSync(file, "utf8"), stored);
      const noAuth = ["custom", "1", "http://localhost:9999/v1", "chosen", "4", ""];
      assert.equal(await runDi(["setup", "--replace"], { env, output, question: async () => noAuth.shift() }), 0);
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { protocol: "chat-completions", baseURL: "http://localhost:9999/v1", model: "chosen", auth: "none" });
    });
  });

  test("DI provider presets skip protocol/auth prompts and produce exact requests", async () => {
    const presets = [
      { choices: ["1", "openai"], config: { protocol: "responses", auth: "bearer", baseURL: "https://api.openai.com/v1" } },
      { choices: ["2", "claude"], config: { protocol: "anthropic", auth: "x-api-key", baseURL: "https://api.anthropic.com/v1", apiVersion: "2023-06-01" } },
      { choices: ["3", "azure"], config: { protocol: "responses", auth: "api-key", baseURL: "https://resource.openai.azure.com/openai/v1" } },
    ];
    for (const preset of presets) for (const choice of preset.choices) await fixture(async ({ env, output, text }) => {
      const prompts = [];
      const answers = [choice];
      if (preset.config.auth === "api-key") answers.push(choice === "3" ? "https://resource.openai.azure.com/" : preset.config.baseURL + "/");
      answers.push("", "exact-model", "DI_TEST_KEY");
      const expected = { ...preset.config, model: "exact-model", keyEnv: "DI_TEST_KEY" };
      assert.equal(await runDi(["setup"], { env, output,
        question: async (prompt) => { prompts.push(prompt); assert.ok(answers.length, prompt); return answers.shift(); },
        fetchImpl: async () => assert.fail("setup must stay offline"),
      }), 0);
      assert.equal(answers.length, 0);
      assert.ok(!prompts.some((prompt) => /^(Protocol|Authentication|API version|API base URL)/.test(prompt)));
      assert.match(text(), /A value is required/);
      const file = join(env.NIRAL_HOME, "di.json");
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), expected);
      if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.ok(!readFileSync(file, "utf8").includes(env.DI_TEST_KEY));
      let requests = 0;
      assert.equal(await runDi(["ask", "hello", "--no-tools"], { env, output,
        fetchImpl: async (url, options) => {
          requests++;
          const anthropic = expected.protocol === "anthropic";
          assert.equal(String(url), expected.baseURL + (anthropic ? "/messages" : "/responses"));
          const headers = new Headers(options.headers);
          assert.equal(headers.get(expected.auth === "bearer" ? "authorization" : expected.auth), expected.auth === "bearer" ? `Bearer ${env.DI_TEST_KEY}` : env.DI_TEST_KEY);
          assert.equal(headers.get("anthropic-version"), expected.apiVersion ?? null);
          const body = JSON.parse(options.body);
          assert.equal(body.model, "exact-model");
          if (anthropic) return Response.json({ role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] });
          assert.equal(body.store, false);
          return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] });
        },
      }), 0);
      assert.equal(requests, 1);
    });
  });

  test("DI Azure preset rejects incompatible endpoints without replacing configuration", async () => {
    await fixture(async ({ env, output, setup }) => {
      await runDi(setup, { env, output });
      const file = join(env.NIRAL_HOME, "di.json");
      const stored = readFileSync(file, "utf8");
      for (const endpoint of ["not a URL", "http://resource.example", "https://user:secret@resource.example", "https://resource.example/openai/responses", "https://resource.example/unknown", "https://resource.example/?api-key=secret", "https://resource.example/?api-version=", "https://resource.example/?api-version=one&api-version=two", "https://resource.example/#fragment"]) {
        const answers = ["azure", endpoint];
        await assert.rejects(runDi(["setup", "--replace"], { env, output, question: async () => answers.shift() }), /Azure/);
        assert.equal(readFileSync(file, "utf8"), stored);
      }
    });
  });

  test("DI Azure full URLs preserve request paths, protocols and API versions on resave", async () => {
    for (const [path, protocol, operation] of [
      ["/openai/v1/responses", "responses", "/openai/v1/responses"],
      ["/openai/v1/chat/completions/", "chat-completions", "/openai/v1/chat/completions"],
      ["/openai/deployments/exact-model/chat/completions?api-version=2024-10-21", "chat-completions", "/openai/deployments/exact-model/chat/completions?api-version=2024-10-21"],
      ["/openai/responses?api-version=2025-04-01-preview", "responses", "/openai/responses?api-version=2025-04-01-preview"],
      ["/?api-version=preview", "responses", "/openai/v1/responses?api-version=preview"],
    ]) {
      const host = "https://resource.services.ai.azure.com";
      const preset = diProviderPreset("azure", host + path);
      assert.equal(preset.protocol, protocol);
      assert.deepEqual(diProviderPreset("azure", preset.baseURL, preset), preset);
      let requests = 0;
      const provider = createProvider({ ...preset, model: "exact-model", apiKey: "fake-key" }, { fetchImpl: async (url, init) => {
        requests++;
        assert.equal(String(url), host + operation);
        assert.equal(init.headers["api-key"], "fake-key");
        assert.equal(JSON.parse(init.body).model, "exact-model");
        return Response.json(protocol === "responses" ? { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }] } : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Done" } }] });
      } });
      assert.equal((await provider.complete({ messages: [] })).content, "Done");
      assert.equal(requests, 1);
    }
  });

  test("delete and move back up originals and refuse stale or unsafe targets", async () => {
    await fixture(async ({ root, env }) => {
      const tools = createWorkspaceTools({ root, home: env.NIRAL_HOME });
      const read = tools.find((tool) => tool.name === "read_file");
      const remove = tools.find((tool) => tool.name === "delete_file");
      const move = tools.find((tool) => tool.name === "move_file");

      writeFileSync(join(root, "gone.js"), "export const gone = 1;\n");
      const hash = read.execute({ path: "gone.js" }).hash;

      // A file that changed since it was read is never removed.
      assert.throws(() => remove.execute({ path: "gone.js", expectedHash: "0".repeat(64) }, {}), /read it again/);
      assert.equal(existsSync(join(root, "gone.js")), true);

      // The original is recoverable from the backup after deletion.
      const deleted = remove.execute({ path: "gone.js", expectedHash: hash }, {});
      assert.equal(existsSync(join(root, "gone.js")), false);
      const backup = JSON.parse(readFileSync(deleted.backup, "utf8"));
      assert.equal(backup.original, "export const gone = 1;\n");
      assert.equal(backup.deleted, true);

      // Moving creates missing parents but never replaces an existing file.
      writeFileSync(join(root, "here.js"), "export const here = 1;\n");
      writeFileSync(join(root, "taken.js"), "x");
      const moveHash = read.execute({ path: "here.js" }).hash;
      assert.throws(() => move.execute({ path: "here.js", destination: "taken.js", expectedHash: moveHash }, {}), /already exists/);
      move.execute({ path: "here.js", destination: "lib/nested/moved.js", expectedHash: moveHash }, {});
      assert.equal(readFileSync(join(root, "lib/nested/moved.js"), "utf8"), "export const here = 1;\n");
      assert.equal(existsSync(join(root, "here.js")), false);

      // Neither tool accepts a path outside the project or a bad hash.
      assert.equal(remove.validate({ path: "../outside.js", expectedHash: hash }), false);
      assert.equal(remove.validate({ path: "gone.js", expectedHash: "short" }), false);
      assert.equal(move.validate({ path: "a.js", destination: "../out.js", expectedHash: hash }), false);

      // Read-only sessions get neither.
      const readOnly = createWorkspaceTools({ root, home: env.NIRAL_HOME, readOnly: true }).map((tool) => tool.name);
      assert.equal(readOnly.includes("delete_file"), false);
      assert.equal(readOnly.includes("move_file"), false);
    });
  });

  test("CLI diagnostics and delegation work without Studio", async () => {
    await fixture(async ({ root, env }) => {
      const cliPath = fileURLToPath(new URL("../bin/niral.js", import.meta.url));
      mkdirSync(join(root, "routes"), { recursive: true });
      writeFileSync(join(root, "routes", "broken.niral"), "<div><h1>never closed</h1>");
      writeFileSync(join(root, "routes", "fine.niral"), "<script>let a = $state(1)</script><h1>{a}</h1>");
      const project = createProjectTools({ root, cliPath });

      // Diagnostics run in-process, so they work without a project TypeScript install.
      const diagnostics = project.find((tool) => tool.name === "get_diagnostics");
      const report = await diagnostics.execute({ paths: ["routes/broken.niral", "routes/fine.niral"] }, {});
      const byPath = Object.fromEntries(report.files.map((file) => [file.path, file.diagnostics]));
      assert.equal(byPath["routes/fine.niral"].length, 0);
      assert.equal(byPath["routes/broken.niral"][0].code, "NIRAL024");
      assert.equal(byPath["routes/broken.niral"][0].line, 1);

      // Paths cannot escape the project.
      assert.deepEqual((await diagnostics.execute({ paths: ["../outside.niral"] }, {})).files, []);
      assert.equal(diagnostics.validate({ paths: ["notes.md"] }), false, "only .niral and .nrs are analysed");

      // A missing dev server is reported, never invented.
      const runtime = project.find((tool) => tool.name === "get_runtime_errors");
      const traces = await runtime.execute({ port: 59997 }, {});
      assert.equal(traces.available, false);
      assert.match(traces.message, /niral dev/);

      // Delegation hands the helper read-only tools and nothing else.
      let delegatedTools = null;
      const delegate = createDelegateTool({
        provider: {}, readTools: project.filter((tool) => tool.name !== "run_tests"), system: "",
        runAgent: async ({ tools }) => { delegatedTools = tools.map((tool) => tool.name); return { messages: [{ role: "assistant", content: "Found it in routes/fine.niral line 1." }] }; },
      });
      const answer = await delegate.execute({ task: "Describe how the homepage renders its heading." }, {});
      assert.match(answer.answer, /routes\/fine\.niral/);
      assert.deepEqual(delegatedTools.filter((name) => ["write_file", "patch_file", "run_tests"].includes(name)), []);
      assert.equal(delegate.validate({ task: "too short" }), false);
    });
  });

  test("the CLI offers the same project tools as Studio, read-only where it should", async () => {
    await fixture(async ({ root, env }) => {
      const cliPath = fileURLToPath(new URL("../bin/niral.js", import.meta.url));
      const names = (readOnly) => [
        ...createWorkspaceTools({ root, home: env.NIRAL_HOME, readOnly }),
        ...createProjectTools({ root, cliPath, readOnly }),
      ].map((tool) => tool.name);

      // A terminal user gets the project tools, not just the file tools.
      const full = names(false);
      for (const tool of ["search_files", "check_file", "patch_file", "run_tests", "security_check", "git_status", "git_diff", "git_log"]) {
        assert.ok(full.includes(tool), `${tool} is available to the CLI`);
      }

      // Read-only mode withholds anything that changes the project.
      const restricted = names(true);
      for (const tool of ["write_file", "patch_file", "run_tests"]) {
        assert.equal(restricted.includes(tool), false, `${tool} is withheld in read-only mode`);
      }
      assert.ok(restricted.includes("git_status") && restricted.includes("security_check"), "inspection stays available");

      // Git tools report rather than throwing outside a repository.
      const status = createProjectTools({ root, cliPath }).find((tool) => tool.name === "git_status");
      const result = await status.execute({}, {});
      assert.equal(typeof result.repository, "boolean");

      // Arguments that could reach git as flags are rejected.
      const diff = createProjectTools({ root, cliPath }).find((tool) => tool.name === "git_diff");
      assert.equal(diff.validate({ path: "--upload-pack=evil" }), false);
      assert.equal(diff.validate({ path: "routes/index.niral" }), true);
    });
  });

  test("search ranks multi-word queries and matches quoted phrases literally", async () => {
    await fixture(async ({ root, env }) => {
      mkdirSync(join(root, "lib"), { recursive: true });
      writeFileSync(join(root, "lib", "session.js"), "export function sessionCookieExpiry(store) {\n  return store.maxAge;\n}\n");
      writeFileSync(join(root, "lib", "notes.js"), "// a long comment mentioning session and cookie and expiry without defining anything at all here\nexport const unrelated = 1;\n");
      const search = createWorkspaceTools({ root, home: env.NIRAL_HOME }).find((tool) => tool.name === "search_files");

      // Several words are scored, so the definition outranks the prose mention.
      const ranked = search.execute({ query: "session cookie expiry", pathFilter: "" }, {});
      assert.deepEqual(ranked.terms, ["session", "cookie", "expiry"]);
      assert.equal(ranked.matches[0].path, "lib/session.js", "the definition ranks first");

      // A line matching only one term still appears, rather than being required.
      const partial = search.execute({ query: "expiry nonexistentword", pathFilter: "" }, {});
      assert.ok(partial.matches.length > 0, "partial matches are kept");

      // A quoted phrase is literal: no ranking, no splitting into words.
      const phrase = search.execute({ query: '"sessionCookieExpiry"', pathFilter: "" }, {});
      assert.equal(phrase.terms, undefined);
      assert.ok(phrase.matches.every((match) => match.path === "lib/session.js"));
      assert.equal(search.execute({ query: '"session cookie expiry"', pathFilter: "" }, {}).matches.length, 0, "the exact phrase does not appear");

      // Results carry no internal scoring field.
      assert.equal(Object.hasOwn(ranked.matches[0], "score"), false);
    });
  });

  test("check_file uses the right compiler for each project language", async () => {
    await fixture(async ({ root, env }) => {
      const check = createWorkspaceTools({ root, home: env.NIRAL_HOME }).find((tool) => tool.name === "check_file");
      const cases = {
        // Niral components compile through the component compiler.
        "good.niral": ["<script>let a = $state(1)</script><h1>{a}</h1>", true],
        "bad.niral": ["<div><h1>unclosed</h1>", false],
        // NiralScript is a different language and is typechecked, not just parsed.
        "good.nrs": ["state count: number = 0\nexport function inc(): number { count += 1; return count }", true],
        "typed.nrs": ['state count: number = "not a number"', false],
        "unresolved.nrs": ["export function f(): number { return missing }", false],
        // JSX/TSX are a surface syntax for the same component compiler.
        "good.tsx": ["export default function Page() { let n = $state(0); return (<h1>{n}</h1>); }", true],
        "bad.tsx": ["export default function Page() { return (<div><h1>x</h1>); }", false],
        // TypeScript has its annotations stripped before parsing.
        "good.ts": ["export function add(a: number, b: number): number { return a + b }", true],
        "bad.ts": ["export function add(a: number { return a }", false],
      };
      for (const [name, [source]] of Object.entries(cases)) writeFileSync(join(root, name), source);
      for (const [name, [, expected]] of Object.entries(cases)) {
        const result = await check.execute({ path: name }, {});
        assert.equal(result.checked, true, name);
        assert.equal(result.ok, expected, `${name} should ${expected ? "pass" : "fail"}`);
        if (!expected) assert.ok(result.error.message, `${name} reports why`);
      }
      // NiralScript errors carry their compiler's codes, not a generic message.
      assert.match((await check.execute({ path: "typed.nrs" }, {})).error.code, /^NRS/);
      // Unsupported formats say so rather than reporting a false pass.
      writeFileSync(join(root, "notes.md"), "# notes");
      assert.equal((await check.execute({ path: "notes.md" }, {})).checked, false);
    });
  });

  test("DI patches part of a file, including files too large to rewrite", async () => {
    await fixture(async ({ root, env }) => {
      const tools = createWorkspaceTools({ root, home: env.NIRAL_HOME });
      const read = tools.find((tool) => tool.name === "read_file");
      const patch = tools.find((tool) => tool.name === "patch_file");

      writeFileSync(join(root, "app.js"), "const a = 1;\nconst b = 1;\nconst c = 3;\n");
      const hash = () => read.execute({ path: "app.js" }).hash;

      // Several anchors resolve against the original text and apply together.
      const result = patch.execute({ path: "app.js", expectedHash: hash(), edits: [
        { oldText: "const c = 3;", newText: "const c = 33;" },
        { oldText: "const a = 1;", newText: "const a = 11;" },
      ] }, {});
      assert.equal(result.edits, 2);
      assert.equal(readFileSync(join(root, "app.js"), "utf8"), "const a = 11;\nconst b = 1;\nconst c = 33;\n");

      // Anything ambiguous, absent, overlapping, stale or inert is refused.
      const refuses = (edits, pattern, expectedHash = hash()) =>
        assert.throws(() => patch.execute({ path: "app.js", expectedHash, edits }, {}), pattern);
      refuses([{ oldText: "= 1", newText: "= 9" }], /matched more than once/);
      refuses([{ oldText: "missing", newText: "x" }], /did not match/);
      refuses([{ oldText: "const a = 11;\nconst b", newText: "X" }, { oldText: "const b = 1;", newText: "Y" }], /overlap/);
      refuses([{ oldText: "const b = 1;", newText: "const b = 1;" }], /unchanged/);
      refuses([{ oldText: "const b = 1;", newText: "X" }], /read it again/, "0".repeat(64));
      assert.equal(readFileSync(join(root, "app.js"), "utf8"), "const a = 11;\nconst b = 1;\nconst c = 33;\n");

      // A file far past the 24 KiB whole-file write limit is still editable:
      // read_file pages through it and the hash covers the whole file.
      const large = `// head\nconst pad = "${"x".repeat(60000)}";\n// TARGET\n`;
      writeFileSync(join(root, "large.js"), large);
      const writer = tools.find((tool) => tool.name === "write_file");
      const page = read.execute({ path: "large.js" });
      assert.equal(page.truncated, true, "a large file is returned one page at a time");
      assert.equal(page.lines, 4);
      assert.equal(writer.validationIssue({ path: "large.js", content: large, expectedHash: page.hash }), "content_size");
      // Paging walks the whole file without skipping or repeating a line.
      let seen = "";
      let cursor = page;
      let seenLines = 0;
      for (let guard = 0; guard < 10; guard++) {
        assert.equal(cursor.startLine, seenLines + 1, "pages are contiguous");
        seenLines = cursor.endLine;
        seen += (seen ? "\n" : "") + cursor.content;
        if (!cursor.truncated) break;
        cursor = read.execute({ path: "large.js", startLine: cursor.nextStartLine });
      }
      assert.equal(cursor.truncated, false);
      assert.equal(seenLines, page.lines);
      assert.equal(seen, large, "the pages reassemble into the original file");
      patch.execute({ path: "large.js", expectedHash: page.hash, edits: [{ oldText: "// TARGET", newText: "// PATCHED" }] }, {});
      assert.match(readFileSync(join(root, "large.js"), "utf8"), /\/\/ PATCHED/);
    });
  });

  test("DI workspace tools reject private paths, escapes, symlinks and stale edits", async () => {
    await fixture(async ({ root, env }) => {
      const tools = createWorkspaceTools({ root, home: env.NIRAL_HOME });
      const read = tools.find((tool) => tool.name === "read_file");
      const write = tools.find((tool) => tool.name === "write_file");
      for (const path of ["../outside.js", "/etc/passwd", ".env", ".hidden folder/config.js", "data/app.json", ".git/config", "credentials.json", "home/di.json", "dir/../../outside.js", "dir\\outside.js", "key.pem"]) assert.equal(read.validate({ path }), false, path);
      assert.equal(read.validate({ path: "index.js", extra: true }), false);
      writeFileSync(join(root, "index.js"), "original");
      chmodSync(join(root, "index.js"), 0o664);
      const originalMode = statSync(join(root, "index.js")).mode & 0o777;
      const original = read.execute({ path: "index.js" });
      assert.equal(write.validate({ path: "index.js", content: "no", expectedHash: [original.hash] }), false);
      const result = write.execute({ path: "index.js", content: "changed", expectedHash: original.hash });
      assert.equal(statSync(join(root, "index.js")).mode & 0o777, originalMode);
      assert.equal(readFileSync(join(root, "index.js"), "utf8"), "changed");
      assert.equal(JSON.parse(readFileSync(result.backup, "utf8")).original, "original");
      assert.throws(() => write.execute({ path: "index.js", content: "stale", expectedHash: original.hash }), /changed/);
      assert.throws(() => write.execute({ path: "index.js", content: "overwrite", expectedHash: null }), /changed/);
      write.execute({ path: "routes/new.niral", content: "<h1>New</h1>", expectedHash: null });
      assert.equal(readFileSync(join(root, "routes/new.niral"), "utf8"), "<h1>New</h1>");
      symlinkSync(join(root, "index.js"), join(root, "alias.js"));
      assert.equal(read.validate({ path: "alias.js" }), false);
      linkSync(join(root, "index.js"), join(root, "hard.js"));
      assert.throws(() => read.execute({ path: "hard.js" }), /single-link/);
      const aborted = new AbortController(); aborted.abort();
      assert.throws(() => write.execute({ path: "aborted.js", content: "no", expectedHash: null }, { signal: aborted.signal }));
      assert.equal(existsSync(join(root, "aborted.js")), false);
      assert.deepEqual(createWorkspaceTools({ root, home: env.NIRAL_HOME, readOnly: true }).map((tool) => tool.name), ["list_files", "search_files", "read_file", "audit_code", "check_file", "read_image", "read_pdf"]);
    });
  });

  test("DI CLI executes approved workspace tools and denies noninteractive writes", async () => {
    await fixture(async ({ root, env, output, setup }) => {
      await runDi(setup, { env, output });
      await assert.rejects(runDi(["ask", "edit"], { env, output, input: {}, error: {} }), /interactive terminal/);
      const approvals = [];
      let requests = 0;
      const invoke = async (approved) => runDi(["ask", "create route", "--root", root], { env, output,
        question: async (message) => { approvals.push(message); return message.includes("Tool request") ? approved : "y"; },
        fetchImpl: async (url, options) => {
          const body = JSON.parse(options.body);
          requests++;
          if (body.input.length === 1) return Response.json({ status: "completed", output: [{ type: "function_call", call_id: "write-1", name: "write_file", arguments: JSON.stringify({ path: "index.niral", content: "<h1>DI</h1>", expectedHash: null }) }] });
          assert.ok(body.input.at(-1).output.includes(approved === "y" ? "written" : "declined"));
          return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }] });
        },
      });
      assert.equal(await invoke("n"), 0);
      assert.equal(existsSync(join(root, "index.niral")), false);
      assert.equal(await invoke("y"), 0);
      assert.equal(readFileSync(join(root, "index.niral"), "utf8"), "<h1>DI</h1>");
      assert.equal(requests, 4);
      assert.ok(approvals.some((message) => message.includes("<h1>DI</h1>")));
    });
  });

  test("DI chat maintains bounded text context and clears it; new uses real scaffolding", async () => {
    await fixture(async ({ root, env, output, setup }) => {
      await runDi(setup, { env, output });
      const answers = ["first", "second", "/clear", "third", "/exit"];
      const prompts = [];
      const fetchImpl = async (url, options) => {
        prompts.push(JSON.parse(options.body).input[0].content);
        return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Response" }] }] });
      };
      assert.equal(await runDi(["chat", "--no-tools"], { env, output, question: async () => answers.shift(), fetchImpl }), 0);
      assert.ok(prompts[1].includes("first"));
      assert.equal(prompts[2], "third");
      assert.equal(await runDi(["new", "myapp", "build a page", "--template", "blog"], { cwd: root, env, output, question: async () => "y", fetchImpl }), 0);
      assert.ok(existsSync(join(root, "myapp", "AGENTS.md")));
      await assert.rejects(runDi(["new", "myapp", "overwrite"], { cwd: root, env, output, question: async () => "y", fetchImpl }), /not empty/);
      await assert.rejects(runDi(["new", "../escape", "build"], { cwd: root, env, output, question: async () => "y", fetchImpl }), /simple directory/);
    });
  });

  test("DI CLI setup stores exact settings without credentials; status stays offline", async () => {
    await fixture(async ({ root, env, output, text, setup }) => {
      await runDi(setup, { env, output });
      const stored = readFileSync(join(env.NIRAL_HOME, "di.json"), "utf8");
      assert.equal(JSON.parse(stored).model, "exact-deployment");
      assert.ok(!stored.includes(env.DI_TEST_KEY));
      await runDi(["status"], { env, output });
      assert.ok(!text().includes(env.DI_TEST_KEY));
      assert.ok(text().includes('"credentialAvailable": true'));
      await assert.rejects(runDi(setup, { env, output }), /already configured/);
      await assert.rejects(runDi(["setup", "--api-key", "secret"], { env, output }), /invalid setup/);
      await assert.rejects(runDi(["ask", "hello", "--no-tools"], { env: { NIRAL_HOME: env.NIRAL_HOME }, output }), /credential variable/);
      assert.ok(!existsSync(join(root, "routes")));
    });
  });

  test("DI CLI ask uses exact provider and never attaches workspace in prompt-only mode", async () => {
    await fixture(async ({ env, output, text, setup }) => {
      await runDi(setup, { env, output });
      let requests = 0;
      const exit = await runDi(["ask", "hello", "--no-tools"], { env, output, fetchImpl: async (url, options) => {
        requests++;
        assert.equal(String(url), "https://provider.example/v1/responses?api-version=chosen-version");
        const body = JSON.parse(options.body);
        assert.equal(body.model, "exact-deployment");
        assert.equal(body.input[0].content, "hello");
        assert.ok(!body.tools?.length);
        return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello\u001b[31m." }] }] });
      } });
      assert.equal(exit, 0);
      assert.equal(requests, 1);
      assert.ok(text().endsWith("Hello.\n"));
    });
  });

  test("DI CLI help is routed through framework and both npm launchers", async () => {
    await fixture(async ({ root, env }) => {
      for (const entry of ["../bin/niral.js", "../installer/niral/bin/niral.js", "../installer/create-niral/bin/niral.js"]) {
        if (!existsSync(env.NIRAL_HOME)) {
          mkdirSync(env.NIRAL_HOME);
          symlinkSync(fileURLToPath(new URL("../", import.meta.url)), join(env.NIRAL_HOME, "framework"), process.platform === "win32" ? "junction" : "dir");
        }
        const result = spawnSync(process.execPath, [fileURLToPath(new URL(entry, import.meta.url)), "di", "--help"], { cwd: root, env: { ...process.env, ...env }, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Developer Intelligence/);
        assert.ok(!existsSync(join(env.NIRAL_HOME, "di.json")));
      }
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tests = [];
  registerDiCliTests((name, run) => tests.push({ name, run }));
  let failed = 0;
  for (const { name, run } of tests) {
    try { await run(); console.log(`PASS ${name}`); }
    catch (error) { failed++; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  console.log(`${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
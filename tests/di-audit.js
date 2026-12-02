import assert from "node:assert/strict";
import { scanSource, isLikelyFalsePositive, summarize, severityOf, SEVERITIES } from "../src/di/audit.js";

/**
 * The scanner's value is entirely in its precision. A detector that misses a
 * real credential is a gap; a detector that reports a parameterised query is
 * worse, because it teaches people to stop reading the output. Both directions
 * are asserted here for every rule.
 */
export function registerDiAuditTests(test) {
  test("audit: credentials written into source are found, placeholders are not", () => {
    const caught = [
      'const key = "sk-proj-abc123def456ghi789jkl";',
      'const k = "sk-ant-api03-xyz789abc123def456gh";',
      'const t = "ghp_abcdefghij1234567890ABCDEFGHIJ";',
      'const aws = "AKIAIOSFODNN7EXAMPLE";',
      'const url = "postgres://admin:hunter2pass@db.example.com/app";',
      "-----BEGIN RSA PRIVATE KEY-----",
      'const apiKey = "a8Xq2Lm9Zp4Rt7Yw1Nc5Vb3Kd6Hf";',
    ];
    for (const source of caught) {
      const found = scanSource(source, "src/config.js");
      assert.equal(found.length > 0, true, `missed: ${source}`);
      assert.equal(found[0].severity, "critical");
    }

    const ignored = [
      'const key = process.env.API_KEY;',
      'const key = "your-api-key-here";',
      'const key = "changeme";',
      'const password = "";',
      'const token = `${process.env.TOKEN}`;',
      'const apiKey = "placeholder";',
    ];
    for (const source of ignored) {
      assert.deepEqual(scanSource(source, "src/config.js"), [], `false positive: ${source}`);
    }
  });

  test("audit: SQL built from strings is found, parameterised queries are not", () => {
    const caught = [
      'db.query(`SELECT * FROM users WHERE id = ${id}`)',
      'db.query("SELECT name FROM users WHERE id = " + id)',
      'db.query(`DELETE FROM accounts WHERE id = ${userId}`)',
      'db.query(`UPDATE users SET name = ${name} WHERE id = 1`)',
      'db.query(`INSERT INTO logs VALUES (${value})`)',
    ];
    for (const source of caught) {
      const found = scanSource(source, "src/db.js");
      assert.equal(found.some((item) => item.rule === "sql-injection"), true, `missed: ${source}`);
    }

    // A bare verb is an English word far more often than it is a statement.
    const ignored = [
      'db.query("SELECT * FROM users WHERE id = $1", [id])',
      'const right = update ? { type: "Literal" } : null;',
      'function createApp() { return 1; }',
      'const deleted = items.filter(Boolean);',
      '// UPDATE the docs before release',
      'const label = `Select a ${kind}`;',
    ];
    for (const source of ignored) {
      const found = scanSource(source, "src/db.js");
      assert.equal(found.some((item) => item.rule === "sql-injection"), false, `false positive: ${source}`);
    }
  });

  test("audit: markup written from values is found, literal markup is not", () => {
    for (const source of [
      "el.innerHTML = userInput;",
      "el.outerHTML = `<p>${text}</p>`;",
      "document.write(data);",
      'return <div dangerouslySetInnerHTML={{ __html: body }} />;',
    ]) {
      assert.equal(scanSource(source, "src/view.jsx").some((item) => item.rule === "xss"), true, `missed: ${source}`);
    }
    for (const source of [
      "el.textContent = userInput;",
      'el.innerHTML = "<hr>";',
      "el.innerHTML = `<hr>`;",
    ]) {
      assert.equal(scanSource(source, "src/view.js").some((item) => item.rule === "xss"), false, `false positive: ${source}`);
    }
  });

  test("audit: data executed as code is found", () => {
    for (const source of ["eval(input);", "new Function(body);", "execSync(`ls ${dir}`);"]) {
      const found = scanSource(source, "src/run.js");
      assert.equal(found.length > 0, true, `missed: ${source}`);
      assert.equal(found[0].severity, "critical");
    }
    assert.deepEqual(scanSource("JSON.parse(text);", "src/run.js"), []);
  });

  test("audit: weak randomness and hashing are found only where they matter", () => {
    const token = scanSource("const token = Math.random().toString(36);", "src/auth.js");
    assert.equal(token.some((item) => item.rule === "weak-crypto"), true);

    // Shuffling is the common honest use and must stay quiet.
    const shuffle = scanSource("items.sort(() => Math.random() - 0.5);", "src/list.js");
    assert.equal(shuffle.some((item) => item.rule === "weak-crypto"), false);

    const password = scanSource('const hash = createHash("md5").update(password).digest("hex");', "src/auth.js");
    assert.equal(password[0].severity, "critical");

    // The same call on non-secret data is a note, not an emergency.
    const checksum = scanSource('const etag = createHash("md5").update(buffer).digest("hex");', "src/cache.js");
    assert.equal(checksum[0].severity, "low");
  });

  test("audit: reported lines survive comment stripping", () => {
    const source = [
      "const a = 1;",
      "/* a block comment",
      "   spanning several lines */",
      'const key = "a8Xq2Lm9Zp4Rt7Yw1Nc5Vb3Kd6Hf";',
    ].join("\n");
    const [found] = scanSource(source, "src/config.js");
    assert.equal(found.line, 4, "a comment must not shift the reported line");
    assert.equal(found.evidence.includes("a8Xq"), true);
  });

  test("audit: code named inside a comment is not a finding", () => {
    assert.deepEqual(scanSource("/* new Function is script scope */\nconst x = 1;", "src/doc.js"), []);
    assert.deepEqual(scanSource("// eval(input) would be unsafe here\nconst y = 2;", "src/doc.js"), []);
  });

  test("audit: one credential is reported once", () => {
    const found = scanSource('const API_KEY = "sk-proj-abc123def456ghi789jkl";', "src/config.js");
    assert.equal(found.length, 1, "a named-key pattern and the assignment rule must not both report");
  });

  test("audit: tests, fixtures and examples are treated as noise", () => {
    const finding = { severity: "high", rule: "secret" };
    for (const path of ["tests/auth.js", "src/__tests__/db.js", "fixtures/users.js", "examples/demo.js", "src/auth.test.js", "node_modules/x/index.js"]) {
      assert.equal(isLikelyFalsePositive(finding, path), true, `should be noise: ${path}`);
    }
    for (const path of ["src/auth.js", "routes/login.niral", "lib/db.ts"]) {
      assert.equal(isLikelyFalsePositive(finding, path), false, `should be reported: ${path}`);
    }
    // A real credential in documentation is still a real credential.
    assert.equal(isLikelyFalsePositive({ severity: "critical", rule: "secret" }, "README.md"), false);
  });

  test("audit: findings are ranked worst first and summarised by severity", () => {
    const source = [
      "el.innerHTML = input;",
      'const key = "sk-proj-abc123def456ghi789jkl";',
    ].join("\n");
    const found = scanSource(source, "src/app.js");
    assert.equal(found[0].severity, "critical", "the worst finding must come first");
    assert.equal(severityOf(found[0]) < severityOf(found[1]), true);

    const summary = summarize(found);
    assert.equal(summary.total, found.length);
    assert.equal(summary.files, 1);
    assert.equal(summary.critical, 1);
    for (const level of SEVERITIES) assert.equal(typeof summary[level], "number");
  });

  test("audit: every finding carries what a reader needs to act", () => {
    for (const finding of scanSource('const key = "sk-proj-abc123def456ghi789jkl";\neval(x);', "src/app.js")) {
      assert.equal(typeof finding.rule, "string");
      assert.equal(SEVERITIES.includes(finding.severity), true);
      assert.equal(finding.line > 0, true);
      assert.equal(finding.message.length > 0, true);
      assert.equal(finding.fix.length > 0, true, "a finding without a remedy is a complaint");
      assert.equal(finding.file, "src/app.js");
    }
  });

  test("audit: malformed input is handled without throwing", () => {
    assert.deepEqual(scanSource("", "x.js"), []);
    assert.deepEqual(scanSource(null, "x.js"), []);
    assert.deepEqual(scanSource(undefined, "x.js"), []);
    assert.equal(Array.isArray(scanSource("const a = 1;", "")), true);
    // An unterminated construct must not hang or throw.
    assert.equal(Array.isArray(scanSource("const a = `unterminated ${", "x.js")), true);
  });
}

/**
 * Starting and stopping long-running processes.
 *
 * The property that matters is the boundary: DI may stop what it started and
 * nothing else. A server the user is running in their own terminal must stay
 * untouched, whatever the model asks for.
 */
export function registerDiServerTests(test) {
  test("server: a process that exits instead of serving is reported, not reported as started", async () => {
    const { createServerTools } = await import("../src/di/shell.js");
    const [start] = createServerTools({ cwd: process.cwd(), startTimeoutMs: 4000 });
    const result = await start.execute({ command: "node --version", port: 4398 });
    assert.equal(result.started, false);
    assert.equal(typeof result.output, "string");
    assert.match(result.note, /exited instead of serving/);
  });

  test("server: DI cannot stop a port it did not start", async () => {
    const { createServerTools } = await import("../src/di/shell.js");
    const [, stop] = createServerTools({ cwd: process.cwd() });
    const result = await stop.execute({ port: 4397 });
    assert.equal(result.stopped, false);
    assert.match(result.note, /Nothing is running/);
  });

  test("server: arguments are validated before anything is spawned", async () => {
    const { createServerTools } = await import("../src/di/shell.js");
    const [start, stop] = createServerTools({ cwd: process.cwd() });
    for (const bad of [{}, { command: "npm run dev" }, { port: 3000 }, { command: "", port: 3000 },
                       { command: "npm run dev", port: 0 }, { command: "npm run dev", port: 70000 },
                       { command: "npm run dev", port: 3000, extra: 1 }]) {
      assert.equal(start.validate(bad), false, `accepted: ${JSON.stringify(bad)}`);
    }
    assert.equal(start.validate({ command: "npm run dev", port: 3000 }), true);
    for (const bad of [{}, { port: "3000" }, { port: 0 }, { port: 3000, extra: 1 }]) {
      assert.equal(stop.validate(bad), false, `accepted: ${JSON.stringify(bad)}`);
    }
    assert.equal(stop.validate({ port: 3000 }), true);
  });

  test("server: killing other processes stays blocked", async () => {
    const { classify } = await import("../src/di/shell.js");
    for (const command of ["kill 1234", "pkill -f node", "killall node", "lsof -ti:3000"]) {
      assert.equal(classify(command, { root: process.cwd() }).allowed, false, `allowed: ${command}`);
    }
  });
}

/** A refusal and a crash must stay distinguishable to the host. */
export function registerDiRefusalTests(test) {
  test("agent: a declined call is reported as refused, a broken tool as failed", async () => {
    const { runAgent } = await import("../src/di/agent.js");
    const ok = { name: "write_file", description: "x", parameters: { type: "object", properties: {}, additionalProperties: false },
      validate: () => true, execute: async () => ({ ok: true }) };
    const broken = { name: "bad_tool", description: "x", parameters: { type: "object", properties: {}, additionalProperties: false },
      validate: () => true, execute: async () => { throw new Error("boom"); } };
    let turn = 0;
    const provider = { async complete() {
      turn += 1;
      if (turn === 1) return { role: "assistant", content: "", toolCalls: [{ id: "1", name: "write_file", arguments: {} }] };
      if (turn === 2) return { role: "assistant", content: "", toolCalls: [{ id: "2", name: "bad_tool", arguments: {} }] };
      return { role: "assistant", content: "done", toolCalls: [] };
    } };
    const ends = [];
    const result = await runAgent({ provider, prompt: "x", tools: [ok, broken],
      authorize: async (call) => call.name !== "write_file",
      onEvent: (event) => { if (event.type === "tool-end") ends.push(event); } });

    assert.equal(ends.length, 2);
    assert.deepEqual({ isError: ends[0].isError, refused: ends[0].refused }, { isError: true, refused: true });
    assert.deepEqual({ isError: ends[1].isError, refused: ends[1].refused }, { isError: true, refused: false });
    // The model is told a refusal is a decision, so it does not apologise.
    const declined = result.messages.find((m) => m.role === "tool" && m.callId === "1");
    assert.match(declined.content, /declined this call/);
    assert.match(declined.content, /not a failure/);
  });
}

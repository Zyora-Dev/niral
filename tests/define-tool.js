import assert from "node:assert/strict";
import { defineTool, str, int, num, bool, list } from "../src/di/define-tool.js";
import { runAgent } from "../src/di/agent.js";

/**
 * A tool declared once.
 *
 * The schema tells the model what to send and the validator decides what is
 * accepted; written separately they drift, and a model's malformed call
 * reaches execute as a crash rather than a retry. These assert that the two
 * stay one statement.
 */
export function registerDefineToolTests(test) {
  const example = () => defineTool({
    name: "send_invoice",
    description: "Send an invoice to a customer by email.",
    input: {
      email: str({ required: true, max: 254, pattern: /^[^@\s]+@[^@\s]+$/ }),
      amount: int({ required: true, min: 1, max: 1_000_000 }),
      currency: str({ enum: ["INR", "USD"] }),
      items: list(str({ max: 80 }), { max: 20 }),
      draft: bool(),
    },
    run: async (args) => ({ sent: true, ...args }),
  });

  test("defineTool: the schema says what the validator enforces", () => {
    const tool = example();
    assert.deepEqual(tool.parameters.required, ["email", "amount"]);
    assert.equal(tool.parameters.additionalProperties, false,
      "a model inventing a field must fail validation, not be silently ignored");
    assert.equal(tool.parameters.properties.currency.enum.join(","), "INR,USD");
    assert.equal(tool.parameters.properties.amount.maximum, 1_000_000);
  });

  test("defineTool: every way of being wrong is caught and named", () => {
    const tool = example();
    const cases = [
      [{ email: "a@b.com", amount: 500, currency: "INR" }, null],
      [{ amount: 500 }, /email is required/],
      [{ email: "a@b.com", amount: "500" }, /amount must be a number/],
      [{ email: "a@b.com", amount: 1.5 }, /whole number/],
      [{ email: "a@b.com", amount: 0 }, /at least 1/],
      [{ email: "a@b.com", amount: 5, currency: "GBP" }, /one of: INR, USD/],
      [{ email: "not-an-email", amount: 5 }, /expected format/],
      [{ email: "a@b.com", amount: 5, extra: 1 }, /not an argument/],
      [{ email: "a@b.com", amount: 5, items: Array(25).fill("x") }, /at most 20/],
      [{ email: "a@b.com", amount: 5, draft: "yes" }, /true or false/],
      ["not an object", /expected an object/],
      [null, /expected an object/],
    ];
    for (const [args, expected] of cases) {
      const issue = tool.validationIssue(args);
      if (expected === null) assert.equal(issue, null, `rejected a valid call: ${JSON.stringify(args)}`);
      else assert.match(issue ?? "", expected, `accepted: ${JSON.stringify(args)}`);
    }
  });

  test("defineTool: a tool without a usable description is refused", () => {
    // The description is how a model decides to call it. An empty one is a
    // tool that will never be chosen, or chosen for the wrong reason.
    assert.throws(() => defineTool({ name: "x", description: "", input: {}, run: () => {} }), /description/);
    assert.throws(() => defineTool({ name: "x", description: "short", input: {}, run: () => {} }), /description/);
  });

  test("defineTool: a malformed declaration fails at definition, not at call time", () => {
    assert.throws(() => defineTool({ name: "has spaces", description: "A valid description here.", run: () => {} }), /name/);
    assert.throws(() => defineTool({ name: "ok", description: "A valid description here.", run: null }), /run/);
    assert.throws(
      () => defineTool({ name: "ok", description: "A valid description here.", input: { bad: "string" }, run: () => {} }),
      /must be declared with/,
    );
  });

  test("defineTool: the agent accepts it and validates before executing", async () => {
    let executed = 0;
    const tool = defineTool({
      name: "lookup_order",
      description: "Find an order by its reference number.",
      input: { ref: str({ required: true, max: 20 }) },
      run: async ({ ref }) => { executed += 1; return { ref, status: "shipped" }; },
    });

    let turn = 0;
    const provider = { async complete() {
      turn += 1;
      if (turn === 1) return { role: "assistant", content: "", toolCalls: [{ id: "1", name: "lookup_order", arguments: { wrong: "x" } }] };
      if (turn === 2) return { role: "assistant", content: "", toolCalls: [{ id: "2", name: "lookup_order", arguments: { ref: "ORD-9" } }] };
      return { role: "assistant", content: "It has shipped.", toolCalls: [] };
    } };

    const result = await runAgent({
      provider, prompt: "where is my order", tools: [tool],
      authorize: async () => true, maxValidationRetries: 1,
    });
    assert.equal(result.text, "It has shipped.");
    assert.equal(executed, 1, "the malformed call must never reach run()");
  });

  test("defineTool: run receives validated arguments and can be cancelled", async () => {
    const tool = defineTool({
      name: "slow",
      description: "A tool that honours cancellation.",
      input: { n: num({ required: true }) },
      run: async ({ n }, { signal }) => { signal?.throwIfAborted(); return n * 2; },
    });
    assert.equal(await tool.execute({ n: 21 }), 42);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(tool.execute({ n: 1 }, { signal: controller.signal }));
  });

  test("defineTool: a list validates each item, not only the list", () => {
    const tool = defineTool({
      name: "tag",
      description: "Attach tags to a record.",
      input: { tags: list(str({ max: 5 }), { required: true }) },
      run: async () => ({}),
    });
    assert.equal(tool.validate({ tags: ["ok", "fine"] }), true);
    assert.match(tool.validationIssue({ tags: ["ok", "far too long"] }) ?? "", /tags\[1\]/);
    assert.match(tool.validationIssue({ tags: "not a list" }) ?? "", /must be a list/);
  });
}

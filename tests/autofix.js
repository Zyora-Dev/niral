import assert from "node:assert/strict";
import { autofix, proposeFix, applyFix } from "../src/autofix.js";
import { compileClient } from "../src/compiler/codegen.js";

/**
 * Repairing a compile error is only acceptable when it cannot go wrong.
 * A repair that claims success without compiling, or that leaves a file worse
 * than it found it, is more expensive than no repair at all — so those two
 * properties are asserted before any coverage is.
 */
export function registerAutofixTests(test) {
  const compile = (source, options) => compileClient(source, options);

  test("autofix: a claimed repair always compiles", () => {
    const broken = [
      "<div><p>hello</p>",
      "<ul>{#for item of items}<li>{item}</li></ul>",
      "<p>{#if ready}yes</p>",
      "<script>\n  let { title } = $props\n  const leak = process.env.SECRET\n</script>\n<h1>{title}</h1>",
    ];
    for (const source of broken) {
      const result = autofix(source, "t.niral", compile);
      if (!result.fixed) continue;
      assert.doesNotThrow(() => compile(result.source, { filename: "t.niral" }),
        `claimed a repair that does not compile: ${source}`);
    }
  });

  test("autofix: a repair it cannot make leaves the file exactly as it was", () => {
    // Nothing here has a single obvious closer, so none should be attempted.
    for (const source of ["<p>{#if a}{#for b of c}x</p>", "<<<>>>", "{{{{"]) {
      const result = autofix(source, "t.niral", compile);
      if (result.fixed) continue;
      assert.equal(result.source, source, "a failed repair must not modify the input");
    }
  });

  test("autofix: the common closers are restored", () => {
    const cases = [
      ["<div><p>hello</p>", "</div>"],
      ["<ul>{#for item of items}<li>{item}</li></ul>", "{/for}"],
      ["<p>{#if ready}yes</p>", "{/if}"],
    ];
    for (const [source, expected] of cases) {
      const result = autofix(source, "t.niral", compile);
      assert.equal(result.fixed, true, `did not repair: ${source}`);
      assert.equal(result.source.includes(expected), true, `expected ${expected} in the repair`);
      assert.doesNotThrow(() => compile(result.source, { filename: "t.niral" }));
    }
  });

  test("autofix: a secret in client code is removed, not closed", () => {
    const source = "<script>\n  let { a } = $props\n  const k = process.env.STRIPE_KEY\n</script>\n<p>{a}</p>";
    const result = autofix(source, "t.niral", compile);
    assert.equal(result.fixed, true);
    assert.equal(result.source.includes("process.env"), false, "the leaking line must be gone");
    assert.equal(result.source.includes("$props"), true, "the rest of the script must survive");
  });

  test("autofix: valid source is returned untouched", () => {
    const source = "<script>\n  let { title } = $props\n</script>\n<h1>{title}</h1>";
    const result = autofix(source, "t.niral", compile);
    assert.equal(result.fixed, false, "nothing was broken, so nothing was repaired");
    assert.equal(result.source, source);
    assert.equal(result.error, null);
  });

  test("autofix: every repair reports which error it answered", () => {
    const result = autofix("<div><p>hello</p>", "t.niral", compile);
    assert.equal(result.applied.length > 0, true);
    for (const step of result.applied) {
      assert.equal(typeof step.code, "string", "a repair without its error code cannot be reviewed");
      assert.equal(typeof step.why, "string");
      assert.equal(Number.isInteger(step.at), true);
    }
  });

  test("autofix: malformed input is handled without throwing", () => {
    for (const source of ["", "   ", "<", "{"]) {
      assert.doesNotThrow(() => autofix(source, "t.niral", compile));
    }
    assert.equal(proposeFix("", { code: "NIRAL011" }), null);
    assert.equal(proposeFix("<p>x</p>", { code: "NOT_A_REAL_CODE" }), null);
    assert.equal(proposeFix(null, { code: "NIRAL011" }), null);
  });

  test("autofix: applying a proposal does what the proposal said", () => {
    assert.equal(applyFix("abcd", { at: 2, insert: "X" }), "abXcd");
    assert.equal(applyFix("abcd", { at: 1, remove: 2 }), "ad");
  });
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { test } from "node:test";
import { assert, checksOk, checksFail, run } from "./helpers.js";
import { compileNiralScript } from "../compile.js";

const strict = { strictTypes: true };
const COLOR = "enum Color { Red, Green, Blue }\n";
const SHAPE = 'type Shape = { kind: "circle", r: number } | { kind: "label", text: string }\n';
const fn = (signature, body) => `export function f(${signature} {\n${body}\n}`;
const call = async (source, ...args) => (await run(source, strict)).instance.values.f(...args);

test("each case is its own scope", async () => {
  assert.equal(await call(fn("n: number): number", "switch (n) { case 1:\n let x = 1\n return x\n default:\n let x = 2\n return x }"), 5), 2);
  assert.equal(await call(fn("n: number): number", "const x = 1\n switch (n) { case 1:\n const x = 9\n return x }\n return x"), 1), 9);
  // JavaScript would accept this and throw when case 2 reads the skipped binding.
  checksFail(fn("n: number): number", "switch (n) { case 1:\n let x = 1\n case 2:\n return x\n default: return 0 }"), { code: "NRS073" });
});

test("break belongs to the switch it is written in, not to a function inside or outside it", async () => {
  assert.equal(await call(fn("n: number): string", 'switch (n) { case 1:\n function g(): number { return 1 }\n g()\n break }\n return "ok"'), 1), "ok");
  for (const inner of ["function g() { break }", "const g = () => { break }", "class A { go() { break } }", "class A { static { break } }"]) {
    checksFail(fn("n: number)", `switch (n) { case 1: ${inner} }`), /break is only valid inside a loop or switch/);
  }
  checksFail(fn("n: number)", "switch (n) { case 1: { const g = (): number => { return 1 } } }\n break"), /break is only valid/);
});

test("a case test is a whole expression", async () => {
  assert.equal(await call(fn("n: number): number", "switch (n) { case n > 5 ? 9 : 1: return 1\n case 2 /* a: b */: return 2\n case -3: return 3\n default: return 0 }"), -3), 0 + 3);
  checksFail(fn("n: number)", "switch (n) { case : return }"), /Case needs a value/);
});

test("a switch ends a function only when every way through it does", () => {
  checksFail(fn("n: number): string", 'switch (n) { case 1:\n if (n > 0) { break }\n return "a"\n default: return "b" }'), /received undefined/);
  checksFail(fn("n: number): string", 'switch (n) { case 1: return "a"\n default: }'), /received undefined/);
  checksOk(fn("n: number): string", 'let x = 0\n switch (n) { case 1: x = 1\n default: return "b" }'), strict);
  checksOk(fn("n: number): string", 'switch (n) { case 1:\n for (const i of [1]) { break }\n return "a"\n break\n default: return "b" }'), strict);
});

test("cases that cover every value need no default, and a gap is named", () => {
  checksOk(COLOR + fn("c: Color): number", "switch (c) { case Color.Red: return 1\n case Color.Green: return 2\n case Color.Blue: return 3 }"), strict);
  checksFail(COLOR + fn("c: Color): number", "switch (c) { case Color.Red: return 1 }"), /does not handle Color\.Green, Color\.Blue/);
  checksFail(fn('s: "x" | "y"): number', 'switch (s) { case "x": return 1 }'), /does not handle "y"/);
  checksOk(fn("b: boolean): number", "switch (b) { case true: return 1\n case false: return 2 }"), strict);
  checksOk(fn("v: string | number): number", 'switch (typeof v) { case "string": return v.length\n case "number": return v }'), strict);
  checksFail(fn("n: number): number", "switch (n) { case 1: return 1 }"), /received undefined/);
});

test("cases narrow a union, and so does what is left after them", async () => {
  const area = SHAPE + fn("s: Shape): number", 'switch (s.kind) { case "circle": return s.r\n default: return s.text.length }');
  assert.equal(await call(area, { kind: "label", text: "four" }), 4);
  checksOk(SHAPE + fn("s: Shape): number", 'switch (s.kind) { case "circle": return s.r }\n return s.text.length'), strict);
  checksFail(SHAPE + fn("s: Shape): number", 'switch (s.kind) { case "circle":\n case "label": return s.r }'), /'r' does not exist/, strict);
  checksFail(fn("p: string | null): number", 'if (p === null) { return 0 }\n switch (p.length) { case 1:\n p = null\n break }\n return p.length'), /narrow it first/, strict);
  checksOk(fn("n: number): number", "switch (n) { case 1:\n break\n case 2:\n case 3: return n + 1 }\n return n + 1"), strict);
  checksOk('enum Kind { A, B }\ntype T = { kind: Kind.A, n: number } | { kind: Kind.B, s: string }\n' + fn("t: T): number", "switch (t.kind) { case Kind.A: return t.n\n case Kind.B: return t.s.length }"), strict);
});

test("narrowing by a kind several members share keeps those members", () => {
  checksOk('type T = { kind: "a" | "b", n: number } | { kind: "c" }\n' + fn("t: T): number", 'if (t.kind === "a") { return t.n }\n return 0'), strict);
  // This recursive type used to crash the compiler with "Converting circular structure to JSON".
  checksOk('type T = { kind: "a", next: T | null } | { kind: "b" }\n' + fn("t: T): number", 'if (t.kind === "a") { const x = 1 } else { const y = 2 }\n return 1'), strict);
});

test("a repeated constant case is rejected", () => {
  checksFail(fn("n: number)", "switch (n) { case 1: return\n case 1: return }"), { code: "NRS072", message: /Duplicate case '1'/ });
  checksFail(COLOR + fn("c: Color)", "switch (c) { case Color.Red: return\n case 0: return }"), /Duplicate case '0'/);
  checksOk(fn('n: number | string)', 'switch (n) { case 1: return\n case "1": return }'), strict);
  checksOk("function g(): number { return 1 }\n" + fn("n: number)", "switch (n) { case g(): return\n case g(): return }"), strict);
});

test("super() inside a switch is rejected like other branching statements", () => {
  checksFail("class A { }\nclass B extends A { constructor(n: number) { switch (n) { case 1: super() } } }", { code: "NRS074" });
});

test("enum members are read-only, negative values number onward, and members are types", async () => {
  for (const write of ["Color.Red = 5", 'Color["Red"] = 5', "Color.Red++", "const X = Color\n X.Red = 5"]) {
    checksFail(COLOR + `function f() { ${write} }`, { code: "NRS074", message: /member of enum 'Color'/ });
  }
  checksOk(COLOR + fn("): number", "const o = { c: Color.Red }\n o.c = Color.Green\n return o.c"), strict);
  assert.deepEqual({ ...(await run("enum N { A = -2, B, C, D = 9, E }")).instance.values.N }, { A: -2, B: -1, C: 0, D: 9, E: 10 });
  checksFail(COLOR + "const c: Color.Red = Color.Green", /Expected number literal 0/, strict);
  checksFail(COLOR + "type T = Color.Pink", /has no member 'Pink'/);
  checksFail("type A = number\ntype T = A.x", /'A' is not an enum/);
});

test("an exported enum brings its value and type through imports and re-exports", async () => {
  const files = {
    "/kind.nrs": 'export enum Kind { A = -1, B }\nexport type Item = { kind: Kind.A, n: number } | { kind: Kind.B, s: string }',
    "/index.nrs": 'export { Kind as K } from "./kind.nrs"',
  };
  const options = { ...strict, filename: "/main.nrs", resolveModule: specifier => ({ filename: specifier.slice(1), source: files[specifier.slice(1)] }) };
  const source = 'import { K } from "./index.nrs"\nimport type { Item } from "./kind.nrs"\nconst first: K = K.B\n'
    + fn("i: Item): number", "switch (i.kind) { case K.A: return i.n\n case K.B: return i.s.length }");
  const { instance } = await run(source, options);
  assert.deepEqual([instance.values.first, instance.values.f({ kind: -1, n: 4 }), instance.values.f({ kind: 0, s: "hey" })], [0, 4, 3]);
  assert.throws(() => compileNiralScript('import { K } from "./index.nrs"\nconst k: K = 7', "/main.nrs", options), /Expected/);
  assert.throws(() => compileNiralScript('import { K } from "./index.nrs"\nfunction f() { K.A = 1 }', "/main.nrs", options), /member of enum 'Kind'/);
});

// Hand-picked cases missed that a conditional `break` lets a function fall off its end.
// So: generate switches, and hold every program the checker accepts to its word. It must
// do what the same JavaScript does, and never return undefined where it promised a number.
test("generated switches that check run like JavaScript and always return", async () => {
  let seed = 7;
  const below = n => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) % n; };
  const pick = list => list[below(list.length)];
  const cases = { "x.k": ['"a"', '"b"', '"c"'], c: ["true", "false"], e: ["E.A", "E.B"], p: ["null", '"z"'], q: ["1", "-1"], "typeof p": ['"string"', '"object"'] };
  const value = () => pick(["1", "2", "r", "q + 1", "x.n", "x.s.length", "p.length"]);
  const condition = () => pick(["c", 'x.k === "a"', "p === null", "e !== E.A", "q === 1"]);
  function body(depth) {
    const out = [];
    if (!below(10)) return "";
    if (!below(3)) out.push(`if (${condition()}) {\n${pick(["break", `return ${value()}`, "r = 3", "p = null"])}\n}`);
    if (!below(6)) out.push(pick(["r = 2", 'p = "z"', "p = null"]));
    if (depth && !below(4)) out.push(choose(depth - 1));
    if (!below(8)) out.push(`try {\n${pick(["return 1", "break", "r = 1"])}\n} finally {\n${pick(["r = 4", "return 3"])}\n}`);
    if (below(10) < 7) out.push(`return ${value()}`);
    if (!below(4)) out.push("break");
    return out.join("\n");
  }
  function choose(depth) {
    const subject = pick(Object.keys(cases));
    const clauses = cases[subject].filter(() => below(6)).map(test => `case ${test}:`);
    if (!clauses.length || !below(3)) clauses.splice(below(clauses.length + 1), 0, "default:");
    return `switch (${subject}) {\n${clauses.map(clause => `${clause}\n${body(depth)}`).join("\n")}\n}`;
  }
  const inputs = [];
  for (const x of [{ k: "a", n: 3 }, { k: "b", s: "bb" }, { k: "c", n: 4, s: "ccc" }]) for (const p of [null, "z", "other"]) for (const c of [true, false]) for (const e of [-1, 0]) for (const q of [1, -1, 5]) inputs.push([x, p, c, e, q]);
  const outcomes = f => inputs.map(input => f(...input));
  let accepted = 0;
  for (let index = 0; index < 1500; index++) {
    const code = `${below(3) ? "" : choose(0) + "\n"}${choose(2)}`;
    const source = 'enum E { A = -1, B }\ntype X = { k: "a", n: number } | { k: "b", s: string } | { k: "c", n: number, s: string }\n'
      + `export function f(x: X, given: string | null, c: boolean, e: E, q: number): number {\nlet p: string | null = given\nlet r: number = 0\n${code}\n}`;
    let output;
    try { output = compileNiralScript(source, "generated.nrs", strict); }
    catch (error) { assert.match(String(error.code), /^NRS/, `the compiler crashed: ${error.stack}\n${source}`); continue; }
    accepted++;
    const module = await import("data:text/javascript;base64," + Buffer.from(output.code).toString("base64"));
    const actual = outcomes(module.createInstance().values.f);
    assert.ok(actual.every(Number.isFinite), `accepted, but does not always return a number:\n${source}`);
    const plain = new Function("E", `return function (x, given, c, e, q) {\nlet p = given\nlet r = 0\n${code}\n}`)({ A: -1, B: 0 });
    assert.deepEqual(actual, outcomes(plain), `differs from JavaScript:\n${source}`);
  }
  assert.ok(accepted > 100, `only ${accepted} generated programs were accepted, too few to mean anything`);
});

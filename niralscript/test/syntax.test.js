// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
// Everyday JavaScript syntax. Behaviour is checked against the engine itself: the same
// source runs once compiled and once as it is, and both must give the same result.
import { test } from "node:test";
import { inspect } from "node:util";
import { assert, checksOk, checksFail, run } from "./helpers.js";
import { compileNiralScript } from "../compile.js";
import { linkNiralScript } from "../modules.js";
import { parseNiralScript } from "../parser.js";

const HOST = { undefined, Symbol, Error, String, Promise, Object, Array };
const strict = { strictTypes: true };
const show = value => inspect(value, { depth: 6, breakLength: Infinity });
async function result(body, header = "function result()") {
  const { module } = await run(`${header} {\n${body}\n}`, { globals: Object.keys(HOST) });
  return module.createInstance({}, HOST).values.result();
}
async function same(body, header) {
  const expected = await new Function(`${header ?? "function result()"} {\n${body}\n}\nreturn result()`)();
  assert.equal(show(await result(body, header)), show(expected), body);
  return expected;
}

test("regular expressions are told apart from division", async () => {
  await same('const a = 12, b = 2, g = 3\nlet i = 6\nreturn [a / b / g, (a) / b, i++ / 2, [8][0] / 2 / 2]');
  await same('const r = /["\'`{}()]|\\/|[/\\]]/g\nreturn "a\\"b/c]d{".replace(r, "_")');
  await same('const f = s => /x/.test(s)\nreturn [f("x"), !/x/.test("x"), "a" + /b/.source, true ? /c/.flags : /d/, `${"a}b".replace(/}/, "{")}${/`/.source}`]');
  for (const bad of ["/abc", "/(/", "/a/zz"]) checksFail(`const r = ${bad}`, { code: "NRS071" });
  checksFail("const r: string = /a/", /Expected string, received RegExp/);
});

test("logical assignment writes only when it needs to", async () => {
  await same("let calls = 0\nconst v = () => { calls++\nreturn 7 }\nconst o = { a: 1, b: null, c: 0, d: 2 }\no.a ??= v()\no.b ??= v()\no.c ||= v()\no.d &&= v()\nreturn [o, calls]");
  const { instance } = await run("state count = null\nexport function f() { count ??= 3\n count &&= count + 1\n return count }");
  assert.equal(instance.values.f(), 4);
});

test("let may start empty, and declarations may be listed", async () => {
  await same("let x\nlet y, z = 2\ny = 1\nif (z > 1) { x = 9 }\nconst a = 1,\n  b = [a, 2],\n  { c, d = 4 } = { c: 3 }\nreturn [x, y, z, a, b, c, d]");
  for (const body of ["return x", "if (c) x = 1\nreturn x", "for (const v of [1]) x = v\nreturn x", "try { x = 1 } catch { }\nreturn x", "switch (1) { case 1: if (c) break\nx = 2 }\nreturn x"]) {
    checksFail(`function f(c: boolean): number { let x: number\n${body} }`, { code: "NRS074", message: "'x' is read before it has a value" });
  }
  checksOk("function f(c: boolean): number { let x: number\nif (c) x = 1; else { while (true) { x = 2\nbreak } }\nreturn x }", strict);
  checksOk("function f(): number { let x\nx = 1\nreturn x + 1 }", strict);
  checksOk("function f(): number { let x = null\nx ??= 1\nreturn x }", strict);
  checksFail("function f(c: boolean): number { let x\nif (c) x = 1\nreturn x }", /undefined/, strict);
});

test("objects have methods, accessors and computed keys", async () => {
  await same('const k = "b"\nconst o = { n: 2, double() { return this.n * 2 }, get half() { return this.n / 2 }, set half(v) { this.n = v * 2 }, [k]: 1, [`${k}c`]: 3, ["d"]() { return 4 }, get [k + "e"]() { return 5 } }\no.half = 10\nreturn [o.double(), o.half, o.n, o.b, o.bc, o.d(), o.be]');
  await same("const get = 1, set = 2, async = 3\nreturn [{ get, set, async }, { get() { return 5 } }.get(), { n: 3, go() { return [1].map(x => x * this.n) } }.go()]");
  await same('const o = { a: undefined, b: 2 }\ndelete o.b\nreturn ["a" in o, "b" in o, o]');
  checksFail("function f(o: { n: number }) { delete o.n }", /delete needs an optional property/);
  checksFail('const o = { n: 1, bad() { this.n = "x" } }', /Expected number, received string/, strict);
  checksFail("let x = 1\ndelete x", /delete removes a property/);
});

test("bodies may be one statement, and i++ has a value", async () => {
  await same("let t = 0\nfor (const x of [1, 2, 3]) if (x > 1) t += x; else t -= 1\nwhile (t < 10) t++\ndo t--\nwhile (t > 8)\nconst out = []\nfor (let i = 0, j = 3; i < j; i++, j--) out.push([i, j])\nconst xs = [5, 6, 7]\nlet i = 0\nreturn [t, out, xs[i++], xs[++i], i--, i, xs[0]++, --xs[0]]");
  await same("const f = (a, b) => { if (a) if (b) return 1; else return 2\n return 3 }\nreturn [f(1, 1), f(1, 0), f(0, 1)]");
  const { instance } = await run("state n = 0\nexport function f() { return [n++, ++n, n--, n] }");
  assert.deepEqual(instance.values.f(), [0, 2, 2, 1]);
  checksFail("if (true) const x = 1", /needs a braced block/);
  checksFail("const n = 0\nconst m = n++", { code: "NRS074" });
});

test("generators, async iteration and tagged templates", async () => {
  await same('const log = []\nfunction* inner() { yield 2\n yield 3 }\nfunction* g() { try { const got = yield 1\n yield* inner()\n yield got } finally { log.push("end") } }\nconst it = g()\nreturn [it.next().value, it.next("sent").value, [...it], log]');
  await same("class R { constructor(n) { this.n = n }\n *[Symbol.iterator]() { for (let i = 0; i < this.n; i++) yield i } }\nconst o = { *[Symbol.iterator]() { yield 7 } }\nreturn [...new R(3), ...o]");
  await same("async function* g() { yield 1\n yield 2 }\nlet t = 0\nfor await (const x of g()) t += x\nfor await (const y of [Promise.resolve(10)]) t += y\nreturn t", "async function result()");
  await same("const tag = (s, ...v) => [s.join(\"|\"), s.raw.join(\"|\"), v]\nconst a = 1\nreturn [tag`x\\n${a}y${a + 1}`, String.raw`a\\nb`]");
  checksOk("function* g(): Generator<number> { yield 1 }\nfunction f(): number { let t = 0\nfor (const x of g()) t += x\nreturn t }", strict);
  checksFail('function* g(): Iterable<number> { yield "a" }', /Expected number/);
  checksFail("function f() { yield 1 }", /only valid inside a generator/);
  checksFail("function f(x) { for await (const y of x) { } }", /only valid inside an async function/);
});

test("using disposes in reverse, however the block ends", async () => {
  const open = 'const log = []\nconst open = name => ({ name, [Symbol.dispose]() { log.push("close " + name) } })\n';
  // Written out rather than compared: not every engine this runs on has using.
  assert.deepEqual(await result(`${open}function go() { using a = open("a")\n using none = null\n using b = open("b")\n log.push("body")\n return a.name + b.name }\nreturn [go(), log]`), ["ab", ["body", "close b", "close a"]]);
  assert.deepEqual(await result(`${open}try { using a = open("a")\n throw new Error("x") } catch (e) { log.push(e.message) }\nfor (const n of ["1", "2"]) { using a = open(n)\n if (n === "1") continue\n log.push("in") }\nreturn log`), ["close a", "x", "close 1", "in", "close 2"]);
  assert.deepEqual(await result('const log = []\n{ await using a = { async [Symbol.asyncDispose]() { log.push("closing")\n await null\n log.push("closed") } }\n log.push("body") }\nreturn log', "async function result()"), ["body", "closing", "closed"]);
  assert.deepEqual(await result('const bad = n => ({ [Symbol.dispose]() { throw new Error(n) } })\ntry { using a = bad("a")\n throw new Error("body") } catch (e) { return [e.name, e.error.message, e.suppressed.message] }'), ["SuppressedError", "a", "body"]);
  await same("const using = 1\nreturn using + 1");
  checksFail("using x = null", /needs a function or block/);
  checksFail("function f() { switch (1) { case 1: using x = null } }", /needs a braced block/);
});

test("derived values stay pure through the new syntax", () => {
  for (const source of [
    "state a = 1\nderive b = a++",
    "state n = 0\nconst o = { get v() { n++\nreturn 1 } }\nderive b = o.v",
    "state n = 0\nconst o = { get v() { n++\nreturn 1 } }\nderive b = { ...o }",
    "function* g() { yield 1 }\nderive b = [...g()]",
    "state n = 0\nclass A { *[Symbol.iterator]() { n++\nyield 1 } }\nconst a = new A()\nderive b = [...a]",
    'derive b = import("./x.js")',
  ]) checksFail(source, { code: "NRS075" }, { globals: ["Symbol"] });
  checksFail("state a = 1\nderive b = { a }\nfunction f() { delete b.a }", { code: "NRS074" });
});

test("modules import and export by default, by namespace and by star", async () => {
  const files = {
    "/a.nrs": 'export enum Kind { A, B }\nexport type Item = { kind: Kind, n: number }\nexport const one = 1\nexport class C { n = 5 }\nexport default function describe(i: Item): string { return i.kind === Kind.A ? "a" : "b" }',
    "/b.nrs": 'export * from "./a.nrs"\nexport * as raw from "./a.nrs"\nexport { default as describe } from "./a.nrs"\nexport const one = "own"',
  };
  const options = { ...strict, filename: "/main.nrs", resolveModule: specifier => ({ filename: specifier.slice(1), source: files[specifier.slice(1)] }) };
  const { instance } = await run('import tell, { Kind as K } from "./a.nrs"\nimport * as b from "./b.nrs"\nconst item: b.Item = { kind: b.Kind.B, n: 1 }\nconst kind: b.Kind.A = K.A\nexport const all = [tell(item), b.describe(item), kind, b.one, b.raw.one, new b.C().n]\nexport default 42', options);
  assert.deepEqual([instance.values.all, instance.values.default], [["b", "b", 0, "own", 1, 5], 42]);
  for (const [source, expected] of [
    ['import * as a from "./a.nrs"\nconst x = a.nope', /does not export 'nope'/],
    ['import * as a from "./a.nrs"\nconst x: a.Nope = 1', /does not export type 'Nope'/],
    ['import * as a from "./a.nrs"\nfunction f() { a.one = 2 }', /Cannot assign to an imported module/],
    ['import x from "./b.nrs"', /does not export 'default'/],
    ["export default 1\nexport default 2", /one default export/],
  ]) assert.throws(() => compileNiralScript(source, "/main.nrs", options), expected, source);
});

test("npm and JavaScript imports stay imports", async () => {
  const { instance, output } = await run('import path, { basename as name } from "node:path"\nimport * as all from "node:path"\nimport "node:fs"\nexport const seen = [name("/a/b.c"), path.basename("/d"), all.basename("/e")]\nexport async function later() { const { sep } = await import("node:path")\n return sep.length }');
  assert.deepEqual(instance.values.seen, ["b.c", "d", "e"]);
  assert.equal(await instance.values.later(), 1);
  assert.ok(!Object.hasOwn(instance.values, "all"), "imported packages are not among the module's values");
  assert.match(output.code, /^import "node:fs";$/m);
  const calls = [];
  linkNiralScript(parseNiralScript('import { a } from "./x.js"\nconst b = () => import("./y.js")', "/m.nrs"), undefined, (specifier, importer) => { calls.push([specifier, importer]); return specifier; });
  assert.deepEqual(calls, [["./x.js", "/m.nrs"], ["./y.js", "/m.nrs"]]);
  for (const specifier of ["./no-extension", "https://host/x.js", "/absolute.js", "./x.js?raw"]) checksFail(`import { a } from "${specifier}"`, { code: "NRS077" });
  for (const source of ['import type { A } from "pkg"', 'export * from "pkg"', 'import("./x.nrs")']) checksFail(source, { code: "NRS078" });
  checksFail('import { f } from "pkg"\nderive d = f(1)', { code: "NRS075" });
});

test("generated programs run like the same JavaScript", async () => {
  let seed = 3;
  const below = n => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) % n; };
  const pick = list => list[below(list.length)];
  let serial;
  const number = depth => pick([() => String(below(7)), () => pick(["a", "b", "n"]), ...depth ? [
    () => `(${number(depth - 1)} ${pick(["+", "-", "*"])} ${number(depth - 1)})`, () => `${number(depth - 1)} / 2`, () => pick(["a", "b"]) + pick(["++", "--"]), () => pick(["++", "--"]) + pick(["a", "b"]),
    () => `(${test()} ? ${number(depth - 1)} : ${number(depth - 1)})`, () => `(xs[${number(0)}] ?? 1)`, () => `o.${pick(["v", "m(2)", "a"])}`, () => `"a/b}c".replace(${pick(["/a/", "/[/}]/g", "/\\//", "/x|b/"])}, "").length`,
  ] : []])();
  const test = () => pick([`${number(0)} ${pick(["<", ">", "==="])} ${number(0)}`, `/[1-4]/.test(\`\${${number(0)}}\`)`, '"b" in o']);
  const simple = loop => pick([`${pick(["a", "b"])} ${pick(["=", "+=", "??=", "||=", "&&="])} ${number(1)}`, `${pick(["a", "b", "o.a"])}${pick(["++", "--"])}`, `log.push(${number(2)})`, "delete o.b", `o.b ??= ${number(1)}`, ...loop ? ["break", "continue"] : []]);
  const block = (depth, loop) => `{\n${statements(depth - 1, loop)}\n}`;
  const either = (depth, loop) => below(2) ? block(depth, loop) : simple(loop);
  const statement = (depth, loop) => {
    if (!depth || !below(3)) return simple(loop);
    const id = serial++;
    return pick([
      () => `if (${test()}) ${either(depth, loop)}${below(2) ? `\nelse ${either(depth, loop)}` : ""}`,
      () => `for (let i${id} = 0, j${id} = ${1 + below(4)}; i${id} < j${id}; i${id}++, j${id}--) ${either(depth, true)}`,
      () => `let w${id} = 0\nwhile (w${id}++ < 3) ${either(depth, true)}`,
      () => `for (const v${id} of gen(${below(4)})) ${either(depth, true)}`,
      () => `let p${id} = ${number(1)}, q${id}\nq${id} = p${id}\nlog.push(q${id})`,
      () => `try ${block(depth, loop)} finally ${block(depth, false)}`,
      () => `switch (${number(1)}) {\ncase 0: ${simple(loop)}\ncase 1: ${simple(loop)}\nbreak\ndefault: ${simple(loop)}\n}`,
    ])();
  };
  const statements = (depth, loop) => Array.from({ length: 1 + below(3) }, () => statement(depth, loop)).join("\n");
  for (let index = 0; index < 400; index++) {
    serial = 0;
    await same(`const log = [], xs = [3, 4], n = 5\nlet a = 1, b\nb = 2\nfunction* gen(k) { for (let i = 0; i < k; i++) yield i }\nconst o = { a: 1, b: 2, m(x) { return this.a + x }, get v() { return this.a * 2 } }\n${statements(3, false)}\nreturn [log, a, b, { ...o }]`);
  }
});

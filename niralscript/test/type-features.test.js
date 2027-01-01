// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { test } from "node:test";
import { assert, checksFail, checksOk } from "./helpers.js";
import { checkNiralScript } from "../check.js";
import { compileNiralScript } from "../compile.js";
import { accepted, globals, refused } from "./type-cases.js";

const strict = { strictTypes: true, globals };
const host = Object.fromEntries(globals.map(name => [name, globalThis[name]]));

async function result(source, options = {}) {
  const { code } = compileNiralScript(source, "entry.nrs", { ...strict, ...options });
  const module = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  return module.createInstance({}, host).values;
}

test("strict checking accepts what TypeScript accepts", () => {
  for (const [name, source] of accepted) assert.doesNotThrow(() => checkNiralScript(source, "test.nrs", strict), `${name}\n${source}`);
});

test("strict checking refuses what TypeScript refuses", () => {
  for (const [name, source, code] of refused) assert.throws(() => checkNiralScript(source, "test.nrs", strict), { code }, `${name}\n${source}`);
});

test("types are erased and the rest runs as written", async () => {
  const programs = {
    optional: ["function f(a: number, b?: number, c?: string) { return [a, b ?? 9, c ?? \"z\"] }\nconst r = [f(1), f(1, 2), f(1, 2, \"q\"), f.length]", [[1,9,"z"],[1,2,"z"],[1,2,"q"],3]],
    optarrow: ["const f = (a?: number) => a ?? 5\nconst g = (a?: number): number => a ?? 6\nconst r = [f(), f(1), g()]", [5,1,6]],
    asconst: ["const c = [\"a\", \"b\"] as const\nconst o = { x: 1, y: [1, 2] } as const\nconst r = [c.length, o.y[1], ({ k: \"v\" } as const).k]", [2,2,"v"]],
    nonnull: ["const m = new Map<string, number>([[\"a\", 1]])\nlet v: { q?: { z: number } } = { q: { z: 4 } }\nconst arr: (number | undefined)[] = [1, undefined]\nconst r = [m.get(\"a\")! + 1, v.q!.z, arr[0]! * 2, !v.q!, m.get(\"a\")! > 0]", [2,4,2,false,true]],
    overload: ["function f(a: string): string\nfunction f(a: number): number\nfunction f(a: string | number): string | number { return a }\nconst r = [f(\"a\"), f(1)]", ["a",1]],
    expover: ["export function f(a: string): string\nexport function f(a: number): number\nexport function f(a: string | number): string | number { return a }\nconst r = [f(\"a\"), f(1)]", ["a",1]],
    abstract: ["abstract class A { abstract name: string\n abstract go(x: number): number\n run(x: number) { return this.go(x) + this.name } }\nclass B extends A { override name = \"b\"\n override go(x: number) { return x * 2 } }\nconst r = new B().run(4)", "8b"],
    impl: ["interface P { x: number, d(): string }\ninterface Q { q?: number }\nclass C implements P, Q { readonly x: number = 3\n q?: number\n late!: string\n d() { return \"d\" + this.x } }\nconst c = new C()\nconst r = [c.d(), Object.keys(c)]", ["d3",["x","q","late"]]],
    ctor: ["class C { readonly a: number\n b?: string\n constructor(a: number)\n constructor(a: string)\n constructor(a: number | string) { this.a = Number(a) }\n get(k: \"a\"): number\n get(k: \"b\"): string\n get(k: string): number | string { return k } }\nconst r = [new C(\"4\").a, new C(1).get(\"a\")]", [4,"a"]],
    staticmod: ["class C { static readonly N = 4\n static make?: number }\nconst r = [C.N, Object.keys(new C())]", [4,[]]],
    predicate: ["function isS(x: unknown): x is string { return typeof x === \"string\" }\nfunction must(x: unknown): asserts x is number { if (typeof x !== \"number\") throw new Error(\"no\") }\nconst v: unknown = 4\nmust(v)\nconst r = [isS(\"a\"), isS(1), v + 1]", [true,false,5]],
    generics: ["function first<T, K extends keyof T>(o: T, k: K): T[K] { return o[k] }\nconst pair = <A, B>(a: A, b: B): [A, B] => [a, b]\nconst r = [first({ a: 1 }, \"a\"), pair(1, \"x\"), first<{ b: number }, \"b\">({ b: 2 }, \"b\")]", [1,[1,"x"],2]],
    nested: ["const m = new Map<string, Array<Record<string, number>>>()\nm.set(\"a\", [{ x: 1 }])\nconst r = [m.get(\"a\")![0].x, 1 < 2, 8 >> 1, 8 >>> 2]", [1,true,4,2]],
    satisfies: ["const o = { a: 1 } satisfies Record<string, number>\nconst r = o.a", 1],
    types: ["type A = { a: number } & { b?: string }\ntype K = keyof A\ntype M = { readonly [P in K]?: A[P] }\ntype C<T> = T extends (infer U)[] ? U : never\ntype E = `on${Capitalize<\"x\" | \"y\">}`\ninterface I { (a: number): string, new (b: string): Date, [k: string]: unknown, m?<T>(x: T): T }\nconst k: K = \"a\"\nconst e: E = \"onX\"\nconst c: C<number[]> = 4\nconst m: M = { a: 1 }\nconst r = [k, e, c, m]", ["a","onX",4,{"a":1}]],
    destr: ["function f({ a, b = 2 }: { a: number, b?: number }, [x, y]: [string, number?] = [\"z\"]) { return [a, b, x, y ?? 0] }\nconst r = [f({ a: 1 }), f({ a: 1, b: 3 }, [\"q\", 4])]", [[1,2,"z",0],[1,3,"q",4]]],
    usingt: ["const r = [] as number[]\nfunction go() { using x: { [Symbol.dispose](): void } = { [Symbol.dispose]() { r.push(2) } }\n r.push(1) }\ngo()", [1,2]],
    interp: ["const q: number | undefined = 5\nconst r = `${q!}-${(q as number) + 1}-${[1, 2].map((x: number): string => `${x!}`).join()}`", "5-6-1,2"],
    castcall: ["const f = (x: unknown) => x\nconst r = [(f as (x: number) => number)(3), (f(\"a\") as string).length]", [3,1]],
    closure: ["let z: (() => number)[] = []\nfor (let i: number = 0; i < 3; i++) z.push(() => i!)\nconst r = [z[0](), z[2]()]", [0,2]],
    getset: ["class T { #v: number = 1\n get v(): number { return this.#v }\n set v(x: number) { this.#v = x! } }\nconst t = new T()\nt.v = 5\nt.v! += 1\nt.v!++\n[t.v!] = [t.v * 2]\nconst r = t.v", 14],
  };
  for (const [name, [source, expected]] of Object.entries(programs)) {
    for (const text of [source, source.replaceAll("\n", "\r\n")]) for (const strictTypes of [true, false]) {
      assert.deepEqual(JSON.parse(JSON.stringify((await result(text, { strictTypes })).r)), expected, name);
    }
  }
});

test("export lists name what a module already declares", async () => {
  const modules = {
    "./a.nrs": "const one = 1\nfunction two() { return 2 }\ntype T = { a: number }\nenum E { X, Y }\nexport { one, two as deux, E, one as default }\nexport type { T }",
    "./b.nrs": 'export * from "./a.nrs"',
  };
  const resolveModule = specifier => ({ filename: specifier, source: modules[specifier] });
  const { r } = await result('import first, { one, deux, E } from "./a.nrs"\nimport * as b from "./b.nrs"\nimport type { T } from "./b.nrs"\nconst t: T = { a: 5 }\nconst r = [first, one, deux(), E.Y, b.one, b.deux(), t.a]', { resolveModule });
  assert.deepEqual(r, [1, 1, 2, 1, 1, 2, 5]);
  const { y, default: fallback } = await result("const z = 4\nexport { z as y, z as default }");
  assert.deepEqual([y, fallback], [4, 4]);
  checksFail("export { nope }", { code: "NRS078" });
  checksFail("const a = 1\nexport { a, a }", { code: "NRS070" });
  checksFail("export const a = 1\nconst b = 2\nexport { b as a }", { code: "NRS078" });
  checksFail("state a = 1\nexport { a }", { code: "NRS078" });
  checksFail('import { two } from "./a.nrs"', { code: "NRS078" }, { resolveModule });
});

test("a function may call whatever is passed to it, unless a derived value depends on it", () => {
  checksOk("export function apply(fn, value) { return fn(value) }");
  checksOk("export function map(xs, f) { const out = []\n for (const x of xs) out.push(f(x))\n return out }\nconst a = map([1], x => x + 1)\nconst b = map([1], x => x * 2)");
  const helper = "function run(f) { return f() }\nstate n = 1\n";
  checksOk(helper + "derive a = run(() => n)\nderive b = run(() => n + 1)");
  checksFail(helper + "function bump() { n = n + 1\n return n }\nderive a = run(() => n)\nconst b = run(bump)", { code: "NRS075" });
  checksFail(helper + "const list = [() => 1]\nderive a = run(list[0])", { code: "NRS075" });
  checksFail("input list\nfunction use(f) { f(list) }\nfunction go() { use(l => { l.x = 1 })\n use(l => { }) }", { code: "NRS074" });
});

test("runtime contracts check tuples, records with any key and template texts", async () => {
  const cases = [
    ["[string, number?]", [["a"], ["a", 1]], [[], ["a", "b"], ["a", 1, 1], "ab"]],
    ["[string, ...number[]]", [["a"], ["a", 1, 2]], [[], ["a", "b"]]],
    ["Record<string, number>", [{}, { a: 1 }], [{ a: "x" }, [], null]],
    ["{ id: number, [key: string]: number }", [{ id: 1, z: 2 }], [{ z: 2 }, { id: 1, z: "a" }]],
    ["`id-${number}`", ["id-4"], ["id-", "id-a", "id-4\n"]],
    ["Partial<{ a: number }>", [{}, { a: 1 }], [{ a: "x" }, { c: 1 }]],
  ];
  for (const [type, good, bad] of cases) {
    const { read } = await result(`export function read(value: unknown): ${type} { return contract<${type}>(value) }`);
    for (const value of good) assert.deepEqual(read(value), value, type);
    for (const value of bad) assert.throws(() => read(value), { code: "NRS081" }, `${type} ${JSON.stringify(value)}`);
  }
  const { read } = await result("export function read(value: unknown): Record<string, { x: number }> { return contract<Record<string, { x: number }>>(value) }");
  const copy = read(JSON.parse('{ "__proto__": { "x": 1 } }'));
  assert.equal(Object.getPrototypeOf(copy), Object.prototype, "a key named __proto__ stays a key");
  assert.ok(Object.hasOwn(copy, "__proto__"));
  for (const type of ["Map<string, number>", "() => void", "unknown"]) checksFail(`function read(value: unknown) { return contract<${type}>(value) }`, /Unsupported runtime contract/);
});

test("untrusted values are followed wherever they go", () => {
  const options = { globals: ["sql", "html", "sanitize", "escape", "Error", "Map"], taintExportedParams: true };
  const caught = [
    "export function run(q, list) {\nreturn sql.query(q)\n}",
    "export function run(q, list) {\nlet s = \"S\"\ns += q\nreturn sql.query(s)\n}",
    "export function run(q, list) {\nlet s = null\ns ??= q\nreturn sql.query(s)\n}",
    "export function run(q, list) {\nlet s\ns = q\nreturn sql.query(s)\n}",
    "export function run(q, list) {\nfor (const x of list) sql.query(x)\n}",
    "export function run(q, list) {\nfor (const { a } of list) sql.query(a)\n}",
    "export function run(q, list) {\nfor (const k in q) sql.query(k)\n}",
    "export function run(q, list) {\nlet a = \"\"\n;[a] = list\nreturn sql.query(a)\n}",
    "export function run(q, list) {\nconst { a } = q\nreturn sql.query(a)\n}",
    "export function run(q, list) {\nconst { a = q } = {}\nreturn sql.query(a)\n}",
    "export function run(q, list) {\nreturn html`<b>${q}</b>`\n}",
    "export function run(q, list) {\nreturn sql.query(q as string)\n}",
    "export function run(q, list) {\nreturn sql.query(q!)\n}",
    "export function run(q, list) {\nreturn (html as any)(q)\n}",
    "export function run(q, list) {\nconst h = html\nreturn h(q)\n}",
    "export function run(q, list) {\nconst { query } = sql\nreturn query(q)\n}",
    "export function run(q, list) {\nreturn sql[\"query\"](q)\n}",
    "export function run(q, list) {\nconst o = { [q]: 1 }\nreturn sql.query(o)\n}",
    "export function run(q, list) {\nconst o = { v() { return q } }\nreturn sql.query(o.v())\n}",
    "export function run(q, list) {\nconst o = { get v() { return q } }\nreturn sql.query(o.v)\n}",
    "export function run(q, list) {\nlist.map(x => sql.query(x))\n}",
    "export function run(q, list) {\nfunction go(x) { sql.query(x) }\nlist.forEach(go)\n}",
    "export function run(q, list) {\nlist.map(x => x.items.map(y => sql.query(y)))\n}",
    "export function run(q, list) {\nq.then((x) => sql.query(x))\n}",
    "export function run(q, list) {\ntry { throw q } catch (e) { sql.query(e) }\n}",
    "export function run(q, list) {\ntry { throw new Error(q) } catch (e) { sql.query(e.message) }\n}",
    "export function run(q, list) {\nfunction bad() { throw q }\ntry { bad() } catch (e) { sql.query(e) }\n}",
    "export function run(q, list) {\nconst o = { }\no.x = q\nreturn sql.query(o.x)\n}",
    "export function run(q, list) {\nconst a = []\na.push(q)\nreturn sql.query(a[0])\n}",
    "export function run(q, list) {\nconst m = new Map()\nm.set(\"a\", q)\nreturn sql.query(m.get(\"a\"))\n}",
    "export function run(q, list) {\nreturn sql.query(...list)\n}",
    "export function run(q, list) {\nconst g = () => q\nreturn sql.query(g())\n}",
    "export function run(q, list) {\nfunction g() { return q }\nreturn sql.query(g())\n}",
    "export function run(q, list) {\nreturn sql.query((() => q)())\n}",
    "export function run(q, list) {\nreturn sql.query(q ? q : \"a\")\n}",
    "export function run(q, list) {\nlet s = \"\"\nswitch (1) { case 1: s = q }\nreturn sql.query(s)\n}",
    "export function run(q, list) {\nfunction* g() { yield q }\nfor (const x of g()) sql.query(x)\n}",
    "function save(x) { sql.query(x) }\nexport function run(q) { save(q) }",
    "function save(...x) { sql.query(x[0]) }\nexport function run(q) { save(q) }",
    "export const run = (q) => sql.query(q)",
    "export default function run(q) { sql.query(q) }",
    "export default (q) => sql.query(q)",
    "function run(q) { sql.query(q) }\nexport { run }",
    "function a(q) { sql.query(q) }\nexport { a as run }",
    "export const run = function (q) { sql.query(q) }",
    "class C { x = \"\"\n put(v) { this.x = v }\n go() { sql.query(this.x) } }\nexport function run(q) { const c = new C()\n c.put(q)\n c.go() }",
    "class C { constructor(v) { sql.query(v) } }\nexport function run(q) { new C(q) }",
  ];
  const clean = [
    "export function run(q, list) {\nreturn sql.query(sanitize(q))\n}",
    "export function run(q, list) {\nreturn html`<b>${1}</b>`\n}",
    "export function run(q, list) {\nreturn html`<b>${escape(q)}</b>`\n}",
    "export function run(q, list) {\ntry { throw \"a\" } catch (e) { sql.query(e) }\n}",
    "export function run(q, list) {\nreturn sql.query(q ? \"b\" : \"a\")\n}",
    "export function run(q, list) {\nconst a = [1]\na.push(2)\nreturn sql.query(a[0])\n}",
    "export function run(q, list) {\nfor (const x of list) sql.query(sanitize(x))\n}",
    "export function run(q, list) {\nreturn sql.query(\"select $1\", [q])\n}",
    "export function run(q, list) {\nconst g = (a = (z) => z) => 1\nreturn sql.query(\"a\")\n}",
    "function save(a, b) { sql.query(a) }\nexport function run(q) { save(\"a\", q) }",
    "function save(x) { sql.query(x) }\nexport function run(q) { save(sanitize(q)) }",
    "export function load(p) { sql.query(p) }",
    "export const load = (p) => sql.query(p)",
    "function run(q) { sql.query(q) }",
    "class C { x = \"\"\n y = \"s\"\n put(v) { this.x = v }\n go() { sql.query(this.y) } }\nexport function run(q) { const c = new C()\n c.put(q)\n c.go() }",
  ];
  for (const source of caught) checksFail(source, { code: "NRS090" }, options);
  for (const source of clean) checksOk(source, options);
  const resolveModule = () => ({ filename: "/h.nrs", source: "export function save(x) { sql.query(x) }" });
  checksFail('import { save } from "./h.nrs"\nexport function run(q) { save(q) }', { code: "NRS090" }, { ...options, resolveModule });
  checksFail('import * as h from "./h.nrs"\nexport function run(q) { h.save(q) }', { code: "NRS090" }, { ...options, resolveModule });
});

test("checking time grows with the program, not with how its values build on each other", () => {
  const repeat = (count, make) => Array.from({ length: count }, (_, index) => make(index)).join("\n");
  const programs = [
    "const v0 = [1]\n" + repeat(40, index => `const v${index + 1} = v${index}.map(x => x + 1)`),
    "const v0 = 1\n" + repeat(40, index => `const v${index + 1} = v${index} + v${index}`),
    'const r = "a"' + ".trim()".repeat(40),
    "function f<T>(x: T): T { return x }\nconst r = " + "f(".repeat(40) + "1" + ")".repeat(40),
    "state d0: number[] = [1]\n" + repeat(300, index => `derive d${index + 1} = d${index}.map(x => x + 1)`),
    `enum E { ${Array.from({ length: 200 }, (_, index) => `M${index}(a: number)`).join(", ")} }\nfunction f(e: E): number { return match (e) { ${Array.from({ length: 200 }, (_, index) => `E.M${index}(a) => a`).join(", ")} } }`,
  ];
  const started = performance.now();
  for (const source of programs) checksOk(source, strict);
  // Each of these used to double with every line, which at 40 would never end.
  assert.ok(performance.now() - started < 5000);
});

test("the body of do...while knows nothing from the test after it", () => {
  checksFail("function f(v: string | null): number {\n do { console.log(v.length) } while (v !== null)\n return 1\n}", { code: "NRS080" }, strict);
  checksFail("function f(n: number): number {\n let x: number\n do { switch (n) { case 2: x = n } } while (n === 2)\n return x\n}", { code: "NRS074" }, strict);
  checksOk("function f(v: string | null): number {\n while (v !== null) { return v.length }\n return 1\n}", strict);
});

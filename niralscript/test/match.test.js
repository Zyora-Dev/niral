// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
// match, enums that carry data, value?, distinct types, |>, ranges and defer.
import { test } from "node:test";
import { assert, checksFail, checksOk } from "./helpers.js";
import { compileNiralScript } from "../compile.js";
import { programs, RESULT, SHAPE } from "./match.programs.js";

const names = ["undefined", "console", "Error", "Promise", "Math", "Object", "Symbol", "Number", "String", "JSON"];
const strict = { strictTypes: true, globals: names };
const host = Object.fromEntries(names.map(name => [name, globalThis[name]]));
const run = async (source, options = {}) => {
  const { code } = compileNiralScript(source, "entry.nrs", { ...strict, ...options });
  const module = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  return (await module.createInstance({}, host)).values;
};

test("section programs give what they say", async () => {
  for (const [name, [source, expected]] of Object.entries(programs)) for (const strictTypes of [true, false]) {
    let values;
    try { values = await run(source, { strictTypes }); } catch (error) { throw new Error(`${name}: ${error.message}`, { cause: error }); }
    assert.deepEqual(JSON.parse(JSON.stringify(values.r)), expected, name);
  }
});

test("await works in an arm, a defer and before ?", async () => {
  const source = RESULT + 'export const log: string[] = []\nasync function get(n: number): Promise<Result<number, string>> { return n > 0 ? Result.Ok(n) : Result.Err("no") }\nexport async function go(n: number): Promise<Result<string, string>> {\n defer { await Promise.resolve(1)\n  log.push("closed") }\n const v = await get(n)?\n const text = match (v) { 1 => (await get(5)).kind, _ => "other" }\n log.push(text)\n return Result.Ok(text)\n}';
  const { go, log } = await run(source);
  assert.deepEqual(await go(1), { kind: "Ok", value: "Ok" });
  assert.deepEqual(await go(0), { kind: "Err", error: "no" });
  assert.deepEqual(log, ["Ok", "closed", "closed"]);
});

test("a match handles every value", () => {
  checksFail(SHAPE + "function f(s: Shape) { return match (s) { Shape.Circle(r) => r } }", /does not handle Shape\.Box, Shape\.Empty/);
  checksFail('function f(s: "a" | "b") { return match (s) { "a" => 1 } }', /does not handle "b"/);
  checksFail("function f(n: number) { return match (n) { 1 => 1 } }", /does not handle number/);
  checksFail("function f(n: boolean) { return match (n) { true => 1 } }", /does not handle false/);
  checksFail("function f(n: number) { return match (n) { x if x > 1 => 1 } }", /does not handle/);
  checksFail("function f(n) { return match (n) { 1 => 1 } }", /every other value/, strict);
  checksOk(SHAPE + "function f(s) { return match (s) { Shape.Circle(r) => 1, Shape.Box => 2, Shape.Empty => 3 } }", strict);
  checksFail("function f(n: number) { return match (n) { _ => 1, 2 => 3 } }", /never reached/);
  checksFail("function f(n: number) { return match (n) { 1 => 1, 1 => 3, _ => 4 } }", /Duplicate pattern/);
  checksFail(SHAPE + "function f(s: Shape) { return match (s) { Shape.Box(w) => w, _ => 0 } }", /carries 2 values/);
  checksFail('function f(n: number) { return match (n) { "a" => 1, _ => 2 } }', /can never match/, strict);
  checksFail(SHAPE + 'function f(s: Shape): string { return match (s) { Shape.Circle(r) => r, _ => "x" } }', { code: "NRS080" }, strict);
});

test("a match whose value nothing fits says so when it runs", async () => {
  const { f } = await run("export function f(n: 1 | 2) { return match (n) { 1 => 1, 2 => 2 } }");
  assert.throws(() => f(3), /No arm of this match fits/);
});

test("the data of an enum is typed", () => {
  const bad = source => checksFail(RESULT + SHAPE + source, { code: "NRS080" }, strict);
  bad('const s: Shape = Shape.Circle("x")');
  bad("const s: Shape = Shape.Box(1)");
  bad('const r: Result<number, string> = Result.Ok("x")');
  bad("function f(s: Shape): number { return s.radius }");
  bad("function f(r: Result<number, string>): string { return match (r) { Result.Ok(v) => v, Result.Err(e) => e } }");
  bad('const c: Shape.Circle = Shape.Box(1, 2)');
  checksOk(RESULT + 'let r: Result<number, string> = Result.Ok(1)\nr = Result.Err("x")\nconst o: Option<number> = Option.None', strict);
  checksOk(RESULT + "let o = Option.Some(1)\no = Option.None", strict);
  checksOk(SHAPE + "const c: Shape.Circle = Shape.Circle(1)\nconst n: number = c.radius", strict);
  checksFail(SHAPE + "Shape.Empty = 1", { code: "NRS074" });
  checksFail("enum E { A(kind: string) }", /'kind' already tells/);
  checksFail("enum E { A(x: number), B = 2 }", /gives none of them a value/);
});

test("value? is only for what may fail, in a function that may pass it on", () => {
  checksFail("const a = null?", /inside one/);
  checksFail("function f(n: number): number { const a = n?\n return a }", /needs a value that can fail/, strict);
  checksFail("function f(n: number | null): number { const a = n?\n return a }", /\? may return null/, strict);
  checksFail("function* f(n) { const a = n? }", /generator/);
  checksFail("class C { constructor(n) { const a = n? } }", /return what failed/);
  checksFail("const f = n => n?", { code: "NRS071" });
  checksOk("function f(n: number | null): number | null { const a = n?\n return a + 1 }", strict);
});

test("a distinct type is not the type it is made of", () => {
  const types = "type UserId = distinct string\ntype OrderId = distinct string\ntype Cents = distinct number\n";
  checksFail(types + 'const a: UserId = "x"', /Expected UserId, received string/, strict);
  checksFail(types + 'const a = "x" as UserId\nconst b: OrderId = a', /Expected OrderId, received UserId/, strict);
  checksOk(types + 'const a = "x" as UserId\nconst s: string = a\nconst n: number = a.length\nconst c = 5 as Cents\nconst d: number = c + 1\nconst same: boolean = a === a', strict);
  checksOk(types + "function f(x: unknown): UserId { return contract<UserId>(x) }", strict);
});

test("match, ?, |> and ranges follow the rules for derived and untrusted values", () => {
  checksOk(SHAPE + "state s: Shape = Shape.Circle(2)\nderive area = match (s) { Shape.Circle(r) => r * r, Shape.Box(w, h) => w * h, Shape.Empty => 0 }");
  checksFail("state n = 1\nfunction bump() { n = n + 1\n return n }\nderive a = match (n) { 1 => bump(), _ => 0 }", { code: "NRS075" });
  checksFail("input list\nfunction f() { const x = match (1) { 1 => list, _ => list }\n x.a = 1 }", { code: "NRS074" });
  checksFail(SHAPE + "input list\nfunction f() { match (list) { [] => 1 } }", { code: "NRS071" });
  const taint = { globals: ["sql", "sanitize"], taintExportedParams: true };
  checksFail(RESULT + "export function run(q) { return match (Result.Ok(q)) { Result.Ok(v) => sql.query(v), _ => 1 } }", { code: "NRS090" }, taint);
  checksFail("export function run(q) { const x = q?\n return sql.query(x) }", { code: "NRS090" }, taint);
  checksFail("export function run(q) { return q |> sql.query }", { code: "NRS090" }, taint);
  checksOk("export function run(q) { return q |> sanitize |> sql.query }", taint);
});

test("as and satisfies cast the whole of a sum or product", () => {
  const cents = "type Cents = distinct number\n";
  checksOk(cents + "const a: Cents = 2 * 100 as Cents\nconst b: Cents = -a as Cents\nconst c = 1 + 2 satisfies number", strict);
  checksOk("async function f(p: Promise<unknown>): Promise<string> { return await p as string }", strict);
  checksOk("function f(x: unknown) { const list = [1 as number, x as string]\n return x as string === \"a\" ? (x as string).length : 0 }", strict);
  checksFail(cents + "const a: Cents = (2 * 100 as Cents) + 1", { code: "NRS080" }, strict);
});

test("a derived value may use the methods of what its types say is a list, text, number, map or set", () => {
  const ITEMS = "enum P { Load, Ready(items: number[], note: string) }\n";
  const ROWS = "type Row = { id: number, tags: string[], name?: string }\n";
  const each = check => (...sources) => { for (const strictTypes of [true, false]) check(sources.join(""), strictTypes); };
  const accepts = each((source, strictTypes) => checksOk(source, { ...strict, strictTypes }));
  const refuses = each((source, strictTypes) => checksFail(source, { code: /^NRS0(?:74|75|80)$/ }, { ...strict, strictTypes }));
  accepts(`state xs: number[] = [1]\nfunction set(v: number[]) { xs = v }\nderive n = xs.map(x => x + 1).join()`); // typed state reassigned
  accepts(`input xs: number[]\nderive n = xs.filter(x => x > 1).length`); // typed input
  accepts(`input s: string\nderive n = s.trim().toUpperCase()`); // typed text input
  accepts(ITEMS + `state p: P = P.Load\nderive v = match (p) { P.Load => "", P.Ready(items, note) => items.map(i => i * 2).join("+") + note.toUpperCase() }`); // enum field
  accepts(ROWS + `state rows: Row[] = []\nderive v = rows.map(row => row.tags.join() + (row.name ?? "").trim()).join()`); // nested field
  accepts(ROWS + `state rows: Row[] = []\nfunction all() { let s = ""\n for (const row of rows) { s += row.tags.join() }\n return s }\nderive v = all()`); // loop in helper
  accepts(`function sum(xs: number[]) { return xs.reduce((a, b) => a + b, 0) }\nstate xs: number[] = [1]\nderive v = sum(xs)`); // param of helper
  accepts(`input n: number\nderive v = n.toFixed(2)`); // toFixed typed
  accepts(`state n = 1\nfunction up() { n += 1 }\nderive v = (n * 1.5).toFixed(2) + n.toFixed(1)`); // toFixed plain
  accepts(`state m: Map<string, number> = make()\nfunction make(): Map<string, number> { return null as any }\nderive v = m.get("a") ?? 0`); // typed map
  accepts(`input a: string\ninput b: string\nderive v = a.replace("x", b)`); // replace by typed text
  accepts(`input xs: number[]\nfunction f() { return xs.map(x => x) }`); // read-only method outside derive
  accepts(`type T = { f: string[] }\ninput t: T\nderive v = t.f.at(0)`); // property function type
  accepts(`state c = true\nderive v = (c ? "a" : "b").toUpperCase()`); // cond
  refuses(`state xs = [1]\nfunction set(v) { xs = v }\nderive n = xs.map(x => x + 1)`); // untyped reassigned
  refuses(`input xs\nderive n = xs.map(x => x)`); // untyped input
  refuses(`state rows = [[1]]\nfunction set(v) { rows = v }\nfunction all() { let s = ""\n for (const r of rows) { s += r.join() }\n return s }\nderive v = all()`); // untyped through loop
  refuses(`input xs: number[]\nderive n = xs.push(1)`); // mutating method
  refuses(`state xs: number[] = [1]\nderive n = xs.sort()`); // sort in place
  refuses(`input xs: number[]\nfunction f() { xs.push(1) }`); // mutating method on input
  refuses(`type M = { map(f: (x: number) => number): number }\ninput m: M\nderive v = m.map(x => x)`); // object with map
  refuses(`state xs: number[] = [1]\nstate c = 0\nderive v = xs.map(x => { c = 1\n return x })`); // impure callback
  refuses(`input xs: number[]\nderive v = xs.map(x => x + late)\nconst late = 1`); // late read in callback
  refuses(`state xs: number[] = [1]\nstate c = 0\nfunction bad() { c = 1\n return [] }\nfunction go() { const y = xs as any\n y.map = bad }\nderive v = xs.map(x => x)`); // replaced method
  refuses(`input xs: { a: number }[]\nfunction f() { const y = xs.filter(x => x.a)\n y[0].a = 2 }`); // mutation through result
  refuses(`input xs: number[] | { map: () => number }\nderive v = xs.map(x => x)`); // union with object
  refuses(`input xs: number[]\nderive v = xs.map(async x => x)`); // async callback
  refuses(`input xs: any\nderive v = xs.map(x => x)`); // any
  refuses(`input f: () => number\nderive v = f()`); // fn typed
});

test("a defer cannot read what may not have a value yet", () => {
  checksFail("function f() { defer { console.log(after) }\n const after = 1 }", { code: "NRS074" }, strict);
});

test("a callback that runs at once cannot read what is declared later", () => {
  checksFail("const values = [1]\nconst first = values.map(value => later)\nconst later = 1", { code: "NRS074" });
});

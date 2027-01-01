// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
// Programs for match.test.js, and what each leaves in r.
export const RESULT = "enum Result<T, E> { Ok(value: T), Err(error: E) }\nenum Option<T> { Some(value: T), None }\n";
export const SHAPE = "enum Shape { Circle(radius: number), Box(width: number, height: number), Empty }\n";

export const programs = {
  match_values: ['function name(n: number): string { return match (n) { 0 => "none", 1 | 2 => "few", -1 => "less", 3..10 => "some", 10..=20 => "many", _ => "lots" } }\nconst r = [0, 2, -1, 9, 10, 20, 21].map(n => name(n))', ["none", "few", "less", "some", "many", "many", "lots"]],
  match_guard: ['const grade = (n: number) => match (n) { x if x >= 90 => "A", x if x >= 50 => `B${x}`, _ => "C" }\nconst r = [grade(95), grade(60), grade(1)]', ["A", "B60", "C"]],
  match_enum: ['enum Color { Red, Green = "g" }\nfunction hex(c: Color): string { return match (c) { Color.Red => "#f00", Color.Green => "#0f0" } }\nconst r = [hex(Color.Red), hex(Color.Green)]', ["#f00", "#0f0"]],
  match_kinds: ['const f = (v: boolean | null | undefined | "x") => match (v) { true => 1, false => 2, null => 3, undefined => 4, "x" => 5 }\nconst r = [f(true), f(false), f(null), f(undefined), f("x")]', [1, 2, 3, 4, 5]],
  match_nested: ['const f = (a: number, b: boolean) => match (a) { 1 => match (b) { true => "yes", false => "no" }, other => other + 1 }\nconst r = [f(1, true), f(1, false), f(5, true)]', ["yes", "no", 6]],
  match_blocks: ['const log: string[] = []\nfunction go(n: number) {\n match (n) {\n  1 => { const s = "one"\n   log.push(s) }\n  2 => { log.push("two") },\n  _ => { }\n }\n}\ngo(1)\ngo(2)\ngo(3)\nconst r = log', ["one", "two"]],
  match_object: ['const r = [1, 2].map(n => match (n) { 1 => ({ a: n }), _ => ({ a: 0 }) })', [{ a: 1 }, { a: 0 }]],
  match_shadow: ['const x = 1\nconst r = match (5) { x => x + 1 } + x', 7],
  match_this: ['class C { n = 3\n go() { return match (this.n) { 3 => this.n * 2, _ => 0 } } }\nconst r = new C().go()', 6],
  match_named: ['function match(x: number) { return x + 1 }\nconst r = match(1)', 2],
  enum_data: [SHAPE + "function area(s: Shape): number { return match (s) { Shape.Circle(r) => r * r * 3, Shape.Box(w, h) => w * h, Shape.Empty => 0 } }\nconst r = [area(Shape.Circle(2)), area(Shape.Box(2, 5)), area(Shape.Empty), Shape.Box(1, 2), Shape.Empty]", [12, 10, 0, { kind: "Box", width: 1, height: 2 }, { kind: "Empty" }]],
  enum_partial: [SHAPE + 'const f = (s: Shape) => match (s) { Shape.Box(_, h) => h, Shape.Circle => -1, other => other.kind }\nconst r = [f(Shape.Box(1, 7)), f(Shape.Circle(1)), f(Shape.Empty)]', [7, -1, "Empty"]],
  enum_narrow: [SHAPE + 'function f(s: Shape): number { if (s.kind === "Circle") { return s.radius }\n switch (s.kind) { case "Box": return s.width\n case "Empty": return 0 } }\nconst r = [f(Shape.Circle(4)), f(Shape.Box(5, 1))]', [4, 5]],
  enum_tree: ['enum Tree { Leaf(value: number), Node(left: Tree, right: Tree) }\nfunction sum(t: Tree): number { return match (t) { Tree.Leaf(v) => v, Tree.Node(l, r) => sum(l) + sum(r) } }\nconst r = sum(Tree.Node(Tree.Leaf(1), Tree.Node(Tree.Leaf(2), Tree.Leaf(3))))', 6],
  propagate: [RESULT + 'function parse(s: string): Result<number, string> { const n = Number(s)\n return n === n ? Result.Ok(n) : Result.Err(`bad ${s}`) }\nfunction add(a: string, b: string): Result<number, string> {\n const x = parse(a)?\n let y = 0\n y = parse(b)?\n parse("1")?\n return Result.Ok(x + y)\n}\nconst r = [add("1", "2"), add("1", "q"), add("z", "q")]', [{ kind: "Ok", value: 3 }, { kind: "Err", error: "bad q" }, { kind: "Err", error: "bad z" }]],
  propagate_null: ['type P = { next: P | null, n: number }\nfunction second(p: P): number | null { const q = p.next?\n return q.n }\nconst r = [second({ n: 1, next: { n: 2, next: null } }), second({ n: 1, next: null })]', [2, null]],
  propagate_option: [RESULT + "function f(o: Option<number>): Option<string> { const v = o?\n return Option.Some(`${v + 1}`) }\nconst r = [f(Option.Some(1)), f(Option.None)]", [{ kind: "Some", value: "2" }, { kind: "None" }]],
  propagate_return: ["function a(n: number): number | null { return n > 0 ? n : null }\nfunction b(n: number): number | null { return a(n)? }\nconst r = [b(1), b(0)]", [1, null]],
  pipe: ['const add = (n: number) => (x: number) => x + n\nconst twice = (x: number) => x * 2\nconst r = [5 |> twice |> add(1), [1, 2]\n  .map(x => x + 1)\n  // each doubled\n  |> (xs => xs.map(twice))]', [11, [4, 6]]],
  range: ['const seen: number[] = []\nfor (const i of 0..3) { seen.push(i) }\nfor (const i of 1..=3) seen.push(i * 10)\nconst n = 2\nconst list = 0..n + 1\nconst none = 5..1\nconst r = [seen, list, none, [...1..=2], (0..3).map(i => i * i)]', [[0, 1, 2, 10, 20, 30], [0, 1, 2], [], [1, 2], [0, 1, 4]]],
  range_loop: ["const out: number[] = []\nfor (const i of 0..10) { if (i === 2) continue\n if (i > 4) break\n out.push(i) }\nconst fs = []\nfor (const i of 0..3) fs.push(() => i)\nconst r = [out, fs.map(f => f())]", [[0, 1, 3, 4], [0, 1, 2]]],
  defer: ['const log: string[] = []\nfunction go(fail: boolean) {\n defer log.push("last")\n defer { log.push("first") }\n log.push("body")\n if (fail) throw new Error("x")\n return 1\n}\ngo(false)\ntry { go(true) } catch { log.push("caught") }\nconst r = log', ["body", "first", "last", "body", "first", "last", "caught"]],
  defer_nested: ['const log: string[] = []\nfunction go() { defer { defer log.push("b")\n  log.push("a") }\n { defer log.push("inner") }\n log.push("body") }\ngo()\nlet name = ""\ntry { defer { throw new Error("late") }\n throw new Error("first") } catch (caught) { const e = caught as any\n name = `${e.name} ${e.error.message} ${e.suppressed.message}` }\nconst r = [log, name]', [["inner", "body", "a", "b"], "SuppressedError late first"]],
  defer_places: ['const log: string[] = []\nfunction go(n: number) {\n const name = `n${n}`\n if (n === 0) return "early"\n defer log.push(name)\n const later = "x"\n return name + later\n}\nfunction calls() { defer { log.push(after()) }\n function after() { return "fn" } }\nfunction shadow() { const v = "outer"\n defer log.push(v)\n { const v = "inner"\n  log.push(v) } }\nconst got = [go(0), go(1)]\ncalls()\nshadow()\nif (got.length > 1) defer log.push("bare")\nconst r = [got, log]', [["early", "n1x"], ["n1", "fn", "inner", "outer", "bare"]]],
  either_class: ['const C = match (1) { 1 => class { v = 7 }, _ => class { v = 8 } }\nconst r = new C().v', 7],
  match_many: [`enum E { ${Array.from({ length: 300 }, (_, i) => `M${i}(a: number)`).join(", ")} }\nfunction f(e: E): number { return match (e) { ${Array.from({ length: 300 }, (_, i) => `E.M${i}(a) => a + ${i}`).join(", ")} } }\nconst r = [f(E.M0(1)), f(E.M299(1))]`, [1, 300]],
  distinct: ["type UserId = distinct string\nconst id = \"u1\" as UserId\nfunction show(u: UserId): string { return u.toUpperCase() + u }\nconst r = show(id)", "U1u1"],
};

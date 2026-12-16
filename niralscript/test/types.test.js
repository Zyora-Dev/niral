// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { test } from "node:test";
import { checksOk, checksFail } from "./helpers.js";

test("accepts matching primitive annotations", () => {
  checksOk("const count: number = 1");
  checksOk('const name: string = "niral"');
  checksOk("const flag: boolean = true");
});

test("rejects mismatched primitive annotations", () => {
  checksFail("const count: number = \"one\"", { code: "NRS080" });
});

test("checks object type members", () => {
  checksOk("type Point = { x: number, y: number }\nconst p: Point = { x: 1, y: 2 }");
  checksFail("type Point = { x: number, y: number }\nconst p: Point = { x: 1 }", /Expected|received/);
});

test("checks generic Promise return annotations", () => {
  checksOk("export async function run(): Promise<number> { return 1 }");
  checksFail("export async function run(): Promise<number> { return \"x\" }", /Expected|received/);
});

test("async functions require a Promise return annotation", () => {
  checksFail("export async function run(): number { return 1 }", /Promise/);
});

test("strict mode rejects implicit any from host globals in typed positions", () => {
  // Documents the current strict-mode behavior: a global's result does not satisfy
  // a concrete type without an explicit annotation. Guards against silent regressions.
  const source = "export async function run(): Promise<number> {\n  const value = await Promise.resolve(41)\n  return value + 1\n}";
  checksFail(source, { code: "NRS080" }, { strictTypes: true, globals: ["Promise"] });
  // Annotating the awaited value restores a clean check.
  const annotated = "export async function run(): Promise<number> {\n  const value: number = await Promise.resolve(41)\n  return value + 1\n}";
  checksOk(annotated, { strictTypes: true, globals: ["Promise"] });
});

test("non-strict mode allows host-global results to flow", () => {
  const source = "export async function run(): Promise<number> {\n  const value = await Promise.resolve(41)\n  return value + 1\n}";
  checksOk(source, { globals: ["Promise"] });
});

test("a switch ends a function only when it has a default and every clause returns", () => {
  checksOk('function f(n: number): string {\n switch (n) { case 1: { return "a" } default: { return "b" } }\n}');
  // Without a default, a value matching nothing falls past the switch.
  checksFail('function f(n: number): string {\n switch (n) { case 1: { return "a" } }\n}', /Expected string/);
  // An empty clause falls through to the next one, which covers it.
  checksOk('function f(n: number): string {\n switch (n) { case 1:\n case 2: { return "a" } default: { return "b" } }\n}');
});

test("a case that can never match the discriminant is reported", () => {
  checksFail('function f(n: number): string {\n switch (n) { case "s": { return "a" } default: { return "b" } }\n}', /can never match/, { strictTypes: true });
  checksOk('function f(v: string | number): number {\n switch (v) { case "a": { return 1 } case 2: { return 2 } default: { return 0 } }\n}', { strictTypes: true });
});

test("an enum name is both a value and a type of its members", () => {
  checksOk('enum C { Red, Green }\nfunction f(c: C): number { return C.Red }', { strictTypes: true });
  // Only the enum's own members satisfy its type.
  checksFail('enum C { Red, Green }\nfunction f(): string { return C.Red }', /Expected string/, { strictTypes: true });
});

test("enums reject members a value could not hold", () => {
  checksFail('enum C { Red, Red }\nfunction f(): number { return 1 }', /Duplicate enum member/);
  checksFail('enum C { }\nfunction f(): number { return 1 }', /at least one member/);
  checksFail('enum C { Red = 1 + 1 }\nfunction f(): number { return 1 }', /string or number literal/);
  checksFail('function f(): number { enum C { Red }\n return 1 }', /module top level/);
});

test("break is valid in a switch, continue still needs a loop", () => {
  checksOk('function f(n: number): number {\n let x = 0\n switch (n) { case 1: { x = 1\n break } }\n return x\n}');
  checksFail('function f(n: number): string {\n switch (n) { case 1: { continue } default: { return "x" } }\n}', /continue is only valid inside a loop/);
});

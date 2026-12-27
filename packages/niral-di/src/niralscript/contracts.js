// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { templatePattern } from "./algebra.js";

export function emitContractValidator(type) {
  const functions = [];
  const open = new Set();
  function generate(value, depth = 0) {
    if (open.has(value)) throw new TypeError("Recursive types cannot be runtime contracts");
    if (depth > 64 || functions.length >= 1024) throw new TypeError("Runtime contracts are limited to 64 levels and 1024 type nodes");
    const name = `__check${functions.length}`;
    const index = functions.push("") - 1;
    open.add(value);
    let body;
    const fail = expected => `throw new __ContractError(__path, ${JSON.stringify(expected)});`;
    if (value.kind === "intersection" && value.distinct) {
      body = `return ${generate(value.distinct, depth + 1)}(__value, __path);`;
    } else if (["string", "boolean", "number", "bigint"].includes(value.kind)) {
      body = `if (typeof __value !== ${JSON.stringify(value.kind)}${value.kind === "number" ? " || !Number.isFinite(__value)" : ""}) { ${fail(value.kind)} } return __value;`;
    } else if (["null", "undefined"].includes(value.kind)) {
      body = `if (__value !== ${value.kind === "undefined" ? "void 0" : "null"}) { ${fail(value.kind)} } return __value;`;
    } else if (value.kind === "literal") {
      if (typeof value.value === "number" && !Number.isFinite(value.value)) throw new TypeError("Runtime contract numeric literals must be finite");
      const literal = typeof value.value === "bigint" ? `${value.value}n` : JSON.stringify(value.value);
      body = `if (__value !== ${literal}) { ${fail(literal)} } return __value;`;
    } else if (value.kind === "template") {
      const pattern = templatePattern(value);
      body = `if (typeof __value !== "string" || !new RegExp(${JSON.stringify(pattern)}).test(__value)) { ${fail("text matching a template")} } return __value;`;
    } else if (value.kind === "tuple") {
      const rest = value.elements.findIndex(element => element.rest);
      if (rest !== -1 && rest !== value.elements.length - 1) throw new TypeError("Runtime contracts allow a rest element only at the end of a tuple");
      const fixed = rest === -1 ? value.elements : value.elements.slice(0, rest);
      const checks = fixed.map(element => generate(element.optional ? { kind: "union", members: [element.value, { kind: "undefined" }] } : element.value, depth + 1));
      if (rest !== -1 && value.elements[rest].value.kind !== "array") throw new TypeError("Runtime contracts need an array type after ... in a tuple");
      const more = rest === -1 ? null : generate(value.elements[rest].value.element, depth + 1);
      const least = fixed.filter(element => !element.optional).length;
      const length = more ? `__value.length < ${least}` : least === fixed.length ? `__value.length !== ${least}` : `__value.length < ${least} || __value.length > ${fixed.length}`;
      body = `if (!Array.isArray(__value) || ${length}) { ${fail(`tuple of ${more ? `${least} or more` : least === fixed.length ? least : `${least} to ${fixed.length}`}`)} } if (__value.length > 10000) { ${fail("at most 10000 array elements")} } const __checks = [${checks.join(", ")}]; const __result = []; for (let __index = 0; __index < __value.length; __index++) { const __entry = Object.getOwnPropertyDescriptor(__value, String(__index)); const __itemPath = __path + "[" + __index + "]"; if (__entry && !("value" in __entry)) throw new __ContractError(__itemPath, "data property"); __result.push((__checks[__index]${more ? ` ?? ${more}` : ""})(__entry?.value, __itemPath)); } return __result;`;
    } else if (value.kind === "array") {
      const child = generate(value.element, depth + 1);
      body = `if (!Array.isArray(__value)) { ${fail("array")} } if (__value.length > 10000) { ${fail("at most 10000 array elements")} } const __result = []; for (let __index = 0; __index < __value.length; __index++) { const __entry = Object.getOwnPropertyDescriptor(__value, String(__index)); const __itemPath = __path + "[" + __index + "]"; if (__entry && !("value" in __entry)) throw new __ContractError(__itemPath, "data property"); __result.push(${child}(__entry?.value, __itemPath)); } return __result;`;
    } else if (value.kind === "object") {
      const entries = Object.entries(value.properties);
      const fields = entries.map(([key, field]) => {
        const child = generate(field, depth + 1);
        const quoted = JSON.stringify(key);
        return `{ const __entry = Object.getOwnPropertyDescriptor(__value, ${quoted}); const __fieldPath = __path + ${JSON.stringify("." + key)}; if (__entry && !("value" in __entry)) throw new __ContractError(__fieldPath, "data property"); const __field = ${child}(__entry?.value, __fieldPath); if (__entry) Object.defineProperty(__result, ${quoted}, { value: __field, enumerable: true, writable: true, configurable: true }); }`;
      }).join(" ");
      // Keys that are not listed are refused, or checked when the type says what any key holds.
      const known = JSON.stringify(entries.map(([key]) => key));
      const others = value.index
        ? `for (const __key of Reflect.ownKeys(__value)) { if (${known}.includes(__key)) continue; const __keyPath = __path + "." + String(__key); if (typeof __key !== "string"${value.indexKey === "number" ? ' || String(Number(__key)) !== __key' : ""}) throw new __ContractError(__keyPath, ${JSON.stringify(value.indexKey === "number" ? "number key" : "string key")}); const __entry = Object.getOwnPropertyDescriptor(__value, __key); if (!("value" in __entry)) throw new __ContractError(__keyPath, "data property"); Object.defineProperty(__result, __key, { value: ${generate(value.index, depth + 1)}(__entry.value, __keyPath), enumerable: true, writable: true, configurable: true }); }`
        : `for (const __key of Reflect.ownKeys(__value)) { if (!${known}.includes(__key)) throw new __ContractError(__path + "." + String(__key), "no extra field"); }`;
      body = `if (__value === null || typeof __value !== "object" || Array.isArray(__value) || ![Object.prototype, null].includes(Object.getPrototypeOf(__value))) { ${fail("plain record")} } const __result = {}; ${fields} ${others} return __result;`;
    } else if (value.kind === "union") {
      const branches = value.members.map(member => {
        const child = generate(member, depth + 1);
        return `try { return ${child}(__value, __path); } catch (__error) { if (!(__error instanceof __ContractError)) throw __error; if (!__best || __error.path.length > __best.path.length) __best = __error; }`;
      }).join(" ");
      body = `let __best; ${branches} throw __best;`;
    } else {
      throw new TypeError(`Unsupported runtime contract type '${value.kind}'`);
    }
    open.delete(value);
    functions[index] = `function ${name}(__value, __path) { if (++__visited > 10000) throw new __ContractError(__path, "at most 10000 values"); ${body} }`;
    return name;
  }
  const root = generate(type);
  return `((__candidate) => { const { Object, Array, Number, Reflect, String, TypeError } = globalThis; class __ContractError extends TypeError { constructor(path, expected) { super("Contract failed at " + path + ": expected " + expected); this.name = "NiralContractError"; this.code = "NRS081"; this.path = path; this.expected = expected; } } let __visited = 0; ${functions.join("\n")} return ${root}(__candidate, "$"); })`;
}
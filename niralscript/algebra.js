// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
// Rules over resolved types: which fits which, how they combine and how they read
// in a message. Nothing here knows about the program; `host` answers for classes
// and for the members of built-in values.

export const UNKNOWN = { kind: "unknown" };
export const ANY = { kind: "any" };
export const NEVER = { kind: "never" };
export const UNDEFINED = { kind: "undefined" };
export const STRING = { kind: "string" };
export const NUMBER = { kind: "number" };
export const BOOLEAN = { kind: "boolean" };
const SCALARS = new Set(["string", "number", "bigint", "boolean", "symbol"]);

export const literal = value => ({ kind: "literal", value });
export const parts = value => value.kind === "union" ? value.members : [value];
export const scalarOf = value => value.kind === "literal" ? typeof value.value : value.kind === "template" ? "string" : value.kind;
const nullish = value => value.kind === "null" || value.kind === "undefined";
export const withoutNullish = value => merge(parts(value).filter(part => !nullish(part)));
export const withoutUndefined = value => merge(parts(value).filter(part => part.kind !== "undefined"));

// recursive aliases make type values cyclic, so identity keys stand in for a repeat visit
export function identify(value, seen = new Map()) {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function") return "";
  if (!value || typeof value !== "object") return JSON.stringify(value);
  if (seen.has(value)) return `#${seen.get(value)}`;
  seen.set(value, seen.size);
  if (Array.isArray(value)) return `[${value.map(member => identify(member, seen)).join(",")}]`;
  // A function node stands for itself: its syntax tree is no part of its type.
  if (value.kind === "function") return `function:${value.node.start}`;
  // How a literal came about, and which library a type is from, do not change what it is.
  return `{${Object.keys(value).filter(key => !["fresh", "wide", "library"].includes(key)).sort().map(key => `${key}:${identify(value[key], seen)}`).join(",")}}`;
}

export function merge(members) {
  const flattened = members.flatMap(parts);
  if (flattened.length === 1) return flattened[0];
  // "Anything, or a number" is just anything.
  for (const top of ["any", "unknown"]) { const found = flattened.find(value => value.kind === top); if (found) return found; }
  const unique = [...new Map(flattened.map(value => [SCALARS.has(value.kind) && Object.keys(value).length === 1 ? value.kind : value.kind === "literal" && !value.tainted ? `${typeof value.value} ${value.value}` : identify(value), value])).values()];
  if (unique.some(value => value.kind === "never")) return merge(unique.filter(value => value.kind !== "never"));
  return unique.length === 1 ? unique[0] : unique.length ? { kind: "union", members: unique } : NEVER;
}

// Asks whether anything inside a type passes a test, however the type loops back on itself.
function anywhere(test) {
  const answers = new WeakMap();
  return function look(value, seen = new Set()) {
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    if (test(value)) return true;
    if (value.kind === "function") return false;
    if (answers.has(value)) return answers.get(value);
    const outermost = !seen.size;
    seen.add(value);
    const inside = Object.values(value).some(child => typeof child === "object" && (Array.isArray(child) ? child.some(item => look(item, seen)) : look(child, seen)));
    // Inside a cycle a "no" may only mean "not on this path", so just the outermost answer is kept.
    if (inside || outermost) answers.set(value, inside);
    return inside;
  };
}
// Whether a type still depends on a type parameter, directly or inside.
export const isGeneric = anywhere(value => value.kind === "parameter" || value.kind === "deferred");
// Whether it holds a literal that storing it in a variable would forget.
export const hasFresh = anywhere(value => value.fresh === true);

export function describe(value, seen = new Set()) {
  if (seen.has(value)) return value.name ?? "...";
  seen = new Set(seen).add(value);
  const show = inner => describe(inner, seen);
  const params = list => list.map(param => `${param.rest ? "..." : ""}${param.name}${param.optional ? "?" : ""}: ${show(param.value)}`).join(", ");
  switch (value.kind) {
    case "instance":
    case "constructor": return `${value.kind} ${value.name}`;
    case "parameter": return value.name;
    case "deferred": return value.text;
    case "signature": return `(${params(value.params)}) => ${show(value.result)}`;
    case "construct": return `new (${params(value.params)}) => ${show(value.result)}`;
    case "overloads": return value.signatures.map(show).join(" & ");
    case "function": return "function";
    case "literal": return `${typeof value.value} literal ${typeof value.value === "bigint" ? `${value.value}n` : JSON.stringify(value.value)}`;
    case "template": return `\`${value.texts.map((text, index) => text + (value.types[index] ? `\${${show(value.types[index])}}` : "")).join("")}\``;
    case "union": return value.members.map(show).join(" | ");
    case "intersection": return value.name ?? value.members.map(show).join(" & ");
    case "array": return `${value.readonly ? "readonly " : ""}(${show(value.element)})[]`;
    case "tuple": return `${value.readonly ? "readonly " : ""}[${value.elements.map(({ value: inner, optional, rest }) => `${rest ? "..." : ""}${show(inner)}${optional ? "?" : ""}`).join(", ")}]`;
    case "iterator": return `${value.async ? "AsyncIterable" : "Iterable"}<${show(value.element)}>`;
    case "regexp": return "RegExp";
    case "nonprimitive": return "object";
    case "builtin": return value.name + (value.args.length ? `<${value.args.map(show).join(", ")}>` : "");
    case "promise": return `Promise<${show(value.result)}>`;
    case "object": return `{ ${[
      ...Object.entries(value.properties).map(([name, type]) => `${value.readonly?.[name] ? "readonly " : ""}${name}${value.optional?.[name] ? "?" : ""}: ${show(value.optional?.[name] ? withoutUndefined(type) : type)}`),
      ...(value.index ? [`[key: string]: ${show(value.index)}`] : []),
    ].join(", ")} }`;
    default: return value.kind;
  }
}

// ------------------------------------------------------------- template literal types
const pattern = { string: "[\\s\\S]*", number: "-?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?", bigint: "-?\\d+", boolean: "true|false", any: "[\\s\\S]*" };
const quote = text => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
// Splits text along a template, giving what each hole matched, or null.
export function matchTemplate(template, text) {
  const holes = template.types.map((type, index) => {
    const alternatives = parts(type).map(part => part.kind === "literal" ? quote(String(part.value)) : part.kind === "template" ? templateSource(part) : pattern[part.kind] ?? pattern.string);
    // A hole takes as little as it can, except the last, which takes the rest.
    const lazy = index < template.types.length - 1 && parts(type).every(part => !["literal", "template"].includes(part.kind)) ? alternatives.map(source => source.replace("[\\s\\S]*", template.texts[index + 1] ? "[\\s\\S]*?" : "[\\s\\S]")) : alternatives;
    return `(${lazy.join("|")})`;
  });
  const match = new RegExp(`^${template.texts.map((piece, index) => quote(piece) + (holes[index] ?? "")).join("")}$`).exec(text);
  return match ? match.slice(1) : null;
}
const templateSource = template => template.texts.map((text, index) => quote(text) + (template.types[index] ? `(?:${parts(template.types[index]).map(part => part.kind === "literal" ? quote(String(part.value)) : part.kind === "template" ? templateSource(part) : pattern[part.kind] ?? pattern.string).join("|")})` : "")).join("");

export const templatePattern = template => `^(?:${templateSource(template)})$`;

// `a${"x" | "y"}` is "ax" | "ay"; a hole that is not a fixed text stays a hole.
export function template(texts, types) {
  let results = [{ texts: [texts[0]], types: [] }];
  types.forEach((type, index) => {
    results = results.flatMap(result => parts(type).flatMap(part => {
      if (part.kind === "never") return [];
      const after = texts[index + 1];
      const fixed = part.kind === "literal" ? [String(part.value)] : part.kind === "boolean" ? ["true", "false"] : nullish(part) ? [part.kind] : null;
      if (fixed) return fixed.map(text => ({ texts: [...result.texts.slice(0, -1), result.texts.at(-1) + text + after], types: result.types }));
      const inner = part.kind === "template" ? part : { texts: ["", ""], types: [part] };
      return [{ texts: [...result.texts.slice(0, -1), result.texts.at(-1) + inner.texts[0], ...inner.texts.slice(1, -1), inner.texts.at(-1) + after], types: [...result.types, ...inner.types] }];
    }));
    if (results.length > 10000) throw new RangeError("This template literal type stands for too many texts");
  });
  return merge(results.map(result => result.types.length ? result.types.length === 1 && result.types[0].kind === "string" && result.texts.every(text => !text) ? STRING : { kind: "template", ...result } : literal(result.texts[0])));
}

export function createAlgebra(host) {
  let typeSerial = 0;
  const typeIds = new WeakMap();
  const idOf = value => {
    if (!typeIds.has(value)) typeIds.set(value, ++typeSerial);
    return typeIds.get(value);
  };

  function accepts(expected, actual, strict = false, pending = new Set()) {
    if (expected === actual) return true;
    if (expected.kind === "literal" && actual.kind === "literal") return expected.value === actual.value;
    // a pair already under comparison is assumed to hold, which terminates recursive aliases
    const pair = `${idOf(expected)}<${idOf(actual)}`;
    if (pending.has(pair)) return true;
    pending.add(pair);
    try { return compare(expected, actual, strict, pending); }
    finally { pending.delete(pair); }
  }

  function compare(expected, actual, strict, pending) {
    const fits = (left, right) => accepts(left, right, strict, pending);
    if (expected.kind === "any") return true;
    if (actual.kind === "any") return expected.kind !== "never";
    if (expected.kind === "unknown" || actual.kind === "never") return true;
    if (expected.kind === "never") return false;
    if (actual.kind === "unknown") return !strict;
    if (actual.kind === "function") actual = host.signature(actual);
    if (expected.kind === "function") expected = host.signature(expected);
    if (actual.kind === "union") return actual.members.every(value => fits(expected, value));
    if (expected.kind === "intersection") return expected.members.every(value => fits(value, actual));
    if (expected.kind === "union") {
      if (expected.members.some(value => fits(value, actual))) return true;
      if (actual.kind === "boolean") return [true, false].every(value => expected.members.some(member => member.kind === "literal" && member.value === value));
      // { kind: "a" | "b" } fits { kind: "a" } | { kind: "b" }: try each case of the tag in turn.
      const split = actual.kind === "object" && splitByTag(actual, expected.members);
      if (split) return split.every(value => expected.members.some(member => fits(member, value)));
      const bound = host.constraint(actual);
      return !!bound && fits(expected, bound);
    }
    if (expected.kind === "deferred") {
      if (actual.kind === "deferred" && identify(expected) === identify(actual)) return true;
      // keyof T takes anything that is a key of what T must be at least.
      if (expected.operator === "keyof" && actual.kind !== "deferred") { const least = host.constraint(expected.target); return !!least && least.kind !== "unknown" && fits(host.keysOf(least), actual); }
      return false;
    }
    if (expected.kind === "parameter") return actual.kind === "parameter" && expected.name === actual.name && expected.owner === actual.owner
      || actual.kind === "intersection" && actual.members.some(value => fits(expected, value))
      || actual.kind === "parameter" && !!actual.constraint && fits(expected, actual.constraint);
    // a type parameter stands in for the least it can be everywhere else
    if (["parameter", "deferred"].includes(actual.kind)) { const bound = host.constraint(actual); return !!bound && (bound.kind !== "unknown" || !strict) && fits(expected, bound); }
    if (actual.kind === "intersection") return actual.members.some(value => fits(expected, value)) || expected.kind === "object" && record(expected, actual, fits, strict);
    if (expected.kind === "void") return actual.kind === "undefined" || actual.kind === "void";
    if (expected.kind === "literal") return actual.kind === "literal" && expected.value === actual.value;
    if (expected.kind === "template") return actual.kind === "literal" ? typeof actual.value === "string" && matchTemplate(expected, actual.value) !== null : actual.kind === "template" && identify(expected) === identify(actual);
    if (expected.kind === "nonprimitive") return !SCALARS.has(scalarOf(actual)) && !nullish(actual) && actual.kind !== "void";
    if (expected.kind === "iterator") {
      if (actual.kind === "iterator") return !!expected.async === !!actual.async && fits(expected.element, actual.element);
      const element = expected.async ? null : host.element(actual);
      return !!element && fits(expected.element, element);
    }
    if (SCALARS.has(expected.kind)) return expected.kind === scalarOf(actual);
    if (nullish(expected) || nullish(actual) || actual.kind === "void") return expected.kind === actual.kind || expected.kind === "undefined" && actual.kind === "literal" && actual.value === undefined;
    if (["signature", "overloads", "construct"].includes(expected.kind)) return callable(expected, actual, fits);
    if (expected.kind === "array" || expected.kind === "tuple") return list(expected, actual, fits);
    if (expected.kind === "promise") return actual.kind === "promise" && fits(expected.result, actual.result);
    if (expected.kind === "regexp") return actual.kind === "regexp";
    if (expected.kind === "builtin") {
      if (actual.kind !== "builtin") return expected.name === "Function" && ["signature", "overloads", "construct", "constructor"].includes(actual.kind) || expected.name === "Object";
      const name = expected.name.replace(/^Readonly/, "");
      return (actual.name === expected.name || actual.name === name) && expected.args.every((value, index) => fits(value, actual.args[index] ?? ANY));
    }
    if (["instance", "constructor"].includes(expected.kind)) {
      if (expected.kind !== actual.kind) return false;
      while (actual && expected.classId !== actual.classId) actual = host.base(actual);
      return !!actual && expected.args.every((value, index) => fits(value, actual.args[index] ?? UNKNOWN));
    }
    if (expected.kind === "object") return record(expected, actual, fits, strict);
    return expected.kind === actual.kind;
  }

  // An object type asks for its properties, whatever kind of value has them.
  function record(expected, actual, fits, strict) {
    const wanted = Object.entries(expected.properties);
    let shared = 0;
    for (const [name, value] of wanted) {
      const own = actual.kind === "object" ? Object.hasOwn(actual.properties, name) ? actual.properties[name] : null : host.member(actual, name);
      if (own && !["signature", "overloads", "construct"].includes(actual.kind)) shared++;
      if (strict) {
        if (!own && expected.optional?.[name]) continue;
        if (!own || actual.optional?.[name] && !expected.optional?.[name]) return false;
      }
      if (!fits(value, own ?? actual.index ?? UNDEFINED)) return false;
    }
    // When everything asked for is optional, a value with none of it is a mistake, not a match.
    if (strict && wanted.length && !shared && !expected.index && wanted.every(([name]) => expected.optional?.[name]) && actual.kind !== "nonprimitive" && (actual.kind !== "object" || Object.keys(actual.properties).length)) return false;
    if (!expected.index) return true;
    if (actual.kind === "object") return Object.entries(actual.properties).every(([name, value]) => Object.hasOwn(expected.properties, name) || fits(expected.index, value.kind === "union" ? withoutUndefined(value) : value)) && (!actual.index || fits(expected.index, actual.index));
    return expected.indexKey === "number" && ["array", "tuple"].includes(actual.kind) ? fits(expected.index, host.element(actual)) : false;
  }

  function splitByTag(actual, members) {
    for (const [name, value] of Object.entries(actual.properties)) {
      const options = parts(value.kind === "boolean" ? { kind: "union", members: [literal(true), literal(false)] } : value);
      if (options.length < 2 || options.length > 25 || !options.every(option => option.kind === "literal" || nullish(option))) continue;
      if (members.every(member => member.kind !== "object" || Object.hasOwn(member.properties, name))) return options.map(option => ({ ...actual, properties: { ...actual.properties, [name]: option } }));
    }
    return null;
  }

  // The type a call passes or receives at a position, including for rest parameters.
  function parameterAt(signature, index) {
    const last = signature.params.at(-1);
    if (last?.rest && index >= signature.params.length - 1) {
      const offset = index - signature.params.length + 1;
      if (last.value.kind === "tuple") return offset < last.value.elements.length || last.value.elements.at(-1)?.rest ? at(last.value, offset) : null;
      return host.element(last.value) ?? ANY;
    }
    const param = signature.params[index];
    return param ? param.optional ? merge([param.value, UNDEFINED]) : param.value : null;
  }
  function arity(signature) {
    let required = 0;
    let most = 0;
    for (const param of signature.params) {
      if (param.rest && param.value.kind === "tuple") {
        required += param.value.elements.filter(element => !element.optional && !element.rest).length;
        most += param.value.elements.at(-1)?.rest ? Infinity : param.value.elements.length;
      } else if (param.rest) most = Infinity;
      else { most++; if (!param.optional) required = most; }
    }
    return { required, most };
  }

  function callable(expected, actual, fits) {
    const targets = expected.kind === "overloads" ? expected.signatures : [expected];
    let sources = [];
    if (expected.kind === "construct") {
      const construct = actual.kind === "constructor" ? host.construct(actual) : actual;
      sources = construct?.kind === "construct" ? [construct] : [];
    } else sources = actual.kind === "overloads" ? actual.signatures : actual.kind === "signature" ? [actual] : [];
    return targets.every(target => sources.some(source => {
      // A generic function fits by choosing its parameters to suit.
      if (source.typeParameters) source = host.instantiate(source, target);
      const wanted = arity(target);
      if (arity(source).required > wanted.most) return false;
      const count = Math.max(source.params.length, Number.isFinite(wanted.most) ? wanted.most : target.params.length);
      for (let index = 0; index < count; index++) {
        const taken = parameterAt(source, index);
        const given = parameterAt(target, index);
        if (taken && given && !fits(taken, given) && !(target.method && fits(given, taken))) return false;
      }
      const { predicate } = target.result;
      if (predicate) { const own = source.result.predicate; if (!own || own.asserts !== predicate.asserts || predicate.type && !(own.type && fits(predicate.type, own.type))) return false; }
      return target.result.kind === "void" || fits(target.result, source.result);
    }));
  }

  // The type at a position of a tuple, or null past its end.
  function at(tuple, index) {
    const rest = tuple.elements.findIndex(element => element.rest);
    if (rest !== -1 && index >= rest) return merge(tuple.elements.slice(rest).map(element => element.rest ? host.element(element.value) ?? ANY : element.value));
    const element = tuple.elements[index];
    return element ? element.optional ? merge([element.value, UNDEFINED]) : element.value : null;
  }
  const elementOfTuple = tuple => merge(tuple.elements.map(element => element.rest ? host.element(element.value) ?? ANY : element.optional ? merge([element.value, UNDEFINED]) : element.value));

  function list(expected, actual, fits) {
    if (!["array", "tuple"].includes(actual.kind) || actual.readonly && !expected.readonly) return false;
    if (expected.kind === "array") return fits(expected.element, actual.kind === "array" ? actual.element : elementOfTuple(actual));
    const wantsRest = expected.elements.some(element => element.rest);
    const required = expected.elements.filter(element => !element.optional && !element.rest).length;
    if (actual.kind === "array") return wantsRest && !required && fits(elementOfTuple(expected), actual.element);
    const hasRest = actual.elements.some(element => element.rest);
    if (actual.elements.filter(element => !element.optional && !element.rest).length < required || !wantsRest && (hasRest || actual.elements.length > expected.elements.length)) return false;
    for (let index = 0; index < Math.max(expected.elements.length, actual.elements.length); index++) {
      const given = at(actual, index);
      const wanted = at(expected, index);
      if (given && wanted && !fits(wanted, given)) return false;
    }
    return true;
  }

  // -------------------------------------------------------------------- combining
  function intersect(members) {
    const flat = members.flatMap(value => value.kind === "intersection" ? value.members : [value]);
    const union = flat.findIndex(value => value.kind === "union");
    if (union !== -1) return merge(flat[union].members.map(value => intersect(flat.with(union, value))));
    if (flat.some(value => value.kind === "nonprimitive") && flat.some(value => SCALARS.has(scalarOf(value)))) return NEVER;
    let result = [];
    for (const value of flat) {
      if (value.kind === "never") return NEVER;
      if (value.kind === "unknown") continue;
      if (value.kind === "any") return ANY;
      const rest = [];
      let current = value;
      for (const other of result) {
        const joined = pair(other, current);
        if (joined === null) rest.push(other);
        else if (joined.kind === "never") return NEVER;
        else current = joined;
      }
      result = [...rest, current];
    }
    return result.length === 0 ? UNKNOWN : result.length === 1 ? result[0] : { kind: "intersection", members: result };
  }
  const exact = value => parts(value).every(part => ["literal", "boolean"].includes(part.kind) || nullish(part));
  const clash = (value, sides) => value.kind === "never" && sides.length === 2 && sides.some(exact) && sides.every(side => side.kind !== "never");
  // What two types make together, or null when they simply sit side by side.
  function pair(left, right) {
    const empty = value => value.kind === "object" && !value.index && !Object.keys(value.properties).length;
    if (left.kind === "nonprimitive" && empty(right)) return left;
    if (left.kind === "object" && right.kind === "object") {
      const properties = Object.create(null);
      const flags = { optional: {}, readonly: {} };
      for (const name of new Set([...Object.keys(left.properties), ...Object.keys(right.properties)])) {
        const sides = [left, right].filter(side => Object.hasOwn(side.properties, name));
        const loose = sides.every(side => side.optional?.[name]);
        const value = intersect(sides.map(side => side.optional?.[name] && !loose ? withoutUndefined(side.properties[name]) : side.properties[name]));
        // { kind: "a" } & { kind: "b" } can hold nothing.
        if (!loose && clash(value, sides.map(side => side.properties[name]))) return NEVER;
        properties[name] = value;
        if (loose) flags.optional[name] = true;
        if (sides.every(side => side.readonly?.[name])) flags.readonly[name] = true;
      }
      const index = left.index && right.index ? intersect([left.index, right.index]) : left.index ?? right.index;
      return { kind: "object", properties, ...(index ? { index, indexKey: left.indexKey ?? right.indexKey } : {}), ...(Object.keys(flags.optional).length ? { optional: flags.optional } : {}), ...(Object.keys(flags.readonly).length ? { readonly: flags.readonly } : {}) };
    }
    if (left.kind === "tuple" && right.kind === "tuple") for (let index = 0; index < Math.max(left.elements.length, right.elements.length); index++) {
      // What ...rest may hold is not a place of its own.
      const sides = [left, right].map(side => side.elements.slice(0, index + 1).some(element => element.rest) ? null : at(side, index));
      // Where either has to have it, both do.
      if (sides.every(Boolean) && ![left, right].every(side => side.elements[index]?.optional) && clash(intersect(sides), sides)) return NEVER;
    }
    if ([left, right].some(value => ["parameter", "deferred"].includes(value.kind))) return identify(left) === identify(right) ? left : null;
    if (accepts(left, right, true)) return right;
    if (accepts(right, left, true)) return left;
    if (left.kind === "nonprimitive" && SCALARS.has(scalarOf(right)) || right.kind === "nonprimitive" && SCALARS.has(scalarOf(left))) return NEVER;
    // Nothing is both a string and a number. A tagged string, `string & { tag: 1 }`, is allowed.
    const simple = value => SCALARS.has(scalarOf(value)) || nullish(value) || value.kind === "void";
    if (simple(left) && simple(right)) return NEVER;
    if (nullish(left) || nullish(right)) return NEVER;
    return null;
  }

  // Whether two types could ever hold the same value, which is what === needs.
  function comparable(left, right) {
    return parts(left).some(one => parts(right).some(two => {
      if ([one, two].some(value => ["any", "unknown", "parameter", "deferred", "null", "undefined", "void", "intersection"].includes(value.kind))) return true;
      return accepts(one, two) || accepts(two, one)
        || one.kind === "object" && two.kind === "object" && Object.keys(one.properties).filter(name => Object.hasOwn(two.properties, name)).every(name => comparable(one.properties[name], two.properties[name]));
    }));
  }

  return { accepts, intersect, comparable, at, elementOfTuple, parameterAt, arity };
}

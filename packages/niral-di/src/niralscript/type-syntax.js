// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
// Reads type annotations into plain values. Nothing is looked up here: names stay
// references until the checker resolves them.

// Bumped whenever type syntax is consumed, so a parse can record whether the program
// contains any annotations or casts without walking the tree afterwards.
let typeReads = 0;
export function typeReadCount() { return typeReads; }
export function noteTypeSyntax() { typeReads++; }

const PRIMITIVES = new Set(["number", "bigint", "string", "boolean", "symbol", "null", "undefined", "void", "unknown", "any", "never"]);

export function readTypeParameters(parser) {
  const opening = parser.eat("<");
  if (!opening) return null;
  typeReads++;
  const params = [];
  const names = [];
  do {
    const name = parser.expect("identifier");
    if (names.includes(name.value)) parser.error("Duplicate type parameter", name.start);
    names.push(name.value);
    let constraint = null;
    let defaultType = null;
    if (word(parser, "extends")) constraint = readType(parser).value;
    if (parser.eat("=")) defaultType = readType(parser).value;
    params.push({ name: name.value, ...(constraint ? { constraint } : {}), ...(defaultType ? { default: defaultType } : {}) });
  } while (parser.eat(","));
  const close = parser.expectClose();
  return { type: "TypeAnnotation", value: { kind: "parameters", names, params }, start: opening.start, end: close.end };
}

// Takes the next token when it is this word.
function word(parser, value) {
  const token = parser.peek();
  return token.kind === "identifier" && token.value === value ? parser.take() : null;
}
const sameLine = parser => !/[\r\n]/.test(parser.scanner.src.slice(parser.lastEnd, parser.peek().start));

// Tries one reading and, if it does not fit, puts the parser back.
function attempt(parser, read) {
  const saved = [parser.scanner.pos, parser.current, parser.lastEnd];
  try { return read(); }
  catch (error) {
    if (error.name !== "NiralScriptError") throw error;
    [parser.scanner.pos, parser.current, parser.lastEnd] = saved;
    return null;
  }
}

function readParameters(parser) {
  const params = [];
  while (parser.peek().kind !== ")") {
    const rest = !!parser.eat("...");
    const name = parser.expect("identifier");
    const optional = !!parser.eat("?");
    parser.expect(":");
    const value = readValue(parser);
    if (rest && ["number", "string", "boolean", "object"].includes(value.kind)) parser.error("Rest function types require an array", name.start);
    params.push({ name: name.value, value, optional, rest });
    if (rest && parser.peek().kind !== ")") parser.error("Rest must be last", name.start);
    if (!parser.eat(",")) break;
  }
  parser.expect(")");
  return params;
}

// What such a type can begin with; a comment may hide the rest.
const PREDICATE = /asserts\b|[A-Za-z_$][\w$]*\s*(?:is\b|\/)/y;
// `x is T`, `asserts x` and `asserts x is T`, which only a return type may be.
function readResult(parser) {
  PREDICATE.lastIndex = parser.peek().start;
  const predicate = !PREDICATE.test(parser.scanner.src) ? null : attempt(parser, () => {
    const asserts = parser.peek().value === "asserts" && !!parser.take();
    const param = parser.expect("identifier").value;
    if (!sameLine(parser) || !word(parser, "is")) {
      if (asserts && ![".", "<", "[", "|", "&"].includes(parser.peek().kind)) return { kind: "predicate", param, asserts };
      parser.error("Expected 'is'");
    }
    return { kind: "predicate", param, asserts, type: readValue(parser) };
  });
  return predicate ?? readValue(parser);
}

// What sits between the braces of an interface or an object type.
export function readMembers(parser) {
  const properties = {};
  const optional = {};
  const readonly = {};
  const calls = [];
  let index = null;
  const put = (key, value, flags) => {
    const name = String(key.value);
    const previous = Object.hasOwn(properties, name) ? properties[name] : null;
    if (previous && !(previous.method && value.method)) parser.error(`Duplicate property '${name}'`, key.start);
    // Repeated methods are overloads.
    const merged = previous ? { kind: "overloads", signatures: [...(previous.signatures ?? [previous]), value], method: true } : value;
    Object.defineProperty(properties, name, { value: merged, enumerable: true, configurable: true });
    if (flags.optional) optional[name] = true;
    if (flags.readonly) readonly[name] = true;
  };
  while (parser.peek().kind !== "}") {
    const start = parser.peek().start;
    const isKey = token => ["identifier", "string", "number", "["].includes(token.kind);
    let readonlyKey = false;
    let key = parser.take();
    if (key.value === "readonly" && key.kind === "identifier" && isKey(parser.peek())) { readonlyKey = true; key = parser.take(); }
    if (key.kind === "(" || key.kind === "<") {
      parser.scanner.pos = key.start;
      parser.current = null;
      calls.push(readSignature(parser, ":"));
    } else if (key.kind === "[") {
      const name = parser.expect("identifier");
      if (parser.eat(":")) {
        const keyType = readValue(parser);
        if (!["string", "number", "symbol"].includes(keyType.kind)) parser.error("Index keys are string, number or symbol; use Record for a set of names", name.start);
        parser.expect("]"); parser.expect(":");
        if (index) parser.error("A type has one index signature", start);
        index = { key: keyType, value: readValue(parser), readonly: readonlyKey };
      } else if (name.value === "Symbol") {
        // Well-known symbols never clash with names, and iteration is read off the type itself.
        parser.expect("."); parser.expect("identifier"); parser.expect("]");
        if (["(", "<"].includes(parser.peek().kind)) readSignature(parser, ":"); else { parser.expect(":"); readValue(parser); }
      } else parser.error("Expected an index signature such as [key: string]: number", name.start);
    } else {
      if (!isKey(key)) parser.error("Expected a property name", key.start);
      const isOptional = !!parser.eat("?");
      if (["(", "<"].includes(parser.peek().kind)) put(key, { ...readSignature(parser, ":"), method: true }, { optional: isOptional });
      else {
        parser.expect(":");
        put(key, readValue(parser), { optional: isOptional, readonly: readonlyKey });
      }
    }
    if (!parser.eat(",") && !parser.eat(";") && parser.peek().kind !== "}" && sameLine(parser)) parser.expect("}");
  }
  const end = parser.expect("}").end;
  const flags = { ...(Object.keys(optional).length ? { optional } : {}), ...(Object.keys(readonly).length ? { readonly } : {}) };
  const value = { kind: "object", properties, ...(index ? { index: index.value, indexKey: index.key.kind, ...(index.readonly ? { indexReadonly: true } : {}) } : {}), ...flags };
  if (!calls.length) return { value, end };
  const callable = calls.length === 1 ? calls[0] : { kind: "overloads", signatures: calls };
  return { value: Object.keys(properties).length || index ? { kind: "intersection", members: [callable, value] } : callable, end };
}

// `<T>(a: A) => B`, or with ":" the method form `<T>(a: A): B`.
function readSignature(parser, arrow = "=>") {
  const typeParameters = readTypeParameters(parser);
  parser.expect("(");
  const params = readParameters(parser);
  const result = arrow === ":" && !parser.eat(":") ? { kind: "any" } : (arrow === "=>" && parser.expect("=>"), readResult(parser));
  return { kind: "signature", params, result, ...(typeParameters ? { typeParameters: typeParameters.value.params, start: typeParameters.start } : {}) };
}

function readPrimary(parser) {
  const token = parser.take();
  let value;
  if (token.kind === "(" || token.kind === "<") {
    const signature = attempt(parser, () => {
      parser.scanner.pos = token.start;
      parser.current = null;
      return readSignature(parser);
    });
    if (signature) return signature;
    if (token.kind === "<") parser.error("Expected a type", token.start);
    parser.scanner.pos = token.end;
    parser.current = null;
    value = readValue(parser);
    parser.expect(")");
  } else if (token.kind === "{") value = attempt(parser, () => readMapped(parser, token.start)) ?? readMembers(parser).value;
  else if (token.kind === "[") {
    const elements = [];
    while (parser.peek().kind !== "]") {
      const rest = !!parser.eat("...");
      const name = attempt(parser, () => {
        const label = parser.expect("identifier").value;
        const optional = !!parser.eat("?");
        parser.expect(":");
        return { label, optional };
      });
      const element = readValue(parser);
      const optional = name ? name.optional : !!parser.eat("?");
      elements.push({ value: element, ...(rest ? { rest } : {}), ...(optional ? { optional } : {}), ...(name ? { name: name.label } : {}) });
      if (!parser.eat(",")) break;
    }
    parser.expect("]");
    value = { kind: "tuple", elements };
  } else if (token.kind === "`") {
    const { quasis, expressions } = readTemplate(parser);
    value = { kind: "template", texts: quasis, types: expressions };
  } else if (["number", "string"].includes(token.kind)) value = { kind: "literal", value: token.value };
  else if (token.kind === "-") value = { kind: "literal", value: -parser.expect("number").value };
  else if (token.kind !== "identifier") parser.error("Expected a type", token.start);
  else if (["true", "false"].includes(token.value)) value = { kind: "literal", value: token.value === "true" };
  else if (PRIMITIVES.has(token.value)) value = { kind: token.value };
  else if (token.value === "object") value = { kind: "nonprimitive" };
  else if (token.value === "keyof") return { kind: "keyof", target: readPrimary(parser) };
  else if (token.value === "readonly") {
    const target = readPrimary(parser);
    if (!["array", "tuple"].includes(target.kind)) parser.error("'readonly' here goes before an array or tuple type", token.start);
    return { ...target, readonly: true };
  } else if (token.value === "infer") {
    const name = parser.expect("identifier").value;
    return { kind: "infer", name, start: token.start };
  } else if (token.value === "typeof") {
    const path = [];
    do path.push(parser.expect("identifier").value); while (parser.eat("."));
    value = { kind: "typeof", path, start: token.start, end: parser.lastEnd };
  } else if (token.value === "new" && ["(", "<"].includes(parser.peek().kind)) return { ...readSignature(parser), kind: "construct" };
  else if (token.value === "abstract" && parser.peek().value === "new") { parser.take(); return { ...readSignature(parser), kind: "construct" }; }
  else if (token.value === "Promise" && parser.peek().kind === "<") {
    parser.expect("<"); const result = readValue(parser); parser.expectClose(); value = { kind: "promise", result };
  } else if (token.value === "tainted" && parser.peek().kind === "<") {
    parser.expect("<"); const inner = readValue(parser); parser.expectClose(); value = { ...inner, tainted: true };
  } else {
    const args = [];
    const path = [];
    let last = token;
    while (parser.eat(".")) path.push((last = parser.expect("identifier")).value);
    if (parser.eat("<")) { do { args.push(readValue(parser)); } while (parser.eat(",")); parser.expectClose(); }
    value = { kind: "reference", name: token.value, args, ...(path.length ? { path } : {}), start: token.start, end: last.end };
  }
  // T[] and T["name"]. On a new line a "[" starts a statement instead.
  while (parser.peek().kind === "[" && sameLine(parser)) {
    parser.take();
    if (parser.eat("]")) { value = { kind: "array", element: value }; continue; }
    const index = readValue(parser);
    parser.expect("]");
    value = { kind: "indexed", object: value, index };
  }
  return value;
}

// `{ readonly [K in Keys as Name]?: Value }`, after its opening brace.
function readMapped(parser, start) {
  const modifier = name => {
    const sign = parser.eat("-") ?? parser.eat("+");
    if (name === "?" ? parser.eat("?") : word(parser, name)) return sign?.kind === "-" ? "remove" : "add";
    if (sign) parser.error(`Expected '${name}'`, sign.start);
    return null;
  };
  const readonly = modifier("readonly");
  parser.expect("[");
  const param = parser.expect("identifier").value;
  if (!word(parser, "in")) parser.error("Expected 'in'");
  const keys = readValue(parser);
  const as = word(parser, "as") ? readValue(parser) : null;
  parser.expect("]");
  const optional = modifier("?");
  parser.expect(":");
  const value = readValue(parser);
  parser.eat(";") ?? parser.eat(",");
  parser.expect("}");
  return { kind: "mapped", param, keys, ...(as ? { as } : {}), ...(readonly ? { readonly } : {}), ...(optional ? { optional } : {}), value, start };
}

function readTemplate(parser) {
  const quasis = [];
  const expressions = [];
  while (true) {
    quasis.push(parser.text("`"));
    if (parser.scanner.eat("`")) break;
    if (!parser.scanner.eat("${")) parser.error("Expected closing template delimiter");
    parser.current = null;
    expressions.push(readValue(parser));
    parser.expect("}");
  }
  parser.lastEnd = parser.scanner.pos;
  return { quasis, expressions };
}

function readList(parser, separator, kind, read) {
  parser.eat(separator);
  const members = [read(parser)];
  while (parser.eat(separator)) members.push(read(parser));
  return members.length === 1 ? members[0] : { kind, members };
}
const readUnion = parser => readList(parser, "|", "union", inner => readList(inner, "&", "intersection", readPrimary));

function readValue(parser) {
  const start = parser.peek().start;
  const value = readUnion(parser);
  if (parser.peek().value !== "extends" || parser.peek().kind !== "identifier" || !sameLine(parser)) return value;
  // `A extends B ? C : D`. In `infer X extends Y` and class headings no "?" follows.
  return attempt(parser, () => {
    parser.take();
    const target = readUnion(parser);
    parser.expect("?");
    const yes = readValue(parser);
    parser.expect(":");
    return { kind: "conditional", check: value, extends: target, yes, no: readValue(parser), start };
  }) ?? value;
}

export function readType(parser, { result = false } = {}) {
  typeReads++;
  const value = result ? readResult(parser) : readValue(parser);
  return { value, end: parser.peek().start };
}

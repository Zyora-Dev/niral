// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { checkNiralScript } from "./check.js";
import { decoratorExpressions } from "./analysis.js";
import { sourceLocation } from "./errors.js";
import { awaits, patternBindings } from "./expressions.js";

// Serialized into the module only when a decorator is present, so undecorated output is unchanged.
const DECORATE = `const __decorate = (decorators, members, value, name) => {
for (const [name, kind, isStatic, list] of members) {
const target = isStatic ? value : value.prototype;
const descriptor = Object.getOwnPropertyDescriptor(target, name);
const slot = kind === "get" || kind === "set" ? kind : "value";
let current = descriptor[slot];
for (let index = list.length - 1; index >= 0; index--) {
const replacement = list[index](current, { kind, name, static: isStatic });
if (replacement !== undefined) current = replacement;
}
descriptor[slot] = current;
Object.defineProperty(target, name, descriptor);
}
for (let index = decorators.length - 1; index >= 0; index--) {
const replacement = decorators[index](value, { kind: "class", name, static: false });
if (replacement !== undefined) value = replacement;
}
return value;
};
`;

// Emitted once when a program uses `using` or `defer`. A block keeps a list of what to
// dispose, a value and its method after one another, and hands it over when it ends:
// the last goes first, and the first error is kept with any it suppressed.
export const disposer = (name, async) => `for (const key of ["dispose", "asyncDispose"]) if (!Symbol[key]) Object.defineProperty(Symbol, key, { value: Symbol.for("Symbol." + key) });
const ${name}use = (list, value, async) => {
if (value === null || value === undefined) return value;
const dispose = async && value[Symbol.asyncDispose] || value[Symbol.dispose];
if (typeof dispose !== "function") throw new TypeError("using needs a value with a [Symbol.dispose]() method");
list.push(value, dispose);
return value;
};
const ${name}suppressed = (failed, error) => ({ error: failed ? Object.assign(new Error("An error was suppressed during disposal"), { name: "SuppressedError", error, suppressed: failed.error }) : error });
const ${name}end = (list, failed) => { while (list.length) { const dispose = list.pop(), value = list.pop(); try { dispose.call(value); } catch (error) { failed = ${name}suppressed(failed, error); } } if (failed) throw failed.error; };
${async ? `const ${name}endAsync = async (list, failed) => { while (list.length) { const dispose = list.pop(), value = list.pop(); try { await dispose.call(value); } catch (error) { failed = ${name}suppressed(failed, error); } } if (failed) throw failed.error; };
` : ""}`;

// Every name mentioned in some syntax, whatever it refers to.
function mentioned(node, names = new Set()) {
  if (!node || typeof node !== "object") return names;
  if (Array.isArray(node)) { for (const child of node) mentioned(child, names); return names; }
  if (node.type === "Identifier") names.add(node.name);
  for (const key in node) if (typeof node[key] === "object") mentioned(node[key], names);
  return names;
}
const placed = new WeakMap();
// The only defer of a block, when what it runs can go straight into a finally: the try
// starts where the defer stands, so neither it nor what is before it may mention a name
// that is declared after it.
export function finallyOf(body) {
  if (placed.has(body)) return placed.get(body);
  const only = body.filter(node => node.using);
  const at = body.indexOf(only[0]);
  let found = only.length === 1 && only[0].type === "DeferStatement" ? only[0] : null;
  if (found) {
    const later = body.slice(at + 1).flatMap(node => node.id && !["ForOfStatement", "ForInStatement"].includes(node.type) ? patternBindings(node.id).map(({ id }) => id.name) : []);
    if (later.length) { const names = mentioned(body.slice(0, at + 1)); if (later.some(name => names.has(name))) found = null; }
  }
  placed.set(body, found);
  if (found) inFinally.add(found);
  return found;
}
const inFinally = new WeakSet();
export const FINALLY = name => [`} catch (__error) { ${name}failed = { error: __error }; } finally { try `, ` catch (__error) { ${name}failed = ${name}suppressed(${name}failed, __error); } if (${name}failed) throw ${name}failed.error; }`];

const alone = new WeakSet();
// What goes around the function a defer runs. The block it is in has been opened by then.
export const deferring = (node, name) => inFinally.has(node) ? null : alone.has(node) ? [`${name} = `, ";"] : [`${name}.push(null, `, ");"];

// What wraps the statements of a block that uses `using` or `defer`.
export const disposing = (body, name) => {
  if (!body.some(node => node.using)) return ["", ""];
  if (finallyOf(body)) return ["", ""];
  const only = body.filter(node => node.using);
  if (only.length === 1 && only[0].type === "DeferStatement") {
    // With a single defer there is no order to keep, so no list either.
    alone.add(only[0]);
    return [`let ${name}, ${name}failed; try {`, `} catch (__error) { ${name}failed = { error: __error }; } finally { if (${name}) try { ${only[0].using === "async" ? "await " : ""}${name}(); } catch (__error) { ${name}failed = ${name}suppressed(${name}failed, __error); } if (${name}failed) throw ${name}failed.error; }`];
  }
  const end = body.some(node => node.using === "async") ? `await ${name}endAsync` : `${name}end`;
  return [`const ${name} = []; let ${name}failed; try {`, `} catch (__error) { ${name}failed = { error: __error }; } finally { ${end}(${name}, ${name}failed); }`];
};

// What a..b and value? stand on, given the prefix the output uses for its own names.
// A value? that is null, undefined, an Err or a None has failed; an Ok or a Some holds
// what succeeded in its first field.
export const helperSource = (helpers, prefix) => [
  helpers.has("range") ? `const ${prefix}range = (from, to, inclusive) => { if (to - from === Infinity) throw new RangeError("A range needs an end"); const list = []; for (let value = from; inclusive ? value <= to : value < to; value++) list.push(value); return list; };\n` : "",
  helpers.has("attempt") ? `const ${prefix}failed = value => value === null || value === undefined || value.kind === "Err" || value.kind === "None";\nconst ${prefix}given = value => { if (value.kind === "Ok" || value.kind === "Some") for (const key in value) if (key !== "kind") return value[key]; return value; };\n` : "",
].join("");

// The object an enum compiles to. It is frozen, so an enum cannot be reassigned at
// runtime the way the type system assumes it cannot. A member that carries data is a
// function making { kind, ...data }, and one without is such an object, shared and so
// frozen. Made ones belong to whoever made them, and freezing each costs more than the rest.
export const enumSource = node => `Object.freeze({${node.members.map(member => {
  const key = JSON.stringify(member.key.name);
  if (!node.data) return `${key}: ${JSON.stringify(member.value.value)}`;
  if (!member.fields.length) return `${key}: Object.freeze({ kind: ${key} })`;
  return `${key}: (${member.fields.map((_, index) => `__${index}`).join(", ")}) => ({ kind: ${key}${member.fields.map((field, index) => `, ${JSON.stringify(field.name)}: __${index}`).join("")} })`;
}).join(", ")}})`;

const constantSource = value => value === undefined ? "void 0" : typeof value === "bigint" ? `${value}n` : JSON.stringify(value);
// The test that __match passes for a pattern, or null when everything does.
export function patternTest(pattern, analysis) {
  if (pattern.kind === "any") return null;
  if (pattern.kind === "range") {
    const [from, to] = [pattern.value.left, pattern.value.right].map(node => analysis.constantOf(node).value);
    return `typeof __match === "number" && __match >= ${from} && __match ${pattern.value.inclusive ? "<=" : "<"} ${to}`;
  }
  const variant = analysis.variantOf(pattern.value);
  return variant ? `__kind === ${JSON.stringify(variant.key.name)}` : `__match === ${constantSource(analysis.constantOf(pattern.value).value)}`;
}
// The names a pattern gives, each with where in __match its value is.
export function patternNames(pattern, analysis) {
  const fields = pattern.kind === "member" && analysis.variantOf(pattern.value)?.fields;
  return (pattern.names ?? []).flatMap((id, index) => id ? [[id, fields ? `__match[${JSON.stringify(fields[index].name)}]` : "__match"]] : []);
}
// Read once, for the arms that go by it.
export const matchHead = (node, analysis) => node.arms.some(arm => arm.patterns.some(pattern => pattern.kind === "member" && analysis.variantOf(pattern.value))) ? " const __kind = __match?.kind;" : "";
export const matchTest = (arm, analysis) => {
  const tests = arm.patterns.map(pattern => patternTest(pattern, analysis));
  return tests.includes(null) ? null : tests.map(test => tests.length > 1 ? `(${test})` : test).join(" || ");
};
export const MATCH_FAILED = `throw new TypeError("No arm of this match fits the value");`;

// The import statements for names that come from npm packages and JavaScript files.
export function externalImports(externals, nameOf) {
  return externals.map(({ binding, imported, specifier }) => {
    const from = JSON.stringify(specifier);
    if (!binding) return `import ${from};`;
    return imported === "*" ? `import * as ${nameOf(binding)} from ${from};` : `import { ${imported} as ${nameOf(binding)} } from ${from};`;
  });
}

function createRuntime() {
  let revision = 0;
  return {
    signal(value) {
      return { get: () => value, set(next) { if (!Object.is(value, next)) { value = next; revision++; } } };
    },
    derived(compute) {
      let stamp = -1;
      let value;
      let running = false;
      return { get() {
        if (running) throw new Error("Reactive dependency cycle");
        if (stamp !== revision) {
          running = true;
          try { value = compute(); stamp = revision; } finally { running = false; }
        }
        return value;
      } };
    },
  };
}

// Serialized per member so modules only carry the reactive primitives they use.
const RUNTIME = createRuntime();

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function vlq(value) {
  let remaining = value < 0 ? -value * 2 + 1 : value * 2;
  let encoded = "";
  do {
    let digit = remaining % 32;
    remaining = Math.floor(remaining / 32);
    if (remaining) digit += 32;
    encoded += BASE64[digit];
  } while (remaining);
  return encoded;
}

// Statements that `value?` can end.
const ATTEMPTING = new Set(["VariableDeclaration", "AssignmentStatement", "ReturnStatement", "ExpressionStatement"]);
const DERIVATION_BUDGET = 16;
// Duplicating a cheap derive at its reference sites removes a cell hop per read; the
// cap keeps the bytes that buys bounded when a derive is read from many places.
const INLINE_BUDGET = 48;

// A derive whose initializer is a short operator/property expression over non-derived
// bindings recomputes faster than a revision-stamped cell reads, so it skips the cache.
function cheapDerivation(node, references, budget = { left: DERIVATION_BUDGET }) {
  if (!node || budget.left-- <= 0) return false;
  switch (node.type) {
    case "Literal": return true;
    case "Identifier": return references.get(node)?.kind !== "derive";
    case "ParenthesizedExpression":
    case "CastExpression": return cheapDerivation(node.expression, references, budget);
    case "UnaryExpression": return cheapDerivation(node.argument, references, budget);
    case "BinaryExpression":
    case "LogicalExpression": return cheapDerivation(node.left, references, budget) && cheapDerivation(node.right, references, budget);
    case "ConditionalExpression": return [node.test, node.consequent, node.alternate].every(child => cheapDerivation(child, references, budget));
    case "MemberExpression": return !node.optional && cheapDerivation(node.object, references, budget) && (!node.computed || cheapDerivation(node.property, references, budget));
    default: return false;
  }
}

// Nodes the initializer spends, or null when it is not cheap.
function derivationCost(node, references) {
  const budget = { left: DERIVATION_BUDGET };
  return cheapDerivation(node, references, budget) ? DERIVATION_BUDGET - budget.left : null;
}

export function compileNiralScript(source, filename = "entry.nrs", options = {}) {
  const { program, analysis } = checkNiralScript(source, filename, options);
  const sources = program.sources ?? [{ filename, source, start: 0, end: source.length }];
  const lineOffsets = sources.map(input => {
    const offsets = [0];
    for (let offset = 0; offset < input.source.length; offset++) if (input.source[offset] === "\n") offsets.push(offset + 1);
    return offsets;
  });
  const references = analysis.resolved;
  const declarations = new Map(analysis.bindings.map(binding => [binding.id.start, binding]));
  const reads = new Map();
  for (const { binding } of analysis.references) reads.set(binding, (reads.get(binding) ?? 0) + 1);
  const cheap = new Set();
  const inlined = new Map();
  for (const binding of analysis.bindings) {
    if (binding.kind !== "derive") continue;
    const node = analysis.declarations.get(binding);
    const cost = node && derivationCost(node.init, references);
    if (cost == null) continue;
    cheap.add(node);
    // One copy replaces the declaration, so only the extra reference sites cost bytes.
    const copies = (reads.get(binding) ?? 0) + 1;
    if ((copies - 1) * cost <= INLINE_BUDGET) inlined.set(binding, node.init);
  }
  const identifier = binding => binding.kind === "global" ? `__globals[${JSON.stringify(binding.name)}]` : `__binding${binding.index}`;
  const reactive = binding => ["state", "derive", "input"].includes(binding?.kind);
  let code = "";
  let column = 0;
  let previousColumn = 0;
  let previousSource = 0;
  let previousLine = 0;
  let previousOriginalColumn = 0;
  const mappings = [[]];
  const indexOf = new Map(sources.map((input, index) => [input.filename, index]));
  function write(text, node) {
    if (node) {
      const location = sources.length === 1 ? node : sourceLocation(program, node);
      const sourceIndex = sources.length === 1 ? 0 : indexOf.get(location.filename);
      const offsets = lineOffsets[sourceIndex];
      // Most output follows the source, so the line is usually the last one or the next.
      const near = sourceIndex === previousSource ? previousLine : 0;
      let low = offsets[near] <= location.start ? near : 0;
      let high = offsets[low + 2] > location.start ? low + 2 : offsets.length;
      while (low + 1 < high) {
        const middle = (low + high) >>> 1;
        if (offsets[middle] <= location.start) low = middle;
        else high = middle;
      }
      const line = low;
      const originalColumn = location.start - offsets[line];
      mappings.at(-1).push([column - previousColumn, sourceIndex - previousSource, line - previousLine, originalColumn - previousOriginalColumn].map(vlq).join(""));
      previousColumn = column;
      previousSource = sourceIndex;
      previousLine = line;
      previousOriginalColumn = originalColumn;
    }
    code += text;
    if (text.includes("\n")) {
      const lines = text.split("\n");
      for (let index = 1; index < lines.length; index++) mappings.push([]);
      column = lines.at(-1).length;
      previousColumn = 0;
    } else column += text.length;
  }
  function joined(nodes, separator = ", ") {
    nodes.forEach((node, index) => { if (index) write(separator); emit(node); });
  }
  // An object holding everything a module exports, for `import * as name`.
  function namespace(binding) {
    const { properties } = analysis.declarations.get(binding).init;
    write(`const ${identifier(binding)} = Object.freeze({ ${properties.map(({ key, value }) => `${JSON.stringify(key.name)}: ${identifier(references.get(value))}`).join(", ")} });`);
  }
  function template(quasis, expressions, node) {
    write("`", node);
    quasis.forEach((quasi, index) => { write(quasi.value.raw, quasi); if (!quasi.tail) { write("${"); emit(expressions[index]); write("}"); } });
    write("`");
  }
  const attempts = new Map();
  function emit(node, terminate = true) {
    if (!node) return;
    const attempted = ATTEMPTING.has(node.type) && [node.init, node.right, node.argument, node.expression].find(child => child?.type === "PropagateExpression");
    if (attempted && !attempts.has(attempted)) {
      const name = `__try${attempted.start}`;
      attempts.set(attempted, name);
      write(`const ${name} = (`, attempted); emit(attempted.argument); write(`);\nif (__failed(${name})) return ${name};\n`);
      if (node.type === "ExpressionStatement") return;
    }
    switch (node.type) {
      case "Identifier": {
        const binding = references.get(node) ?? declarations.get(node.start);
        // Every inlinable initializer emits as a self-delimited expression, so no wrapper is needed.
        if (references.has(node) && inlined.has(binding)) { emit(inlined.get(binding)); break; }
        write(identifier(binding) + (references.has(node) && reactive(binding) ? ".get()" : ""), node);
        break;
      }
      case "Literal": write(typeof node.value === "number" ? `(${String(node.value)})` : typeof node.value === "bigint" ? `(${String(node.value)}n)` : JSON.stringify(node.value), node); break;
      case "Program": joined(node.body, "\n"); break;
      case "ImportDeclaration":
        node.specifiers.filter(specifier => specifier.namespace && !node.external).forEach(specifier => namespace(analysis.imports.get(specifier).binding));
        break;
      case "TypeAliasDeclaration":
      case "InterfaceDeclaration": break;
      case "EnumDeclaration":
        // The name goes through emit() so it picks up the same renaming its references do.
        write("const ", node); emit(node.id);
        write(` = ${enumSource(node)};`);
        break;
      case "ExportNamedDeclaration":
        if (!node.external && node.source && !node.typeOnly) node.specifiers.forEach((specifier, index) => {
          if (index) write("\n");
          if (specifier.namespace) return namespace(analysis.imports.get(specifier).binding);
          const local = analysis.bindings.find(binding => binding.id === specifier.local);
          write(`const ${identifier(local)} = ${identifier(analysis.imports.get(specifier).binding)};`);
        });
        break;
      case "InputDeclaration":
        write("const ", node); emit(node.id); write(` = __runtime.signal(__inputs[${JSON.stringify(node.id.name)}]);\n`);
        write(`__inputCells[${JSON.stringify(node.id.name)}] = `); emit(node.id); write(";"); break;
      case "StateDeclaration":
      case "DerivedDeclaration": {
        if (inlined.has(declarations.get(node.id.start))) break;
        write("const ", node); emit(node.id);
        if (node.type === "StateDeclaration") { write(" = __runtime.signal("); emit(node.init); write(");"); break; }
        write(cheap.has(node) ? " = { get: () => (" : " = __runtime.derived(() => (");
        emit(node.init); write(cheap.has(node) ? ") };" : "));"); break;
      }
      case "VariableDeclaration":
        write(node.kind + " ", node); emit(node.id);
        if (node.init) { write(node.using ? " = __disposaluse(__disposal, " : " = "); emit(node.init); }
        if (node.using) write(node.using === "async" ? ", true)" : ")");
        if (terminate) write(";"); break;
      case "StatementList":
        if (node.body[0].type === "VariableDeclaration") {
          write(node.body[0].kind + " ", node);
          node.body.forEach((child, index) => { if (index) write(", "); emit(child.id); write(" = "); emit(child.init); });
        } else node.body.forEach((child, index) => { if (index) write(", "); emit(child, false); });
        if (terminate) write(";"); break;
      case "FunctionDeclaration":
        write((node.async ? "async " : "") + (node.generator ? "function* " : "function "), node); emit(node.id); write("("); joined(node.params); write(") "); emit(node.body); break;
      case "FunctionExpression":
        write("(" + (node.async ? "async " : "") + (node.generator ? "function*" : "function"), node);
        if (node.id) { write(" "); emit(node.id); }
        write("("); joined(node.params); write(") "); emit(node.body); write(")"); break;
      case "ClassDeclaration":
      case "ClassExpression": {
        write("class", node);
        if (node.id) { write(" "); emit(node.id); }
        if (node.superClass) { write(" extends "); emit(node.superClass); }
        write(" {\n"); joined(node.members, "\n"); write("\n}");
        const classDecorators = node.decorators ?? [];
        const decoratedMembers = node.members.filter(member => member.decorators?.length);
        if (!classDecorators.length && !decoratedMembers.length) break;
        write(";\n");
        if (classDecorators.length) { emit(node.id); write(" = "); }
        write("__decorate([");
        joined(classDecorators.map(decorator => decorator.expression));
        write("], [");
        decoratedMembers.forEach((member, index) => {
          if (index) write(", ");
          write(`[${JSON.stringify(member.key.name)}, ${JSON.stringify(member.type === "PropertyDefinition" ? "field" : member.kind)}, ${member.static}, [`);
          joined(member.decorators.map(decorator => decorator.expression));
          write("]]");
        });
        write("], "); emit(node.id); write(`, ${JSON.stringify(node.id.name)});`);
        break;
      }
      case "MethodDefinition":
        write((node.static ? "static " : "") + (node.async ? "async " : "") + (["get", "set"].includes(node.kind) ? node.kind + " " : "") + (node.generator ? "*" : "") + (node.key.symbol || node.key.name.startsWith("#") ? node.key.name : JSON.stringify(node.key.name)), node);
        write("("); joined(node.params); write(") "); emit(node.body); break;
      case "PropertyDefinition":
        write((node.static ? "static " : "") + (node.key.symbol || node.key.name.startsWith("#") ? node.key.name : JSON.stringify(node.key.name)), node);
        if (node.value) { write(" = "); emit(node.value); } write(";"); break;
      case "ThisExpression": write("this", node); break;
      case "StaticBlock": write("static ", node); emit(node.body); break;
      case "Super": write("super", node); break;
      case "ArrowFunctionExpression":
        write(node.async ? "(async (" : "((", node); joined(node.params); write(") => ");
        if (node.body.type === "BlockStatement") emit(node.body);
        else { write("("); emit(node.body); write(")"); }
        write(")"); break;
      case "BlockStatement": {
        const [open, close] = disposing(node.body, "__disposal");
        write("{\n" + open, node); joined(node.body, "\n"); write("\n" + close);
        const last = finallyOf(node.body);
        if (last) { const [before, after] = FINALLY("__disposal"); write(before); emit(last.body); write(after); }
        write("}"); break;
      }
      case "PropagateExpression": write(`__given(${attempts.get(node)})`, node); break;
      case "RangeExpression": write("__range(", node); emit(node.left); write(", "); emit(node.right); write(node.inclusive ? ", true)" : ")"); break;
      case "DeferStatement": {
        if (!deferring(node, "__disposal")) { write("let __disposalfailed; try {", node); break; }
        const [open, close] = deferring(node, "__disposal");
        write(`${open}${node.using === "async" ? "async " : ""}() => `, node); emit(node.body); write(close); break;
      }
      case "MatchExpression": {
        const async = awaits(node.arms);
        write(async ? "(await (async (__match) => {" : "((__match) => {", node);
        write(matchHead(node, analysis));
        for (const arm of node.arms) {
          const test = matchTest(arm, analysis);
          write(test ? `\nif (${test}) {` : "\n{", arm);
          for (const [id, from] of patternNames(arm.patterns[0], analysis)) { write(" const "); emit(id); write(` = ${from};`); }
          if (arm.guard) { write(" if ("); emit(arm.guard); write(")"); }
          if (arm.body.type === "BlockStatement") { write(" { "); emit(arm.body); write(" return; }"); }
          else if (arm.body.type === "ThrowStatement") { write(" "); emit(arm.body); }
          else { write(" return ("); emit(arm.body); write(");"); }
          write(" }");
        }
        write(`\n${node.arms.some(arm => !arm.guard && matchTest(arm, analysis) === null) ? "" : MATCH_FAILED}})(`); emit(node.subject); write(async ? "))" : ")");
        break;
      }
      case "ForOfStatement":
        if (node.right.type === "RangeExpression" && !node.await) {
          write("for (let __at = ", node); emit(node.right.left); write(", __end = "); emit(node.right.right);
          write(`; __at ${node.right.inclusive ? "<=" : "<"} __end; __at++) { ${node.kind} `); emit(node.id); write(" = __at; "); emit(node.body); write(" }"); break;
        }
      case "ForInStatement":
        write(`for ${node.await ? "await " : ""}(${node.kind} `, node); emit(node.id); write(node.type === "ForInStatement" ? " in " : " of "); emit(node.right); write(") "); emit(node.body); break;
      case "ForStatement":
        write("for (", node); emit(node.init, false); write("; "); emit(node.test); write("; "); emit(node.update, false); write(") "); emit(node.body); break;
      case "WhileStatement":
        write("while (", node); emit(node.test); write(") "); emit(node.body); break;
      case "DoWhileStatement":
        write("do ", node); emit(node.body); write(" while ("); emit(node.test); write(");"); break;
      case "SwitchStatement":
        write("switch (", node); emit(node.discriminant); write(") {");
        for (const clause of node.cases) {
          if (clause.test) { write("case "); emit(clause.test); write(":"); }
          else write("default:");
          for (const statement of clause.body) { write("\n"); emit(statement); }
          write("\n");
        }
        write("}");
        break;
      case "LabeledStatement": write(`${node.label.name}: `, node); emit(node.body); break;
      case "BreakStatement": write(node.label ? `break ${node.label.name};` : "break;", node); break;
      case "ContinueStatement": write(node.label ? `continue ${node.label.name};` : "continue;", node); break;
      case "IfStatement":
        write("if (", node); emit(node.test); write(") "); emit(node.consequent);
        if (node.alternate) { write(" else "); emit(node.alternate); } break;
      case "ReturnStatement":
      case "ThrowStatement":
        write(node.type === "ReturnStatement" ? "return" : "throw", node);
        if (node.argument) { write(" ("); emit(node.argument); write(")"); } write(";"); break;
      case "TryStatement":
        write("try ", node); emit(node.block);
        if (node.handler) { write(" "); emit(node.handler); }
        if (node.finalizer) { write(" finally "); emit(node.finalizer); } break;
      case "CatchClause":
        write("catch", node); if (node.param) { write(" ("); emit(node.param); write(")"); } write(" "); emit(node.body); break;
      case "AssignmentStatement": {
        const binding = references.get(node.left);
        if (node.operator === "delete") { write("delete ", node); emit(node.left); if (terminate) write(";"); break; }
        if (binding?.kind === "state") {
          write(identifier(binding) + ".set(", node);
          if (node.operator !== "=") write((node.update ? "+" : "") + identifier(binding) + ".get() " + node.operator.slice(0, -1) + " (");
          emit(node.right); write(node.operator === "=" ? ")" : "))");
        } else if (node.update) { emit(node.left); write(node.operator === "+=" ? "++" : "--"); }
        else {
          // A statement that opens with `{` would parse as a block, so patterns stay parenthesised.
          const pattern = ["ArrayPattern", "ObjectPattern"].includes(node.left.type);
          if (pattern) write("(", node);
          emit(node.left); write(" " + node.operator + " "); emit(node.right);
          if (pattern) write(")");
        }
        if (terminate) write(";");
        break;
      }
      case "ExpressionStatement": emit(node.expression); if (terminate) write(";"); break;
      case "ParenthesizedExpression": write("(", node); emit(node.expression); write(")"); break;
      case "UnaryExpression":
      case "AwaitExpression": write("(" + (node.type === "AwaitExpression" ? "await " : node.operator + " "), node); emit(node.argument); write(")"); break;
      case "BinaryExpression":
      case "LogicalExpression": write("(", node); emit(node.left); write(" " + node.operator + " "); emit(node.right); write(")"); break;
      case "ConditionalExpression": write("(", node); emit(node.test); write(" ? "); emit(node.consequent); write(" : "); emit(node.alternate); write(")"); break;
      case "MemberExpression":
        emit(node.object);
        if (node.computed) { write(node.optional ? "?.[" : "["); emit(node.property); write("]"); }
        else write((node.optional ? "?." : ".") + node.property.name, node.property);
        break;
      case "CallExpression": {
        // An inlined `a.b` in callee position would otherwise gain `a` as its receiver.
        if (node.template) {
          emit(node.callee);
          template(node.template.quasis, node.arguments.slice(1));
          break;
        }
        const indirect = node.callee.type === "Identifier" && inlined.has(references.get(node.callee));
        if (indirect) write("(0, ");
        emit(node.callee);
        if (indirect) write(")");
        write(node.optional ? "?.(" : "("); joined(node.arguments); write(")"); break;
      }
      case "ContractExpression": write(analysis.contracts.get(node), node); write("("); emit(node.argument); write(")"); break;
      case "CastExpression": emit(node.expression); break;
      case "NewExpression": write("new (", node); emit(node.callee); write(")("); joined(node.arguments); write(")"); break;
      case "MetaProperty": write("new.target", node); break;
      case "ArrayExpression":
      case "ArrayPattern": write("[", node); joined(node.elements); if (node.elements.at(-1) === null) write(","); write("]"); break;
      case "ObjectExpression":
      case "ObjectPattern": write("{", node); joined(node.properties); write("}"); break;
      case "Property": {
        const key = JSON.stringify(node.key.name ?? node.key.value);
        const { value } = node;
        if (node.kind) write((["get", "set"].includes(node.kind) ? node.kind + " " : "") + (value.async ? "async " : "") + (value.generator ? "*" : ""), node.key);
        if (node.computed) { write("["); emit(node.computed); write("]"); }
        else write(node.shorthand ? `[${key}]` : key, node.key);
        if (node.kind) { write("("); joined(value.params); write(") "); emit(value.body); }
        else { write(": "); emit(value); }
        break;
      }
      case "AssignmentPattern": emit(node.left); write(" = "); emit(node.right); break;
      case "RestElement":
      case "SpreadElement": write("...", node); emit(node.argument); break;
      case "TemplateLiteral": template(node.quasis, node.expressions, node); break;
      case "RegExpLiteral": write(`/${node.pattern}/${node.flags}`, node); break;
      case "YieldExpression":
        write(node.delegate ? "(yield* " : "(yield", node);
        if (node.argument) { if (!node.delegate) write(" "); emit(node.argument); }
        write(")"); break;
      case "ImportExpression":
        write("import(", node);
        if (node.external) write(JSON.stringify(node.external)); else emit(node.argument);
        write(")"); break;
      case "UpdateExpression": {
        const { left } = node.statement;
        const binding = references.get(left);
        if (binding?.kind !== "state") { write("(" + (node.prefix ? node.operator : ""), node); emit(left); write((node.prefix ? "" : node.operator) + ")"); break; }
        const cell = identifier(binding);
        write(`((__value) => (${cell}.set(__value ${node.operator[0]} 1), ${node.prefix ? `${cell}.get()` : "__value"}))(+${cell}.get())`, node); break;
      }
      default: throw new TypeError(`Unsupported NiralScript node '${node.type}'`);
    }
  }
  const kinds = new Set(analysis.bindings.map(binding => binding.kind));
  const members = [];
  if (kinds.has("state") || kinds.has("input")) members.push("signal");
  if (analysis.bindings.some(binding => binding.kind === "derive" && !cheap.has(analysis.declarations.get(binding)))) members.push("derived");
  const hasInputs = kinds.has("input");
  for (const line of externalImports(analysis.externals, identifier)) write(line + "\n");
  if (analysis.disposes) write(disposer("__disposal", analysis.disposes === "async"));
  if (analysis.helpers.size) write(helperSource(analysis.helpers, "__"));
  if (members.length) write(`const __createRuntime = () => { let revision = 0; return {\n${members.map(name => RUNTIME[name].toString()).join(",\n")}\n}; };\n`);
  if (analysis.classes.some(node => decoratorExpressions(node).length)) write(DECORATE);
  write(`export ${analysis.topLevelAwait ? "async " : ""}function createInstance(__inputs = {}, __globals = {}, __runtime = ${members.length ? "__createRuntime()" : "null"}) {\n`);
  if (hasInputs) write("const __inputCells = Object.create(null);\n");
  for (const module of program.modules ?? []) { emit(module); write("\n"); }
  emit(program);
  write("\nconst values = Object.create(null);\nObject.defineProperties(values, {\n");
  const exposed = [...analysis.root.bindings].filter(([, binding]) => binding.kind !== "external");
  const { defaultExport } = analysis.root;
  if (defaultExport && defaultExport.name !== "default") exposed.push(["default", defaultExport]);
  for (const [name, binding] of analysis.root.listed ?? []) if (binding.kind !== "external" && !exposed.some(([taken]) => taken === name)) exposed.push([name, binding]);
  exposed.forEach(([name, binding], index) => {
    if (index) write(",\n");
    if (["function", "class", "const"].includes(binding.kind)) {
      write(`${JSON.stringify(name)}: { enumerable: true, value: ${identifier(binding)} }`);
      return;
    }
    if (inlined.has(binding)) {
      write(`${JSON.stringify(name)}: { enumerable: true, get: () => `);
      emit(inlined.get(binding));
      write(" }");
      return;
    }
    write(`${JSON.stringify(name)}: { enumerable: true, get: () => ${identifier(binding)}${reactive(binding) ? ".get()" : ""}`);
    if (binding.kind === "state") write(`, set: value => ${identifier(binding)}.set(value)`);
    write(" }");
  });
  write(`\n});\nreturn { values, updateInputs(${hasInputs ? "patch" : ""}) {${hasInputs ? " for (const name of Object.keys(patch)) { if (Object.hasOwn(__inputCells, name)) __inputCells[name].set(patch[name]); } " : ""}} };\n}\n`);
  return { code, topLevelAwait: analysis.topLevelAwait, map: { version: 3, file: options.file ?? "entry.mjs", sources: sources.map(input => input.filename), sourcesContent: sources.map(input => input.source), names: [], mappings: mappings.map(line => line.join(",")).join(";") } };
}
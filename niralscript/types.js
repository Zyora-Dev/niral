// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { NiralScriptError, sourceLocation } from "./errors.js";
import { emitContractValidator } from "./contracts.js";
import { ANY, BOOLEAN, NEVER, NUMBER, STRING, UNDEFINED, UNKNOWN, createAlgebra, describe, hasFresh, identify, isGeneric, literal, matchTemplate, merge, parts, scalarOf, template, withoutNullish, withoutUndefined } from "./algebra.js";
import { LIBRARY } from "./lib.js";
import { parseNiralScript } from "./parser.js";

// Mirrors analysis.js; duplicated to keep types.js free of a circular import.
function assignmentTargets(node) {
  if (node.type === "ArrayPattern") return node.elements.filter(Boolean).flatMap(assignmentTargets);
  if (node.type === "ObjectPattern") return node.properties.flatMap(property => assignmentTargets(property.value));
  if (node.type === "RestElement") return assignmentTargets(node.argument);
  return [node];
}

export { readType, readTypeParameters, readMembers, typeReadCount } from "./type-syntax.js";
export function hasTypeSyntax(program) {
  return program.typed !== false || (program.modules ?? []).some(module => module.typed !== false);
}

// Traversal runs several times over every node, so it avoids Object.entries and per-node allocation.
const SKIPPED_KEYS = new Set(["source", "sources", "key"]);

export function typeAnnotations(node, result = []) {
  if (!node || typeof node !== "object") return result;
  if (node.type === "TypeAnnotation") { result.push(node); return result; }
  for (const key in node) {
    if (SKIPPED_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) { for (const child of value) typeAnnotations(child, result); }
    else if (value?.type) typeAnnotations(value, result);
  }
  return result;
}

// Syntax that only describes: overloads and abstract members are never run.
const UNFLOWED_KEYS = new Set(["key", "source", "sources", "id", "label", "typeAnnotation", "returnType"]);
const UNRUN_KEYS = new Set(["overloads", "abstractMembers"]);
const SCALARS = new Set(["string", "number", "bigint", "boolean", "symbol"]);
// What a generator may be annotated to return.
const ITERABLES = new Set(["Iterable", "Iterator", "IterableIterator", "Generator", "AsyncIterable", "AsyncIterator", "AsyncIterableIterator", "AsyncGenerator"]);
const BUILTINS = new Set(["Map", "ReadonlyMap", "Set", "ReadonlySet", "WeakMap", "WeakSet", "Date", "Error", "Function"]);
const ERRORS = new Set(["TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError"]);
const TEXT_CHANGES = {
  Uppercase: text => text.toUpperCase(), Lowercase: text => text.toLowerCase(),
  Capitalize: text => text.charAt(0).toUpperCase() + text.slice(1), Uncapitalize: text => text.charAt(0).toLowerCase() + text.slice(1),
};
// How many types the constructors of built-in collections take.
const builtinNames = { Map: 2, Set: 1, WeakMap: 2, WeakSet: 1, Array: 1 };
const WRAPPERS = { String: "string", Number: "number", Boolean: "boolean", Symbol: "symbol", BigInt: "bigint", Object: "object" };
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "MethodDefinition"]);
const REMEMBERED = new Set(["Identifier", "MemberExpression", "CallExpression", "NewExpression", "ArrayExpression", "ObjectExpression", "BinaryExpression", "LogicalExpression", "ConditionalExpression", "MatchExpression", "PropagateExpression"]);
const STRINGS = { kind: "array", element: STRING };
// What the everyday functions on globals give back, whatever they are given.
const CONVERSIONS = { String: STRING, Number: NUMBER, Boolean: BOOLEAN, BigInt: { kind: "bigint" }, Symbol: { kind: "symbol" }, parseInt: NUMBER, parseFloat: NUMBER, isNaN: BOOLEAN, isFinite: BOOLEAN, encodeURIComponent: STRING, decodeURIComponent: STRING, encodeURI: STRING, decodeURI: STRING };
const GLOBAL_RESULTS = {
  "Object.keys": STRINGS, "Object.getOwnPropertyNames": STRINGS, "Object.hasOwn": BOOLEAN, "Object.is": BOOLEAN, "Object.isFrozen": BOOLEAN,
  "Array.isArray": BOOLEAN, "Number.isInteger": BOOLEAN, "Number.isSafeInteger": BOOLEAN, "Number.isFinite": BOOLEAN, "Number.isNaN": BOOLEAN,
  "Number.parseInt": NUMBER, "Number.parseFloat": NUMBER, "Date.now": NUMBER, "Date.parse": NUMBER, "performance.now": NUMBER,
  "JSON.stringify": STRING, "String.fromCharCode": STRING, "String.fromCodePoint": STRING,
};
const PROPERTY_KEY = merge([STRING, NUMBER, { kind: "symbol" }]);
const known = value => !["any", "unknown"].includes(value.kind);

// The type library, parsed once. Its nodes sit at negative positions, clear of any program's.
let library;
function libraryScope() {
  if (!library) {
    const program = parseNiralScript(LIBRARY, "library.nrs");
    library = new Map(program.body.map(node => [node.id.name, Object.assign(node, { library: true, start: node.start - 1e9, end: node.end - 1e9 })]));
  }
  return library;
}
const IN_LIBRARY = { library: true, start: -1, end: -1 };

export function walk(node, visit) {
  if (!node?.type || node.type === "TypeAnnotation") return;
  visit(node);
  for (const key in node) {
    if (SKIPPED_KEYS.has(key) || UNRUN_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) { for (const child of value) walk(child, visit); }
    else if (value?.type) walk(value, visit);
  }
}

export function checkTypes(program, analysis, { strictTypes = false, taintSources = [], taintExportedParams = false } = {}) {
  const annotations = hasTypeSyntax(program) ? typeAnnotations(program) : [];
  if (!strictTypes && !taintSources.length && !taintExportedParams && !analysis.classes.length && !analysis.matches.length && !annotations.length && ![...(program.modules ?? []), program].some(owner => owner.body.some(node => node.typeOnly))) return;
  const annotated = new Map();
  const declared = new Map(analysis.bindings.map(binding => [binding.id, binding]));
  const functions = [];
  const assignments = [];
  const calls = [];
  const variables = [];
  const empty = [];
  const operations = [];
  // What is known of a variable where it is read, when that is more than its declaration says.
  const flows = new Map();
  const contextualResults = new WeakMap();
  const patternDefaults = new Map();
  // What infer() worked out, good for as long as nothing it could read has changed:
  // `facts` moves on with every new annotation or narrowing. `cycles` counts the times an
  // answer was cut short because it asked for itself, which holds only for that question.
  const inferred = new WeakMap();
  let facts = 0;
  let cycles = 0;
  const libraryMembers = new Map();
  const membersFound = new WeakMap();
  const declaredTypes = new WeakMap();
  // The variables whose type has been read, or found not to be there.
  const asked = new Set();
  // The assignments to each variable, gathered again when more have been collected.
  let writes = null;
  const [enumTypes, dataTypes, enumValues, armsSplit] = [new WeakMap(), new WeakMap(), new WeakMap(), new WeakMap()];
  const called = new WeakMap();
  // Set when no overload suited a call: that is reported once, so it is not kept.
  let unsuited = false;
  // The return and value? statements of each function body, found once.
  const returned = new WeakMap();
  const attempted = new WeakMap();
  const fail = (message, node) => { throw new NiralScriptError("NRS080", message, sourceLocation(program, node)); };
  const owners = [...(program.modules ?? []), program];
  const genericOwners = [];
  // Every node, in the order they are written. The passes below go over this list.
  const nodes = [];
  walk(program, node => { nodes.push(node); });
  nodes.forEach(node => {
    if (node.typeParameters) genericOwners.push(node);
    for (const overload of node.overloads ?? []) if (overload.typeParameters) genericOwners.push(overload);
    for (const member of node.abstractMembers ?? []) if (member.typeParameters) genericOwners.push(member);
  });
  genericOwners.sort((left, right) => left.end - left.start - (right.end - right.start));
  // Smallest first, so the innermost that declares a name is found first.
  const genericsByName = Map.groupBy(genericOwners.flatMap(owner => owner.typeParameters.value.names.map(name => [name, owner])), ([name]) => name);
  for (const [name, list] of genericsByName) genericsByName.set(name, list.map(([, owner]) => owner));
  const classesByName = Map.groupBy(analysis.classes, node => node.id?.name);
  const typeScopes = new Map(owners.map(owner => [owner, new Map()]));
  analysis.typeBindings = [];
  analysis.typeReferences = new Map();
  const ownerOf = node => owners.find(owner => node.start >= owner.start && node.start < owner.end) ?? program;
  const classesByStart = new Map(analysis.classes.map(node => [node.start, node]));
  const classById = identity => classesByStart.get(identity);
  const algebra = createAlgebra({
    signature: value => signatureOf(value.node, new Set(), value.receiver),
    constraint, keysOf, base: baseType, element: iterated,
    member: (value, name) => member(value, name),
    construct: value => constructSignature(value),
    instantiate: (source, target) => {
      const bindings = new Map();
      source.params.forEach((param, index) => { const given = algebra.parameterAt(target, index); if (given && !param.rest) collect(param.value, given, bindings); });
      for (const { name, owner, constraint: bound } of source.typeParameters) if (!bindings.has(`${owner}:${name}`)) bindings.set(`${owner}:${name}`, bound ? substitute(bound, bindings) : UNKNOWN);
      return substitute({ ...source, typeParameters: undefined }, bindings);
    },
  });
  const accepts = (expected, actual, strict = false) => algebra.accepts(expected, actual, strict);
  function classType(declaration, kind = "instance", args = declaration.typeParameters?.value.names.map(name => ({ kind: "parameter", name, owner: declaration.start })) ?? []) {
    return { kind, classId: declaration.start, name: declaration.id?.name ?? "(anonymous)", args };
  }
  function classSubstitutions(value) {
    const declaration = classById(value.classId);
    return new Map((declaration.typeParameters?.value.names ?? []).map((name, index) => [`${declaration.start}:${name}`, value.args[index] ?? UNKNOWN]));
  }
  function baseType(value) {
    const declaration = classById(value.classId);
    const base = analysis.baseOf(declaration);
    if (!base) return null;
    const args = declaration.superTypeArguments ? typeOf(declaration.superTypeArguments).values.map(argument => substitute(argument, classSubstitutions(value))) : [];
    return classType(base, value.kind, args);
  }
  // A class's own members, with those it only promises: abstract ones.
  const membersOf = declaration => declaration.abstractMembers?.length ? [...declaration.members, ...declaration.abstractMembers] : declaration.members;
  function classMember(value, key) {
    let declaration = classById(value.classId);
    while (declaration) {
      const found = membersOf(declaration).find(member => member.static === (value.kind === "constructor") && member.key?.name === String(key));
      if (found) return found;
      declaration = analysis.baseOf(declaration);
    }
    return null;
  }
  // Types a module passes on with `export { Name } from`, which it does not declare itself.
  const reexportedTypes = new Map(owners.map(owner => [owner, new Map()]));
  const exportedType = (owner, name) => {
    const alias = typeScopes.get(owner)?.get(name);
    if (name === "default") return owner?.body.find(node => node.exportDefault && ["ClassDeclaration", "EnumDeclaration"].includes(node.type)) ?? reexportedTypes.get(owner)?.get(name);
    return alias?.exported && ownerOf(alias) === owner ? alias : reexportedTypes.get(owner)?.get(name);
  };
  const typeNamespaces = new Map(owners.map(owner => [owner, new Map()]));
  for (const owner of owners) {
    const scope = typeScopes.get(owner);
    for (const node of owner.body) if (["TypeAliasDeclaration", "InterfaceDeclaration", "ClassDeclaration", "EnumDeclaration"].includes(node.type)) {
      const first = scope.get(node.id.name);
      // Interfaces with one name add up.
      if (first?.type === "InterfaceDeclaration" && node.type === "InterfaceDeclaration") {
        if ((first.typeParameters?.value.names ?? []).join() !== (node.typeParameters?.value.names ?? []).join()) fail(`Every declaration of '${node.id.name}' needs the same type parameters`, node.id);
        first.merged = [...(first.merged ?? []).filter(other => other !== node), node];
        continue;
      }
      if (first) fail(`Duplicate type '${node.id.name}'`, node.id);
      if (node.type === "InterfaceDeclaration") delete node.merged;
      scope.set(node.id.name, node);
    }
    for (const node of owner.body) if (node.type === "ImportDeclaration") {
      const target = owners.find(owner => owner.filename === node.target);
      for (const specifier of node.specifiers) {
        if (specifier.namespace && target) typeNamespaces.get(owner).set(specifier.local.name, target);
        if (specifier.namespace || node.external) continue;
        const alias = exportedType(target, specifier.imported.name);
        // Classes and enums are values and types at once, so a plain import brings both.
        if (!node.typeOnly && !["ClassDeclaration", "EnumDeclaration"].includes(alias?.type)) continue;
        if (!alias) fail(`Module does not export type '${specifier.imported.name}'`, specifier.imported);
        if (scope.has(specifier.local.name)) fail(`Duplicate type '${specifier.local.name}'`, specifier.local);
        scope.set(specifier.local.name, alias);
      }
    }
    for (const node of owner.body) if (node.type === "ExportNamedDeclaration") {
      if (!node.source) for (const { imported, local } of node.specifiers) {
        const alias = scope.get(imported.name);
        if (alias) reexportedTypes.get(owner).set(local.name, alias);
      }
      const target = owners.find(owner => owner.filename === node.target);
      if (!target) continue;
      if (node.all) for (const name of [...typeScopes.get(target).keys(), ...reexportedTypes.get(target).keys()]) {
        const alias = exportedType(target, name);
        if (alias && !scope.has(name)) reexportedTypes.get(owner).set(name, alias);
      }
      for (const specifier of node.specifiers) {
        const alias = exportedType(target, specifier.imported.name);
        if (alias) reexportedTypes.get(owner).set(specifier.local.name, alias);
        else if (node.typeOnly) fail(`Module does not export type '${specifier.imported.name}'`, specifier.imported);
      }
    }
  }
  // Aliases still being resolved, by their arguments, so a reference back to one
  // ties the knot instead of looping. Finished ones are kept.
  const resolving = new Map();
  const finished = new Map();
  let shellSerial = 0;
  let depth = 0;
  // Adds a name to what type names mean, keeping which type each key set came from.
  function extended(substitutions, name, value) {
    const copy = new Map(substitutions).set(name, value);
    copy.keySources = substitutions.keySources;
    return copy;
  }
  function resolveType(value, location, seen = new Set(), substitutions = new Map()) {
    if (++depth > 400) { depth = 0; fail("This type refers to itself too deeply to work out", location.library || !location.end ? program : location); }
    try {
      const resolved = resolveKind(value, location, seen, substitutions);
      return value.tainted && !resolved.tainted ? { ...resolved, tainted: true } : resolved;
    } catch (error) {
      if (error instanceof RangeError) fail(error.message, location);
      throw error;
    } finally { depth = Math.max(0, depth - 1); }
  }
  function resolveKind(value, location, seen, substitutions) {
    // a reference under an array or object is a value boundary, so recursion through it is legal
    const inside = inner => resolveType(inner, location, new Set(), substitutions);
    const here = inner => resolveType(inner, location, seen, substitutions);
    switch (value.kind) {
      case "reference": return resolveReference(value, location, seen, substitutions);
      case "array": return { ...value, element: inside(value.element) };
      case "tuple": return { ...value, elements: value.elements.map(element => ({ ...element, value: inside(element.value) })) };
      case "promise": return { ...value, result: here(value.result) };
      case "arguments": return { ...value, values: value.values.map(here) };
      case "union": return merge(value.members.map(here));
      case "intersection": return algebra.intersect(value.members.map(here));
      case "overloads": return { ...value, signatures: value.signatures.map(here) };
      case "signature":
      case "construct": {
        let names = substitutions;
        const owner = `sig${value.start}`;
        for (const { name } of value.typeParameters ?? []) names = extended(names, name, { kind: "parameter", name, owner });
        const typeParameters = value.typeParameters?.map(({ name, constraint: bound, default: fallback }) => {
          const parameter = { name, owner, ...(bound ? { constraint: resolveType(bound, location, seen, names) } : {}), ...(fallback ? { default: resolveType(fallback, location, seen, names) } : {}) };
          if (parameter.constraint) names = extended(names, name, { kind: "parameter", name, owner, constraint: parameter.constraint });
          return parameter;
        });
        const { start, ...rest } = value;
        return { ...rest, ...(typeParameters ? { typeParameters } : {}), params: value.params.map(param => ({ ...param, value: resolveType(param.value, location, seen, names) })), result: resolveType(value.result, location, seen, names) };
      }
      case "predicate": return { ...(value.asserts ? { kind: "void" } : BOOLEAN), predicate: { param: value.param, asserts: value.asserts, ...(value.type ? { type: here(value.type) } : {}) } };
      case "object": {
        const properties = Object.create(null);
        for (const [key, inner] of Object.entries(value.properties)) properties[key] = value.optional?.[key] ? merge([inside(inner), UNDEFINED]) : inside(inner);
        return { ...value, properties, ...(value.index ? { index: inside(value.index) } : {}) };
      }
      case "distinct": {
        const target = here(value.target);
        // The mark is a property nothing has, so only a cast or a contract makes one.
        return { kind: "intersection", name: value.name, distinct: target, members: [target, { kind: "object", properties: Object.assign(Object.create(null), { [`distinct ${value.name}@${value.start}`]: literal(value.name) }) }] };
      }
      case "keyof": return keysOf(here(value.target)) ?? defer(value, location, substitutions, "keyof", here(value.target));
      case "indexed": {
        const object = here(value.object);
        const index = here(value.index);
        if (isGeneric(index) || ["parameter", "deferred"].includes(object.kind)) return defer(value, location, substitutions, "indexed");
        return indexed(object, index, location);
      }
      case "template": {
        const types = value.types.map(here);
        // A hole that infer names is filled by matching, so the template itself stays.
        return types.some(type => type.kind === "parameter" && String(type.owner).startsWith("infer")) ? { kind: "template", texts: value.texts, types } : types.some(type => isGeneric(type)) ? defer(value, location, substitutions, "template") : template(value.texts, types);
      }
      case "mapped": return resolveMapped(value, location, seen, substitutions);
      case "conditional": return resolveConditional(value, location, seen, substitutions);
      case "infer": return substitutions.get(value.name) ?? fail("'infer' belongs after 'extends' in a conditional type", location);
      case "typeof": return typeofPath(value, location);
      default: return value;
    }
  }
  function resolveReference(value, location, seen, substitutions) {
    const { name } = value;
    const inLibrary = !!location.library;
    let alias = null;
    let picked = null;
    if (value.path) {
      const path = [...value.path];
      const owner = ownerOf(location);
      const space = typeNamespaces.get(owner).get(name);
      alias = space ? exportedType(space, path.shift()) : typeScopes.get(owner).get(name);
      if (space && !alias) fail(`Module '${name}' does not export type '${value.path[0]}'`, value);
      if (path.length) {
        const label = [name, ...value.path.slice(0, -1)].join(".");
        if (alias?.type !== "EnumDeclaration" || path.length > 1) fail(`'${label}' is not an enum, so it has no member types`, value);
        const found = alias.members.find(member => member.key.name === path[0]);
        if (!found) fail(`Enum '${label}' has no member '${path[0]}'`, value);
        analysis.typeReferences.set(value, { kind: "type", id: alias.id, declaration: alias });
        if (!alias.data) return literal(found.value.value);
        picked = path[0];
      }
    }
    if (!alias && substitutions.has(name)) return substitutions.get(name);
    const owner = !alias && !inLibrary && genericsByName.get(name)?.find(owner => location.start >= owner.start && location.start < owner.end);
    if (owner) {
      if (value.args.length) fail("Type parameters cannot take type arguments", value);
      const definition = owner.typeParameters.value.params?.find(param => param.name === name);
      const guard = `${owner.start}:${name}`;
      if (!definition?.constraint || seen.has(guard)) return { kind: "parameter", name, owner: owner.start };
      return { kind: "parameter", name, owner: owner.start, constraint: resolveType(definition.constraint, owner, new Set(seen).add(guard), substitutions) };
    }
    if (!alias && !inLibrary) {
      const enclosing = (classesByName.get(name) ?? []).filter(node => node.start <= location.start && location.end <= node.end).sort((left, right) => left.end - left.start - (right.end - right.start))[0];
      alias = enclosing ?? typeScopes.get(ownerOf(location)).get(name);
    }
    const args = () => value.args.map(argument => resolveType(argument, location, seen, substitutions));
    if (!alias) {
      const builtin = builtinType(value, args);
      if (builtin) return builtin;
      alias = libraryScope().get(name);
      if (alias?.type !== "TypeAliasDeclaration") fail(`Unknown type '${name}'`, inLibrary ? program : value);
    }
    if (!inLibrary) analysis.typeReferences.set(value, { kind: "type", id: alias.id, declaration: alias });
    const params = alias.typeParameters?.value.params ?? [];
    const required = params.filter(param => !param.default).length;
    if (value.args.length < required || value.args.length > params.length) fail(`Type '${name}' expects ${required === params.length ? params.length : `${required}–${params.length}`} type arguments`, value);
    const given = args();
    let names = new Map();
    for (const [index, param] of params.entries()) names = extended(names, param.name, given[index] ?? resolveType(param.default, alias, seen, names));
    for (const param of params) {
      if (!param.constraint) continue;
      // Pick<T, K extends keyof T> keeps the optional and readonly marks of T.
      if (param.constraint.kind === "keyof") names.keySources = new Map(names.keySources).set(param.name, resolveType(param.constraint.target, alias, seen, names));
      const bound = resolveType(param.constraint, alias, seen, names);
      const argument = names.get(param.name);
      if (!accepts(bound, argument)) fail(`Type argument '${describe(argument)}' does not satisfy constraint '${describe(bound)}'`, inLibrary ? program : value);
    }
    if (alias.type === "ClassDeclaration") return classType(alias, "instance", params.map(param => names.get(param.name)));
    // As a type, an enum is the union of its members' values, so only those values satisfy it.
    if (alias.type === "EnumDeclaration" && !alias.data) return enumType(alias);
    const choose = type => picked ? parts(type).find(part => part.properties?.kind.value === picked) ?? fail(`Circular type '${name}.${picked}'`, value) : type;
    const key = `${alias.start}<${params.map(param => identify(names.get(param.name))).join(",")}`;
    if (seen.has(key)) fail(`Circular type alias '${name}'`, inLibrary ? program : value);
    if (resolving.has(key)) return choose(resolving.get(key));
    if (finished.has(key)) return choose(finished.get(key));
    // The serial tells unfinished types apart when they are compared.
    const shell = { kind: "pending", serial: ++shellSerial };
    resolving.set(key, shell);
    try {
      const nested = new Set(seen).add(key);
      const own = alias.type === "InterfaceDeclaration" ? resolveInterface(alias, nested, names) : alias.data ? dataType(alias, names) : resolveType(alias.value.value, alias, nested, names);
      if (own === shell) fail(`Circular type alias '${name}'`, value);
      delete shell.kind; delete shell.serial;
      Object.defineProperties(shell, Object.getOwnPropertyDescriptors(own));
      finished.set(key, shell);
      return choose(shell);
    } finally { resolving.delete(key); }
  }
  // An enum that carries data is a union of objects told apart by their kind.
  function dataType(declaration, names) {
    if (!names) return onceSettled(dataTypes, declaration, () => dataType(declaration, new Map()));
    return merge(declaration.members.map(member => variantType(declaration, member, names)));
  }
  function variantType(declaration, member, names = new Map()) {
    const properties = Object.assign(Object.create(null), { kind: literal(member.key.name) });
    for (const field of member.fields) properties[field.name] = field.typeAnnotation ? resolveType(field.typeAnnotation.value, declaration, new Set(), names) : UNKNOWN;
    return { kind: "object", properties, readonly: Object.fromEntries(Object.keys(properties).map(key => [key, true])) };
  }
  // The same enum with nothing known of its type parameters.
  const anyData = declaration => dataType(declaration, new Map((declaration.typeParameters?.value.names ?? []).map(name => [name, UNKNOWN])));
  // What naming a member gives: a function taking its data, or the value itself. Each
  // makes just its own kind of value; stored in a variable, that may become any other.
  function variantValue(declaration, member) {
    const made = { ...variantType(declaration, member), fresh: true, wide: dataType(declaration) };
    if (!member.fields.length) return substitute(made, new Map((declaration.typeParameters?.value.names ?? []).map(name => [`${declaration.start}:${name}`, UNKNOWN])));
    const typeParameters = typeParametersOf(declaration);
    return { kind: "signature", params: member.fields.map(field => ({ name: field.name, value: made.properties[field.name] })), result: made, ...(typeParameters.length ? { typeParameters } : {}) };
  }
  // Worked out once for each enum: a large one is asked for its type at every mention.
  function onceSettled(kept, declaration, make) {
    if (kept.has(declaration)) return kept.get(declaration);
    const type = make();
    if (settled) kept.set(declaration, type);
    return type;
  }
  function enumType(declaration) { return onceSettled(enumTypes, declaration, () => merge(declaration.members.map(member => literal(member.value.value)))); }
  function resolveInterface(alias, seen, names) {
    let own = resolveType(alias.value.value, alias, seen, names);
    for (const more of alias.merged ?? []) own = algebra.intersect([own, resolveType(more.value.value, more, seen, names)]);
    const others = [];
    for (const extension of [alias, ...(alias.merged ?? [])].flatMap(node => node.extends ?? [])) {
      const base = resolveType(extension.value, alias, seen, names);
      if (base.kind !== "object" || own.kind !== "object") { others.push(base); continue; }
      // The interface's own members win over what it extends.
      const flags = name => Object.fromEntries([...Object.keys(base[name] ?? {}).filter(key => !Object.hasOwn(own.properties, key)), ...Object.keys(own[name] ?? {})].map(key => [key, true]));
      const index = own.index ?? base.index;
      own = { kind: "object", properties: Object.assign(Object.create(null), base.properties, own.properties), ...(index ? { index, indexKey: own.indexKey ?? base.indexKey } : {}) };
      for (const name of ["optional", "readonly"]) { const marks = flags(name); if (Object.keys(marks).length) own[name] = marks; }
    }
    return others.length ? algebra.intersect([...others, own]) : own;
  }
  // Names that are not declared anywhere because the language or its library has them.
  function builtinType(value, args) {
    const { name } = value;
    const expects = (least, most = least) => { if (value.args.length < least || value.args.length > most) fail(`Type '${name}' expects ${least === most ? least : `${least}–${most}`} type arguments`, value); };
    if (name === "Array" || name === "ReadonlyArray") { expects(1); return { kind: "array", element: args()[0], ...(name === "Array" ? {} : { readonly: true }) }; }
    if (ITERABLES.has(name)) {
      if (!value.args.length) fail(`Type '${name}' expects the type it yields, such as ${name}<number>`, value);
      return { kind: "iterator", ...(name.startsWith("Async") ? { async: true } : {}), element: args()[0] };
    }
    if (name === "RegExp") { expects(0); return { kind: "regexp" }; }
    if (name === "PropertyKey") return PROPERTY_KEY;
    if (TEXT_CHANGES[name]) {
      expects(1);
      const [text] = args();
      if (isGeneric(text)) return null;
      return merge(parts(text).map(part => part.kind === "literal" ? literal(TEXT_CHANGES[name](String(part.value))) : part));
    }
    if (BUILTINS.has(name) || ERRORS.has(name)) {
      const most = libraryScope().get(ERRORS.has(name) ? "Error" : name).typeParameters?.value.names.length ?? 0;
      expects(most);
      return { kind: "builtin", name: ERRORS.has(name) ? "Error" : name, args: args() };
    }
    if (WRAPPERS[name]) fail(`Use '${WRAPPERS[name]}' rather than '${name}'`, value);
    return null;
  }

  function resolveMapped(value, location, seen, substitutions) {
    const again = names => resolveType(value, location, seen, names);
    // { [K in keyof T] } follows T: over a union it maps each member, and a list stays a list.
    let source = null;
    if (value.keys.kind === "keyof") {
      const name = value.keys.target.kind === "reference" && !value.keys.target.path && substitutions.has(value.keys.target.name) ? value.keys.target.name : null;
      source = resolveType(value.keys.target, location, seen, substitutions);
      if (name && source.kind === "union") return merge(source.members.map(part => again(extended(substitutions, name, part))));
      if (name && ["string", "number", "bigint", "boolean", "symbol", "null", "undefined", "void", "literal", "never", "any", "unknown"].includes(source.kind)) return source;
    } else if (value.keys.kind === "reference") source = substitutions.keySources?.get(value.keys.name) ?? null;
    const at = key => resolveType(value.value, location, new Set(), extended(substitutions, value.param, key));
    const changed = (inner, wasOptional) => value.optional === "remove" ? wasOptional ? withoutUndefined(inner) : inner : value.optional === "add" ? merge([inner, UNDEFINED]) : inner;
    if (value.keys.kind === "keyof" && !value.as && ["array", "tuple"].includes(source.kind)) {
      const readonly = value.readonly === "add" || value.readonly !== "remove" && source.readonly;
      if (source.kind === "array") return { kind: "array", element: changed(at(NUMBER), false), ...(readonly ? { readonly: true } : {}) };
      return { kind: "tuple", elements: source.elements.map((element, index) => {
        const optional = value.optional === "add" || value.optional !== "remove" && element.optional;
        const { optional: _was, ...rest } = element;
        return { ...rest, value: element.rest ? { kind: "array", element: at(NUMBER) } : element.optional ? withoutUndefined(at(literal(String(index)))) : at(literal(String(index))), ...(optional && !element.rest ? { optional: true } : {}) };
      }), ...(readonly ? { readonly: true } : {}) };
    }
    const keys = resolveType(value.keys, location, seen, substitutions);
    if (isGeneric(keys)) return defer(value, location, substitutions, "mapped");
    const properties = Object.create(null);
    const marks = { optional: {}, readonly: {} };
    let index = null;
    let indexKey;
    for (const key of parts(keys)) {
      if (key.kind === "never") continue;
      const wasOptional = key.kind === "literal" && !!source?.optional?.[key.value];
      const inner = changed(at(key), wasOptional);
      const names = value.as ? parts(resolveType(value.as, location, seen, extended(substitutions, value.param, key))) : [key];
      for (const name of names) {
        if (name.kind === "never") continue;
        if (name.kind !== "literal") { index = index ? merge([index, inner]) : inner; indexKey = indexKey && indexKey !== name.kind ? "string" : name.kind; continue; }
        properties[name.value] = Object.hasOwn(properties, name.value) ? merge([properties[name.value], inner]) : inner;
        if (value.optional === "add" || value.optional !== "remove" && wasOptional) marks.optional[name.value] = true;
        if (value.readonly === "add" || value.readonly !== "remove" && source?.readonly?.[key.value]) marks.readonly[name.value] = true;
      }
    }
    return { kind: "object", properties, ...(index ? { index, indexKey: indexKey === "number" ? "number" : "string", ...(value.readonly === "add" ? { indexReadonly: true } : {}) } : {}), ...(Object.keys(marks.optional).length ? { optional: marks.optional } : {}), ...(Object.keys(marks.readonly).length ? { readonly: marks.readonly } : {}) };
  }

  function resolveConditional(value, location, seen, substitutions) {
    const checked = resolveType(value.check, location, seen, substitutions);
    // Asked about a plain T, a union answers member by member.
    const name = value.check.kind === "reference" && !value.check.path && !value.check.args.length && substitutions.has(value.check.name) ? value.check.name : null;
    if (name && checked.kind === "never") return NEVER;
    if (name && ["union", "boolean"].includes(checked.kind)) {
      const members = checked.kind === "boolean" ? [literal(true), literal(false)] : checked.members.flatMap(part => part.kind === "boolean" ? [literal(true), literal(false)] : [part]);
      return joinedBoolean(merge(members.map(part => resolveType(value, location, seen, extended(substitutions, name, part)))));
    }
    if (isGeneric(checked)) return defer(value, location, substitutions, "conditional");
    let names = substitutions;
    const unknowns = [];
    (function find(inner) {
      if (!inner || typeof inner !== "object") return;
      if (Array.isArray(inner)) return inner.forEach(find);
      if (inner.kind === "conditional") return find(inner.check);
      if (inner.kind === "infer" && !unknowns.includes(inner.name)) { unknowns.push(inner.name); names = extended(names, inner.name, { kind: "parameter", name: inner.name, owner: `infer${value.start}` }); }
      else Object.values(inner).forEach(find);
    })(value.extends);
    let target = resolveType(value.extends, location, new Set(seen), names);
    if (unknowns.length) {
      const bindings = new Map();
      for (const part of parts(checked)) collect(target, part, bindings, true);
      names = substitutions;
      for (const unknown of unknowns) { const found = bindings.get(`infer${value.start}:${unknown}`) ?? UNKNOWN; bindings.set(`infer${value.start}:${unknown}`, found); names = extended(names, unknown, found); }
      target = substitute(target, bindings);
    }
    const branch = (inner, env) => resolveType(inner, location, new Set(seen), env);
    if (checked.kind === "any" && target.kind !== "any" && target.kind !== "unknown") return merge([branch(value.yes, names), branch(value.no, substitutions)]);
    return accepts(target, checked, true) ? branch(value.yes, names) : branch(value.no, substitutions);
  }
  // true | false, answered separately, is boolean again.
  function joinedBoolean(value) {
    const both = parts(value).filter(part => part.kind === "literal" && typeof part.value === "boolean");
    return both.length === 2 ? merge([...parts(value).filter(part => !both.includes(part)), BOOLEAN]) : value;
  }
  // A type written over a type parameter waits until the parameter is known. It
  // keeps how it was written, and is worked out again once something is filled in.
  function defer(value, location, substitutions, operator, target) {
    const text = spell(value);
    const mentioned = [...substitutions].filter(([name]) => new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(text));
    const lexical = location.library ? [] : genericOwners.filter(owner => location.start >= owner.start && location.start < owner.end)
      .flatMap(owner => owner.typeParameters.value.names.map(name => [name, owner.start])).filter(([name], index, all) => !substitutions.has(name) && all.findIndex(([other]) => other === name) === index);
    const place = name => text.search(new RegExp(`(?<![\\w$])${name}(?![\\w$])`));
    const using = [...mentioned, ...lexical.filter(([name]) => place(name) !== -1).map(([name]) => [name, resolveReference({ kind: "reference", name, args: [], start: location.start, end: location.end }, location, new Set(), new Map())])]
      .sort(([left], [right]) => place(left) - place(right)).map(([, type]) => type);
    const deferred = { kind: "deferred", operator, text, using, ...(target ? { target } : {}) };
    const evaluate = bindings => {
      const names = new Map([...substitutions].map(([name, type]) => [name, substitute(type, bindings)]));
      if (substitutions.keySources) names.keySources = new Map([...substitutions.keySources].map(([name, type]) => [name, substitute(type, bindings)]));
      for (const [name, owner] of lexical) if (bindings.has(`${owner}:${name}`)) names.set(name, bindings.get(`${owner}:${name}`));
      return resolveType(value, location, new Set(), names);
    };
    let bound;
    Object.defineProperties(deferred, {
      evaluate: { value: evaluate },
      // The least the type can be, going by what its parameters must extend.
      bound: { value() {
        if (bound !== undefined) return bound;
        bound = UNKNOWN;
        if (operator === "keyof") return bound = PROPERTY_KEY;
        if (operator === "template") return bound = STRING;
        const least = new Map();
        const note = type => { if (type?.kind === "parameter") least.set(`${type.owner}:${type.name}`, type.constraint && !isGeneric(type.constraint) ? type.constraint : type.constraint ? constraint(type.constraint) ?? UNKNOWN : UNKNOWN); else if (type?.kind === "deferred") type.using.forEach(note); };
        using.forEach(note);
        if (operator === "conditional") {
          let names = new Map([...substitutions].map(([name, type]) => [name, substitute(type, least)]));
          for (const match of text.matchAll(/infer (\w+)/g)) names = extended(names, match[1], ANY);
          const results = [value.yes, value.no].map(inner => resolveType(inner, location, new Set(), names));
          return bound = results.some(type => isGeneric(type)) ? UNKNOWN : merge(results);
        }
        const result = evaluate(least);
        return bound = result.kind === "deferred" ? UNKNOWN : result;
      } },
    });
    return deferred;
  }
  function constraint(value) {
    if (value.kind === "parameter") return value.constraint ?? UNKNOWN;
    return value.kind === "deferred" ? value.bound() : null;
  }
  // A type as its author would write it, for messages and for telling deferred types apart.
  function spell(value) {
    const list = values => values.map(spell).join(", ");
    switch (value.kind) {
      case "reference": return [value.name, ...(value.path ?? [])].join(".") + (value.args.length ? `<${list(value.args)}>` : "");
      case "keyof": return `keyof ${spell(value.target)}`;
      case "infer": return `infer ${value.name}`;
      case "typeof": return `typeof ${value.path.join(".")}`;
      case "indexed": return `${spell(value.object)}[${spell(value.index)}]`;
      case "conditional": return `${spell(value.check)} extends ${spell(value.extends)} ? ${spell(value.yes)} : ${spell(value.no)}`;
      case "mapped": return `{ ${value.readonly ? `${value.readonly === "remove" ? "-" : ""}readonly ` : ""}[${value.param} in ${spell(value.keys)}${value.as ? ` as ${spell(value.as)}` : ""}]${value.optional ? `${value.optional === "remove" ? "-" : ""}?` : ""}: ${spell(value.value)} }`;
      case "template": return `\`${value.texts.map((text, index) => text + (value.types[index] ? `\${${spell(value.types[index])}}` : "")).join("")}\``;
      case "literal": return JSON.stringify(value.value);
      case "union": return value.members.map(spell).join(" | ");
      case "intersection": return value.members.map(spell).join(" & ");
      case "array": return `(${spell(value.element)})[]`;
      case "tuple": return `[${value.elements.map(element => (element.rest ? "..." : "") + spell(element.value)).join(", ")}]`;
      case "promise": return `Promise<${spell(value.result)}>`;
      case "signature":
      case "construct": return `${value.kind === "construct" ? "new " : ""}(${value.params.map(param => `${param.rest ? "..." : ""}${param.name}: ${spell(param.value)}`).join(", ")}) => ${spell(value.result)}`;
      case "object": return `{ ${Object.entries(value.properties).map(([name, inner]) => `${name}: ${spell(inner)}`).join(", ")} }`;
      default: return value.kind;
    }
  }
  // The keys of a type, or null while that depends on a type parameter.
  function keysOf(value) {
    if (value.kind === "any" || value.kind === "never") return PROPERTY_KEY;
    if (["parameter", "deferred"].includes(value.kind)) return null;
    if (value.kind === "union") { const keys = value.members.map(keysOf); return keys.includes(null) ? null : algebra.intersect(keys); }
    if (value.kind === "intersection") { const keys = value.members.map(keysOf); return keys.includes(null) ? null : merge(keys); }
    const names = list => merge(list.map(literal));
    if (value.kind === "object") return merge([names(Object.keys(value.properties)), ...(value.index ? value.indexKey === "number" ? [NUMBER] : [STRING, NUMBER] : [])]);
    if (value.kind === "tuple") return merge([names(value.elements.map((_, index) => String(index))), NUMBER, names(libraryKeys("Array"))]);
    if (value.kind === "array") return merge([NUMBER, names(libraryKeys(value.readonly ? "ReadonlyArray" : "Array"))]);
    if (["instance", "constructor"].includes(value.kind)) {
      const found = new Set();
      for (let current = value; current; current = baseType(current)) for (const item of membersOf(classById(current.classId))) if (item.key && item.kind !== "constructor" && item.static === (value.kind === "constructor") && !/^[#[]/.test(item.key.name)) found.add(item.key.name);
      return names([...found]);
    }
    const described = libraryName(value);
    return described ? names(libraryKeys(described.name)) : NEVER;
  }
  // T["name"], T[number] and T[A | B].
  function indexed(object, index, location) {
    if (index.kind === "union") return merge(index.members.map(part => indexed(object, part, location)));
    if (object.kind === "union") return merge(object.members.map(part => indexed(part, index, location)));
    if (object.kind === "any") return ANY;
    if (index.kind === "never" || object.kind === "never") return NEVER;
    const at = location.library || !location.end ? program : location;
    if (index.kind === "literal") return member(object, String(index.value)) ?? fail(`'${index.value}' is not a property of ${describe(object)}`, at);
    if (index.kind === "number" && ["array", "tuple", "string"].includes(object.kind)) return iterated(object);
    if (object.kind === "object" && object.index && (index.kind === "string" || index.kind === "number")) return object.index;
    if (index.kind === "any") return ANY;
    return fail(`${describe(index)} cannot index ${describe(object)}`, at);
  }
  // typeof name.path, read where the annotation stands.
  function typeofPath(value, location) {
    const [name, ...path] = value.path;
    const reachable = analysis.bindings.filter(binding => binding.name === name && binding.scope && (!binding.scope.range ? ownerOf(binding.id) === ownerOf(location) || !binding.scope.module : binding.scope.range[0] <= location.start && location.end <= binding.scope.range[1]));
    const span = binding => binding.scope.range ? binding.scope.range[1] - binding.scope.range[0] : Infinity;
    const local = reachable.sort((left, right) => span(left) - span(right))[0] ?? analysis.importedBinding(name, ownerOf(location));
    if (!local) fail(`typeof cannot find '${name}'`, value);
    let type = local.id.typeAnnotation && !annotated.has(local) ? typeOf(local.id.typeAnnotation) : infer(local.id);
    if (type.kind === "function") type = signatureOf(type.node, new Set(), type.receiver);
    for (const key of path) type = member(type, key) ?? fail(`typeof cannot find '${key}' in ${value.path.join(".")}`, value);
    return type;
  }
  const resolvedAnnotations = new WeakMap();
  let settled = false;
  function typeOf(annotation) {
    if (resolvedAnnotations.has(annotation)) return resolvedAnnotations.get(annotation);
    const type = resolveType(annotation.value, annotation);
    // typeof looks at variables, whose types are not all in place at first.
    if (settled || !annotation.late) resolvedAnnotations.set(annotation, type);
    return type;
  }
  for (const annotation of annotations) {
    if (/\btypeof\b/.test(program.source.slice(annotation.start, annotation.end))) annotation.late = true;
  }
  for (const owner of owners) {
    const specifiers = new Map(owner.body.filter(node => node.type === "ImportDeclaration" && node.typeOnly).flatMap(node => node.specifiers).map(specifier => [specifier.local.name, specifier]));
    for (const [name, alias] of typeScopes.get(owner)) {
      const specifier = specifiers.get(name);
      analysis.typeBindings.push({ name, kind: "type", id: alias.id, localId: specifier?.local ?? alias.id, importedId: specifier?.imported, declaration: alias, owner });
    }
  }
  for (const annotation of annotations) if (!annotation.late && annotation.value.kind !== "parameters") typeOf(annotation);
  analysis.contracts = new Map();
  nodes.forEach(node => {
    if (node.type !== "ContractExpression") return;
    try {
      analysis.contracts.set(node, emitContractValidator(typeOf(node.typeAnnotation)));
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      fail(error.message, node.typeAnnotation);
    }
  });
  if (analysis.contracts.size) {
    const shadow = analysis.bindings.find(binding => binding.name === "globalThis");
    if (shadow) fail("Runtime contracts require an unshadowed globalThis", shadow.id);
    const imported = [...analysis.imports.keys()].find(specifier => specifier.local.name === "globalThis");
    if (imported) fail("Runtime contracts require an unshadowed globalThis", imported.local);
  }
  const check = (expected, actual, node) => {
    if (strictTypes) checkExcess(expected, node);
    fits(expected, actual, node);
  };
  const fits = (expected, actual, node) => {
    if (!accepts(expected, actual, strictTypes)) fail(`Expected ${describe(expected)}, received ${describe(actual.kind === "function" ? signatureOf(actual.node, new Set(), actual.receiver) : actual)}`, node);
  };
  // Checks an expression against the type its place wants.
  // A property the type has no place for is most often a misspelt one.
  function checkExcess(expected, node) {
    if (["ParenthesizedExpression"].includes(node?.type)) return checkExcess(expected, node.expression);
    if (node?.type === "ConditionalExpression") { checkExcess(expected, node.consequent); checkExcess(expected, node.alternate); return; }
    if (node?.type === "MatchExpression") { for (const arm of node.arms) checkExcess(expected, arm.body); return; }
    const wanted = parts(expected);
    if (node?.type === "ArrayExpression") {
      node.elements.forEach((item, index) => {
        const types = wanted.map(part => part.kind === "tuple" ? algebra.at(part, index) : part.kind === "array" ? part.element : null).filter(Boolean);
        if (item.type !== "SpreadElement" && types.length) checkExcess(merge(types), item);
      });
      return;
    }
    if (node?.type !== "ObjectExpression" || node.properties.some(item => item.type !== "Property" || item.computed)) return;
    const objects = wanted.filter(part => !["null", "undefined", "void"].includes(part.kind) && !SCALARS.has(scalarOf(part)));
    if (!objects.length || !objects.every(part => part.kind === "object" && !part.library && (part.index || Object.keys(part.properties).length))) return;
    const keyOf = item => String(item.key.name ?? item.key.value);
    // { kind: "a", ... } is held to the member of the union that its kind picks.
    const picked = objects.length < 2 ? objects : objects.filter(part => node.properties.every(item => {
      const type = part.properties[keyOf(item)];
      if (item.kind || !type || !parts(type).every(option => option.kind === "literal")) return true;
      return accepts(type, inferAs(item.value, type), true);
    }));
    for (const item of node.properties) {
      const types = (picked.length ? picked : objects).map(part => Object.hasOwn(part.properties, keyOf(item)) ? part.properties[keyOf(item)] : part.index).filter(Boolean);
      if (!types.length) fail(`'${keyOf(item)}' does not exist in ${describe(expected)}`, item.key);
      if (!item.kind) checkExcess(merge(types), item.value);
    }
  }
  const expect = (expected, node, at = node) => check(expected, inferAs(node, expected), at);
  // ---------------------------------------------------------------- members of values
  // Which library type describes a value that is not an object of the program's own.
  function libraryName(value) {
    switch (value.kind) {
      case "array": return { name: value.readonly ? "ReadonlyArray" : "Array", args: [widen(value.element)] };
      case "tuple": return { name: value.readonly ? "ReadonlyArray" : "Array", args: [algebra.elementOfTuple(value)] };
      case "builtin": return value;
      case "promise": return { name: "Promise", args: [value.result] };
      case "iterator": return { name: value.async ? "AsyncIterator" : "Iterator", args: [value.element] };
      case "regexp": return { name: "RegExp", args: [] };
      case "signature": case "overloads": case "construct": case "constructor": case "function": return { name: "Function", args: [] };
      default: { const name = { string: "String", number: "Number", boolean: "Boolean", symbol: "Symbol", bigint: "BigInt" }[scalarOf(value)]; return name ? { name, args: [] } : null; }
    }
  }
  function libraryKeys(name) {
    const node = libraryScope().get(name);
    return [...new Set([...Object.keys(node.value.value.properties), ...(node.extends ?? []).flatMap(base => libraryKeys(base.value.name))])];
  }
  function libraryMember(owner, key) {
    // The same list or map is asked for its members again and again.
    const kept = settled && owner.args.length === 1 ? membersFound.get(owner.args[0]) ?? membersFound.set(owner.args[0], new Map()).get(owner.args[0]) : null;
    const found = `${owner.name}.${key}`;
    if (kept?.has(found)) return kept.get(found);
    const result = findLibraryMember(owner, key);
    kept?.set(found, result);
    return result;
  }
  function findLibraryMember({ name, args }, key) {
    let node = libraryScope().get(name);
    let names = new Map((node.typeParameters?.value.names ?? []).map((param, index) => [param, args[index] ?? ANY]));
    while (node && !Object.hasOwn(node.value.value.properties, key)) {
      const base = node.extends?.[0]?.value;
      if (!base) return null;
      const passed = base.args.map(argument => resolveType(argument, IN_LIBRARY, new Set(), names));
      node = libraryScope().get(base.name);
      names = new Map(node.typeParameters.value.names.map((param, index) => [param, passed[index]]));
    }
    const id = `${node.id.name}.${key}<${[...names.values()].map(type => identify(type)).join(",")}`;
    if (!libraryMembers.has(id)) {
      const { value } = node.value;
      const type = resolveType(value.properties[key], IN_LIBRARY, new Set(), names);
      libraryMembers.set(id, { type: { ...(value.optional?.[key] ? merge([type, UNDEFINED]) : type), library: true }, readonly: !!value.readonly?.[key] });
    }
    return libraryMembers.get(id);
  }
  // The type of value[key], or null when there is certainly no such member.
  function member(value, key, seen = new Set()) {
    if (value.kind === "any") return ANY;
    if (value.kind === "unknown" || value.kind === "never") return UNKNOWN;
    if (value.kind === "union") {
      const found = value.members.map(part => member(part, key, seen));
      return found.every(type => type === null) ? null : merge(found.map(type => type ?? UNDEFINED));
    }
    if (value.kind === "intersection") {
      const found = value.members.map(part => member(part, key, seen)).filter(Boolean);
      return found.length ? algebra.intersect(found) : null;
    }
    if (["parameter", "deferred"].includes(value.kind)) { const least = constraint(value); return least.kind === "unknown" ? UNKNOWN : member(least, key, seen); }
    if (["instance", "constructor"].includes(value.kind)) {
      if (value.refined && Object.hasOwn(value.refined, key)) return value.refined[key];
      const declaration = classById(value.classId);
      const own = membersOf(declaration).find(item => item.static === (value.kind === "constructor") && item.key?.name === String(key));
      const base = baseType(value);
      const substitutions = classSubstitutions(value);
      if (own?.type === "MethodDefinition") {
        if (own.kind === "get") return substitute(resultOf(own, new Set(seen).add(own)), substitutions);
        if (own.kind === "set") return own.params[0].typeAnnotation ? substitute(typeOf(own.params[0].typeAnnotation), substitutions) : UNKNOWN;
        return { kind: "function", node: own, receiver: value };
      }
      if (own?.typeAnnotation || own?.value) {
        const type = substitute(own.typeAnnotation ? typeOf(own.typeAnnotation) : widen(infer(own.value, seen)), substitutions);
        return own.optional ? merge([type, UNDEFINED]) : type;
      }
      const assignment = assignments.find(node => node.left.type === "MemberExpression" && node.left.object.type === "ThisExpression" && (node.left.computed ? node.left.property.value : node.left.property.name) === key && analysis.classContexts.get(node.left.object)?.declaration === declaration);
      if (assignment) return substitute(widen(infer(assignment.right, seen)), substitutions);
      if (own) return UNKNOWN;
      if (base) return member(base, key, seen);
      // A class may extend something the checker cannot see into.
      if (declaration.superClass) return UNKNOWN;
      return value.kind === "constructor" ? libraryMember({ name: "Function", args: [] }, key)?.type ?? null : objectMember(key);
    }
    if (value.kind === "object") return Object.hasOwn(value.properties, key) ? value.properties[key] : value.index && (value.indexKey !== "number" || /^\d+$/.test(key)) ? value.index : objectMember(key);
    if (["null", "undefined", "void"].includes(value.kind)) return null;
    if (/^(0|[1-9]\d*)$/.test(key)) {
      if (value.kind === "tuple") return algebra.at(value, Number(key));
      if (value.kind === "array") return value.element;
      if (scalarOf(value) === "string") return STRING;
    }
    if (value.kind === "tuple" && key === "length" && !value.elements.some(element => element.rest)) return merge(Array.from({ length: value.elements.filter(element => element.optional).length + 1 }, (_, index) => literal(value.elements.length - index)));
    const described = libraryName(value);
    return described ? libraryMember(described, key)?.type ?? objectMember(key) : objectMember(key);
  }
  function objectMember(key) { return Object.hasOwn(libraryScope().get("Object").value.value.properties, key) ? libraryMember({ name: "Object", args: [] }, key).type : null; }
  // The same for code that reads: what is not there reads as undefined.
  function property(value, key, seen = new Set()) {
    const type = member(value, String(key), seen);
    if (type) return type;
    return ["object", "null", "undefined", "union", "instance", "constructor", "tuple"].includes(value.kind) ? UNDEFINED : UNKNOWN;
  }
  // What looping over a value gives, or null when it cannot be looped over.
  function iterated(value) {
    if (value.kind === "union") { const found = value.members.map(iterated); return found.includes(null) ? null : merge(found); }
    if (["parameter", "deferred"].includes(value.kind)) { const least = constraint(value); return least.kind === "unknown" ? UNKNOWN : iterated(least); }
    if (value.kind === "intersection") return value.members.map(iterated).find(Boolean) ?? null;
    if (value.kind === "instance") {
      const iterate = classMember(value, "[Symbol.iterator]") ?? classMember(value, "[Symbol.asyncIterator]");
      return iterate ? substitute(resultOf(iterate, new Set()), classSubstitutions(value)).element ?? UNKNOWN : null;
    }
    if (value.kind === "any") return ANY;
    if (value.kind === "unknown") return UNKNOWN;
    if (value.kind === "tuple") return algebra.elementOfTuple(value);
    if (value.kind === "builtin") return /Map$/.test(value.name) && value.args.length && value.name !== "WeakMap" ? { kind: "tuple", elements: value.args.map(type => ({ value: type })) } : /^(Readonly)?Set$/.test(value.name) ? value.args[0] : null;
    if (value.kind === "object") return value.iterable ? ANY : null;
    return value.element ?? (scalarOf(value) === "string" ? STRING : null);
  }
  function elementOf(value) { return iterated(value) ?? UNKNOWN; }
  // ------------------------------------------------------------------- signatures
  function unwrap(value) {
    return value.kind === "promise" ? unwrap(value.result) : value.kind === "union" ? merge(value.members.map(unwrap)) : value;
  }
  // Fills in type parameters. What does not mention one comes back as it is.
  function substitute(value, bindings, shells = new Map()) {
    if (!bindings.size || !isGeneric(value)) return value;
    if (shells.has(value)) return shells.get(value);
    const apply = inner => substitute(inner, bindings, shells);
    switch (value.kind) {
      case "parameter": return bindings.get(`${value.owner}:${value.name}`) ?? value;
      case "deferred": return value.evaluate(bindings);
      case "instance":
      case "constructor":
      case "builtin": return { ...value, args: value.args.map(apply) };
      case "array":
      case "iterator": return { ...value, element: apply(value.element) };
      case "tuple": return { ...value, elements: value.elements.flatMap(element => {
        const inner = apply(element.value);
        // ...P becomes the elements of whatever P turned out to be.
        return element.rest && inner.kind === "tuple" ? inner.elements : [{ ...element, value: inner }];
      }) };
      case "promise": return { ...value, result: apply(value.result) };
      case "template": return template(value.texts, value.types.map(apply));
      case "union": return merge(value.members.map(apply));
      case "intersection": return algebra.intersect(value.members.map(apply));
      case "overloads": return { ...value, signatures: value.signatures.map(apply) };
      case "object": {
        // a recursive type reaches itself again, so the shell keeps the rewritten copy cyclic too
        const shell = {};
        shells.set(value, shell);
        return Object.assign(shell, value, { properties: Object.assign(Object.create(null), Object.fromEntries(Object.entries(value.properties).map(([key, inner]) => [key, apply(inner)]))) }, value.wide ? { wide: apply(value.wide) } : {}, value.index ? { index: apply(value.index) } : {});
      }
      case "signature":
      case "construct": {
        const { predicate } = value.result;
        const result = predicate?.type ? { ...value.result, predicate: { ...predicate, type: apply(predicate.type) } } : apply(value.result);
        return { ...value, params: value.params.map(param => ({ ...param, value: apply(param.value) })), result, ...(value.typeParameters ? { typeParameters: value.typeParameters.map(param => ({ ...param, ...(param.constraint ? { constraint: apply(param.constraint) } : {}), ...(param.default ? { default: apply(param.default) } : {}) })) } : {}) };
      }
      default: return value;
    }
  }
  // The value? of a function, not of functions inside it.
  function attempts(body) {
    if (!analysis.helpers.has("attempt")) return [];
    if (!attempted.has(body)) attempted.set(body, attemptsIn(body, []));
    return attempted.get(body);
  }
  function attemptsIn(node, result) {
    if (!node?.type || FUNCTIONS.has(node.type) || node.type === "TypeAnnotation") return result;
    if (node.type === "PropagateExpression") result.push(node);
    for (const key in node) {
      if (SKIPPED_KEYS.has(key)) continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach(child => attemptsIn(child, result));
      else if (value?.type) attemptsIn(value, result);
    }
    return result;
  }
  function resultOf(fn, seen) {
    if (fn.returnType) return typeOf(fn.returnType);
    if (!fn.body) return ANY;
    if (fn.generator) return { kind: "iterator", ...(fn.async ? { async: true } : {}), element: merge(yields(fn.body).map(node => yielded(node, seen))) };
    const result = fn.body.type === "BlockStatement" ? merge(returns(fn.body).map(node => infer(node.argument, seen)).concat(attempts(fn.body).flatMap(node => parts(infer(node.argument, seen)).filter(fails)), terminates(fn.body, seen) ? [] : [UNDEFINED])) : infer(fn.body, seen);
    return fn.async ? { kind: "promise", result: unwrap(result) } : result;
  }
  function typeParametersOf(node) {
    return (node.typeParameters?.value.params ?? []).map(param => ({
      name: param.name, owner: node.start,
      ...(param.constraint ? { constraint: resolveType(param.constraint, node) } : {}), ...(param.default ? { default: resolveType(param.default, node) } : {}),
    }));
  }
  function oneSignature(fn, seen) {
    const typeParameters = typeParametersOf(fn);
    return {
      kind: "signature",
      params: fn.params.map(param => {
        const rest = param.type === "RestElement";
        asked.add(declared.get(param));
        const type = param.typeAnnotation ? typeOf(param.typeAnnotation) : param.optional ? UNKNOWN : annotated.get(declared.get(param)) ?? UNKNOWN;
        return { name: param.name ?? param.argument?.name ?? param.left?.name ?? "value", value: rest && type.kind === "unknown" ? { kind: "array", element: UNKNOWN } : type, optional: param.type === "AssignmentPattern" || !!param.optional, rest };
      }),
      result: fn.resultType ?? resultOf(fn, seen),
      ...(typeParameters.length ? { typeParameters } : {}),
    };
  }
  // How a function may be called: by its overloads if it has them, else as it is written.
  function signatureOf(fn, seen = new Set(), receiver = null) {
    const type = fn.overloads?.length ? { kind: "overloads", signatures: fn.overloads.map(overload => oneSignature(overload, seen)) } : oneSignature(fn, seen);
    return receiver ? substitute(type, classSubstitutions(receiver)) : type;
  }
  function constructSignature(value, seen = new Set()) {
    const declaration = classById(value.classId);
    const contractOf = receiver => {
      const owner = classById(receiver.classId);
      const constructor = owner.members.find(item => item.kind === "constructor");
      if (constructor) return substitute(signatureOf({ ...constructor, resultType: UNDEFINED }, seen), classSubstitutions(receiver));
      const base = baseType(receiver);
      return base ? contractOf(base) : { kind: "signature", params: owner.superClass ? [{ name: "args", value: { kind: "array", element: ANY }, rest: true }] : [], result: UNDEFINED };
    };
    const contract = contractOf(value);
    const typeParameters = typeParametersOf(declaration);
    const build = one => ({ ...one, kind: "construct", result: classType(declaration), ...(typeParameters.length ? { typeParameters } : {}) });
    return contract.kind === "overloads" ? { kind: "overloads", signatures: contract.signatures.map(build) } : build(contract);
  }
  // Gives callbacks and literals the types their place expects of them.
  function contextualize(node, expected) {
    if (!node || !expected) return;
    if (node.type === "ParenthesizedExpression") return contextualize(node.expression, expected);
    if (node.type === "ConditionalExpression") { contextualize(node.consequent, expected); contextualize(node.alternate, expected); return; }
    if (node.type === "MatchExpression") { for (const arm of node.arms) contextualize(arm.body, expected); return; }
    const wanted = parts(expected).flatMap(part => part.kind === "intersection" ? part.members : [part]);
    if (node.type === "ObjectExpression") {
      for (const item of node.properties) if (item.type === "Property" && !item.computed) {
        const key = item.key.name ?? item.key.value;
        const types = wanted.filter(part => part.kind === "object").map(part => Object.hasOwn(part.properties, key) ? part.properties[key] : part.index).filter(Boolean);
        if (types.length) contextualize(item.value, merge(types));
      }
      return;
    }
    if (node.type === "ArrayExpression") {
      for (const [index, item] of node.elements.entries()) if (item.type !== "SpreadElement") {
        const types = wanted.map(part => part.kind === "tuple" ? algebra.at(part, index) : ["array", "iterator"].includes(part.kind) ? part.element : null).filter(Boolean);
        if (types.length) contextualize(item, merge(types));
      }
      return;
    }
    const signature = wanted.flatMap(part => part.kind === "overloads" ? part.signatures.slice(-1) : part.kind === "signature" ? [part] : [])[0];
    if (!signature || !["ArrowFunctionExpression", "FunctionExpression", "Identifier"].includes(node.type)) return;
    const actual = infer(node);
    if (actual.kind !== "function") return;
    actual.node.params.forEach((param, index) => {
      if (param.typeAnnotation) return;
      if (param.type === "RestElement") { if (signature.params[index]?.rest) annotate(param, signature.params[index].value); return; }
      const type = algebra.parameterAt(signature, index);
      if (type) annotate(param, type);
    });
    if (!actual.node.returnType && known(signature.result) && !isGeneric(signature.result)) contextualResults.set(actual.node, signature.result);
  }
  // Works out type parameters by laying what was given over what was asked for.
  // Every sight of a parameter is noted; settle() chooses between them.
  // Whether two objects may be the same member of a union, going by the texts that tell members apart.
  function tagged(left, right) {
    return left.kind !== "object" || Object.entries(left.properties).every(([key, type]) => type.kind !== "literal" || right.properties[key]?.kind !== "literal" || right.properties[key].value === type.value);
  }
  function collect(expected, actual, bindings, keep = false, notes = null) {
    const again = (left, right) => left && right && collect(left, right, bindings, keep, notes);
    if (!isGeneric(expected)) return;
    // Types that hold themselves come round again; once for each pair is enough.
    if (expected.kind === "object" || expected.kind === "union") {
      const pair = comparing.get(expected) ?? comparing.set(expected, new Set()).get(expected);
      if (pair.has(actual)) return;
      pair.add(actual);
      try { return collectInto(expected, actual, bindings, keep, notes, again); }
      finally { pair.delete(actual); }
    }
    collectInto(expected, actual, bindings, keep, notes, again);
  }
  const comparing = new Map();
  function collectInto(expected, actual, bindings, keep, notes, again) {
    if (expected.kind === "parameter") {
      const key = `${expected.owner}:${expected.name}`;
      if (notes) { if (!notes.has(key)) notes.set(key, []); notes.get(key).push({ type: actual, returned: keep }); }
      else bindings.set(key, bindings.has(key) ? merge([bindings.get(key), actual]) : actual);
      return;
    }
    if (actual.kind === "function") actual = signatureOf(actual.node, new Set(), actual.receiver);
    if (expected.kind === "union") {
      // T | null given number | null: what the fixed members account for is not T's.
      const open = expected.members.filter(type => isGeneric(type));
      const fixed = expected.members.filter(part => !isGeneric(part));
      const rest = parts(actual).filter(part => !fixed.some(type => accepts(type, part, true)));
      const shaped = open.filter(part => part.kind !== "parameter");
      const left = rest.filter(part => !shaped.some(type => type.kind === part.kind && tagged(type, part) && (again(type, part), true)));
      const plain = open.find(part => part.kind === "parameter");
      if (plain && left.length) again(plain, merge(left));
      return;
    }
    if (actual.kind === "union" && expected.kind !== "deferred") { actual.members.forEach(part => again(expected, part)); return; }
    if (expected.kind === "intersection") { expected.members.forEach(part => again(part, actual)); return; }
    if (expected.kind === "array") again(expected.element, ["array", "tuple"].includes(actual.kind) ? iterated(actual) : null);
    else if (expected.kind === "iterator") again(expected.element, iterated(actual));
    else if (expected.kind === "tuple" && actual.kind === "tuple") {
      expected.elements.forEach((element, index) => {
        if (!element.rest) return again(element.value, algebra.at(actual, index));
        const after = expected.elements.length - index - 1;
        again(element.value, { kind: "tuple", elements: actual.elements.slice(index, actual.elements.length - after) });
        for (let offset = 1; offset <= after; offset++) again(expected.elements[index + offset].value, algebra.at(actual, actual.elements.length - after + offset - 1));
      });
      return;
    } else if (expected.kind === "promise") again(expected.result, actual.kind === "promise" ? actual.result : null);
    else if (["builtin", "instance"].includes(expected.kind) && actual.kind === expected.kind) {
      let source = actual;
      while (source && expected.kind === "instance" && source.classId !== expected.classId) source = baseType(source);
      if (source && (expected.kind === "instance" || source.name.replace(/^Readonly/, "") === expected.name.replace(/^Readonly/, ""))) expected.args.forEach((argument, index) => again(argument, source.args[index]));
    } else if (expected.kind === "object") {
      for (const [key, inner] of Object.entries(expected.properties)) if (isGeneric(inner)) again(expected.optional?.[key] ? withoutUndefined(inner) : inner, member(actual, key) && (expected.optional?.[key] ? withoutUndefined(member(actual, key)) : member(actual, key)));
      if (expected.index && actual.kind === "object") { const held = [...Object.values(actual.properties), ...(actual.index ? [actual.index] : [])]; if (held.length) again(expected.index, merge(held)); }
    } else if (["signature", "construct"].includes(expected.kind)) {
      const source = actual.kind === "overloads" ? actual.signatures.at(-1) : actual.kind === "constructor" ? constructSignature(actual) : actual;
      if (source?.kind !== expected.kind) return;
      expected.params.forEach((param, index) => {
        if (param.rest && !["array"].includes(param.value.kind)) again(param.value, { kind: "tuple", elements: source.params.slice(index).map(({ value, optional, rest }) => ({ value, ...(optional ? { optional } : {}), ...(rest ? { rest } : {}) })) });
        else again(algebra.parameterAt(expected, index), algebra.parameterAt(source, index));
      });
      const { predicate } = expected.result;
      if (predicate?.type) again(predicate.type, source.result.predicate?.type);
      else collect(expected.result, source.result, bindings, true, notes);
    } else if (expected.kind === "template" && actual.kind === "literal") matchTemplate(expected, String(actual.value))?.forEach((text, index) => again(expected.types[index], literal(text)));
  }
  // Chooses a type parameter from what was seen of it.
  function settle(notes, parameter, handedBack, wanted) {
    const plain = notes.filter(note => known(note.type) || note.type.kind === "any");
    if (!plain.length) return null;
    const types = [...new Map(plain.map(note => [identify(note.type), note])).values()];
    // T extends "a" | "b" keeps the exact text; so does what a callback returns, and a T that
    // is passed by itself and handed straight back, or whose place asks for certain texts.
    const exact = parameter.constraint && !["object", "unknown"].includes(parameter.constraint.kind) || types.every(note => note.returned) || handedBack && plain.every(note => note.whole) || !!wanted && parts(wanted).some(part => part.kind === "literal" || part.kind === "template");
    const options = types.map(({ type }) => exact ? type : widen(type));
    if (types.every(note => note.returned)) return merge(options);
    return options.find(option => options.every(other => accepts(option, other, true))) ?? (exact && new Set(options.map(scalarOf)).size === 1 ? merge(options) : options[0]);
  }
  // A signature with its type parameters worked out from one call.
  function applied(signature, call, seen = new Set(), expected = null) {
    const args = flattenArguments(call.arguments);
    const parameters = signature.typeParameters ?? [];
    const bindings = new Map();
    const keyOf = parameter => `${parameter.owner}:${parameter.name}`;
    if (call.typeArguments && parameters.length) {
      const values = typeOf(call.typeArguments).values;
      const required = parameters.filter(parameter => !parameter.default).length;
      if (values.length > parameters.length || values.length < required) fail(`Expected ${parameters.length} type arguments`, call.typeArguments);
      values.forEach((value, index) => bindings.set(keyOf(parameters[index]), value));
    } else if (call.typeArguments && !signature.library) fail("Expected 0 type arguments", call.typeArguments);
    const notes = new Map();
    const open = new Set(parameters.map(keyOf).filter(key => !bindings.has(key)));
    // What the place this call is in wants each parameter to be, which only ever breaks a tie.
    const hoped = new Map();
    if (expected && signature.result) collect(signature.result, expected, hoped);
    // A parameter that a callback takes as well has to hold more than the one text.
    const handedBack = new Set(signature.params.some(param => param.value.kind !== "parameter" && isGeneric(param.value)) ? [] : parts(signature.result ?? NEVER).filter(part => part.kind === "parameter").map(keyOf));
    const learn = () => { for (const parameter of parameters) if (open.has(keyOf(parameter)) && notes.has(keyOf(parameter))) { const found = settle(notes.get(keyOf(parameter)), parameter, handedBack.has(keyOf(parameter)), hoped.get(keyOf(parameter))); if (found) bindings.set(keyOf(parameter), found); } };
    const isCallback = argument => ["ArrowFunctionExpression", "FunctionExpression"].includes(argument?.type) && argument.params.some(param => !param.typeAnnotation);
    // Plain arguments first: what they settle tells callbacks the types of their parameters.
    for (const callbacks of [false, true]) for (let index = 0; index < args.length; index++) {
      const argument = args[index];
      if (isCallback(argument) !== callbacks) continue;
      const wanted = algebra.parameterAt(signature, index);
      if (!wanted) continue;
      const shown = substitute(wanted, bindings);
      contextualize(argument, shown);
      if (!open.size) continue;
      const last = signature.params.at(-1);
      if (last?.rest && index >= signature.params.length - 1 && last.value.kind !== "array") {
        if (index === signature.params.length - 1) collect(last.value, { kind: "tuple", elements: args.slice(index).map(item => ({ value: inferAs(item, UNKNOWN, seen) })) }, bindings, false, notes);
      } else {
        const type = inferAs(argument, hoped.size ? substitute(shown, hoped) : shown, seen);
        if (wanted.kind === "parameter") { const key = keyOf(wanted); if (!notes.has(key)) notes.set(key, []); notes.get(key).push({ type, returned: false, whole: true }); }
        else collect(wanted, type, bindings, false, notes);
      }
      learn();
    }
    // fill in defaults for unresolved type parameters
    for (const parameter of parameters) if (!bindings.has(keyOf(parameter))) bindings.set(keyOf(parameter), parameter.default ? substitute(parameter.default, bindings) : parameter.constraint ? substitute(parameter.constraint, bindings) : UNKNOWN);
    // check inferred/explicit type arguments against constraints
    for (const parameter of parameters) {
      if (!parameter.constraint) continue;
      const argument = bindings.get(keyOf(parameter));
      const bound = substitute(parameter.constraint, bindings);
      if (argument.kind !== "unknown" && !accepts(bound, argument)) fail(`Type argument '${describe(argument)}' does not satisfy constraint '${describe(bound)}'`, call);
    }
    const { typeParameters: _done, ...rest } = signature;
    return parameters.length ? { ...substitute(rest, bindings), ...(signature.library ? { library: true } : {}) } : signature;
  }
  // Whether a call's arguments suit a signature, without reporting why not.
  function suits(signature, call, seen) {
    const args = flattenArguments(call.arguments);
    const { required, most } = algebra.arity(signature);
    const spread = args.some(argument => argument.type === "SpreadElement");
    if (args.length > most || !spread && args.length < required) return false;
    return args.every((argument, index) => { const wanted = algebra.parameterAt(signature, index); return !wanted || accepts(wanted, inferAs(argument, wanted, seen), strictTypes); });
  }
  // super(...) calls the constructor of the base, which reads as an instance of it.
  function calleeOf(node) { return node.callee.type === "Super" ? { ...infer(node.callee), kind: "constructor" } : infer(node.callee); }
  // The signature a call uses. Null means the callee has none to check against.
  // Kept for as long as nothing it could depend on has changed, as in infer().
  function calledSignature(callee, call, seen = new Set(), report = false) {
    const held = called.get(call);
    if (held?.facts === facts && (held.callee === callee || callee.kind === "function" && held.callee.node === callee.node && !callee.receiver && !held.callee.receiver)) return held.signature;
    const [before, cut] = [facts, cycles];
    unsuited = false;
    const signature = findSignature(callee, call, seen, report);
    if (settled && facts === before && cycles === cut && !unsuited) called.set(call, { callee, signature, facts });
    return signature;
  }
  // One of several functions: what is passed must suit them all, and any may answer.
  function eitherSignature(callee, seen) {
    const each = callee.members.map(part => part.kind === "function" ? signatureOf(part.node, seen, part.receiver) : part.kind === "constructor" ? constructSignature(part, seen) : part);
    const [{ kind }] = each;
    if (!["signature", "construct"].includes(kind) || !each.every(one => one.kind === kind && !one.typeParameters && !one.params.some(param => param.rest))) return callee;
    const longest = each.reduce((most, one) => one.params.length > most.params.length ? one : most);
    return { kind, result: merge(each.map(one => one.result)), params: longest.params.map((param, index) => {
      const given = each.map(one => one.params[index]).filter(Boolean);
      return { ...param, value: given.length > 1 ? algebra.intersect(given.map(one => one.value)) : param.value, optional: given.every(one => one.optional) && !!param.optional };
    }) };
  }
  function findSignature(callee, call, seen, report) {
    if (callee.kind === "union") callee = eitherSignature(callee, seen);
    if (callee.kind === "function") callee = signatureOf(callee.node, seen, callee.receiver);
    if (callee.kind === "constructor") callee = constructSignature(callee, seen);
    if (callee.kind === "intersection") callee = callee.members.find(part => ["signature", "overloads", "construct"].includes(part.kind)) ?? callee;
    if (callee.kind === "parameter" || callee.kind === "deferred") callee = constraint(callee);
    if (["signature", "construct"].includes(callee.kind)) return applied(callee, call, seen);
    if (callee.kind !== "overloads") return null;
    const count = flattenArguments(call.arguments).length;
    const fitting = callee.signatures.filter(signature => { const { required, most } = algebra.arity(signature); return count >= required && count <= most; });
    let last = null;
    for (const signature of fitting.length ? fitting : callee.signatures) {
      try { last = applied(signature, call, seen); }
      catch (error) { if (error.name !== "NiralScriptError") throw error; continue; }
      if (suits(last, call, seen)) return { ...last, ...(callee.library ? { library: true } : {}) };
    }
    unsuited = true;
    if (report && (!callee.library || strictTypes)) {
      if (callee.signatures.length === 1 && last) return last;
      fail(`No overload matches this call: ${callee.signatures.map(signature => describe(signature)).join("; ")}`, call);
    }
    return last && { ...last, ...(callee.library ? { library: true } : {}) };
  }
  function flattenArguments(args) {
    if (!args.some(argument => argument.type === "SpreadElement")) return args;
    return args.flatMap(argument => argument.type === "SpreadElement" && argument.argument.type === "ArrayExpression" ? flattenArguments(argument.argument.elements) : [argument]);
  }
  // Forgets the exact value a literal was written with, as storing it in a
  // variable that may change does. Literals that came from a type stay.
  function widen(value) {
    if (!hasFresh(value)) return value;
    if (value.kind === "literal") return value.fresh ? value.wide ?? { kind: typeof value.value } : value;
    if (value.kind === "array") { const element = widen(value.element); return element === value.element ? value : { ...value, element }; }
    if (value.kind === "tuple" && !value.readonly) return { ...value, elements: value.elements.map(element => ({ ...element, value: widen(element.value) })) };
    if (value.kind === "object" && value.wide) return value.wide;
    if (value.kind === "object") return { ...value, properties: Object.assign(Object.create(null), Object.fromEntries(Object.entries(value.properties).map(([key, inner]) => [key, widen(inner)]))), ...(value.index ? { index: widen(value.index) } : {}) };
    if (value.kind === "union") return joinedBoolean(merge(value.members.map(part => widen(part))));
    return value;
  }
  // What is left of a value once some of it has been taken apart by a pattern.
  function remaining(value, keys) {
    if (value.kind !== "object") return value;
    const pick = marks => Object.fromEntries(Object.entries(marks).filter(([key]) => !keys.has(key)));
    return { ...value, properties: Object.assign(Object.create(null), pick(value.properties)), ...(value.optional ? { optional: pick(value.optional) } : {}), ...(value.readonly ? { readonly: {} } : {}) };
  }
  function afterIndex(value, index) { return value.kind === "tuple" ? { kind: "tuple", elements: value.elements.slice(index) } : value.kind === "array" ? { kind: "array", element: value.element } : { kind: "array", element: elementOf(value) }; }
  function keyNames(pattern) { return new Set(pattern.properties.filter(item => item.type !== "RestElement").map(item => String(item.key.name ?? item.key.value))); }
  function atPosition(value, index) { return ["array", "tuple"].includes(value.kind) || !iterated(value) ? property(value, index) : elementOf(value); }
  function annotate(pattern, value) {
    if (!pattern) return;
    if (pattern.type === "AssignmentPattern") {
      patternDefaults.set(pattern, value);
      return annotate(pattern.left, withoutUndefined(value));
    }
    if (pattern.type === "RestElement") return annotate(pattern.argument, value);
    if (pattern.type === "Identifier" && declared.has(pattern)) {
      const binding = declared.get(pattern);
      const type = pattern.optional ? merge([value, UNDEFINED]) : value;
      const known = annotated.get(binding);
      if (known === type || known && !isGeneric(type) && identify(known) === identify(type)) return;
      annotated.set(binding, type);
      // Nothing remembered can depend on a variable nobody has asked about yet.
      if (asked.has(binding)) facts++;
    }
    if (pattern.type === "ArrayPattern") pattern.elements.forEach((item, index) => annotate(item, item?.type === "RestElement" ? afterIndex(value, index) : atPosition(value, index)));
    if (pattern.type === "ObjectPattern") pattern.properties.forEach(item => annotate(item.value ?? item, item.type === "RestElement" ? remaining(value, keyNames(pattern)) : property(value, item.key.name ?? item.key.value)));
  }
  function projectPattern(pattern, value, target, seen) {
    if (!pattern) return null;
    if (pattern.type === "Identifier") return pattern === target ? value : null;
    if (pattern.type === "AssignmentPattern") {
      const initialized = parts(value).some(part => part.kind === "undefined") ? merge([withoutUndefined(value), infer(pattern.right, seen)]) : value;
      return projectPattern(pattern.left, initialized, target, seen);
    }
    if (pattern.type === "RestElement") return projectPattern(pattern.argument, value, target, seen);
    if (pattern.type === "ArrayPattern") {
      for (const [index, item] of pattern.elements.entries()) {
        const result = projectPattern(item, item?.type === "RestElement" ? afterIndex(value, index) : atPosition(value, index), target, seen);
        if (result) return result;
      }
    }
    if (pattern.type === "ObjectPattern") for (const item of pattern.properties) {
      const result = projectPattern(item.value ?? item, item.type === "RestElement" ? remaining(value, keyNames(pattern)) : property(value, item.key.name ?? item.key.value), target, seen);
      if (result) return result;
    }
    return null;
  }
  // The type of an expression where a particular type is wanted: [1, "a"] is a
  // pair where a pair is expected, and "a" stays "a" inside an object of options.
  // A call whose result does not fit as it is, but may once its type parameters are chosen
  // with what is expected in mind: const side: "left" | "right" = pick(["left"]).
  function resultAs(node, expected, seen) {
    const plain = infer(node, seen);
    if (!known(expected) || isGeneric(expected) || accepts(expected, plain, true)) return plain;
    let callee = infer(node.callee, new Set(seen).add(node));
    if (callee.kind === "function") callee = signatureOf(callee.node, new Set(seen).add(node), callee.receiver);
    if (callee.kind === "constructor") callee = constructSignature(callee, seen);
    if (!["signature", "construct"].includes(callee.kind) || !callee.typeParameters || node.typeArguments) return plain;
    try {
      const { result } = applied(callee, node, new Set(seen).add(node), expected);
      return accepts(expected, result, true) ? result : plain;
    } catch (error) { if (error.name !== "NiralScriptError") throw error; return plain; }
  }
  function inferAs(node, expected, seen = new Set()) {
    if (!node) return UNDEFINED;
    if (node.type === "ParenthesizedExpression") return inferAs(node.expression, expected, seen);
    if (node.type === "ConditionalExpression") return merge([inferAs(node.consequent, expected, seen), inferAs(node.alternate, expected, seen)]);
    if (node.type === "MatchExpression") return merge(node.arms.map(arm => armType(arm, body => inferAs(body, expected, seen))));
    if (node.type === "LogicalExpression" && node.operator !== "&&") return merge([node.operator === "??" ? withoutNullish(infer(node.left, seen)) : truthy(infer(node.left, seen)), inferAs(node.right, expected, seen)]);
    if (expected && ["CallExpression", "NewExpression"].includes(node.type) && !node.optional && !seen.has(node)) return resultAs(node, expected, seen);
    if (!expected || !["ArrayExpression", "ObjectExpression"].includes(node.type) || seen.has(node)) return infer(node, seen);
    const inner = new Set(seen).add(node);
    const wanted = parts(expected).flatMap(part => ["parameter", "deferred"].includes(part.kind) ? parts(constraint(part)) : [part]);
    if (node.type === "ArrayExpression") {
      const spread = node.elements.some(item => item.type === "SpreadElement");
      for (const tuple of wanted.filter(part => part.kind === "tuple")) {
        const type = { kind: "tuple", elements: node.elements.flatMap((item, index) => {
          if (item.type !== "SpreadElement") return [{ value: inferAs(item, algebra.at(tuple, index), inner) }];
          const list = infer(item.argument, inner);
          return list.kind === "tuple" ? list.elements : [{ value: { kind: "array", element: elementOf(list) }, rest: true }];
        }) };
        if (accepts(tuple, type, strictTypes) || wanted.length === 1) return type;
      }
      const element = merge(wanted.filter(part => ["array", "iterator"].includes(part.kind)).map(part => part.element));
      if (element.kind === "never") return infer(node, seen);
      return { kind: "array", element: merge(node.elements.map(item => item.type === "SpreadElement" && !spread ? NEVER : item.type === "SpreadElement" ? elementOf(infer(item.argument, inner)) : inferAs(item, element, inner))) };
    }
    const plain = infer(node, seen);
    if (plain.kind !== "object") return plain;
    const objects = wanted.filter(part => part.kind === "object");
    let first = null;
    for (const object of objects) {
      const properties = Object.assign(Object.create(null), plain.properties);
      for (const item of node.properties) if (item.type === "Property" && !item.computed && !item.kind) {
        const key = item.key.name ?? item.key.value;
        const type = Object.hasOwn(object.properties, key) ? object.properties[key] : object.index;
        if (type) properties[key] = inferAs(item.value, type, inner);
      }
      const type = { ...plain, properties };
      if (accepts(expected, type, strictTypes)) return type;
      first ??= type;
    }
    return first ?? plain;
  }
  function truthy(value) { return merge(parts(value).filter(part => !["null", "undefined"].includes(part.kind) && !(part.kind === "literal" && !part.value))); }
  // What && gives back when it stops at its left side.
  function falsy(value) { return merge(parts(value).flatMap(part => part.kind === "boolean" ? [literal(false)] : part.kind === "literal" ? part.value ? [] : [part] : ["string", "number", "bigint", "null", "undefined", "void", "any", "unknown", "template", "parameter", "deferred"].includes(part.kind) ? [part] : [])); }
  // `as const`: every literal exactly as written, and nothing in it may change.
  function exactly(node, seen) {
    if (node.type === "ParenthesizedExpression") return exactly(node.expression, seen);
    if (node.type === "ArrayExpression") return { kind: "tuple", readonly: true, elements: node.elements.flatMap(item => {
      if (item.type !== "SpreadElement") return [{ value: exactly(item, seen) }];
      const list = infer(item.argument, seen);
      return list.kind === "tuple" ? list.elements : [{ value: { kind: "array", element: elementOf(list) }, rest: true }];
    }) };
    if (node.type === "ObjectExpression") {
      const type = infer(node, seen);
      if (type.kind !== "object") return type;
      const properties = Object.assign(Object.create(null), type.properties);
      for (const item of node.properties) if (item.type === "Property" && !item.computed && !item.kind) properties[item.key.name ?? item.key.value] = exactly(item.value, seen);
      return { ...type, properties, readonly: Object.fromEntries(Object.keys(properties).map(key => [key, true])) };
    }
    const type = infer(node, seen);
    if (type.kind !== "literal") return type;
    const { fresh, wide, ...fixed } = type;
    return fixed;
  }
  // A let or state that starts empty has no type of its own yet: it is whatever
  // the code goes on to assign, or still empty.
  function evolves(binding) {
    const declaration = analysis.declarations.get(binding);
    if (annotated.has(binding) || !["let", "state"].includes(binding?.kind) || declaration?.id.type !== "Identifier" || !["VariableDeclaration", "StateDeclaration"].includes(declaration.type)) return false;
    return !declaration.init || [null, undefined].includes((analysis.constantOf(declaration.init) ?? { value: 0 }).value);
  }
  function evolved(binding, seen) {
    if (seen.has(binding)) { cycles++; return { kind: "never" }; }
    seen = new Set(seen).add(binding);
    const { init } = analysis.declarations.get(binding);
    const values = assignmentsTo(binding).map(node => {
      if (node.left.type !== "Identifier") return UNKNOWN;
      if (["=", "??=", "||=", "&&="].includes(node.operator)) return widen(infer(node.right, seen));
      return node.operator === "+=" && primitive(infer(node.right, seen)).kind === "string" ? { kind: "string" } : { kind: "number" };
    });
    return merge([init ? infer(init, seen) : UNDEFINED, ...values]);
  }
  function assignmentsTo(binding) {
    if (writes?.count !== assignments.length) {
      writes = { count: assignments.length, by: new Map() };
      for (const node of assignments) for (const target of new Set(assignmentTargets(node.left).map(leaf => analysis.resolved.get(leaf)))) {
        if (!target) continue;
        if (!writes.by.has(target)) writes.by.set(target, []);
        writes.by.get(target).push(node);
      }
    }
    return writes.by.get(binding) ?? [];
  }
  function wellKnownSymbol(node) { return node.type === "MemberExpression" && !node.computed && node.object.type === "Identifier" && node.object.name === "Symbol" && analysis.resolved.get(node.object)?.kind === "global"; }
  // Literals act as their primitive in arithmetic and method calls, and so does
  // a union that is all one primitive, such as what two grouped cases leave.
  function primitive(value) {
    if (["parameter", "deferred"].includes(value.kind)) { const least = constraint(value); return least.kind === "unknown" ? value : primitive(least); }
    if (value.kind === "intersection") return value.members.map(primitive).find(part => SCALARS.has(part.kind)) ?? value;
    const kinds = [...new Set(parts(value).map(scalarOf))];
    return kinds.length === 1 && SCALARS.has(kinds[0]) ? { kind: kinds[0] } : value;
  }
  function infer(node, seen = new Set()) {
    if (!node) return UNDEFINED;
    if (seen.has(node)) { cycles++; return UNKNOWN; }
    if (!REMEMBERED.has(node.type)) return read(node, new Set(seen).add(node));
    const held = inferred.get(node);
    if (held?.facts === facts) return held.type;
    const [before, cut] = [facts, cycles];
    const type = read(node, new Set(seen).add(node));
    if (facts === before && cycles === cut) inferred.set(node, { facts, type });
    return type;
  }
  function read(node, seen) {
    if (node.type === "Literal") return node.value === null ? { kind: "null" } : { kind: "literal", value: node.value, fresh: true };
    if (node.type === "Identifier") {
      const binding = analysis.resolved.get(node) ?? declared.get(node);
      asked.add(binding);
      if (flows.has(node)) return flows.get(node);
      if (annotated.has(binding)) return annotated.get(binding);
      if (binding?.kind === "global" && binding.name === "undefined") return UNDEFINED;
      if (binding?.kind === "global" && ["NaN", "Infinity"].includes(binding.name)) return NUMBER;
      if (["global", "external"].includes(binding?.kind)) return ANY;
      const declaration = analysis.declarations.get(binding);
      if (declaration?.type === "NamespaceDeclaration") return infer(declaration.init, seen);
      if (evolves(binding)) return evolved(binding, seen);
      if (["FunctionDeclaration", "FunctionExpression"].includes(declaration?.type)) return { kind: "function", node: declaration };
      if (declaration?.type === "ClassDeclaration" || declaration?.type === "ClassExpression") return classType(declaration, "constructor");
      if (declaration?.type === "MatchBinding") return boundBy(declaration, seen);
      if (declaration?.data) return onceSettled(enumValues, declaration, () => ({ kind: "object", properties: Object.assign(Object.create(null), Object.fromEntries(declaration.members.map(item => [item.key.name, variantValue(declaration, item)]))), readonly: Object.fromEntries(declaration.members.map(item => [item.key.name, true])) }));
      if (declaration?.type === "EnumDeclaration") {
        // Stored in a variable, one member may become any other.
        const wide = enumType(declaration);
        return onceSettled(enumValues, declaration, () => ({ kind: "object", properties: Object.fromEntries(declaration.members.map(item => [item.key.name, { ...literal(item.value.value), fresh: true, wide }])), readonly: Object.fromEntries(declaration.members.map(item => [item.key.name, true])) }));
      }
      let value = declaration?.init ? infer(declaration.init, seen) : UNKNOWN;
      if (declaration?.id) value = projectPattern(declaration.id, value, binding?.id, seen) ?? UNKNOWN;
      if (["let", "state"].includes(binding?.kind) || ["array", "object", "tuple"].includes(value.kind) && !value.wide) value = widen(value);
      // What a list written as [] will hold is not known from there.
      if (value.kind === "array" && value.element.kind === "never") value = { ...value, element: ANY };
      return value;
    }
    if (node.type === "ParenthesizedExpression") return infer(node.expression, seen);
    if (node.type === "MetaProperty") return UNKNOWN;
    if (node.type === "ContractExpression") return typeOf(node.typeAnnotation);
    if (node.type === "CastExpression") {
      if (node.operator === "const") return exactly(node.expression, seen);
      if (node.operator === "!") return withoutNullish(infer(node.expression, seen));
      return node.operator === "as" ? typeOf(node.castType) : inferAs(node.expression, typeOf(node.castType), seen);
    }
    if (node.type === "ClassExpression") return classType(node, "constructor");
    if (["ThisExpression", "Super"].includes(node.type)) {
      const context = analysis.classContexts.get(node);
      if (!context.declaration) return widen(infer(context.object, seen));
      const value = classType(context.declaration, context.member.static ? "constructor" : "instance");
      return node.type === "Super" ? baseType(value) : value;
    }
    if (node.type === "NewExpression") {
      const callee = infer(node.callee, seen);
      if (callee.kind === "any") return builtinInstance(node) ?? ANY;
      return calledSignature(callee, node, seen)?.result ?? UNKNOWN;
    }
    if (node.type === "SpreadElement") return elementOf(infer(node.argument, seen));
    if (node.type === "RegExpLiteral") return { kind: "regexp" };
    if (node.type === "UpdateExpression") return primitive(infer(node.statement.left, seen)).kind === "bigint" ? { kind: "bigint" } : { kind: "number" };
    if (node.type === "YieldExpression") return ANY;
    if (node.type === "ImportExpression") return { kind: "promise", result: ANY };
    if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return { kind: "function", node };
    if (node.type === "AwaitExpression") return unwrap(infer(node.argument, seen));
    if (node.type === "TemplateLiteral") return { kind: "string" };
    if (node.type === "UnaryExpression") {
      if (node.operator === "typeof") return { kind: "string" };
      if (node.operator === "!") return { kind: "boolean" };
      if (node.operator === "~" || node.operator === "-" || node.operator === "+") {
        const operand = infer(node.argument, seen);
        if (node.operator === "-" && operand.kind === "literal" && typeof operand.value === "number") return { ...operand, value: -operand.value };
        const scalar = primitive(operand);
        return node.operator !== "+" && scalar.kind === "bigint" ? { kind: "bigint" } : { kind: "number" };
      }
      return { kind: "number" };
    }
    if (node.type === "BinaryExpression") {
      if (["===", "!==", "<", "<=", ">", ">=", "instanceof", "in"].includes(node.operator)) return { kind: "boolean" };
      const left = primitive(infer(node.left, seen));
      const right = primitive(infer(node.right, seen));
      if (node.operator === "+") {
        if (left.kind === "never" || right.kind === "never") return left.kind === "never" ? right : left;
        if (left.kind === "string" || right.kind === "string") return { kind: "string" };
        if (left.kind === "any" || right.kind === "any") return ANY;
        if (left.kind === "bigint" && right.kind === "bigint") return { kind: "bigint" };
        return left.kind === "number" && right.kind === "number" ? { kind: "number" } : UNKNOWN;
      }
      if (left.kind === "bigint" && right.kind === "bigint") return { kind: "bigint" };
      return { kind: "number" };
    }
    if (node.type === "LogicalExpression") {
      let left = infer(node.left, seen);
      if (node.operator === "??") left = withoutNullish(left);
      else if (node.operator === "||") left = truthy(left);
      else left = falsy(left);
      return merge([left, infer(node.right, seen)]);
    }
    if (node.type === "ConditionalExpression") return merge([infer(node.consequent, seen), infer(node.alternate, seen)]);
    if (node.type === "MatchExpression") return merge(node.arms.map(arm => armType(arm, body => infer(body, seen))));
    if (node.type === "RangeExpression") return { kind: "array", element: NUMBER };
    if (node.type === "PropagateExpression") return merge(parts(infer(node.argument, seen)).filter(part => !fails(part)).map(part => {
      const holds = part.kind === "object" && ["Ok", "Some"].includes(part.properties.kind?.value) && Object.keys(part.properties).find(key => key !== "kind");
      return holds ? part.properties[holds] : part;
    }));
    if (node.type === "ArrayExpression") return { kind: "array", element: merge(node.elements.map(item => infer(item, seen))) };
    if (node.type === "ObjectExpression") {
      const properties = Object.create(null);
      let index = null;
      let iterable = false;
      for (const item of node.properties) {
        if (item.type === "SpreadElement") {
          const value = infer(item.argument, seen);
          if (value.kind !== "object" || value.index) return UNKNOWN;
          for (const [key, inner] of Object.entries(value.properties)) properties[key] = value.optional?.[key] && Object.hasOwn(properties, key) ? merge([properties[key], withoutUndefined(inner)]) : inner;
          continue;
        }
        const constant = item.computed && analysis.constantOf(item.computed);
        if (item.computed && !constant) {
          // Symbols never clash with named properties. Any other key may be one of them.
          if (wellKnownSymbol(item.computed)) { if (/^(iterator|asyncIterator)$/.test(item.computed.property.name)) iterable = true; continue; }
          const value = item.kind === "get" ? resultOf(item.value, seen) : item.kind === "set" ? UNKNOWN : infer(item.value, seen);
          for (const key of Object.keys(properties)) properties[key] = merge([properties[key], value]);
          index = merge([...(index ? [index] : []), value]);
          continue;
        }
        const key = constant ? String(constant.value) : item.key.name ?? item.key.value;
        if (item.kind === "get") properties[key] = resultOf(item.value, seen);
        else if (item.kind === "set") properties[key] ??= item.value.params[0].typeAnnotation ? typeOf(item.value.params[0].typeAnnotation) : UNKNOWN;
        else properties[key] = infer(item.value, seen);
      }
      return { kind: "object", properties, ...(index ? { index, indexKey: "string" } : {}), ...(iterable ? { iterable } : {}) };
    }
    if (["MemberExpression", "CallExpression"].includes(node.type)) {
      const { type, short } = link(node, seen);
      return short ? merge([type, UNDEFINED]) : type;
    }
    return UNKNOWN;
  }
  // What an arm gives. A block gives nothing, and one that throws never gets that far.
  const armType = (arm, read) => arm.body.type === "ThrowStatement" ? NEVER : arm.body.type === "BlockStatement" ? terminates(arm.body) ? NEVER : UNDEFINED : read(arm.body);
  // What value? returns from the function instead of going on.
  const fails = part => ["null", "undefined"].includes(part.kind) || part.kind === "object" && ["Err", "None"].includes(part.properties.kind?.value);
  // Splits a type into what a pattern takes and what it leaves for the arms after it.
  function split(value, pattern) {
    const taken = [];
    const left = [];
    const both = (part, exact = part) => { taken.push(exact); left.push(part); };
    const variant = pattern.kind === "member" ? analysis.variantOf(pattern.value) : null;
    const constant = pattern.kind !== "any" && pattern.kind !== "range" && !variant ? analysis.constantOf(pattern.value).value : null;
    const exact = constant === null ? { kind: "null" } : constant === undefined ? UNDEFINED : literal(constant);
    for (const part of parts(value).flatMap(part => part.kind === "boolean" ? [literal(true), literal(false)] : [part])) {
      if (pattern.kind === "any") taken.push(part);
      else if (["any", "unknown", "parameter", "deferred", "intersection"].includes(part.kind)) both(part);
      else if (variant) {
        const kind = part.kind === "object" ? part.properties.kind : null;
        if (kind && parts(kind).some(one => one.kind !== "literal")) both(part);
        else (kind && parts(kind).some(one => one.value === variant.key.name) ? taken : left).push(part);
      } else if (pattern.kind === "range") {
        const [from, to] = [pattern.value.left, pattern.value.right].map(node => analysis.constantOf(node).value);
        if (part.kind === "number") both(part);
        else (part.kind === "literal" && typeof part.value === "number" && part.value >= from && (pattern.value.inclusive ? part.value <= to : part.value < to) ? taken : left).push(part);
      } else if (part.kind === "literal") (part.value === constant ? taken : left).push(part);
      else if (part.kind === exact.kind) taken.push(part);
      else if (part.kind === scalarOf(exact) || part.kind === "template" && typeof constant === "string") both(part, exact);
      else left.push(part);
    }
    return { taken, left };
  }
  // Some of the parts of a type, which are as different from each other as they were.
  function remainder(value, left) {
    const all = parts(value);
    if (left.length === all.length && left.every((part, index) => part === all[index])) return value;
    return left.length > 1 ? { kind: "union", members: left } : left[0] ?? NEVER;
  }
  // What each arm of a match takes and leaves, for a subject of this type.
  function splitArms(match, value) {
    const held = armsSplit.get(match);
    if (held?.value === value) return held.list;
    const list = [];
    let left = value;
    for (const arm of match.arms) { const found = splitArm(left, arm); list.push(found); left = found.left; }
    armsSplit.set(match, { value, list });
    return list;
  }
  function splitArm(value, arm) {
    const taken = [];
    let left = value;
    for (const pattern of arm.patterns) { const found = split(left, pattern); taken.push(...found.taken); left = remainder(left, found.left); }
    return { taken: merge(taken), left: arm.guard ? value : left };
  }
  // When nothing is known of the subject, patterns that all name one enum tell what it is.
  function subjectType(node, seen) {
    const value = infer(node.subject, seen);
    if (known(value)) return value;
    const patterns = node.arms.flatMap(arm => arm.patterns).filter(pattern => pattern.kind !== "any");
    const enums = new Set(patterns.map(pattern => pattern.kind === "member" ? analysis.enumOf(pattern.value.object) : null));
    const [declaration] = enums;
    return enums.size === 1 && declaration ? declaration.data ? anyData(declaration) : enumType(declaration) : value;
  }
  function boundBy({ match, arm, pattern, index }, seen) {
    const { taken } = splitArms(match, subjectType(match, seen))[match.arms.indexOf(arm)];
    if (pattern.kind === "any") return taken;
    const { name } = analysis.variantOf(pattern.value).fields[index];
    return merge(parts(taken).map(part => part.kind === "object" ? part.properties[name] ?? part.index ?? UNKNOWN : part.kind === "any" ? ANY : UNKNOWN));
  }
  function checkMatch(node) {
    const real = infer(node.subject);
    let value = subjectType(node, new Set());
    const guessed = value !== real;
    for (const arm of node.arms) {
      if (strictTypes && !guessed && known(real)) for (const pattern of arm.patterns) if (pattern.kind !== "any" && !split(real, pattern).taken.length) fail(`This pattern can never match ${describe(real)}`, pattern);
      value = splitArm(value, arm).left;
    }
    const missing = parts(value).filter(part => part.kind !== "never" && (strictTypes || known(part)));
    if (!missing.length) return;
    const source = node.arms.flatMap(arm => arm.patterns).map(pattern => pattern.kind === "member" && analysis.enumOf(pattern.value.object)).find(Boolean);
    const names = missing.map(part => {
      const member = source?.members.find(member => source.data ? part.kind === "object" && part.properties.kind?.value === member.key.name : part.kind === "literal" && member.value.value === part.value);
      return member ? `${source.id.name}.${member.key.name}` : part.kind === "literal" ? JSON.stringify(part.value) ?? String(part.value) : part.kind === "unknown" || part.kind === "any" ? "every other value" : describe(part);
    });
    fail(`This match does not handle ${names.join(", ")}; add an arm for ${names.length === 1 ? "it" : "each"}, or _ for the rest`, node);
  }
  // One link of a chain such as a?.b.c(). `short` says an earlier ?. may have ended
  // the chain, which makes the whole of it undefined and skips the links after.
  function before(node, seen) {
    if (["MemberExpression", "CallExpression"].includes(node.type)) return link(node, seen);
    return { type: infer(node, seen), short: false };
  }
  function link(node, seen) {
    const held = before(node.type === "CallExpression" ? node.callee : node.object, seen);
    let { type, short } = held;
    if (node.optional && parts(type).some(part => ["null", "undefined"].includes(part.kind))) { short = true; type = withoutNullish(type); }
    if (type.kind === "never" && short) return { type: NEVER, short };
    if (node.type === "CallExpression") return { type: type.kind === "any" ? knownCall(node, seen) ?? ANY : calledSignature(type, node, seen)?.result ?? UNKNOWN, short };
    if (!node.computed) return { type: property(type, node.property.name, seen), short };
    const index = infer(node.property, seen);
    return { type: index.kind === "literal" ? property(type, index.value, seen) : atKey(type, index), short };
  }
  // value[key] for a key that is only known by its type.
  function atKey(value, index) {
    if (index.kind === "union") return merge(index.members.map(part => atKey(value, part)));
    if (index.kind === "literal") return property(value, index.value);
    if (value.kind === "union") return merge(value.members.map(part => atKey(part, index)));
    if (value.kind === "any") return ANY;
    if (["parameter", "deferred"].includes(value.kind) || ["parameter", "deferred"].includes(index.kind)) {
      return lateIndex(value, index);
    }
    if (["array", "tuple"].includes(value.kind) || scalarOf(value) === "string") return primitive(index).kind === "number" ? elementOf(value) : UNKNOWN;
    if (value.kind === "object" && value.index) return merge([...Object.values(value.properties), value.index]);
    return UNKNOWN;
  }
  function lateIndex(value, index) {
    const open = type => ["parameter", "deferred"].includes(type.kind);
    const least = type => open(type) ? constraint(type) : type;
    return Object.defineProperties({ kind: "deferred", operator: "indexed", text: `${describe(value)}[${describe(index)}]`, using: [value, index] }, {
      evaluate: { value: bindings => { const [object, key] = [substitute(value, bindings), substitute(index, bindings)]; return open(object) || open(key) ? lateIndex(object, key) : indexed(object, key, program); } },
      bound: { value: () => { const [object, key] = [least(value), least(index)]; return known(object) && known(key) && !open(object) && !open(key) ? atKey(object, key) : UNKNOWN; } },
    });
  }
  function globalName(node) { return node.type === "Identifier" && analysis.resolved.get(node)?.kind === "global" ? node.name : null; }
  // new Map<string, number>(), new Date() and the like.
  function builtinInstance(node) {
    const name = globalName(node.callee);
    if (name === "RegExp") return { kind: "regexp" };
    if (name === "Date" || name === "Error" || ERRORS.has(name)) return { kind: "builtin", name: name === "Date" ? "Date" : "Error", args: [] };
    if (!builtinNames[name] || !node.typeArguments) return null;
    const { values } = typeOf(node.typeArguments);
    if (values.length !== builtinNames[name]) fail(`Expected ${builtinNames[name]} type arguments`, node.typeArguments);
    return name === "Array" ? { kind: "array", element: values[0] } : { kind: "builtin", name, args: values };
  }
  // The few functions on globals whose result says more than any.
  function knownCall(node, seen) {
    const { callee } = node;
    const argument = node.arguments[0]?.type === "SpreadElement" ? null : node.arguments[0];
    const own = globalName(callee);
    if (own) return Object.hasOwn(CONVERSIONS, own) ? CONVERSIONS[own] : null;
    if (callee.type !== "MemberExpression" || callee.computed) return null;
    const space = globalName(callee.object);
    if (!space) return null;
    if (space === "Math") return NUMBER;
    const call = `${space}.${callee.property.name}`;
    if (call === "Promise.resolve") return { kind: "promise", result: argument ? widen(unwrap(infer(argument, seen))) : UNDEFINED };
    if (call === "Promise.all" && argument) {
      if (argument.type === "ArrayExpression" && argument.elements.every(item => item.type !== "SpreadElement")) return { kind: "promise", result: { kind: "tuple", elements: argument.elements.map(item => ({ value: widen(unwrap(infer(item, seen))) })) } };
      const element = iterated(infer(argument, seen));
      return element ? { kind: "promise", result: { kind: "array", element: unwrap(element) } } : null;
    }
    if (Object.hasOwn(GLOBAL_RESULTS, call)) return GLOBAL_RESULTS[call];
    if (["Object.freeze", "Object.seal"].includes(call) && node.arguments.length === 1) return infer(argument, seen);
    if (["Object.values", "Object.entries"].includes(call) && argument) {
      const value = infer(argument, seen);
      const element = value.kind === "object" && value.index ? merge([...Object.values(value.properties), value.index]) : ["array", "tuple"].includes(value.kind) ? iterated(value) : ANY;
      return { kind: "array", element: call === "Object.values" ? element : { kind: "tuple", elements: [{ value: STRING }, { value: element }] } };
    }
    if (call === "Array.from" && node.arguments.length === 1 && argument) { const element = iterated(infer(argument, seen)); return element ? { kind: "array", element } : null; }
    return null;
  }
  nodes.forEach(node => {
    if (node.typeAnnotation) annotate(node, typeOf(node.typeAnnotation));
    if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "MethodDefinition"].includes(node.type)) functions.push(node);
    if (node.type === "AssignmentStatement") assignments.push(node);
    if (["CallExpression", "NewExpression"].includes(node.type)) calls.push(node);
    if (node.init && node.id) variables.push(node);
    if (node.type === "VariableDeclaration" && !node.init) empty.push(node);
    if (["BinaryExpression", "UnaryExpression"].includes(node.type)) operations.push(node);
  });
  // Variables whose own declaration gives their type, rather than the place they are used in.
  const explicit = new Set(annotated.keys());
  settled = true;
  facts++;
  for (const annotation of annotations) if (annotation.late && annotation.value.kind !== "parameters") typeOf(annotation);
  nodes.forEach(node => { if (node.typeAnnotation?.late) annotate(node, typeOf(node.typeAnnotation)); });
  // The yields that belong to a generator, not to functions inside it.
  function yields(node, result = []) {
    if (!node || ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "MethodDefinition"].includes(node.type)) return result;
    if (node.type === "YieldExpression") result.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (["key", "source"].includes(key)) continue;
      if (Array.isArray(value)) value.forEach(child => child?.type && yields(child, result));
      else if (value?.type) yields(value, result);
    }
    return result;
  }
  function yielded(node, seen) { return node.delegate ? elementOf(infer(node.argument, seen)) : infer(node.argument, seen); }
  function returns(body) {
    if (!returned.has(body)) returned.set(body, returnsIn(body, []));
    return returned.get(body);
  }
  function returnsIn(node, result) {
    if (!node || ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ClassDeclaration", "ClassExpression", "MethodDefinition"].includes(node.type)) return result;
    if (node.type === "ReturnStatement") result.push(node);
    for (const key in node) {
      if (key === "argument" || SKIPPED_KEYS.has(key)) continue;
      const value = node[key];
      if (Array.isArray(value)) { for (const child of value) if (child?.type) returnsIn(child, result); }
      else if (value?.type) returnsIn(value, result);
    }
    return result;
  }
  // A call to something annotated `: never` ends the function that makes it.
  function neverReturns(node) {
    if (node.type !== "CallExpression" || node.callee.type !== "Identifier") return false;
    const binding = analysis.resolved.get(node.callee);
    const declaration = analysis.declarations.get(binding);
    const annotation = declaration?.returnType ?? (declaration?.init?.returnType && binding.kind === "const" ? declaration.init.returnType : null);
    return annotation?.value.kind === "never";
  }
  // Whether running a node always leaves the function, by return or throw.
  function terminates(node, seen = new Set()) {
    const ends = child => terminates(child, seen);
    if (!node) return false;
    if (["ReturnStatement", "ThrowStatement"].includes(node.type)) return true;
    if (node.type === "ExpressionStatement") return neverReturns(node.expression);
    if (node.type === "BlockStatement") return node.body.some(ends);
    if (node.type === "IfStatement") return ends(node.consequent) && ends(node.alternate);
    if (node.type === "TryStatement") return ends(node.finalizer) || ends(node.block) && (!node.handler || ends(node.handler.body));
    if (node.type === "SwitchStatement") {
      // Some case must match, none may break out, and since a case that does
      // not end runs on into the next, the last one must end.
      return (node.cases.some(clause => !clause.test) || uncovered(node, seen)?.length === 0)
        && !node.cases.some(clause => breaksOut(clause.body, seen))
        && node.cases.at(-1).body.some(ends);
    }
    return false;
  }
  // Whether a reachable statement breaks out of the switch these belong to. A
  // break inside a nested loop or switch leaves only that one; a labeled break
  // leaves a loop outside this switch, and a loop never counts as ending.
  function breaksOut(statements, seen) {
    for (const node of statements) {
      if (node.type === "BreakStatement") return !node.label;
      const nested = node.type === "BlockStatement" ? [node.body]
        : node.type === "IfStatement" ? [[node.consequent], node.alternate ? [node.alternate] : []]
        : node.type === "TryStatement" ? [[node.block], node.handler ? [node.handler.body] : [], node.finalizer ? [node.finalizer] : []] : [];
      if (nested.some(list => breaksOut(list, seen))) return true;
      if (leaves(node, seen)) return false;
    }
    return false;
  }
  // Whether control never runs on to the statement after this one.
  function leaves(node, seen) {
    if (!node) return false;
    if (["BreakStatement", "ContinueStatement"].includes(node.type)) return true;
    if (node.type === "BlockStatement") return node.body.some(child => leaves(child, seen));
    if (node.type === "IfStatement") return leaves(node.consequent, seen) && leaves(node.alternate, seen);
    return terminates(node, seen);
  }
  // The values of a switch's subject that no case handles, or null when the
  // subject is not a known, finite set of values.
  function uncovered(node, seen = new Set()) {
    let subject = node.discriminant;
    while (subject.type === "ParenthesizedExpression") subject = subject.expression;
    const typeofCheck = subject.type === "UnaryExpression" && subject.operator === "typeof";
    if (typeofCheck) subject = subject.argument;
    if (!["Identifier", "MemberExpression"].includes(subject.type)) return null;
    const value = infer(subject, seen);
    let members = value.kind === "union" ? value.members : [value];
    if (typeofCheck) {
      if (members.some(member => ["unknown", "any", "parameter"].includes(member.kind))) return null;
      members = [...new Set(members.map(typeName))].map(value => ({ kind: "literal", value }));
    } else members = members.flatMap(member => member.kind === "boolean" ? [true, false].map(value => ({ kind: "literal", value })) : [member]);
    if (!members.every(member => ["literal", "null", "undefined", "never"].includes(member.kind))) return null;
    const handled = node.cases.map(clause => clause.test && analysis.constantOf(clause.test)).filter(Boolean).map(constant => constant.value);
    return members.filter(member => member.kind !== "never" && !handled.includes(member.kind === "literal" ? member.value : member.kind === "null" ? null : undefined));
  }
  // Name the cases a function's final switch leaves out, as the source would write them.
  function missingCases(fn) {
    const last = fn.body.body.at(-1);
    if (last?.type !== "SwitchStatement" || last.cases.some(clause => !clause.test)) return "";
    const missing = uncovered(last) ?? [];
    const source = last.cases.map(clause => clause.test.type === "MemberExpression" && analysis.enumOf(clause.test.object)).find(Boolean);
    const names = missing.map(({ kind, value }) => {
      const member = source && source.members.find(member => member.value?.value === value);
      return member ? `${source.id.name}.${member.key.name}` : kind === "literal" ? JSON.stringify(value) : kind;
    });
    return names.length ? `; the switch does not handle ${names.join(", ")}` : "";
  }
  function contracted(node, seen = new Set()) {
    if (!node || seen.has(node)) return false;
    seen = new Set(seen).add(node);
    if (["ThisExpression", "Super", "NewExpression", "ContractExpression"].includes(node.type)) return true;
    if (node.type === "Identifier") {
      const binding = analysis.resolved.get(node);
      return annotated.has(binding) || contracted(analysis.declarations.get(binding)?.init, seen);
    }
    if (node.type === "MemberExpression") return contracted(node.object, seen);
    if (node.type === "ParenthesizedExpression") return contracted(node.expression, seen);
    if (node.type === "CallExpression") return !!infer(node.callee).node?.returnType;
    return false;
  }

  // What `typeof` returns for a value of this type.
  function typeName(value) {
    if (["function", "signature", "overloads", "construct", "constructor"].includes(value.kind)) return "function";
    if (value.kind === "intersection") return typeName(value.members.find(part => SCALARS.has(scalarOf(part))) ?? { kind: "object" });
    if (SCALARS.has(scalarOf(value)) || value.kind === "undefined") return scalarOf(value);
    return value.kind === "void" ? "undefined" : "object";
  }
  // The variable an expression reads from and the names it goes through: a.b.c.
  function pathOf(node) {
    const names = [];
    while (true) {
      if (node.type === "ParenthesizedExpression" || node.type === "CastExpression" && node.operator === "!") node = node.expression;
      else if (node.type === "MemberExpression" && (!node.computed || node.property.type === "Literal")) { names.unshift(String(node.computed ? node.property.value : node.property.name)); node = node.object; }
      else break;
    }
    const binding = node.type === "Identifier" ? analysis.resolved.get(node) : null;
    return binding ? { root: node, binding, names } : null;
  }
  // A type with only those members kept, reached through a path of properties,
  // for which `select` finds something: it returns the parts of the innermost type.
  function refine(value, names, select) {
    if (!names.length) return merge(select(value));
    const [name, ...rest] = names;
    const seen = parts(value).map(part => { const before = property(part, name); return { part, before, after: refine(before, rest, select) }; });
    // A member of a union whose property rules it out is dropped. When none is left the
    // property holds nothing, but the object that has it is still there.
    const alone = seen.every(({ after }) => after.kind === "never");
    return merge(seen.flatMap(({ part, before, after }) => {
      if (after.kind === "never" && !alone) return [];
      if (after === before || identify(after) === identify(before)) return [part];
      if (part.kind === "object") return [{ ...part, properties: Object.assign(Object.create(null), part.properties, { [name]: after }) }];
      return [part.kind === "instance" ? { ...part, refined: { ...part.refined, [name]: after } } : part];
    }));
  }
  function narrowed(test, environment, truth) {
    const result = new Map(environment);
    if (test.type === "ParenthesizedExpression") return narrowed(test.expression, result, truth);
    if (test.type === "UnaryExpression" && test.operator === "!") return narrowed(test.argument, result, !truth);
    if (test.type === "LogicalExpression" && (test.operator === "&&" && truth || test.operator === "||" && !truth)) return narrowed(test.right, narrowed(test.left, result, truth), truth);
    // Knows the subject's parts for which `select` leaves something.
    const apply = (subject, select) => {
      const path = pathOf(subject);
      if (path) result.set(path.binding, refine(environment.get(path.binding) ?? infer(path.root), path.names, select));
      return result;
    };
    // Is or is not of a type, as instanceof and type predicates tell.
    const ofType = (subject, type) => apply(subject, value => {
      if (truth) {
        const kept = parts(value).flatMap(part => part.kind === "any" || part.kind === "unknown" ? [type] : accepts(type, part, true) ? [part] : accepts(part, type, true) ? [type] : []);
        if (kept.length) return kept;
        const both = algebra.intersect([value, type]);
        return both.kind === "never" ? [] : [both];
      }
      return parts(value).filter(part => !known(part) || !accepts(type, part, true));
    });
    if (test.type === "CallExpression") {
      const callee = infer(test.callee);
      if (callee.kind === "any" && test.callee.type === "MemberExpression" && globalName(test.callee.object) === "Array" && test.callee.property.name === "isArray" && test.arguments[0]) return ofType(test.arguments[0], { kind: "array", element: ANY });
      if (!["function", "signature", "overloads"].includes(callee.kind)) return result;
      const signature = calledSignature(callee, test);
      const predicate = signature?.result.predicate;
      const argument = predicate && test.arguments[signature.params.findIndex(param => param.name === predicate.param)];
      if (!argument || argument.type === "SpreadElement") return result;
      return predicate.type ? ofType(argument, predicate.type) : narrowed(argument, result, truth);
    }
    if (test.type === "BinaryExpression" && test.operator === "instanceof") {
      const right = infer(test.right);
      const name = globalName(test.right);
      const type = right.kind === "constructor" ? { ...right, kind: "instance", args: right.args.map(() => ANY) }
        : name === "RegExp" ? { kind: "regexp" } : name === "Array" ? { kind: "array", element: ANY } : name === "Promise" ? { kind: "promise", result: ANY }
        : BUILTINS.has(name) || ERRORS.has(name) ? { kind: "builtin", name: ERRORS.has(name) ? "Error" : name, args: Array(builtinNames[name] ?? 0).fill(ANY) } : null;
      return type ? ofType(test.left, type) : result;
    }
    if (test.type === "BinaryExpression" && test.operator === "in") {
      const key = analysis.constantOf(test.left);
      if (!key || typeof key.value !== "string") return result;
      return apply(test.right, value => {
        const members = parts(value);
        if (members.length < 2) return members;
        return members.filter(part => part.kind !== "object" || part.index || (truth ? Object.hasOwn(part.properties, key.value) : !Object.hasOwn(part.properties, key.value) || part.optional?.[key.value]));
      });
    }
    if (test.type === "BinaryExpression" && ["===", "!=="].includes(test.operator)) {
      let [subject, other] = [test.left, test.right];
      if (analysis.constantOf(subject)) [subject, other] = [other, subject];
      const constant = analysis.constantOf(other);
      if (!constant) return result;
      const equal = test.operator === "===" ? truth : !truth;
      const typeofCheck = subject.type === "UnaryExpression" && subject.operator === "typeof";
      const target = constant.value === undefined ? UNDEFINED : constant.value === null ? { kind: "null" } : { ...literal(constant.value), fresh: true };
      return apply(typeofCheck ? subject.argument : subject, value => parts(value).flatMap(part => {
        if (typeofCheck && part.kind === "unknown" && equal && ["string", "number", "bigint", "boolean", "symbol", "undefined"].includes(constant.value)) return [{ kind: constant.value }];
        if (["unknown", "any"].includes(part.kind)) return [equal && !typeofCheck ? target : part];
        // A type parameter may still be what it is compared with.
        if (["parameter", "deferred"].includes(part.kind)) { const least = constraint(part); return !known(least) || refine(least, [], inner => parts(inner).filter(one => possible(one, target, equal, typeofCheck && constant.value))).kind !== "never" ? [part] : []; }
        if (part.kind === "boolean" && !typeofCheck) return typeof constant.value !== "boolean" ? equal ? [] : [part] : [literal(equal ? constant.value : !constant.value)];
        if (!possible(part, target, equal, typeofCheck && constant.value)) return [];
        return [equal && !typeofCheck && SCALARS.has(part.kind) && part.kind === typeof constant.value ? target : part];
      }));
    }
    return apply(test, value => parts(value).flatMap(part => {
      if (!truth) return part.kind === "boolean" ? [literal(false)] : parts(falsy(part));
      return part.kind === "boolean" ? [literal(true)] : parts(truthy(part));
    }));
  }
  // Whether part of a type can equal, or can differ from, a constant or a typeof name.
  function possible(part, target, equal, name) {
    if (name) return (typeName(part) === name || part.kind === "nonprimitive" && ["object", "function"].includes(name)) === equal || part.kind === "nonprimitive" && !equal;
    if (SCALARS.has(part.kind) && target.kind === "literal" && part.kind === typeof target.value || part.kind === "template") return true;
    const same = accepts(target, part, true);
    return equal ? same || accepts(part, target, true) && part.kind !== "nonprimitive" : !same;
  }
  function flow(node, environment) {
    if (!node?.type || node.type === "TypeAnnotation") return environment;
    if (node.type === "Identifier") {
      const found = environment.size ? environment.get(analysis.resolved.get(node) ?? declared.get(node)) : undefined;
      if (found !== flows.get(node)) { facts++; if (found) flows.set(node, found); else flows.delete(node); }
      return environment;
    }
    if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "MethodDefinition"].includes(node.type)) {
      for (const param of node.params) flow(param, new Map());
      flow(node.body, new Map());
      return environment;
    }
    if (node.type === "Program" || node.type === "BlockStatement") {
      let current = environment;
      for (const child of node.body) current = flow(child, current);
      return current;
    }
    if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
      const current = flow(node.test, environment);
      const consequent = flow(node.consequent, narrowed(node.test, current, true));
      const alternate = node.alternate ? flow(node.alternate, narrowed(node.test, current, false)) : narrowed(node.test, current, false);
      if (leaves(node.consequent, new Set())) return alternate;
      if (leaves(node.alternate, new Set())) return consequent;
      return new Map([...consequent].filter(([binding, value]) => alternate.has(binding) && identify(alternate.get(binding)) === identify(value)));
    }
    if (node.type === "MatchExpression") {
      const current = flow(node.subject, environment);
      const path = pathOf(node.subject);
      const known = (from, side) => path ? new Map(from).set(path.binding, refine(from.get(path.binding) ?? infer(path.root), path.names, value => parts(side(value)))) : from;
      const after = new Map(current);
      let rest = current;
      for (const arm of node.arms) {
        let inside = known(rest, value => splitArm(value, arm).taken);
        if (arm.guard) inside = narrowed(arm.guard, flow(arm.guard, inside), true);
        flow(arm.body, inside);
        walk(arm.body, inner => invalidate(inner, after));
        if (!arm.guard) rest = known(rest, value => splitArm(value, arm).left);
      }
      return after;
    }
    if (node.type === "SwitchStatement") return flowSwitch(node, flow(node.discriminant, environment));
    if (node.type === "LogicalExpression") {
      flow(node.left, environment);
      flow(node.right, narrowed(node.left, environment, node.operator === "&&"));
      return environment;
    }
    if (["ForStatement", "WhileStatement", "DoWhileStatement", "ForOfStatement", "ForInStatement"].includes(node.type)) {
      flow(node.init, new Map());
      flow(node.test ?? node.right, new Map());
      // The body of do...while runs before its test is ever made.
      flow(node.body, node.test && node.type !== "DoWhileStatement" ? narrowed(node.test, new Map(), true) : new Map());
      flow(node.update, new Map());
      return new Map();
    }
    let current = environment;
    for (const key in node) {
      if (UNFLOWED_KEYS.has(key)) continue;
      const child = node[key];
      if (Array.isArray(child)) for (const item of child) current = flow(item, current);
      else if (child?.type) current = flow(child, current);
    }
    const before = node.type === "AssignmentStatement" && node.left.type === "Identifier" ? current.get(analysis.resolved.get(node.left)) : null;
    if (current.size && (node.type === "AssignmentStatement" || node.type === "CallExpression")) { current = new Map(current); invalidate(node, current); }
    if (node.type === "ExpressionStatement" && node.expression.type === "CallExpression") {
      const callee = infer(node.expression.callee);
      if (["function", "signature"].includes(callee.kind) && calledSignature(callee, node.expression)?.result.predicate?.asserts) current = narrowed(node.expression, current, true);
    }
    // Where the type rules undefined out, checkAssigned vouches for every read instead.
    if (node.type === "VariableDeclaration" && !node.init && accepts(annotated.get(declared.get(node.id)) ?? UNDEFINED, UNDEFINED, true)) current = new Map(current).set(declared.get(node.id), UNDEFINED);
    if (node.type === "AssignmentStatement" && node.left.type === "Identifier") {
      const binding = analysis.resolved.get(node.left);
      const value = assignedType(node, binding, before);
      if (value) current = new Map(current).set(binding, value);
    }
    return current;
  }
  // What a variable holds straight after an assignment, when that says more than its declaration.
  function assignedType(node, binding, before) {
    if (!["=", "??="].includes(node.operator)) return null;
    const type = annotated.get(binding) ?? (evolves(binding) ? evolved(binding, new Set()) : null);
    if (!type) return null;
    let actual = inferAs(node.right, type);
    if (node.operator === "??=") actual = merge([withoutNullish(before ?? type), actual]);
    if (parts(actual).some(value => ["unknown", "any"].includes(value.kind))) return null;
    if (!annotated.has(binding)) return widen(actual);
    if (type.kind !== "union") return null;
    const fitting = type.members.filter(part => parts(actual).some(value => accepts(part, value, true)));
    return fitting.length ? merge(fitting) : null;
  }
  // Forget what an assignment or call may have changed.
  function invalidate(node, environment) {
    if (node.type === "AssignmentStatement") {
      for (const leaf of assignmentTargets(node.left)) {
        const path = pathOf(leaf);
        if (path) environment.delete(path.binding);
      }
    }
    if (node.type === "CallExpression") for (const [binding, value] of environment) {
      if (["let", "state"].includes(binding.kind) || !parts(value).every(part => ["literal", "string", "number", "bigint", "boolean", "null", "undefined"].includes(part.kind))) environment.delete(binding);
    }
  }
  // What is known when control may arrive by any of several routes.
  function join(environments) {
    const [first, ...rest] = environments;
    return new Map([...first ?? []].filter(([binding]) => rest.every(other => other.has(binding))).map(([binding, value]) => {
      const joined = merge([value, ...rest.map(other => other.get(binding))]);
      if (joined.kind !== "union") return [binding, joined];
      // `1 | number` is just `number`.
      const kinds = new Set(joined.members.map(member => member.kind));
      return [binding, merge(joined.members.filter(member => member.kind !== "literal" || !kinds.has(typeof member.value)))];
    }));
  }
  function flowSwitch(node, environment) {
    const equals = clause => ({ type: "BinaryExpression", operator: "===", left: node.discriminant, right: clause.test });
    // Tests run in order, each knowing the ones before it did not match.
    let unmatched = environment;
    const entries = new Map();
    for (const clause of node.cases) if (clause.test) {
      unmatched = flow(clause.test, unmatched);
      entries.set(clause, narrowed(equals(clause), unmatched, true));
      unmatched = narrowed(equals(clause), unmatched, false);
    }
    const exits = [];
    let previous = null;
    for (const clause of node.cases) {
      const matched = entries.get(clause) ?? unmatched;
      const entry = previous ? join([matched, previous]) : matched;
      let current = entry;
      for (const child of clause.body) current = flow(child, current);
      if (breaksOut(clause.body, new Set())) {
        // The break may sit anywhere in the case, before or after its changes.
        const left = new Map(entry);
        for (const child of clause.body) walk(child, inner => invalidate(inner, left));
        exits.push(left);
      }
      previous = clause.body.some(child => leaves(child, new Set())) ? null : current;
    }
    if (previous) exits.push(previous);
    if (!node.cases.some(clause => !clause.test) && uncovered(node)?.length !== 0) exits.push(unmatched);
    return exits.length ? join(exits) : unmatched;
  }
  for (const node of variables) if (node.id?.typeAnnotation) contextualize(node.init, typeOf(node.id.typeAnnotation));
  nodes.forEach(node => {
    if (node.type === "PropertyDefinition" && node.value && node.typeAnnotation) contextualize(node.value, typeOf(node.typeAnnotation));
    if (node.type === "CastExpression" && node.operator === "satisfies") contextualize(node.expression, typeOf(node.castType));
  });
  for (const fn of functions) if (fn.returnType && !fn.generator) {
    const wanted = fn.async ? unwrap(typeOf(fn.returnType)) : typeOf(fn.returnType);
    for (const value of fn.body.type === "BlockStatement" ? returns(fn.body).map(node => node.argument) : [fn.body]) contextualize(value, wanted);
  }
  // A function called where it is written, as in `value |> (x => ...)`, takes what it is given.
  const callees = calls.map(node => { let callee = node.callee; while (callee.type === "ParenthesizedExpression") callee = callee.expression; return [callee, node]; });
  for (const [callee, node] of callees.filter(([callee]) => ["ArrowFunctionExpression", "FunctionExpression"].includes(callee.type)).sort(([left], [right]) => left.start - right.start)) {
    if (node.arguments.some(argument => argument.type === "SpreadElement")) continue;
    callee.params.forEach((param, index) => { if (!param.typeAnnotation && !["RestElement", "AssignmentPattern"].includes(param.type) && node.arguments[index]) annotate(param, widen(infer(node.arguments[index]))); });
  }
  // Reading a call's signature also tells its callbacks the types of their parameters.
  for (const node of calls) calledSignature(calleeOf(node), node);
  nodes.forEach(node => {
    if (node.type === "ForOfStatement") {
      let element = elementOf(infer(node.right));
      if (node.await) element = unwrap(element);
      if (node.id.typeAnnotation) check(typeOf(node.id.typeAnnotation), element, node.right);
      else annotate(node.id, element);
    }
    if (node.type === "ForInStatement") annotate(node.id, STRING);
  });
  for (const node of assignments) if (node.left.type === "Identifier" && annotated.has(analysis.resolved.get(node.left))) contextualize(node.right, annotated.get(analysis.resolved.get(node.left)));
  for (const owner of owners) flow(owner, new Map());
  // A case test is compared against the discriminant, never assigned to it, so
  // either direction fitting is enough. `case "s"` on a number matches nothing
  // and is almost always a typo, so it is reported rather than left silent.
  if (strictTypes) nodes.forEach(node => {
    if (node.type !== "SwitchStatement") return;
    const discriminant = infer(node.discriminant);
    if (discriminant.kind === "unknown") return;
    for (const clause of node.cases) {
      if (!clause.test) continue;
      const test = infer(clause.test);
      if (test.kind === "unknown") continue;
      if (!accepts(discriminant, test, false) && !accepts(test, discriminant, false)) {
        fail(`Case ${describe(test)} can never match ${describe(discriminant)}`, clause.test);
      }
    }
  });
  const written = node => program.source.slice(node.start, node.end).trim();
  if (strictTypes) nodes.forEach(node => {
    if (node.type === "ForOfStatement") {
      const value = infer(node.right);
      if (known(value) && !iterated(value)) fail(`${describe(value)} cannot be looped over`, node.right);
    }
    if (node.type !== "MemberExpression") return;
    const receiver = before(node.object, new Set()).type;
    if (receiver.kind === "never" && known(infer(node.object))) fail(`Nothing can be '${written(node.object)}' here; every case is already handled`, node.object);
    if (parts(receiver).some(value => value.kind === "unknown" || !node.optional && ["null", "undefined"].includes(value.kind))) fail("Property access requires a non-null, known value; narrow it first", node.object);
    if (node.computed && node.property.type !== "Literal" || node.property.name?.startsWith("#")) return;
    const key = String(node.computed ? node.property.value : node.property.name);
    const value = node.optional ? withoutNullish(receiver) : receiver;
    // Positions past the end of a list are a question of its length, not of its type.
    if (["array", "string"].includes(primitive(value).kind) && /^\d+$/.test(key)) return;
    const lacking = parts(value).find(part => member(part, key) === null);
    if (lacking) fail(`'${key}' does not exist on ${describe(lacking)}`, node.property);
  });
  const numeric = value => ["number", "bigint"].includes(value.kind);
  for (const node of operations) {
    if (node.type === "BinaryExpression" && node.operator === "in") {
      const value = primitive(infer(node.right));
      if (SCALARS.has(value.kind) || ["null", "undefined"].includes(value.kind)) fail(`'in' looks for a property of an object, not of ${describe(value)}`, node.right);
      continue;
    }
    if (!strictTypes) continue;
    if (node.type === "UnaryExpression") continue;
    const [left, right] = [node.left, node.right].map(side => primitive(infer(side)));
    const sides = [[left, node.left], [right, node.right]];
    const vague = value => !known(value) || ["parameter", "deferred", "never", "intersection"].includes(value.kind);
    if (node.operator === "instanceof") continue;
    if (["===", "!=="].includes(node.operator)) {
      const [one, two] = [infer(node.left), infer(node.right)];
      if (!algebra.comparable(one, two)) fail(`${describe(one)} and ${describe(two)} can never be equal`, node);
      continue;
    }
    const joins = node.operator === "+" && sides.some(([value]) => parts(value).every(part => primitive(part).kind === "string"));
    for (const [value, side] of sides) if (!vague(value)) {
      if (parts(value).some(part => ["null", "undefined"].includes(part.kind)) && !joins) fail(`'${node.operator}' is given ${describe(value)}; narrow it first`, side);
      if (joins && scalarOf(value) === "symbol") fail("A symbol cannot be joined to text", side);
    }
    if (joins || sides.some(([value]) => vague(value))) continue;
    if (["<", "<=", ">", ">="].includes(node.operator)) {
      const kinds = sides.map(([value]) => [...new Set(parts(value).map(part => primitive(part).kind))]);
      const same = kinds[0].length === 1 && kinds[1].length === 1 && kinds[0][0] === kinds[1][0] && !["boolean", "object", "symbol"].includes(kinds[0][0]);
      if (!same && !kinds.flat().every(kind => kind === "number" || kind === "bigint")) fail(`'${node.operator}' cannot order ${describe(left)} and ${describe(right)}`, node);
      continue;
    }
    for (const [value, side] of sides) if (!parts(value).every(part => numeric(primitive(part)))) {
      fail(node.operator === "+" ? `'+' cannot add ${describe(left)} and ${describe(right)}` : `'${node.operator}' needs a number, not ${describe(value)}`, node.operator === "+" ? node : side);
    }
    if (new Set(sides.flatMap(([value]) => parts(value).map(part => primitive(part).kind))).size > 1) fail(`'${node.operator}' cannot mix number and bigint`, node);
  }
  for (const node of empty) {
    const binding = declared.get(node.id);
    if (annotated.has(binding) && !accepts(annotated.get(binding), UNDEFINED, true)) checkAssigned(node, binding);
  }
  for (const node of variables) if (node.id.typeAnnotation) expect(typeOf(node.id.typeAnnotation), node.init);
  for (const [pattern, wanted] of patternDefaults) expect(wanted, pattern.right);
  nodes.forEach(node => {
    if (node.type === "CastExpression" && node.operator === "satisfies") expect(typeOf(node.castType), node.expression);
    if (node.type === "PropertyDefinition" && node.value && node.typeAnnotation) expect(typeOf(node.typeAnnotation), node.value);
    if (node.type === "AssignmentPattern" && node.typeAnnotation) expect(typeOf(node.typeAnnotation), node.right);
    if (node.type === "RestElement" && node.typeAnnotation && !["array", "tuple", "any", "parameter", "deferred"].includes(typeOf(node.typeAnnotation).kind)) fail("Rest parameters require an array type", node);
  });
  // The type of an expression as far as somebody wrote it down, or null. What infer() makes
  // of an unannotated variable is a guess, as anything may be assigned to it later.
  function declaredType(node, seen = new Set()) {
    if (!node) return null;
    if (seen.has(node)) { cycles++; return NEVER; }
    if (declaredTypes.has(node)) return declaredTypes.get(node);
    const cut = cycles;
    const type = readDeclared(node, new Set(seen).add(node));
    if (cycles === cut || !seen.size) declaredTypes.set(node, type);
    return type;
  }
  function readDeclared(node, seen) {
    const all = nodes => { const types = nodes.map(child => declaredType(child, seen)); return types.length && types.every(Boolean) ? merge(types) : null; };
    switch (node.type) {
      case "ParenthesizedExpression": return declaredType(node.expression, seen);
      case "CastExpression": {
        if (node.operator === "as") return typeOf(node.castType);
        const type = declaredType(node.expression, seen);
        return type && node.operator === "!" ? withoutNullish(type) : type;
      }
      case "ContractExpression": return typeOf(node.typeAnnotation);
      case "Literal": case "TemplateLiteral": case "BinaryExpression": case "UnaryExpression": case "UpdateExpression": case "RangeExpression": return infer(node);
      // Its elements may be replaced by anything.
      case "ArrayExpression": return { kind: "array", element: UNKNOWN };
      case "ConditionalExpression": return all([node.consequent, node.alternate]);
      case "LogicalExpression": return all([node.left, node.right]);
      case "MatchExpression": return node.arms.some(arm => arm.body.type === "BlockStatement") ? null : all(node.arms.filter(arm => arm.body.type !== "ThrowStatement").map(arm => arm.body));
      case "PropagateExpression": return declaredType(node.argument, seen) && infer(node);
      case "ThisExpression": case "NewExpression": return infer(node);
      case "Identifier": {
        const binding = analysis.resolved.get(node);
        if (!binding || ["global", "external"].includes(binding.kind)) return null;
        if (explicit.has(binding)) return infer(node);
        const declaration = analysis.declarations.get(binding);
        if (declaration?.type === "MatchBinding") return declaredType(declaration.match.subject, seen) && infer(node);
        return all(analysis.sourcesOf(binding));
      }
      case "MemberExpression": {
        const object = declaredType(node.object, seen);
        if (!object) return null;
        // Made by the analysis: an element of what is looped over, without saying which.
        if (!node.property) return iterated(withoutNullish(object)) ?? null;
        const key = node.computed ? node.property.type === "Literal" ? node.property.value : null : node.property.name;
        if (key === null) return infer(node.property).kind === "number" ? iterated(withoutNullish(object)) : null;
        const holder = withoutNullish(object);
        if (parts(holder).some(part => ["instance", "constructor"].includes(part.kind) && !classMember(part, key)?.typeAnnotation)) return null;
        return member(holder, key);
      }
      case "CallExpression": {
        const fns = analysis.calledFunctions(node.callee);
        if (fns.length) {
          const results = fns.map(fn => fn.returnType ? infer(node) : fn.async || fn.generator ? null : all(analysis.returnValues(fn)));
          return results.every(Boolean) ? merge(results) : null;
        }
        const callee = declaredType(node.callee, seen);
        if (!callee) return null;
        // What a generic method gives depends on what it is passed.
        const generic = parts(callee).some(part => (part.signatures ?? [part]).some(one => one.typeParameters?.length));
        const given = argument => FUNCTIONS.has(argument.type) ? all(analysis.returnValues(argument)) : declaredType(argument, seen);
        return !generic || node.arguments.every(given) ? infer(node) : null;
      }
      default: return null;
    }
  }
  function writtenKind(node) {
    const type = declaredType(node);
    if (!type) return null;
    const kinds = new Set(parts(type).filter(part => !["null", "undefined", "never"].includes(part.kind)).map(part => {
      if (part.kind === "intersection" && part.distinct) part = part.distinct;
      if (part.kind === "parameter") part = constraint(part);
      if (part.kind === "tuple") return "array";
      if (part.kind === "builtin") return { Map: "map", ReadonlyMap: "map", Set: "set", ReadonlySet: "set" }[part.name] ?? null;
      return ["array", "string", "number"].includes(scalarOf(part)) ? scalarOf(part) : null;
    }));
    return kinds.size === 1 ? [...kinds][0] : null;
  }
  // What a class says about itself: that it implements an interface, overrides a
  // member of its base or leaves some to the classes that extend it.
  function checkClasses() {
    for (const declaration of analysis.classes) {
      const self = classType(declaration);
      const base = baseType(self);
      for (const item of membersOf(declaration)) {
        if (!item.key || item.kind === "constructor") continue;
        const { name } = item.key;
        const inherited = base && !name.startsWith("#") ? classMember({ ...base, kind: item.static ? "constructor" : "instance" }, name) : null;
        if (item.override && declaration.superClass && base && !inherited) fail(`'${name}' overrides nothing: ${base.name} has no such member`, item.key);
        if (item.override && !declaration.superClass) fail(`'${name}' overrides nothing: the class extends none`, item.key);
        if (inherited && !item.static && (item.override || inherited.abstract)) {
          const [wanted, given] = [member(base, name), member(self, name)];
          if (wanted && given && !accepts(wanted, given, strictTypes)) fail(`'${name}' does not match the one it overrides: expected ${describe(wanted.kind === "function" ? signatureOf(wanted.node, new Set(), wanted.receiver) : wanted)}, received ${describe(given.kind === "function" ? signatureOf(given.node, new Set(), given.receiver) : given)}`, item.key);
        }
      }
      if (!declaration.abstract) {
        for (let current = declaration; current; current = analysis.baseOf(current)) for (const item of current.abstractMembers ?? []) {
          if (classMember(self, item.key.name)?.abstract) fail(`Class '${self.name}' must provide '${item.key.name}', which ${current.id?.name ?? "its base"} leaves abstract`, declaration.id ?? declaration);
        }
      }
      for (const annotation of declaration.implements ?? []) {
        const wanted = typeOf(annotation);
        if (wanted.kind !== "object" && wanted.kind !== "intersection" && wanted.kind !== "instance") fail("A class implements an interface or object type", annotation);
        for (const [name, type] of Object.entries(wanted.properties ?? {})) {
          const given = member(self, name);
          if (!given && !wanted.optional?.[name]) fail(`Class '${self.name}' lacks '${name}', which ${describe(wanted, new Set([]))} requires`.replace(/, which \{.*\} requires$/, `, which '${annotation.value.name ?? "its interface"}' requires`), declaration.id ?? declaration);
          if (given && !accepts(type, given, strictTypes)) fail(`'${name}' of class '${self.name}' does not fit '${annotation.value.name ?? "its interface"}': expected ${describe(type)}, received ${describe(given.kind === "function" ? signatureOf(given.node, new Set(), given.receiver) : given)}`, classMember(self, name)?.key ?? declaration);
        }
        if (wanted.kind !== "object" && !accepts(wanted, self, strictTypes)) fail(`Class '${self.name}' does not fit ${describe(wanted)}`, declaration.id ?? declaration);
      }
    }
  }
  // `let x: number` promises a number, so every read must come after an assignment
  // on every path. Reads inside nested functions are taken to run later.
  function checkAssigned(declaration, binding) {
    // States: true once assigned, false until then, null where control never arrives.
    const both = (left, right) => left === null ? right : right === null ? left : left && right;
    const targets = [];
    let label = null;
    function read(node, state) {
      if (state !== false || !node?.type || node.type === "TypeAnnotation" || ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "MethodDefinition"].includes(node.type)) return;
      if (node.type === "Identifier" && analysis.resolved.get(node) === binding) {
        throw new NiralScriptError("NRS074", `'${binding.name}' is read before it has a value`, sourceLocation(program, node));
      }
      if (node.type === "MatchExpression") { runMatch(node, state); return; }
      for (const [key, value] of Object.entries(node)) {
        if (["key", "source"].includes(key)) continue;
        for (const child of Array.isArray(value) ? value : [value]) read(child, state);
      }
    }
    function runMatch(node, state) {
      read(node.subject, state);
      return node.arms.reduce((found, arm) => {
        read(arm.guard, state);
        if (["BlockStatement", "ThrowStatement"].includes(arm.body.type)) return both(found, run(arm.body, state));
        read(arm.body, state);
        return both(found, state);
      }, null);
    }
    const sequence = (nodes, state) => nodes.reduce((current, node) => run(node, current), state);
    // Runs a loop or switch body, collecting the states at its breaks and continues.
    function within(node, body) {
      const target = { loop: node.type !== "SwitchStatement", label, breaks: null, continues: null };
      label = null;
      targets.push(target);
      const end = body(target);
      targets.pop();
      return [end, target];
    }
    function run(node, state) {
      if (!node || state === null) return state;
      switch (node.type) {
        case "VariableDeclaration":
          if (node === declaration) return false;
          read(node.init, state); read(node.id, state);
          return state;
        case "AssignmentStatement": {
          const writes = node.operator === "=" && assignmentTargets(node.left).some(leaf => analysis.resolved.get(leaf) === binding);
          if (!writes) read(node.left, state);
          read(node.right, state);
          return writes || state;
        }
        case "ReturnStatement":
        case "ThrowStatement": read(node.argument, state); return null;
        case "BreakStatement":
        case "ContinueStatement": {
          const isBreak = node.type === "BreakStatement";
          const target = targets.findLast(target => node.label ? target.label === node.label.name : isBreak || target.loop);
          const key = isBreak ? "breaks" : "continues";
          target[key] = both(target[key], state);
          return null;
        }
        case "Program":
        case "BlockStatement":
        case "StatementList": return sequence(node.body, state);
        case "LabeledStatement": label = node.label.name; return run(node.body, state);
        case "IfStatement":
          read(node.test, state);
          return both(run(node.consequent, state), node.alternate ? run(node.alternate, state) : state);
        case "WhileStatement": {
          read(node.test, state);
          const [, target] = within(node, () => run(node.body, state));
          return both(node.test.value === true ? null : state, target.breaks);
        }
        case "DoWhileStatement": {
          const [end, target] = within(node, () => run(node.body, state));
          const tested = both(end, target.continues);
          read(node.test, tested);
          return both(node.test.value === true ? null : tested, target.breaks);
        }
        case "ForStatement": {
          const entry = run(node.init, state);
          read(node.test, entry);
          const [end, target] = within(node, () => run(node.body, entry));
          run(node.update, both(end, target.continues));
          return both(node.test ? entry : null, target.breaks);
        }
        case "ForOfStatement":
        case "ForInStatement": {
          read(node.right, state);
          const [, target] = within(node, () => run(node.body, state));
          return both(state, target.breaks);
        }
        case "SwitchStatement": {
          read(node.discriminant, state);
          for (const clause of node.cases) read(clause.test, state);
          const [end, target] = within(node, () => node.cases.reduce((previous, clause) => sequence(clause.body, both(state, previous)), null));
          const complete = node.cases.some(clause => !clause.test) || uncovered(node)?.length === 0;
          return both(both(end, target.breaks), complete ? null : state);
        }
        case "TryStatement": {
          const end = both(run(node.block, state), node.handler ? run(node.handler.body, state) : null);
          const after = node.finalizer ? run(node.finalizer, state) : state;
          return after === null || end === null ? null : after || end;
        }
        case "ExpressionStatement": if (node.expression.type === "MatchExpression") return runMatch(node.expression, state); read(node, state); return state;
        case "FunctionDeclaration": return state;
        default: read(node, state); return state;
      }
    }
    run(binding.scope.owner ?? ownerOf(declaration), true);
  }
  // Destructuring assignment writes existing bindings, so each leaf is checked against its projection.
  function checkPatternTargets(pattern, value, origin) {
    if (pattern.type === "ArrayPattern") {
      pattern.elements.forEach((item, index) => {
        if (item) checkPatternTargets(item, item.type === "RestElement" ? value : property(value, index), origin);
      });
      return;
    }
    if (pattern.type === "ObjectPattern") {
      pattern.properties.forEach(item => checkPatternTargets(item.value, property(value, item.key.name ?? item.key.value), origin));
      return;
    }
    if (pattern.type === "RestElement") return checkPatternTargets(pattern.argument, value, origin);
    if (contracted(pattern)) check(assignmentType(pattern), value, origin);
  }

  function assignmentType(node) {
    if (node.type === "Identifier") return annotated.get(analysis.resolved.get(node)) ?? infer(node);
    if (node.type === "ParenthesizedExpression") return assignmentType(node.expression);
    if (node.type === "CastExpression" && node.operator === "!") return withoutNullish(assignmentType(node.expression));
    if (node.type === "MemberExpression") {
      const receiver = assignmentType(node.object);
      if (node.computed) { const index = infer(node.property); return index.kind === "literal" ? property(receiver, index.value) : atKey(receiver, index); }
      return property(receiver, node.property.name);
    }
    return infer(node);
  }
  // Why a property may not be assigned, when its type says so.
  function readonlyReason(node) {
    const receiver = assignmentType(node.object);
    const index = node.computed ? infer(node.property) : literal(node.property.name);
    const key = index.kind === "literal" ? String(index.value) : null;
    for (const part of parts(receiver)) {
      if (["array", "tuple"].includes(part.kind) && part.readonly && (key === null || /^\d+$/.test(key))) return `${describe(part)} cannot be changed`;
      if (part.kind === "object" && (key !== null && part.readonly?.[key] || part.indexReadonly && !Object.hasOwn(part.properties, key))) return `'${key ?? "[key]"}' is readonly`;
      if (["instance", "constructor"].includes(part.kind) && key !== null) {
        const field = classMember(part, key);
        const context = node.object.type === "ThisExpression" ? analysis.classContexts.get(node.object) : null;
        if (field?.readonly && !(context && ["constructor", undefined].includes(context.member.kind) && analysis.classContexts.get(field)?.declaration === context.declaration)) return `'${key}' is readonly`;
      }
      const described = strictTypes && key !== null && !["object", "instance", "constructor"].includes(part.kind) ? libraryName(part) : null;
      if (described && libraryMember(described, key)?.readonly) return `'${key}' is readonly`;
    }
    return null;
  }
  for (const node of assignments) {
    if (["ArrayPattern", "ObjectPattern"].includes(node.left.type)) {
      checkPatternTargets(node.left, infer(node.right), node.right);
      continue;
    }
    const expected = assignmentType(node.left);
    if (node.left.type === "MemberExpression") { const reason = readonlyReason(node.left); if (reason) fail(`Cannot assign: ${reason}`, node.left); }
    contextualize(node.right, expected);
    let actual = inferAs(node.right, expected);
    if (node.update) actual = { kind: "number" };
    else if (node.operator === "delete") {
      if ((strictTypes || contracted(node.left)) && !["unknown", "any"].includes(expected.kind) && !accepts(expected, UNDEFINED, strictTypes)) fail(`delete needs an optional property; this one is always ${describe(expected)}`, node.left);
      continue;
    } else if (["??=", "||=", "&&="].includes(node.operator)) { /* assigns the right side as it is */ }
    else if (node.operator === "+=") actual = [expected, actual].some(value => primitive(value).kind === "string") ? STRING : primitive(expected).kind === "bigint" ? { kind: "bigint" } : NUMBER;
    else if (node.operator !== "=") actual = expected.kind === "bigint" ? { kind: "bigint" } : { kind: "number" };
    if (node.left.type === "MemberExpression") {
      const receiver = infer(node.left.object);
      if (["instance", "constructor"].includes(receiver.kind)) {
        const key = node.left.computed ? node.left.property.value : node.left.property.name;
        const member = classMember(receiver, key);
        const setter = member && analysis.classContexts.get(member).declaration.members.find(candidate => candidate.static === member.static && candidate.key?.name === key && candidate.kind === "set");
        if (member?.kind === "get" && !setter) fail("Cannot assign to a getter-only property", node.left);
        if (member?.type === "MethodDefinition" && !["get", "set"].includes(member.kind)) fail("Cannot replace a statically checked class method", node.left);
        if (setter?.params[0].typeAnnotation && node.operator === "=") {
          let owner = receiver;
          while (owner.classId !== analysis.classContexts.get(setter).declaration.start) owner = baseType(owner);
          check(substitute(typeOf(setter.params[0].typeAnnotation), classSubstitutions(owner)), actual, node.right);
        } else check(expected, actual, node.right);
        continue;
      }
    }
    if (contracted(node.left)) check(expected, actual, node.right);
  }
  for (const node of calls) {
    let target = node.callee;
    while (target.type === "ParenthesizedExpression") target = target.expression;
    if (target.type === "MemberExpression" && contracted(target.object)) {
      const method = target.computed ? target.property.type === "Literal" ? target.property.value : null : target.property.name;
      const receiver = infer(target.object);
      const members = receiver.kind === "union" ? receiver.members : [receiver];
      for (const member of members) {
        if (member.kind !== "array" || !["push", "unshift", "splice", "fill"].includes(method)) continue;
        const args = flattenArguments(node.arguments);
        if (["splice", "fill"].includes(method) && !args.length) fail(`Array ${method} requires at least one argument`, node);
        if (method === "fill" && args.length > 3) fail("Array fill accepts at most three arguments", node);
        args.forEach((argument, index) => {
          if (argument.type === "SpreadElement" && (method === "fill" || method === "splice" && index < 2)) fail("Dynamic spread cannot fill fixed typed arguments", argument);
          let expected = member.element;
          if (method === "splice" && index === 0) expected = { kind: "number" };
          if (method === "splice" && index === 1 || method === "fill" && index > 0) expected = merge([{ kind: "number" }, UNDEFINED]);
          check(expected, infer(argument), argument);
        });
      }
    }
    const found = node.callee.type === "Super" ? calleeOf(node) : before(node.callee, new Set()).type;
    let callee = node.optional ? withoutNullish(found) : found;
    if (callee.kind === "union") {
      const part = strictTypes && callee.members.find(part => known(part) && !["function", "signature", "overloads", "constructor", "construct", "parameter", "deferred", "intersection", "builtin"].includes(part.kind));
      if (part && !node.template) fail(`This may be ${describe(part)}, which cannot be called`, node.callee);
      if (callee.members.every(part => part.kind === "constructor")) for (const part of callee.members) if (classById(part.classId).abstract) fail(`'${part.name}' is abstract; construct a class that extends it`, node.callee);
      callee = eitherSignature(callee, new Set());
    }
    const constructs = callee.kind === "construct" || callee.kind === "overloads" && callee.signatures[0].kind === "construct" || callee.kind === "constructor";
    if (node.type === "NewExpression") {
      if (!constructs && known(callee) && !["parameter", "deferred", "intersection", "union"].includes(callee.kind)) fail("new requires a class constructor", node.callee);
      if (callee.kind === "constructor" && classById(callee.classId).abstract) fail(`'${callee.name}' is abstract; construct a class that extends it`, node.callee);
    } else if (constructs && node.callee.type !== "Super") fail("Class constructors must be invoked with new", node.callee);
    if (node.callee.type === "MemberExpression" && ["instance", "constructor"].includes(infer(node.callee.object).kind) && !["function", "signature", "overloads", "constructor", "construct", "unknown", "any", "union"].includes(callee.kind)) fail("Class member is not callable", node.callee);
    if (strictTypes && known(callee) && !node.template && !["function", "signature", "overloads", "constructor", "construct", "parameter", "deferred", "intersection", "never", "union", "builtin"].includes(callee.kind)) fail(`${describe(callee)} cannot be called`, node.callee);
    const contract = calledSignature(callee, node, new Set(), true);
    if (!contract || contract.library && !strictTypes) continue;
    const argumentsList = flattenArguments(node.arguments);
    const typed = contract.params.some(param => param.value.kind !== "unknown" && !(param.rest && param.value.element?.kind === "unknown"));
    const { most } = algebra.arity(contract);
    argumentsList.forEach((argument, index) => {
      if (!typed || argument.type !== "SpreadElement") return;
      const list = infer(argument.argument);
      if (list.kind === "tuple" || contract.params.at(-1)?.rest && index >= contract.params.length - 1) return;
      fail("Dynamic spread requires a rest parameter after all fixed arguments", argument);
    });
    // A spread pair fills two places, so places are counted by what is spread.
    const given = argumentsList.flatMap(argument => {
      if (argument.type !== "SpreadElement") return [{ argument }];
      const list = infer(argument.argument);
      return list.kind === "tuple" ? list.elements.map((_, index) => ({ argument, type: algebra.at(list, index) })) : [{ argument, type: elementOf(list) }];
    });
    const last = contract.params.at(-1);
    for (let index = 0; index < Math.max(given.length, contract.params.length - (last?.rest ? 1 : 0)); index++) {
      const wanted = algebra.parameterAt(contract, index);
      if (!wanted || wanted.kind === "unknown") continue;
      const place = given[index];
      if (!place && contract.params[index]?.optional) continue;
      const actual = place ? place.type ?? inferAs(place.argument, wanted) : UNDEFINED;
      check(contract.params[index]?.optional && actual.kind !== "undefined" && !parts(actual).some(part => part.kind === "undefined") ? withoutUndefined(wanted) : wanted, actual, place?.argument ?? node);
    }
    if (last?.rest && last.value.kind === "tuple" && given.length < algebra.arity(contract).required) fail(`Expected ${algebra.arity(contract).required} arguments, received ${given.length}`, node);
    if (typed && given.length > most) fail("Too many arguments for the annotated function", node);
  }
  for (const fn of functions) {
    if (!fn.returnType && !contextualResults.has(fn)) continue;
    let expected = fn.returnType ? typeOf(fn.returnType) : contextualResults.get(fn);
    if (fn.generator) {
      if (!fn.returnType) continue;
      if (expected.kind !== "iterator" || !!expected.async !== !!fn.async) fail(`A${fn.async ? "n async" : ""} generator returns ${fn.async ? "AsyncIterable" : "Iterable"}<T>`, fn.returnType);
      for (const node of yields(fn.body)) if (node.delegate || !node.argument) check(expected.element, yielded(node), node); else expect(expected.element, node.argument, node);
      continue;
    }
    if (!fn.returnType && expected.kind === "void") continue;
    if (fn.async) {
      if (expected.kind !== "promise") fail("Async return annotations require Promise<T>", fn.returnType ?? fn);
      expected = unwrap(expected);
    }
    const values = fn.body.type === "BlockStatement" ? returns(fn.body).map(node => node.argument) : [fn.body];
    // A callback that does not say what it returns may return more than is asked for.
    const verify = fn.returnType ? check : fits;
    if (fn.body.type === "BlockStatement") for (const node of attempts(fn.body)) for (const part of parts(infer(node.argument)).filter(fails)) if (!accepts(expected, part, strictTypes)) fail(`? may return ${describe(part)} here, but the function gives ${describe(expected)}`, node);
    for (const value of values) verify(expected, fn.async ? unwrap(inferAs(value, expected)) : inferAs(value, expected), value ?? fn.returnType ?? fn);
    if (fn.body.type === "BlockStatement" && !terminates(fn.body) && !accepts(expected, UNDEFINED, strictTypes)) {
      fail(`Expected ${describe(expected)}, received undefined${missingCases(fn)}`, fn.returnType ?? fn);
    }
  }

  for (const node of analysis.matches) checkMatch(node);
  if (strictTypes) nodes.forEach(node => {
    if (node.type === "RangeExpression") for (const side of [node.left, node.right]) { const value = infer(side); if (!parts(value).every(part => primitive(part).kind === "number" || part.kind === "any")) fail(`A range goes from one number to another, not ${describe(value)}`, side); }
    if (node.type === "PropagateExpression") { const value = infer(node.argument); if (known(value) && !parts(value).some(part => fails(part) || !known(part))) fail(`? needs a value that can fail: one that may be null, undefined, an Err or a None, not ${describe(value)}`, node.argument); }
  });
  analysis.writtenKind = writtenKind;
  checkClasses();
  checkTaint(program, analysis, { annotated, calls, taintSources: new Set(taintSources), taintExportedParams });
}

// A call that strips taint: contract<T>(x) validates; sanitize/trust/escape explicitly launder.
// escape() is the HTML-escaping launder for the XSS sinks; sanitize/trust are generic.
const LAUNDER_CALLS = new Set(["sanitize", "trust", "escape"]);
// Dangerous member-call sinks keyed by receiver.method; value is the injectable argument index.
const TAINT_SINKS = new Map([["sql.query", 0]]);
// Dangerous bare-identifier call sinks (raw HTML emitters that bypass escaping → XSS).
// Methods that keep what they are given.
const STORES = new Set(["push", "unshift", "splice", "fill", "set", "add", "append"]);
const FLOWS = new Set(["MatchExpression", "AssignmentStatement", "AssignmentExpression", "AssignmentPattern", "ForOfStatement", "ForInStatement", "TryStatement", "CallExpression", "NewExpression", "FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "MethodDefinition"]);
const HTML_SINKS = new Map([["html", 0], ["raw", 0], ["unsafeHTML", 0], ["renderHTML", 0]]);

// Compile-enforced taint tracking: untrusted data may not reach a dangerous sink unless
// laundered through contract<T>(), sanitize() or trust(). A value is untrusted when it is
// annotated tainted<T>, or when its binding kind is a configured taint source (e.g. "input"
// for request-bound data, marked by the Niral framework). When taintExportedParams is set,
// the parameters of every exported function are untrusted too — in a Niral <server> block an
// exported function is an RPC whose arguments come straight from the network. Raises NRS090.
function checkTaint(program, analysis, { annotated, calls, taintSources = new Set(), taintExportedParams = false }) {
  if (!taintSources.size && !taintExportedParams && ![...annotated.values()].some(value => value?.tainted)) return;
  const taintFail = (message, node) => { throw new NiralScriptError("NRS090", message, sourceLocation(program, node)); };
  const { resolved, declarations } = analysis;
  const bare = node => { while (["ParenthesizedExpression", "CastExpression"].includes(node?.type)) node = node.expression; return node; };
  const bindingOf = node => { let binding = resolved.get(node); while (binding?.reexport) binding = binding.reexport; return binding; };
  // An ambient helper such as sql or sanitize, never a user binding that shadows the name.
  const isAmbient = node => { const binding = resolved.get(node); return !binding || binding.kind === "global"; };

  function launders(node) {
    if (node.type === "ContractExpression") return true;
    if (node.type !== "CallExpression") return false;
    const callee = bare(node.callee);
    return callee.type === "Identifier" && LAUNDER_CALLS.has(callee.name) && isAmbient(callee);
  }

  // Everything a tainted value has been seen to flow into. It only ever grows, and the
  // rules below run over the program until it stops growing.
  const taintedBindings = new Set(analysis.bindings.filter(binding => annotated.get(binding)?.tainted || taintSources.has(binding.kind)));
  const taintedFields = new Set();
  const throwing = new Set();
  let changed = false;
  const mark = (set, value) => { if (value && !set.has(value)) { set.add(value); changed = true; } };

  // A parameter binding belongs to a pattern when its declaration site is spanned by it;
  // this also covers destructured params like ({ id }) or ([first]).
  const bindingsIn = new Map();
  function markPattern(pattern) {
    if (!pattern) return;
    if (!bindingsIn.has(pattern)) bindingsIn.set(pattern, analysis.bindings.filter(binding => binding.id.start >= pattern.start && binding.id.end <= pattern.end && isNamedBy(pattern, binding.id)));
    for (const binding of bindingsIn.get(pattern)) mark(taintedBindings, binding);
  }
  // A name inside a default value, as in (a = x => x), is not one the pattern declares.
  function isNamedBy(pattern, id) {
    if (!pattern) return false;
    if (pattern.type === "AssignmentPattern") return isNamedBy(pattern.left, id);
    if (pattern.type === "RestElement") return isNamedBy(pattern.argument, id);
    if (pattern.type === "ArrayPattern") return pattern.elements.some(element => isNamedBy(element, id));
    if (pattern.type === "ObjectPattern") return pattern.properties.some(property => isNamedBy(property.value ?? property.argument, id));
    return pattern === id;
  }

  // The function an expression names, when that is plain to see.
  function functionOf(node) {
    node = bare(analysis.namespaced(bare(node)));
    if (FUNCTIONS.has(node?.type)) return node;
    if (node?.type === "MemberExpression") { const member = analysis.memberOf(node); return FUNCTIONS.has(member?.type) ? member : FUNCTIONS.has(member?.value?.type) ? member.value : null; }
    if (node?.type !== "Identifier") return null;
    const binding = bindingOf(node);
    const declaration = declarations.get(binding);
    if (FUNCTIONS.has(declaration?.type)) return declaration;
    return binding?.kind === "const" && !binding.path?.length && FUNCTIONS.has(bare(declaration?.init)?.type) ? bare(declaration.init) : null;
  }
  // What a function gives back, not looking into functions inside it.
  const given = new Map();
  function results(fn) {
    if (given.has(fn)) return given.get(fn);
    const found = [];
    const visit = node => {
      if (!node?.type || node !== fn && (FUNCTIONS.has(node.type) || node.type === "TypeAnnotation")) return;
      if (["ReturnStatement", "YieldExpression", "PropagateExpression"].includes(node.type) && node.argument) found.push(node.argument);
      for (const key in node) {
        if (SKIPPED_KEYS.has(key) || UNRUN_KEYS.has(key)) continue;
        const value = node[key];
        if (Array.isArray(value)) value.forEach(visit); else if (value?.type) visit(value);
      }
    };
    if (fn.body && fn.body.type !== "BlockStatement") found.push(fn.body);
    else visit(fn);
    given.set(fn, found);
    return found;
  }

  // Exported functions in a <server> block are RPCs: their arguments arrive from the network,
  // so every parameter binding is untrusted. `load` is the SSR data loader, not an RPC, so it
  // is exempt (its arguments are framework-controlled: params, locals).
  if (taintExportedParams) {
    const expose = (fn, name) => { if (fn && name !== "load") for (const param of fn.params) markPattern(param); };
    for (const node of program.body ?? []) {
      if (node.type === "FunctionDeclaration" && (node.exported || node.exportDefault)) expose(node, node.exportDefault ? "default" : node.id?.name);
      else if (node.type === "VariableDeclaration" && (node.exported || node.exportDefault) && node.id?.type === "Identifier") expose(functionOf(node.init), node.id.name);
      else if (node.type === "ExportNamedDeclaration") for (const specifier of node.specifiers) expose(exportedFunction(specifier), specifier.local.name);
    }
  }
  // An export list names a binding of the module itself, or one from the module it re-exports.
  function exportedFunction(specifier) {
    let binding = analysis.imports.get(specifier)?.binding ?? analysis.importedBinding(specifier.imported.name, program);
    while (binding?.reexport) binding = binding.reexport;
    const declaration = declarations.get(binding);
    return FUNCTIONS.has(declaration?.type) ? declaration : functionOf(declaration?.init);
  }

  // Conservative (default-taint-on-contact) propagation: a value is tainted when it is
  // derived from any tainted operand, unless it passes through an explicit launder. Only
  // literals, pure constants and laundered results are trusted. This errs toward false
  // positives (which are fixed by laundering) rather than silent bypasses. A function counts
  // as tainted when what it gives back is.
  function tainted(node) {
    switch (node?.type) {
      case "ParenthesizedExpression": case "CastExpression": return tainted(node.expression);
      case "SequenceExpression": return tainted(node.expressions.at(-1));
      case "TemplateLiteral": return node.expressions.some(tainted);
      case "BinaryExpression": case "LogicalExpression": case "RangeExpression": return tainted(node.left) || tainted(node.right);
      case "MatchExpression": return node.arms.some(arm => tainted(arm.body));
      case "ConditionalExpression": return tainted(node.consequent) || tainted(node.alternate);
      case "UpdateExpression": return tainted(node.statement.left);
      case "UnaryExpression": case "PropagateExpression": case "AwaitExpression": case "YieldExpression": case "SpreadElement": return tainted(node.argument);
      case "MemberExpression": if (analysis.namespaced(node) !== node) return tainted(analysis.namespaced(node)); return tainted(node.object) || taintedFields.has(fieldOf(node)) || taintedMember(node);
      case "ArrayExpression": return node.elements.some(tainted);
      case "ObjectExpression": return node.properties.some(property => tainted(property.value ?? property.argument) || tainted(property.computed));
      // A non-laundering call carries taint out when its receiver or any argument is tainted.
      case "CallExpression": case "NewExpression": return !launders(node) && (tainted(node.callee) || node.arguments.some(tainted));
      case "Identifier": return taintedBindings.has(bindingOf(node));
      case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression": case "MethodDefinition": return results(node).some(tainted);
      default: return false;
    }
  }
  const nameOf = node => node.computed ? node.property?.value : node.property?.name;
  function fieldOf(node) {
    const owner = analysis.classOf(node.object);
    return owner && nameOf(node) !== undefined ? `${owner.start}.${nameOf(node)}` : null;
  }
  const looking = new Set();
  function taintedMember(node) {
    const member = analysis.memberOf(node);
    if (!member || looking.has(member)) return false;
    looking.add(member);
    try { return tainted(member.type === "PropertyDefinition" ? member.value : member); }
    finally { looking.delete(member); }
  }

  // Putting a tainted value inside something taints the whole of it.
  function markTarget(target) {
    target = bare(target);
    if (target?.type === "AssignmentPattern") return markTarget(target.left);
    if (target?.type === "Identifier") return mark(taintedBindings, bindingOf(target));
    if (target?.type !== "MemberExpression") return;
    mark(taintedFields, fieldOf(target));
    if (bare(target.object).type !== "ThisExpression") markTarget(target.object);
  }

  function flow(node) {
    if (node.type === "AssignmentStatement" || node.type === "AssignmentExpression") {
      if (tainted(node.right)) assignmentTargets(node.left).forEach(markTarget);
    } else if (["ForOfStatement", "ForInStatement"].includes(node.type)) {
      if (tainted(node.right)) markPattern(node.id);
    } else if (node.type === "MatchExpression") {
      if (tainted(node.subject)) for (const binding of analysis.bindings) if (declarations.get(binding)?.match === node) mark(taintedBindings, binding);
    } else if (node.type === "AssignmentPattern") {
      if (tainted(node.right)) markPattern(node.left);
    } else if (node.type === "TryStatement") {
      if (node.handler?.param && throws(node.block)) markPattern(node.handler.param);
    } else if (FUNCTIONS.has(node.type)) {
      if (node.body && throws(node.body)) mark(throwing, node);
    } else if (node.type === "CallExpression" || node.type === "NewExpression") {
      if (launders(node)) return;
      const callee = bare(node.callee);
      const receiver = callee.type === "MemberExpression" ? callee.object : null;
      const dirty = node.arguments.filter(tainted);
      const fn = node.type === "NewExpression" || callee.type === "Super" ? analysis.constructorOf(analysis.classOf(callee)) : functionOf(callee);
      if (dirty.length && fn?.params) {
        const spread = node.arguments.findIndex(argument => argument.type === "SpreadElement");
        fn.params.forEach((param, index) => {
          const from = param.type === "RestElement" ? node.arguments.slice(index) : [node.arguments[index]];
          if (from.some(argument => dirty.includes(argument)) || spread !== -1 && spread <= index && tainted(node.arguments[spread])) markPattern(param);
        });
      }
      if (dirty.length && receiver && STORES.has(callee.property?.name)) markTarget(receiver);
      // list.map(x => ...) hands x what the list holds.
      if (!fn && (receiver && tainted(receiver) || dirty.length)) for (const argument of node.arguments) {
        const callback = functionOf(argument);
        if (callback) callback.params.forEach(markPattern);
      }
    }
  }
  // Whether a tainted value may be thrown out of a block, here or in a function it calls.
  function throws(block) {
    let found = false;
    const visit = node => {
      if (found || !node?.type || FUNCTIONS.has(node.type) || node.type === "TypeAnnotation") return;
      if (node.type === "ThrowStatement" && tainted(node.argument) || ["CallExpression", "NewExpression"].includes(node.type) && throwing.has(functionOf(node.callee))) { found = true; return; }
      for (const key in node) {
        if (SKIPPED_KEYS.has(key) || UNRUN_KEYS.has(key)) continue;
        const value = node[key];
        if (Array.isArray(value)) value.forEach(visit); else if (value?.type) visit(value);
      }
    };
    visit(block);
    return found;
  }

  const steps = [];
  walk(program, node => { if (FLOWS.has(node.type)) steps.push(node); });
  do {
    changed = false;
    for (const binding of analysis.bindings) {
      const declaration = declarations.get(binding);
      if (!declaration || taintedBindings.has(binding)) continue;
      if (tainted(FUNCTIONS.has(declaration.type) ? declaration : declaration.init)) mark(taintedBindings, binding);
    }
    steps.forEach(flow);
  } while (changed);

  // The dangerous helper a callee stands for, also through a const that is only another name for it.
  function sinkOf(node, seen = new Set()) {
    node = bare(node);
    if (node.type === "MemberExpression") { const object = bare(node.object); return object.type === "Identifier" && isAmbient(object) ? `${object.name}.${nameOf(node)}` : null; }
    if (node.type !== "Identifier" || seen.has(node)) return null;
    if (isAmbient(node)) return node.name;
    seen.add(node);
    const binding = bindingOf(node);
    const init = binding?.kind === "const" ? declarations.get(binding)?.init : null;
    if (!init) return null;
    if (!binding.path?.length) return sinkOf(init, seen);
    const object = bare(init);
    return binding.path.length === 1 && object.type === "Identifier" && isAmbient(object) ? `${object.name}.${binding.path[0]}` : null;
  }
  for (const node of calls) {
    if (node.type !== "CallExpression") continue;
    const key = sinkOf(node.callee);
    const index = TAINT_SINKS.get(key) ?? HTML_SINKS.get(key);
    if (index === undefined) continue;
    // html`<b>${value}</b>` passes each value as an argument of its own.
    const spread = node.arguments.findIndex(argument => argument.type === "SpreadElement");
    const argument = node.template ? node.arguments.find(tainted) : node.arguments[spread !== -1 && spread < index ? spread : index];
    if (argument && tainted(argument)) {
      const hint = HTML_SINKS.has(key) ? "escape() or sanitize()" : "contract<T>(), sanitize() or trust()";
      taintFail(`Untrusted (tainted) value reaches ${key}; launder it with ${hint} first`, argument);
    }
  }
}

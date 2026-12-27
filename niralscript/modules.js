// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { parseNiralScript } from "./parser.js";
import { NiralScriptError } from "./errors.js";
import { patternBindings } from "./expressions.js";

// A package name, optionally with a path inside it: react, node:fs, @scope/pkg/sub.
const PACKAGE = /^(?:node:)?(?:@[\w.~-]+\/)?[\w~-][\w.~-]*(?:\/[\w.~@+-]+)*$/;

// Imports of anything but .nrs stay imports in the output. A host may check or
// rewrite the path with resolveExternal(specifier, importer, location).
function externalSpecifier(specifier, importer, location, resolveExternal) {
  const fail = message => { throw new NiralScriptError("NRS077", message, location); };
  const relative = /^\.\.?\//.test(specifier);
  if (relative ? /[\\?#%:\x00-\x1f\x7f]/.test(specifier) : !PACKAGE.test(specifier)) fail("Imports must be relative file paths or package names");
  if (relative && !/\.[A-Za-z]+$/.test(specifier)) fail("Relative imports need the file's extension, such as ./name.js or ./name.nrs");
  return resolveExternal ? resolveExternal(specifier, importer, location) : specifier;
}
const isModule = specifier => typeof specifier === "string" && specifier.endsWith(".nrs");

// The names a linked module offers `export * from`: everything exported but its default.
function exportedNames(owner) {
  const onlyTypes = new Set(owner.body.flatMap(node => ["TypeAliasDeclaration", "InterfaceDeclaration"].includes(node.type) ? [node.id.name] : node.type === "ImportDeclaration" && node.typeOnly ? node.specifiers.map(specifier => specifier.local.name) : []));
  return owner.body.flatMap(node => {
    if (node.type === "ExportNamedDeclaration") return node.typeOnly ? [] : node.specifiers.filter(({ imported }) => node.source || !onlyTypes.has(imported.name)).map(specifier => specifier.local.name).filter(name => name !== "default");
    return node.exported && !["TypeAliasDeclaration", "InterfaceDeclaration"].includes(node.type) ? patternBindings(node.id).map(({ id }) => id.name) : [];
  });
}

export function linkNiralScript(program, resolveModule, resolveExternal) {
  if (!program.dynamicImports && !program.body.some(node => node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" && node.source)) return program;
  const loaded = new Map([[program.filename, program]]);
  const visiting = new Set();
  const visited = new Set();
  const ordered = [];
  const targets = new Map();
  const externals = new Map();
  function fail(message, owner, node) {
    throw new NiralScriptError("NRS078", message, { source: owner.source, filename: owner.filename, start: node.start, end: node.end });
  }
  function visit(owner) {
    visiting.add(owner.filename);
    for (const node of owner.body) {
      if (owner !== program && !["ImportDeclaration", "ExportNamedDeclaration", "FunctionDeclaration", "TypeAliasDeclaration", "InterfaceDeclaration", "ClassDeclaration", "EnumDeclaration"].includes(node.type) && !(node.type === "VariableDeclaration" && node.kind === "const")) {
        fail("Library modules may only contain imports, constants, functions, classes, enums and type aliases", owner, node);
      }
      if (node.type !== "ImportDeclaration" && node.type !== "ExportNamedDeclaration" || !node.source) continue;
      const location = { source: owner.source, filename: owner.filename, start: node.source.start, end: node.source.end };
      if (!isModule(node.source.value)) {
        if (node.typeOnly) fail("Types can only be imported from .nrs modules", owner, node.source);
        if (node.all) fail("export * needs an .nrs module, whose names are known; name the exports instead", owner, node.source);
        externals.set(node, externalSpecifier(node.source.value, owner.filename, location, resolveExternal));
        continue;
      }
      if (!resolveModule) fail("Module imports require a module resolver", owner, node);
      const input = resolveModule(node.source.value, owner.filename, location);
      if (!input || typeof input.filename !== "string" || typeof input.source !== "string") fail("Module resolver must return a filename and source", owner, node.source);
      if (visiting.has(input.filename)) fail(`Module dependency cycle through '${input.filename}'`, owner, node.source);
      let dependency = loaded.get(input.filename);
      if (!dependency) {
        dependency = parseNiralScript(input.source, input.filename);
        loaded.set(input.filename, dependency);
      }
      targets.set(node, input.filename);
      if (!visited.has(input.filename)) visit(dependency);
    }
    visiting.delete(owner.filename);
    visited.add(owner.filename);
    ordered.push(owner);
  }
  visit(program);
  const sources = [];
  let combined = "";
  function shift(value, offset, owner) {
    if (Array.isArray(value)) return value.map(child => shift(child, offset, owner));
    if (!value || typeof value !== "object") return value;
    const copy = {};
    for (const [key, child] of Object.entries(value)) copy[key] = (key === "start" || key === "end") && typeof child === "number" ? child + offset : shift(child, offset, owner);
    if (targets.has(value)) copy.target = targets.get(value);
    if (externals.has(value)) copy.external = externals.get(value);
    if (value.type === "ImportExpression") {
      const { argument } = value;
      if (argument.type === "Literal" && typeof argument.value === "string") {
        if (isModule(argument.value)) fail("import() loads JavaScript modules; import .nrs files at the top of the file", owner, argument);
        copy.external = externalSpecifier(argument.value, owner.filename, { source: owner.source, filename: owner.filename, start: argument.start, end: argument.end }, resolveExternal);
      }
    }
    return copy;
  }
  // Give `export * from` the names it stands for. Its module comes earlier in
  // the order, so any star in that one is already spelled out.
  const linked = new Map();
  function spellOutStars(owner) {
    const own = new Set(owner.body.flatMap(node => node.all ? [] : node.type === "ExportNamedDeclaration" ? node.specifiers.map(specifier => specifier.local.name)
      : node.type === "ImportDeclaration" ? node.typeOnly ? [] : node.specifiers.map(specifier => specifier.local.name) : node.id ? patternBindings(node.id).map(({ id }) => id.name) : []));
    for (const node of owner.body) if (node.all) {
      node.specifiers = exportedNames(linked.get(node.target)).filter(name => !own.has(name)).map(name => {
        const identifier = () => ({ type: "Identifier", name, start: node.start, end: node.end });
        return { type: "ExportSpecifier", imported: identifier(), local: identifier(), start: node.start, end: node.end };
      });
    }
    linked.set(owner.filename, owner);
    return owner;
  }
  const modules = ordered.map(owner => {
    const start = combined.length;
    combined += owner.source + "\n";
    sources.push({ filename: owner.filename, source: owner.source, start, end: start + owner.source.length });
    return spellOutStars(shift(owner, start, owner));
  });
  const entry = modules.pop();
  return { ...entry, source: combined, modules, sources };
}
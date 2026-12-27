import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkNiralScript } from "../../niralscript/check.js";
import { parseNiralScript } from "../../niralscript/parser.js";
import { NiralScriptError, sourceLocation } from "../../niralscript/errors.js";
import { isPrivatePath, isServableFile } from "../server/security.js";
import { offsetToPosition } from "./analysis.js";

export function inspectNiralScript(text, filename, { root = dirname(resolve(filename)), documents = new Map(), globals = [], strictTypes = false } = {}) {
  return checkNiralScript(text, filename, {
    globals,
    strictTypes,
    resolveExternal(specifier, importer, location) {
      const target = /^\.\.?\//.test(specifier) ? resolve(dirname(importer), specifier) : null;
      if (target && (!isServableFile(root, target) || isPrivatePath(relative(root, target)))) {
        throw new NiralScriptError("NRS077", "Imports must be existing non-private files inside the project, without symlinks", location);
      }
      return specifier;
    },
    resolveModule(specifier, importer, location) {
      const fail = message => { throw new NiralScriptError("NRS077", message, location); };
      if (!/^\.\.?\//.test(specifier) || !specifier.endsWith(".nrs") || /[\\?#%:\x00-\x1f\x7f]/.test(specifier)) {
        fail("Imports must be explicit relative .nrs file paths");
      }
      const target = resolve(dirname(importer), specifier);
      if (!isServableFile(root, target) || isPrivatePath(relative(root, target), { allowNiralScript: true })) {
        fail("Imports must be existing non-private files inside the project, without symlinks");
      }
      return { filename: target, source: documents.get(target) ?? readFileSync(target, "utf8") };
    },
  });
}

export function validateNiralScript(text, filename, options) {
  try {
    inspectNiralScript(text, filename, options);
    return [];
  } catch (error) {
    const external = error.filename && error.filename !== filename;
    let anchor = { start: error.start ?? 0, end: error.end ?? 1 };
    if (external) {
      try {
        anchor = parseNiralScript(text, filename).body.find(node => node.type === "ImportDeclaration")?.source ?? { start: 0, end: 1 };
      } catch {
        anchor = { start: 0, end: 1 };
      }
    }
    return [{
      range: { start: offsetToPosition(text, anchor.start), end: offsetToPosition(text, Math.max(anchor.start + 1, anchor.end)) },
      severity: 1, source: "niralscript", code: error.code,
      message: error.hint ? `${error.message}\n\nhint: ${error.hint}` : String(error.message ?? error),
      ...(external ? { relatedInformation: [{
        location: { uri: pathToFileURL(error.filename).href, range: {
          start: offsetToPosition(error.source, error.start), end: offsetToPosition(error.source, error.end),
        } }, message: error.message,
      }] } : {}),
    }];
  }
}

const KEYWORDS = {
  state: "Writable reactive state. Assignments invalidate derived values.",
  derive: "A cached, read-only derived value. Evaluation must be pure.",
  input: "A read-only value supplied by the host through createInstance/updateInputs.",
  const: "A binding that cannot be reassigned.",
  let: "A mutable local binding. It may start without a value; a typed one must be assigned before it is read.",
  function: "A named function; parameters and return values can have type annotations.",
  class: "A native class with typed fields, constructors, methods and inheritance.",
  constructor: "Initialize a new instance; derived constructors call super() before this.",
  new: "Construct a class instance, optionally supplying generic type arguments.",
  extends: "Inherit instance and static members from a base class.",
  instanceof: "Test whether a value inherits from a constructor's prototype.",
  this: "The current class receiver; arrow functions preserve it lexically.",
  super: "Access a base member or initialize a derived instance.",
  static: "Declare a class-level field, method or initialization block.",
  async: "An asynchronous function returning a promise.",
  await: "Wait for a promise inside an async function, or at the top level of a module, where it makes createInstance asynchronous.",
  import: "Import from a .nrs or JavaScript file by relative path, or from an npm package. import(\"...\") loads JavaScript on demand.",
  yield: "Hand a value to whoever loops over this generator; yield* hands over each value of another.",
  using: "A constant disposed through its [Symbol.dispose]() when the block ends. await using waits for [Symbol.asyncDispose]().",
  delete: "Remove an optional property from an object.",
  interface: "The shape of an object: its properties and methods. Interfaces with one name add up.",
  implements: "Check that the class has everything an interface asks for. Nothing is emitted for it.",
  abstract: "A class to extend, not to construct. Its abstract members are left to the classes that extend it.",
  override: "This member replaces one of the base class. It is an error when the base has none.",
  readonly: "A property or list that is set once and then only read. Checked, not enforced at runtime.",
  keyof: "The names of a type's properties, as a union of texts.",
  satisfies: "Check a value against a type and keep the more exact type it has.",
  as: "Treat a value as another type. `as const` keeps its exact values and makes it read-only.",
  infer: "Name a part of the type matched in `T extends ... ? ... : ...`.",
  is: "`value is Type`: the function returns true only for a value of that type.",
  asserts: "`asserts value is Type`: the function returns only when the value is of that type.",
  in: "Test whether an object has a property.",
  export: "Export a constant, function, class, enum or type alias.",
  type: "A compile-time type alias, optionally generic; import it with import type.",
  contract: "contract<Type>(value) validates and copies data without coercion. Returns Type or throws NRS081 with path and expected fields. Ordinary annotations remain erased.",
  return: "Return a value from the current function.",
  if: "Conditional execution of a braced block or one statement.",
  else: "The alternative branch of an if statement.",
  for: "Iterate with for-of, for await, or for (let index = 0; index < count; index++) { ... }.",
  while: "Repeat a block or statement while its condition is true.",
  switch: "Run the case matching a value. Each case is its own scope and runs on into the next unless it ends in break, return, throw or continue.",
  case: "A value to match in a switch. Duplicate constant cases are rejected.",
  default: "Runs when no case matches. Not needed when the cases cover every value of the type.",
  enum: "A frozen set of named string or number values, or of members that carry data: enum Result<T, E> { Ok(value: T), Err(error: E) }. Its name is also a type, and so is each member.",
  match: "match (value) { 1 | 2 => \"few\", 3..10 => \"some\", Shape.Circle(r) if r > 0 => r, _ => null }. The first arm that fits gives the result, and every value must have one.",
  distinct: "type UserId = distinct string: a string that no other string, or other distinct type, can stand in for. Made with `as` or contract<UserId>(...).",
  defer: "Run a statement or block when the surrounding block ends, however it ends. The last one runs first.",
  break: "Exit the nearest loop or switch, running intervening finally blocks.",
  continue: "Start the next loop iteration, running finally blocks and the for update.",
  try: "Execute a block with catch and/or finally handling.",
  catch: "Handle a thrown value.",
  finally: "Execute cleanup after try/catch.",
  throw: "Throw an error value.",
};

function nodesOf(node, result = []) {
  if (!node?.type || node.type === "TypeAnnotation") return result;
  result.push(node);
  for (const [key, value] of Object.entries(node)) {
    if (["source", "sources", "key"].includes(key)) continue;
    if (Array.isArray(value)) value.forEach(child => nodesOf(child, result));
    else if (value?.type) nodesOf(value, result);
  }
  return result;
}

function symbolAt(text, offset, filename, options) {
  const result = inspectNiralScript(text, filename, options);
  const { program, analysis } = result;
  const position = (program.sources?.find(input => input.filename === filename)?.start ?? 0) + offset;
  const contains = node => node && node.start <= position && position < node.end;
  let binding = analysis.references.find(reference => contains(reference.node))?.binding;
  binding ??= analysis.bindings.find(candidate => contains(candidate.id));
  binding ??= analysis.bindings.find(candidate => analysis.declarations.get(candidate)?.overloads?.some(overload => contains(overload.id)));
  for (const [specifier, entry] of analysis.imports) {
    if (contains(specifier.imported) || contains(specifier.local)) binding = entry.binding;
  }
  binding ??= analysis.typeBindings?.find(candidate => contains(candidate.localId) || contains(candidate.importedId));
  binding ??= [...(analysis.typeReferences ?? [])].find(([node]) => contains(node))?.[1];
  if (!binding) {
    const access = nodesOf(program).find(node => node.type === "MemberExpression" && contains(node.property));
    const member = access ? analysis.memberOf(access) : analysis.classes.flatMap(node => node.members).find(member => contains(member.key));
    if (member) binding = { kind: member.type === "MethodDefinition" ? "method" : "field", id: member.key, declaration: member };
  }
  return { ...result, binding };
}

function signature(program, analysis, binding) {
  const declaration = binding.declaration ?? analysis.declarations.get(binding);
  // Decorators widen a declaration's span, so hover text starts after them.
  const head = node => node.decorators?.length ? node.decorators[node.decorators.length - 1].end : node.start;
  if (declaration?.type === "ClassDeclaration") return program.source.slice(head(declaration), declaration.members[0]?.start ?? declaration.end - 1).trim().replace(/\s*\{$/, "");
  if (declaration?.type === "MethodDefinition") return declaration.overloads?.map(overload => program.source.slice(overload.start, overload.end).trim()).join("\n") ?? program.source.slice(head(declaration), declaration.body?.start ?? declaration.end).trim();
  if (declaration?.type === "PropertyDefinition") return program.source.slice(head(declaration), declaration.end).trim();
  if (binding.kind === "type" || declaration?.type === "EnumDeclaration") return program.source.slice(declaration.start, declaration.end).trim();
  // The overloads are what callers see; the function with the body is not one of them.
  if (declaration?.overloads) return declaration.overloads.map(overload => program.source.slice(overload.start, overload.end).trim()).join("\n");
  if (["FunctionDeclaration", "FunctionExpression"].includes(declaration?.type)) return program.source.slice(declaration.start, declaration.body.start).trim();
  const annotation = binding.id.typeAnnotation;
  const label = program.source.slice(binding.id.start, annotation?.end ?? binding.id.end);
  return `${binding.kind} ${label}${annotation ? "" : " (unannotated)"}`;
}

export function nrsHover(text, offset, filename, options = {}) {
  try {
    const { program, analysis, binding } = symbolAt(text, offset, filename, options);
    if (binding?.id) return `\`\`\`niralscript\n${signature(program, analysis, binding)}\n\`\`\``;
  } catch {}
  const start = text.slice(0, offset).search(/[A-Za-z_$][\w$]*$/);
  const word = text.slice(start < 0 ? offset : start).match(/^[A-Za-z_$][\w$]*/)?.[0];
  return KEYWORDS[word] ?? null;
}

export function nrsDefinition(text, offset, filename, options = {}) {
  try {
    const { program, binding } = symbolAt(text, offset, filename, options);
    if (!binding?.id) return null;
    const location = sourceLocation(program, binding.id);
    return {
      uri: location.filename === filename && options.uri ? options.uri : pathToFileURL(location.filename).href,
      range: { start: offsetToPosition(location.source, location.start), end: offsetToPosition(location.source, location.end) },
    };
  } catch {
    return null;
  }
}

export function nrsCompletions(text, offset, filename, options = {}) {
  const items = Object.entries(KEYWORDS).map(([label, detail]) => ({ label, detail, kind: 14 }));
  try {
    const prefix = text.slice(0, offset).match(/([A-Za-z_$][\w$]*)\.(#?[\w$]*)$/);
    let result;
    try { result = inspectNiralScript(text, filename, options); }
    catch (error) {
      if (!prefix) throw error;
      result = inspectNiralScript(text.slice(0, offset - prefix[2].length - 1) + text.slice(offset), filename, options);
    }
    const { program, analysis } = result;
    if (prefix) {
      const start = (program.sources?.find(input => input.filename === filename)?.start ?? 0) + offset - prefix[0].length;
      const receiver = nodesOf(program).find(node => ["Identifier", "ThisExpression", "Super"].includes(node.type) && node.start <= start && start < node.end && program.source.slice(node.start, start).trim() === "");
      const members = new Map();
      const isStatic = analysis.isStaticReceiver(receiver);
      for (let declaration = analysis.classOf(receiver); declaration; declaration = analysis.baseOf(declaration)) {
        for (const member of declaration.members) if (member.key && member.static === isStatic && member.kind !== "constructor" && (!member.key.name.startsWith("#") || prefix[1] === "this" && analysis.classContexts.get(receiver)?.declaration === declaration)) {
          if (!members.has(member.key.name)) members.set(member.key.name, { label: member.key.name, kind: member.type === "MethodDefinition" ? 2 : 5, detail: signature(program, analysis, { declaration: member }) });
        }
      }
      for (const member of (receiver && analysis.enumOf(receiver))?.members ?? []) {
        members.set(member.key.name, { label: member.key.name, kind: 20, detail: program.source.slice(member.start, member.end) });
      }
      if (members.size) return [...members.values()];
    }
    for (const [label, binding] of analysis.root.bindings) {
      items.push({ label, kind: binding.kind === "class" ? 7 : binding.kind === "function" ? 3 : 6, detail: signature(program, analysis, binding) });
    }
    for (const binding of analysis.typeBindings ?? []) if (binding.owner === program) items.push({ label: binding.name, kind: 25, detail: signature(program, analysis, binding) });
  } catch {}
  return items;
}
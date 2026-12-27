// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { Scanner, readExpressionStatement, RESERVED_WORDS } from "./scanner.js";
import { awaits, parseExpression, ExpressionParser, patternBindings } from "./expressions.js";
import { readMembers, readType, readTypeParameters, typeReadCount } from "./type-syntax.js";

export { NiralScriptError } from "./errors.js";
export { analyzeNiralScript } from "./analysis.js";

const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
// Class members keyed by these take part in iteration, disposal and conversion.
const WELL_KNOWN_SYMBOLS = new Set(["iterator", "asyncIterator", "dispose", "asyncDispose", "hasInstance", "toPrimitive", "toStringTag"]);

export function parseNiralScript(code, filename = "<anonymous>") {
  const parser = new StatementParser(code, filename);
  const reads = typeReadCount();
  const body = parser.body(true, 0);
  const typed = typeReadCount() > reads;
  // Linking a program without imports is skipped, unless an import() may need its path resolved.
  const dynamicImports = /\bimport\s*\(/.test(code);
  return { type: "Program", body, source: code, filename, typed, ...(dynamicImports ? { dynamicImports } : {}), start: 0, end: code.length };
}

export class StatementParser {
  constructor(code, filename) {
    this.scanner = new Scanner(code, filename);
    this.loopDepth = 0;
    // `break` is legal in a switch, `continue` is not, so the two are counted apart.
    this.switchDepth = 0;
    this.labels = [];
  }

  trivia() {
    const scanner = this.scanner;
    while (!scanner.eof()) {
      scanner.skipWs();
      if (scanner.eat("//")) {
        while (!scanner.eof() && !/[\r\n]/.test(scanner.peek())) scanner.pos++;
      } else if (scanner.eat("/*")) {
        scanner.readUntil("*/");
        scanner.expect("*/", "NRS070", "Unclosed NiralScript comment");
      } else break;
    }
  }

  name(names, declarationStart) {
    this.trivia();
    const scanner = this.scanner;
    const start = scanner.pos;
    const name = scanner.read(IDENTIFIER);
    if (!name || RESERVED_WORDS.has(name) || name.startsWith("__") || name.startsWith("$")) {
      scanner.error("NRS070", "Expected a non-reserved NiralScript identifier", { start: declarationStart });
    }
    if (names.has(name)) scanner.error("NRS070", `Duplicate declaration '${name}'`, { start: declarationStart });
    names.add(name);
    return { type: "Identifier", name, start, end: scanner.pos };
  }

  body(topLevel, depth, names = new Set()) {
    const body = [];
    this.trivia();
    while (!this.scanner.eof() && (topLevel || this.scanner.peek() !== "}")) {
      if (!this.scanner.eat(";")) body.push(...[this.statement(topLevel, depth, names)].flat());
      this.trivia();
    }
    return body;
  }

  pattern(names) {
    this.trivia();
    const scanner = this.scanner;
    if (!"[{".includes(scanner.peek())) return this.name(names, scanner.pos);
    const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
    const pattern = parser.binding(names, false);
    scanner.pos = pattern.end;
    return pattern;
  }

  annotation(result = false) {
    const parser = new ExpressionParser(this.scanner.src, this.scanner.filename, this.scanner.pos, this.scanner.src.length);
    const annotation = parser.annotation(result);
    if (annotation) this.scanner.pos = parser.lastEnd;
    return annotation;
  }

  block(depth, names = new Set()) {
    this.trivia();
    const scanner = this.scanner;
    const start = scanner.pos;
    scanner.expect("{", "NRS072", "Expected a braced statement block");
    const body = this.body(false, depth, names);
    scanner.expect("}", "NRS072", "Expected '}' after statement block");
    return { type: "BlockStatement", body, start, end: scanner.pos };
  }

  // function f(a: string): string
  // function f(a: number): number
  // function f(a: string | number) { ... }
  // The headers say how it may be called; the last one, with the body, is the function.
  overloaded(first, start, depth, topLevel) {
    const scanner = this.scanner;
    const overloads = [first];
    while (true) {
      this.trivia();
      const next = scanner.pos;
      const header = /(?:export\s+)?(async[ \t]+)?function\s+([A-Za-z_$][\w$]*)/y;
      header.lastIndex = next;
      const match = header.exec(scanner.src);
      if (match?.[2] !== first.id.name) scanner.error("NRS072", `Function '${first.id.name}' has overloads but no body`, { start });
      if (!topLevel && match[0].startsWith("export")) scanner.error("NRS078", "Exports are only valid at top level", { start: next });
      const nameEnd = next + match[0].length;
      scanner.pos = nameEnd;
      const id = { type: "Identifier", name: first.id.name, start: nameEnd - first.id.name.length, end: nameEnd };
      const node = this.functionRest(next, depth, id, !!match[1], "FunctionDeclaration", false, true);
      if (node.type !== "OverloadSignature") return { ...node, overloads, start };
      overloads.push(node);
    }
  }

  // The body of an if or loop: a block, or one statement standing for a block.
  branch(depth) {
    this.trivia();
    const scanner = this.scanner;
    if (scanner.peek() === "{") return this.block(depth);
    const start = scanner.pos;
    const word = scanner.read(IDENTIFIER);
    scanner.pos = start;
    if (scanner.eof() || [";", "}"].includes(scanner.peek())) scanner.error("NRS072", "Expected a statement or a braced block", { start });
    if (["const", "let", "state", "derive", "input", "function", "class", "abstract", "enum", "type", "interface", "import", "export"].includes(word)) {
      scanner.error("NRS072", `A '${word}' declaration here needs a braced block`, { start });
    }
    const statement = this.statement(false, depth, new Set());
    if (Array.isArray(statement) || ["FunctionDeclaration", "ClassDeclaration", "VariableDeclaration"].includes(statement.type)) scanner.error("NRS072", "A declaration here needs a braced block", { start });
    return { type: "BlockStatement", bare: true, body: [statement], start: statement.start, end: statement.end };
  }

  // One or more `name = value` parts of a let or const. Each becomes its own
  // declaration; the second and later ones start at the comma before them.
  declarators(kind, start, names) {
    const scanner = this.scanner;
    const list = [];
    for (let from = start; ;) {
      const id = this.pattern(names);
      const typeAnnotation = this.annotation();
      if (typeAnnotation) id.typeAnnotation = typeAnnotation;
      const bindingEnd = scanner.pos;
      const label = id.name ?? "this pattern";
      this.trivia();
      const next = scanner.peek();
      if (next !== "=" && kind === "let" && id.type === "Identifier" && (scanner.eof() || [",", ";", "}"].includes(next) || /[\r\n]/.test(scanner.src.slice(bindingEnd, scanner.pos)))) {
        if (next !== "," && next !== ";") scanner.pos = bindingEnd;
        const more = next === ",";
        list.push({ type: "VariableDeclaration", kind, id, init: null, start: from, end: more ? scanner.pos : (scanner.eat(";"), scanner.pos) });
        if (!more) return list;
        from = scanner.pos++;
        continue;
      }
      scanner.expect("=", "NRS070", "Expected '=' after binding");
      if (scanner.peek() === "=" || scanner.peek() === ">") scanner.error("NRS070", `Expected an initializer after '=' for '${label}'`);
      const init = this.initializer(label, from, true);
      if (scanner.peek() !== ",") { scanner.eat(";"); list.push({ type: "VariableDeclaration", kind, id, init, start: from, end: scanner.pos }); return list; }
      list.push({ type: "VariableDeclaration", kind, id, init, start: from, end: scanner.pos });
      from = scanner.pos++;
    }
  }

  // A function or static block starts afresh: `break`, `continue` and labels
  // never reach a loop or switch outside it.
  isolated(parse) {
    const { loopDepth, switchDepth, labels } = this;
    this.loopDepth = 0;
    this.switchDepth = 0;
    this.labels = [];
    const result = parse();
    Object.assign(this, { loopDepth, switchDepth, labels });
    return result;
  }

  // Shared tail of `function f(...)` declarations and `function (...)` expressions.
  functionRest(start, depth, id, async, type, generator = false, overloadable = false) {
    const scanner = this.scanner;
    this.trivia();
    const genericParser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
    const typeParameters = readTypeParameters(genericParser);
    if (typeParameters) { scanner.pos = typeParameters.end; this.trivia(); }
    scanner.expect("(", "NRS072", "Expected function parameters");
    const parameterParser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
    let params;
    try { params = parameterParser.parameters().items; }
    catch (error) {
      if (error.message === "Expected unique non-reserved binding names") error.code = "NRS070";
      throw error;
    }
    scanner.pos = parameterParser.scanner.pos;
    const returnType = this.annotation(true);
    if (overloadable) {
      const afterHeader = scanner.pos;
      this.trivia();
      if (scanner.peek() !== "{") {
        scanner.pos = afterHeader;
        scanner.eat(";");
        return { type: "OverloadSignature", ...(async ? { async: true } : {}), ...(returnType ? { returnType } : {}), ...(typeParameters ? { typeParameters } : {}), id, params, start, end: scanner.pos };
      }
    }
    const parameterNames = new Set();
    function collectNames(pattern) {
      if (!pattern) return;
      if (pattern.type === "Identifier") parameterNames.add(pattern.name);
      else if (pattern.type === "AssignmentPattern") collectNames(pattern.left);
      else if (pattern.type === "RestElement") collectNames(pattern.argument);
      else for (const item of pattern.elements ?? pattern.properties) collectNames(item?.value ?? item);
    }
    params.forEach(collectNames);
    const body = this.isolated(() => this.block(depth + 1, parameterNames));
    return { type, ...(async ? { async: true } : {}), ...(generator ? { generator: true } : {}), ...(returnType ? { returnType } : {}), ...(typeParameters ? { typeParameters } : {}), id, params, body, start, end: body.end };
  }

  // Named expressions keep their own name in scope so they can recurse.
  functionExpression(start, async) {
    const scanner = this.scanner;
    this.trivia();
    const generator = scanner.eat("*");
    this.trivia();
    const nameStart = scanner.pos;
    const id = scanner.peek() === "(" || scanner.peek() === "<" ? null : this.name(new Set(), nameStart);
    return this.functionRest(start, 0, id, async, "FunctionExpression", generator);
  }

  classDeclaration(start, depth, names, optional = false, abstract = false) {
    const scanner = this.scanner;
    let id = null;
    if (!optional) {
      id = this.name(names, start);
    } else {
      const savedPos = scanner.pos;
      this.trivia();
      const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
      IDENTIFIER.lastIndex = scanner.pos;
      const word = IDENTIFIER.exec(scanner.src)?.[0];
      scanner.pos = savedPos;
      if (word && word !== "extends" && !RESERVED_WORDS.has(word)) id = this.name(names, start);
    }
    let parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
    const typeParameters = readTypeParameters(parser);
    let superClass = null;
    let superTypeArguments = null;
    if (parser.peek().value === "extends") {
      parser.take();
      superClass = parser.primary();
      if (parser.peek().kind === "<") {
        const opening = parser.take();
        const values = [];
        do { values.push(readType(parser).value); } while (parser.eat(","));
        const close = parser.expectClose();
        superTypeArguments = { type: "TypeAnnotation", value: { kind: "arguments", values }, start: opening.start, end: close.end };
      }
    }
    const implementing = [];
    if (parser.peek().value === "implements") {
      parser.take();
      do {
        const from = parser.peek().start;
        const { value } = readType(parser);
        implementing.push({ type: "TypeAnnotation", value, start: from, end: parser.lastEnd });
      } while (parser.eat(","));
    }
    parser.expect("{");
    const members = [];
    const abstractMembers = [];
    const pendingOverloads = [];
    const keys = new Map();
    while (parser.peek().kind !== "}") {
      if (parser.eat(";")) continue;
      const memberStart = parser.peek().start;
      const decorators = parser.decorators(!optional);
      let key = parser.take();
      // abstract, override and readonly are ordinary names unless a member's name follows.
      const flags = {};
      const modifier = () => {
        while (key.kind === "identifier" && ["abstract", "override", "readonly", "public", "private", "protected"].includes(key.value) && ["identifier", "string", "number", "[", "#", "*"].includes(parser.peek().kind)) {
          if (["public", "private", "protected"].includes(key.value)) parser.error(`'${key.value}' is not part of NiralScript; name a private member #name`, key.start);
          if (flags[key.value]) parser.error(`'${key.value}' is written twice`, key.start);
          if (key.value === "abstract" && !abstract) parser.error("Abstract members belong in an abstract class", key.start);
          flags[key.value] = true;
          key = parser.take();
        }
      };
      modifier();
      let isStatic = false;
      let async = false;
      let kind = "method";
      if (key.value === "static" && !["(", ":", "=", ";", "}"].includes(parser.peek().kind)) {
        isStatic = true;
        if (parser.peek().kind === "{") {
          if (decorators.length) parser.error("Static initialization blocks cannot be decorated", memberStart);
          scanner.pos = parser.peek().start;
          const body = this.isolated(() => this.block(depth + 1));
          members.push({ type: "StaticBlock", static: true, body, start: memberStart, end: body.end });
          parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
          continue;
        }
        key = parser.take();
        modifier();
        if (flags.abstract) parser.error("Static members cannot be abstract", key.start);
      }
      if (key.value === "async" && ["identifier", "#", "[", "*"].includes(parser.peek().kind)) { async = true; key = parser.take(); }
      const generator = key.kind === "*";
      if (generator) key = parser.take();
      if (["get", "set"].includes(key.value) && ["identifier", "#", "["].includes(parser.peek().kind)) { kind = key.value; key = parser.take(); }
      if (async && kind !== "method") parser.error("Accessors cannot be async", key.start);
      if (key.kind === "#") { const privateName = parser.expect("identifier"); key = { ...privateName, value: "#" + privateName.value, start: key.start }; }
      if (key.kind === "[") {
        const opening = key;
        key = parser.take();
        if (key.kind === "identifier" && key.value === "Symbol" && parser.eat(".")) {
          const symbol = parser.expect("identifier");
          if (!WELL_KNOWN_SYMBOLS.has(symbol.value)) parser.error(`Unknown symbol 'Symbol.${symbol.value}'`, symbol.start);
          key = { kind: "identifier", value: `[Symbol.${symbol.value}]`, start: opening.start, end: symbol.end, symbol: true };
        }
        if (!key.symbol && !["string", "number"].includes(key.kind)) parser.error("Computed class names require a string, a number or a well-known symbol", key.start);
        parser.expect("]");
      }
      if (!["identifier", "string", "number"].includes(key.kind)) parser.error("Expected a class member name", key.start);
      const name = String(key.value);
      const memberKey = { type: "Identifier", name, ...(key.symbol ? { symbol: true } : {}), start: key.start, end: key.end };
      const identity = `${isStatic}:${name}`;
      const overloading = pendingOverloads.at(-1)?.identity === identity;
      const previous = overloading ? undefined : keys.get(identity);
      if (pendingOverloads.length && !overloading) parser.error(`Method '${pendingOverloads.at(-1).name}' has overloads but no body`, key.start);
      if (decorators.length && name.startsWith("#")) parser.error("Private class members cannot be decorated", memberStart);
      if (name === "#constructor") parser.error("Private constructors are not allowed", key.start);
      if (name.startsWith("#") && keys.has(`${!isStatic}:${name}`)) parser.error("Private names cannot be shared by static and instance members", key.start);
      if (previous && !(previous === "get" && kind === "set" || previous === "set" && kind === "get")) parser.error(`Duplicate class member '${name}'`, key.start);
      if (isStatic && name === "prototype") parser.error("Static prototype members are not allowed", key.start);
      const methodTypes = readTypeParameters(parser);
      if (parser.eat("(")) {
        if (name === "constructor" && !isStatic) {
          if (async || generator || kind !== "method" || methodTypes) parser.error("A constructor cannot be async, generic or an accessor", key.start);
          if (decorators.length) parser.error("Class constructors cannot be decorated", memberStart);
          kind = "constructor";
        }
        const params = parser.parameters().items;
        if (kind === "get" && params.length || kind === "set" && (params.length !== 1 || params[0].type === "RestElement")) parser.error("Invalid accessor parameters", key.start);
        const returnType = parser.annotation(true);
        if (kind !== "constructor" && flags.readonly) parser.error("Methods are not marked readonly", key.start);
        // No body: an abstract method, or an overload of the method that follows.
        if (parser.peek().kind !== "{" || flags.abstract) {
          if (parser.peek().kind === "{") parser.error("An abstract method has no body", parser.peek().start);
          const end = parser.lastEnd;
          parser.eat(";");
          const header = { type: "OverloadSignature", params, returnType, typeParameters: methodTypes, ...(async ? { async: true } : {}), start: memberStart, end };
          if (flags.abstract) { abstractMembers.push({ ...header, type: "MethodDefinition", key: memberKey, static: false, kind, body: null, ...flags }); keys.set(identity, previous ? "accessors" : kind); }
          else if (kind === "get" || kind === "set" || generator) parser.error("Expected a method body", parser.peek().start);
          else pendingOverloads.push({ identity, name, header });
          continue;
        }
        if (kind === "constructor" && returnType) parser.error("Constructors cannot declare a return type", returnType.start);
        scanner.pos = parser.peek().start;
        const body = this.isolated(() => this.block(depth + 1, new Set(params.flatMap(patternBindings).map(binding => binding.id.name))));
        const overloads = pendingOverloads.splice(0).map(({ header }) => header);
        members.push({ type: "MethodDefinition", ...flags, ...(overloads.length ? { overloads } : {}), key: memberKey, static: isStatic, kind, async, ...(generator ? { generator: true } : {}), params, returnType, typeParameters: methodTypes, ...(decorators.length ? { decorators } : {}), body, start: memberStart, end: body.end });
        parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      } else {
        if (async || generator || kind !== "method" || methodTypes || name === "constructor") parser.error("Invalid class field", key.start);
        if (decorators.length && !isStatic) parser.error("Only static fields can be decorated", memberStart);
        const optionalField = parser.eat("?");
        if (optionalField && ["(", "<"].includes(parser.peek().kind)) parser.error(`Write an optional method as a field: ${name}?: () => void`, key.start);
        const promised = !optionalField && parser.eat("!");
        const typeAnnotation = parser.annotation();
        if ((optionalField || promised) && !typeAnnotation) parser.error(`'${name}${optionalField ? "?" : "!"}' needs a type`, key.start);
        if (flags.abstract && !typeAnnotation) parser.error("An abstract field needs a type", key.start);
        const value = parser.eat("=") ? parser.expression() : null;
        if (flags.abstract && value) parser.error("An abstract field has no value", value.start);
        const end = value?.end ?? (typeAnnotation ? parser.lastEnd : key.end);
        if (!parser.eat(";") && parser.peek().kind !== "}" && !/[\r\n]/.test(scanner.src.slice(end, parser.peek().start))) parser.error("Expected a semicolon or newline after field", end);
        (flags.abstract ? abstractMembers : members).push({ type: "PropertyDefinition", ...flags, ...(optionalField ? { optional: true } : {}), key: memberKey, static: isStatic, typeAnnotation, ...(decorators.length ? { decorators } : {}), value, start: memberStart, end });
        kind = "field";
      }
      keys.set(identity, previous ? "accessors" : kind);
    }
    const end = parser.expect("}").end;
    if (pendingOverloads.length) scanner.error("NRS071", `Method '${pendingOverloads.at(-1).name}' has overloads but no body`, { start: pendingOverloads[0].header.start });
    scanner.pos = end;
    return { type: "ClassDeclaration", ...(abstract ? { abstract } : {}), ...(implementing.length ? { implements: implementing } : {}), ...(abstractMembers.length ? { abstractMembers } : {}), id, typeParameters, superClass, superTypeArguments, members, start, end };
  }

  importDeclaration(start, names) {
    const scanner = this.scanner;
    const specifiers = [];
    const add = (imported, local, extra) => specifiers.push({ type: "ImportSpecifier", imported, local, ...extra, start: imported.start, end: local.end });
    this.trivia();
    const importStart = scanner.pos;
    let typeOnly = scanner.read(IDENTIFIER) === "type";
    if (typeOnly) {
      this.trivia();
      typeOnly = scanner.peek() === "{";
    }
    if (typeOnly) names = new Set();
    else scanner.pos = importStart;
    const bare = [`"`, "'"].includes(scanner.peek());
    if (!bare) {
      let more = true;
      if (!"{*".includes(scanner.peek())) {
        const local = this.name(names, start);
        add({ type: "Identifier", name: "default", start: local.start, end: local.end }, local);
        this.trivia();
        more = scanner.eat(",");
        this.trivia();
      }
      if (more && scanner.eat("*")) {
        const imported = { type: "Identifier", name: "*", start: scanner.pos - 1, end: scanner.pos };
        this.trivia();
        if (scanner.read(IDENTIFIER) !== "as") scanner.error("NRS078", "Expected 'as' and a name after 'import *'", { start });
        add(imported, this.name(names, start), { namespace: true });
      } else if (more) {
        scanner.expect("{", "NRS078", "Expected named imports in braces");
        this.trivia();
        while (scanner.peek() !== "}") {
          const importedStart = scanner.pos;
          const isDefault = scanner.read(IDENTIFIER) === "default";
          scanner.pos = importedStart;
          const imported = isDefault ? { type: "Identifier", name: scanner.read(IDENTIFIER), start: importedStart, end: scanner.pos } : this.name(new Set(), scanner.pos);
          let local = imported;
          this.trivia();
          const afterName = scanner.pos;
          if (scanner.read(IDENTIFIER) === "as") local = this.name(names, scanner.pos);
          else {
            scanner.pos = afterName;
            if (isDefault) scanner.error("NRS078", "Name the default import: default as name", { start: importedStart });
            if (names.has(local.name)) scanner.error("NRS070", `Duplicate declaration '${local.name}'`, { start: local.start });
            names.add(local.name);
          }
          add(imported, local);
          this.trivia();
          if (!scanner.eat(",")) break;
          this.trivia();
        }
        scanner.expect("}", "NRS078", "Expected '}' after named imports");
      }
      this.trivia();
      if (scanner.read(IDENTIFIER) !== "from") scanner.error("NRS078", "Expected 'from' after the imported names", { start });
    }
    const { source, end } = this.moduleSource(start, "import");
    return { type: "ImportDeclaration", ...(typeOnly ? { typeOnly } : {}), specifiers, source, start, end };
  }

  // `export default` a named function or class, or the value of an expression.
  defaultExport(start, depth, names) {
    const scanner = this.scanner;
    const keyword = scanner.pos;
    if (names.has("default")) scanner.error("NRS078", "A module has one default export", { start });
    names.add("default");
    scanner.read(IDENTIFIER);
    this.trivia();
    const named = /(?:async[ \t]+)?function[\s*]+[A-Za-z_$]|(?:abstract\s+)?class\s+(?!extends\b)[A-Za-z_$]/y;
    named.lastIndex = scanner.pos;
    if (named.test(scanner.src)) return { ...this.statement(true, depth, names), exportDefault: true, start };
    const init = this.initializer("default", start);
    scanner.eat(";");
    return { type: "VariableDeclaration", kind: "const", id: { type: "Identifier", name: "default", start: keyword, end: keyword + 7 }, init, exportDefault: true, start, end: scanner.pos };
  }

  // `using x = value` and `await using x = value`. Both words are ordinary names elsewhere.
  using(kind, start, names) {
    const scanner = this.scanner;
    const pattern = kind === "using" ? /[ \t]+(?=[A-Za-z_$][\w$]*\s*[=:])/y : kind === "await" ? /[ \t]+using[ \t]+(?=[A-Za-z_$][\w$]*\s*[=:])/y : null;
    if (!pattern || scanner.read(pattern) === null) return null;
    const list = this.declarators("const", start, names).map(node => ({ ...node, using: kind === "await" ? "async" : "sync" }));
    return list.length === 1 ? list[0] : list;
  }

  // The quoted path that ends an import or re-export.
  moduleSource(start, after) {
    const scanner = this.scanner;
    this.trivia();
    const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
    const token = parser.take();
    if (token.kind !== "string") scanner.error("NRS078", "Expected a quoted module specifier", { start });
    scanner.pos = token.end;
    this.trivia();
    const terminated = scanner.eat(";");
    if (!terminated && !scanner.eof() && !/[\r\n]/.test(scanner.src.slice(token.end, scanner.pos))) scanner.error("NRS078", `Expected a semicolon or newline after ${after}`, { start: token.end });
    if (!terminated) scanner.pos = token.end;
    return { source: { type: "Literal", value: token.value, start: token.start, end: token.end }, end: scanner.pos };
  }

  statement(topLevel, depth, names) {
    const scanner = this.scanner;
    // Whether a function surrounds this statement, for `value?` to return from.
    this.inside = depth > 0;
    const start = scanner.pos;
    if (scanner.peek() === "@") {
      const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      const decorators = parser.decorators(true);
      scanner.pos = decorators[decorators.length - 1].end;
      this.trivia();
      const declaration = this.statement(topLevel, depth, names);
      if (declaration.type !== "ClassDeclaration") scanner.error("NRS071", "Decorators require a class declaration", { start });
      return { ...declaration, decorators, start };
    }
    let kind = scanner.read(IDENTIFIER);
    if (kind && !RESERVED_WORDS.has(kind)) {
      const afterLabel = scanner.pos;
      this.trivia();
      if (scanner.peek() === ":" && scanner.src[scanner.pos + 1] !== ":") {
        scanner.pos++;
        this.trivia();
        const labelStart = scanner.pos;
        const target = scanner.read(IDENTIFIER);
        scanner.pos = labelStart;
        if (!["for", "while", "do"].includes(target)) scanner.error("NRS072", "Labels may only prefix a loop", { start });
        if (this.labels.includes(kind)) scanner.error("NRS072", `Duplicate label '${kind}'`, { start });
        this.labels.push(kind);
        const body = this.statement(false, depth, names);
        this.labels.pop();
        return { type: "LabeledStatement", label: { type: "Identifier", name: kind, start, end: afterLabel }, body, start, end: body.end };
      }
      scanner.pos = afterLabel;
    }
    let async = false;
    if (kind === "async") {
      const afterAsync = scanner.pos;
      this.trivia();
      if (scanner.read(IDENTIFIER) === "function") {
        if (/[\r\n]/.test(scanner.src.slice(afterAsync, scanner.pos))) scanner.error("NRS072", "Async function declarations require the same line", { start });
        kind = "function";
        async = true;
      } else scanner.pos = afterAsync;
    }
    if (kind === "import") {
      const afterImport = scanner.pos;
      this.trivia();
      if (scanner.peek() === "(") kind = null;
      else {
        scanner.pos = afterImport;
        if (!topLevel) scanner.error("NRS078", "Imports are only valid at top level", { start });
        return this.importDeclaration(start, names);
      }
    }
    if (kind === "export") {
      if (!topLevel) scanner.error("NRS078", "Exports are only valid at top level", { start });
      this.trivia();
      if (scanner.eat("*")) {
        const star = scanner.pos - 1;
        this.trivia();
        const afterStar = scanner.pos;
        const specifiers = [];
        const named = scanner.read(IDENTIFIER) === "as";
        if (named) {
          const local = this.name(names, start);
          specifiers.push({ type: "ExportSpecifier", imported: { type: "Identifier", name: "*", start: star, end: star + 1 }, local, namespace: true, start: star, end: local.end });
          this.trivia();
        } else scanner.pos = afterStar;
        if (scanner.read(IDENTIFIER) !== "from") scanner.error("NRS078", "Re-exports must name a module with 'from'", { start });
        const { source, end } = this.moduleSource(start, "re-export");
        return { type: "ExportNamedDeclaration", specifiers, ...(named ? {} : { all: true }), source, exported: true, start, end };
      }
      const typeList = /type\s*(?=\{)/y;
      typeList.lastIndex = scanner.pos;
      const typeOnly = typeList.test(scanner.src);
      if (typeOnly) scanner.pos = typeList.lastIndex;
      if (scanner.peek() === "{") {
        scanner.expect("{", "NRS078", "Expected named exports in braces");
        const specifiers = [];
        this.trivia();
        while (scanner.peek() !== "}") {
          const importedStart = scanner.pos;
          const importedName = scanner.read(IDENTIFIER);
          const isDefault = importedName === "default";
          if (!importedName || RESERVED_WORDS.has(importedName) && !isDefault) scanner.error("NRS070", "Expected a non-reserved NiralScript identifier", { start: importedStart });
          const imported = { type: "Identifier", name: importedName, start: importedStart, end: scanner.pos };
          let local = imported;
          this.trivia();
          const afterName = scanner.pos;
          if (scanner.read(IDENTIFIER) === "as") {
            this.trivia();
            const localStart = scanner.pos;
            if (scanner.read(IDENTIFIER) === "default") local = { type: "Identifier", name: "default", start: localStart, end: scanner.pos };
            else { scanner.pos = localStart; local = this.name(new Set(), localStart); }
          } else {
            scanner.pos = afterName;
            if (isDefault) scanner.error("NRS078", "Name the default re-export: default as name", { start: importedStart });
          }
          if (specifiers.some(other => other.local.name === local.name)) scanner.error("NRS070", `Duplicate declaration '${local.name}'`, { start: local.start });
          specifiers.push({ type: "ExportSpecifier", imported, local, start: imported.start, end: local.end });
          this.trivia();
          if (!scanner.eat(",")) break;
          this.trivia();
        }
        scanner.expect("}", "NRS078", "Expected '}' after named exports");
        const closed = scanner.pos;
        this.trivia();
        const flags = { ...(typeOnly ? { typeOnly } : {}), exported: true };
        if (scanner.read(IDENTIFIER) !== "from") {
          // Without a module the list exports names of this one.
          if (specifiers.some(({ imported }) => imported.name === "default")) scanner.error("NRS078", "Only a module's own names can be listed; default is not one", { start });
          scanner.pos = closed;
          this.trivia();
          const ended = scanner.eat(";");
          if (!ended && !scanner.eof() && !/[\r\n]/.test(scanner.src.slice(closed, scanner.pos))) scanner.error("NRS078", "Expected 'from', a semicolon or a newline after named exports", { start: closed });
          if (!ended) scanner.pos = closed;
          return { type: "ExportNamedDeclaration", specifiers, source: null, ...flags, start, end: scanner.pos };
        }
        for (const { local } of typeOnly ? [] : specifiers) {
          if (names.has(local.name)) scanner.error("NRS070", `Duplicate declaration '${local.name}'`, { start: local.start });
          names.add(local.name);
        }
        const { source, end } = this.moduleSource(start, "re-export");
        return { type: "ExportNamedDeclaration", specifiers, source, ...flags, start, end };
      }
      const declarationStart = scanner.pos;
      const declarationKind = scanner.read(IDENTIFIER);
      if (!["const", "function", "async", "type", "interface", "class", "abstract", "enum", "default"].includes(declarationKind)) scanner.error("NRS078", "Only constants, functions, classes, enums and types can be exported", { start });
      scanner.pos = declarationStart;
      if (declarationKind === "default") return this.defaultExport(start, depth, names);
      const declaration = this.statement(topLevel, depth, names);
      if (Array.isArray(declaration)) return declaration.map((node, index) => ({ ...node, exported: true, ...(index ? {} : { start }) }));
      if (!["VariableDeclaration", "FunctionDeclaration", "TypeAliasDeclaration", "InterfaceDeclaration", "ClassDeclaration", "EnumDeclaration"].includes(declaration.type)) scanner.error("NRS078", "Only constants, functions, classes, enums and types can be exported", { start });
      return { ...declaration, exported: true, start };
    }
    if (kind === "class") return this.classDeclaration(start, depth, names);
    if (kind === "abstract") {
      const afterWord = scanner.pos;
      this.trivia();
      if (scanner.read(IDENTIFIER) === "class") return this.classDeclaration(start, depth, names, false, true);
      scanner.pos = afterWord;
    }
    if (kind === "type") {
      if (!topLevel) scanner.error("NRS080", "Type aliases are declared at module top level", { start });
      const id = this.name(new Set(), start);
      this.trivia();
      const genericParser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      const typeParameters = readTypeParameters(genericParser);
      if (typeParameters) { scanner.pos = typeParameters.end; this.trivia(); }
      scanner.expect("=", "NRS080", "Expected '=' after type name");
      const annotationStart = scanner.pos;
      this.trivia();
      // type UserId = distinct string: a string that no other string can stand in for.
      const distinct = scanner.read(/distinct[ \t]+(?!extends\b)(?=[A-Za-z_$({["'`\d])/y) !== null;
      const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      let { value, end } = readType(parser);
      if (distinct) value = { kind: "distinct", name: id.name, target: value, start: annotationStart };
      scanner.pos = end;
      scanner.eat(";");
      return { type: "TypeAliasDeclaration", id, ...(typeParameters ? { typeParameters } : {}), value: { type: "TypeAnnotation", value, start: annotationStart, end }, start, end: scanner.pos };
    }
    if (kind === "enum") {
      if (!topLevel) scanner.error("NRS080", "Enums are declared at module top level", { start });
      const id = this.name(names ?? new Set(), start);
      this.trivia();
      let typeParameters = null;
      if (scanner.peek() === "<") {
        const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
        typeParameters = readTypeParameters(parser);
        scanner.pos = typeParameters.end;
        this.trivia();
      }
      scanner.expect("{", "NRS080", "Expected '{' after enum name");

      const members = [];
      const seen = new Set();
      // Members without a value number up from the previous one, as they do in
      // TypeScript, so `enum E { A, B }` is 0 and 1.
      let nextAuto = 0;
      for (;;) {
        this.trivia();
        if (scanner.eat("}")) break;
        if (scanner.eof()) scanner.error("NRS080", "Enum is never closed", { start });

        const memberStart = scanner.pos;
        const key = scanner.read(IDENTIFIER);
        if (!key) scanner.error("NRS080", "Expected an enum member name", { start: memberStart });
        if (RESERVED_WORDS.has(key)) scanner.error("NRS080", `'${key}' is reserved and cannot name an enum member`, { start: memberStart });
        if (seen.has(key)) scanner.error("NRS080", `Duplicate enum member '${key}'`, { start: memberStart });
        seen.add(key);
        const keyNode = { type: "Identifier", name: key, start: memberStart, end: scanner.pos };

        this.trivia();
        let value;
        if (scanner.peek() === "(") {
          // A member that carries data: Ok(value: T).
          const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
          parser.take();
          const fields = [];
          while (parser.peek().kind !== ")") {
            const name = parser.expect("identifier");
            if (name.value === "kind" || fields.some(field => field.name === name.value)) scanner.error("NRS080", name.value === "kind" ? "'kind' already tells which member a value is; choose another name" : `Duplicate field '${name.value}'`, { start: name.start });
            const typeAnnotation = parser.annotation();
            fields.push({ type: "EnumField", name: name.value, ...(typeAnnotation ? { typeAnnotation } : {}), start: name.start, end: typeAnnotation?.end ?? name.end });
            if (!parser.eat(",")) break;
          }
          scanner.pos = parser.expect(")").end;
          members.push({ type: "EnumMember", key: keyNode, fields, value: null, start: memberStart, end: scanner.pos });
          this.trivia();
          if (!scanner.eat(",") && scanner.peek() !== "}") scanner.error("NRS080", "Expected ',' or '}' after an enum member", { start: scanner.pos });
          continue;
        }
        let written = false;
        if (scanner.eat("=")) {
          written = true;
          this.trivia();
          const valueStart = scanner.pos;
          const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
          let expression = parser.expression();
          // The tokenizer reads ahead, so its position is past the literal.
          // The node's own end is where the value actually stops.
          scanner.pos = expression.end;
          if (expression.type === "UnaryExpression" && expression.operator === "-" && typeof expression.argument.value === "number") {
            expression = { type: "Literal", value: -expression.argument.value, start: expression.start, end: expression.end };
          }
          // Only literals, so the value is known at compile time and the member
          // can be both a value and a type.
          if (expression.type !== "Literal" || !["string", "number"].includes(typeof expression.value)) {
            scanner.error("NRS080", "Enum members take a string or number literal", { start: valueStart });
          }
          value = expression;
          if (typeof expression.value === "number") nextAuto = expression.value + 1;
        } else {
          value = { type: "Literal", value: nextAuto, start: keyNode.end, end: keyNode.end };
          nextAuto += 1;
        }

        members.push({ type: "EnumMember", key: keyNode, value, ...(written ? { written } : {}), start: memberStart, end: scanner.pos });
        this.trivia();
        if (!scanner.eat(",") && scanner.peek() !== "}") {
          scanner.error("NRS080", "Expected ',' or '}' after an enum member", { start: scanner.pos });
        }
      }

      if (members.length === 0) scanner.error("NRS080", "Enum needs at least one member", { start });
      scanner.eat(";");
      if (!members.some(member => member.fields)) {
        if (typeParameters) scanner.error("NRS080", "Only an enum whose members carry data takes type parameters", { start: typeParameters.start });
        return { type: "EnumDeclaration", id, members, start, end: scanner.pos };
      }
      const numbered = members.find(member => member.written);
      if (numbered) scanner.error("NRS080", "An enum whose members carry data gives none of them a value", { start: numbered.start });
      return { type: "EnumDeclaration", id, data: true, ...(typeParameters ? { typeParameters } : {}), members: members.map(member => ({ ...member, value: null, fields: member.fields ?? [] })), start, end: scanner.pos };
    }
    if (kind === "interface") {
      if (!topLevel) scanner.error("NRS080", "Interfaces are declared at module top level", { start });
      const id = this.name(new Set(), start);
      this.trivia();
      const genericParser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      const typeParameters = readTypeParameters(genericParser);
      if (typeParameters) { scanner.pos = typeParameters.end; this.trivia(); }
      const extendsTypes = [];
      const afterId = scanner.pos;
      if (scanner.read(IDENTIFIER) === "extends") {
        do {
          this.trivia();
          const extParser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
          const { value: extValue, end: extEnd } = readType(extParser);
          extendsTypes.push({ type: "TypeAnnotation", value: extValue, start: scanner.pos, end: extEnd });
          scanner.pos = extEnd;
          this.trivia();
        } while (scanner.eat(","));
      } else scanner.pos = afterId;
      this.trivia();
      scanner.expect("{", "NRS080", "Expected '{' for interface body");
      const bodyParser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      const { value: members, end: closeEnd } = readMembers(bodyParser);
      scanner.pos = closeEnd;
      const bodyAnnotation = { type: "TypeAnnotation", value: members, start: start, end: closeEnd };
      return { type: "InterfaceDeclaration", id, ...(typeParameters ? { typeParameters } : {}), ...(extendsTypes.length ? { extends: extendsTypes } : {}), value: bodyAnnotation, start, end: scanner.pos };
    }
    if (kind === "input") {
      if (!topLevel) scanner.error("NRS072", "Inputs are only valid at component top level", { start });
      const id = this.name(names, start);
      const typeAnnotation = this.annotation();
      if (typeAnnotation) id.typeAnnotation = typeAnnotation;
      this.trivia();
      const terminated = scanner.eat(";");
      const bindingEnd = typeAnnotation?.end ?? id.end;
      if (!terminated && !scanner.eof() && !/[\r\n]/.test(scanner.src.slice(id.end, scanner.pos))) scanner.error("NRS072", "Expected a semicolon or newline after input", { start: bindingEnd });
      return { type: "InputDeclaration", id, start, end: terminated ? scanner.pos : bindingEnd };
    }
    if (["state", "derive", "const", "let"].includes(kind)) {
      if (!topLevel && (kind === "state" || kind === "derive")) {
        scanner.error("NRS072", "Reactive declarations must be at component top level", { start });
      }
      if (kind === "const" || kind === "let") {
        const list = this.declarators(kind, start, names);
        return list.length === 1 ? list[0] : list;
      }
      const id = this.name(names, start);
      const typeAnnotation = this.annotation();
      if (typeAnnotation) id.typeAnnotation = typeAnnotation;
      this.trivia();
      scanner.expect("=", "NRS070", `Expected '=' after binding`);
      if (scanner.peek() === "=" || scanner.peek() === ">") scanner.error("NRS070", `Expected an initializer after '=' for '${id.name}'`);
      const init = this.initializer(id.name, start);
      scanner.eat(";");
      return {
        type: kind === "state" ? "StateDeclaration" : "DerivedDeclaration",
        id, init, start, end: scanner.pos,
      };
    }
    if (kind === "function") {
      this.trivia();
      const generator = scanner.eat("*");
      const id = this.name(names, start);
      const first = this.functionRest(start, depth, id, async, "FunctionDeclaration", generator, true);
      return first.type === "OverloadSignature" ? this.overloaded(first, start, depth, topLevel) : first;
    }
    if (kind === "defer" && /[ \t]+(?=[A-Za-z_$])|[ \t]*(?=\{)/y[Symbol.match](scanner.src.slice(scanner.pos))) {
      if (topLevel) scanner.error("NRS072", "defer needs a function or block, whose end is when it runs", { start });
      const body = this.isolated(() => this.branch(0));
      this.inside = depth > 0;
      return { type: "DeferStatement", body, using: awaits(body) ? "async" : "sync", start, end: body.end };
    }
    const using = !async && this.using(kind, start, names);
    if (using) {
      if (topLevel) scanner.error("NRS072", "using needs a function or block, whose end is when it disposes", { start });
      return using;
    }
    if (kind === "for") {
      this.trivia();
      const awaited = scanner.peek() !== "(" && scanner.read(IDENTIFIER) === "await";
      this.trivia();
      scanner.expect("(", "NRS072", "Expected '(' after for");
      this.trivia();
      const headerStart = scanner.pos;
      const declarationKind = scanner.read(IDENTIFIER);
      let init = null;
      let parser;
      if (["const", "let"].includes(declarationKind)) {
        const id = this.pattern(new Set());
        const typeAnnotation = this.annotation();
        if (typeAnnotation) id.typeAnnotation = typeAnnotation;
        this.trivia();
        parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
        if (parser.peek().value === "of" || parser.peek().value === "in") {
          const iteration = parser.take().value;
          if (iteration === "in" && id.type !== "Identifier") scanner.error("NRS072", "For-in keys require an identifier binding", { start: id.start });
          if (iteration === "in" && typeAnnotation) scanner.error("NRS072", "For-in keys are always strings", { start: typeAnnotation.start });
          if (iteration === "in" && awaited) scanner.error("NRS072", "for await loops use 'of'", { start });
          const right = parser.expression();
          parser.expect(")");
          scanner.pos = parser.scanner.pos;
          this.loopDepth++;
          const body = this.branch(depth);
          this.loopDepth--;
          return { type: iteration === "in" ? "ForInStatement" : "ForOfStatement", kind: declarationKind, ...(awaited ? { await: true } : {}), id, right, body, start, end: body.end };
        }
        parser.expect("=");
        const value = parser.expression();
        init = { type: "VariableDeclaration", kind: declarationKind, id, init: value, start: headerStart, end: value.end };
        const list = [init];
        const names = new Set(patternBindings(id).map(binding => binding.id.name));
        while (parser.eat(",")) {
          const next = parser.binding(names, false, true);
          parser.expect("=");
          const right = parser.expression();
          list.push({ type: "VariableDeclaration", kind: declarationKind, id: next, init: right, start: next.start, end: right.end });
        }
        if (list.length > 1) init = { type: "StatementList", body: list, start: headerStart, end: list.at(-1).end };
      } else {
        parser = new ExpressionParser(scanner.src, scanner.filename, headerStart, scanner.src.length);
        if (parser.peek().kind !== ";") init = this.simpleStatements(parser);
      }
      if (awaited) scanner.error("NRS072", "for await loops use 'of'", { start });
      parser.expect(";");
      const test = parser.peek().kind === ";" ? null : parser.expression();
      parser.expect(";");
      const update = parser.peek().kind === ")" ? null : this.simpleStatements(parser);
      parser.expect(")");
      scanner.pos = parser.scanner.pos;
      this.loopDepth++;
      const body = this.branch(depth);
      this.loopDepth--;
      return { type: "ForStatement", init, test, update, body, start, end: body.end };
    }
    if (kind === "while") {
      this.trivia();
      scanner.expect("(", "NRS072", "Expected '(' after while");
      const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      const test = parser.expression();
      parser.expect(")");
      scanner.pos = parser.scanner.pos;
      this.loopDepth++;
      const body = this.branch(depth);
      this.loopDepth--;
      return { type: "WhileStatement", test, body, start, end: body.end };
    }
    if (kind === "do") {
      this.trivia();
      this.loopDepth++;
      const body = this.branch(depth);
      this.loopDepth--;
      this.trivia();
      if (scanner.read(IDENTIFIER) !== "while") scanner.error("NRS072", "Expected 'while' after do block", { start });
      this.trivia();
      scanner.expect("(", "NRS072", "Expected '(' after while");
      const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      const test = parser.expression();
      parser.expect(")");
      scanner.pos = parser.scanner.pos;
      this.trivia();
      scanner.eat(";");
      return { type: "DoWhileStatement", test, body, start, end: scanner.pos };
    }
    if (kind === "break" || kind === "continue") {
      if (kind === "continue" ? !this.loopDepth : !this.loopDepth && !this.switchDepth) {
        scanner.error("NRS072", kind === "continue" ? "continue is only valid inside a loop" : this.arm ? "A match arm cannot break out of a loop; let the match give a value and test that" : "break is only valid inside a loop or switch", { start });
      }
      const keywordEnd = scanner.pos;
      this.trivia();
      let label = null;
      const sameLine = !/[\r\n]/.test(scanner.src.slice(keywordEnd, scanner.pos));
      const labelStart = scanner.pos;
      const candidate = sameLine ? scanner.read(IDENTIFIER) : "";
      if (candidate && !RESERVED_WORDS.has(candidate)) {
        if (!this.labels.includes(candidate)) scanner.error("NRS072", `Undefined label '${candidate}'`, { start: labelStart });
        label = { type: "Identifier", name: candidate, start: labelStart, end: scanner.pos };
        this.trivia();
      } else scanner.pos = labelStart;
      if (!scanner.eat(";") && scanner.peek() !== "}" && !scanner.eof() && !/[\r\n]/.test(scanner.src.slice(label?.end ?? keywordEnd, scanner.pos))) scanner.error("NRS072", "Expected a semicolon or newline after " + kind, { start });
      return { type: kind === "break" ? "BreakStatement" : "ContinueStatement", ...(label ? { label } : {}), start, end: scanner.pos };
    }
    if (kind === "if") {
      this.trivia();
      scanner.expect("(", "NRS072", "Expected '(' after if");
      const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      const test = parser.expression();
      parser.expect(")");
      scanner.pos = parser.scanner.pos;
      const consequent = this.branch(depth);
      this.trivia();
      let alternate = null;
      const afterConsequent = scanner.pos;
      if (scanner.read(IDENTIFIER) === "else") {
        this.trivia();
        const branchStart = scanner.pos;
        const branch = scanner.read(IDENTIFIER);
        scanner.pos = branchStart;
        alternate = branch === "if" ? this.statement(false, depth, new Set()) : this.branch(depth);
      } else scanner.pos = afterConsequent;
      return { type: "IfStatement", test, consequent, alternate, start, end: alternate?.end ?? consequent.end };
    }
    if (kind === "try") {
      const block = this.block(depth);
      let handler = null;
      let finalizer = null;
      this.trivia();
      let next = scanner.pos;
      if (scanner.read(IDENTIFIER) === "catch") {
        this.trivia();
        const parameters = new Set();
        let param = null;
        if (scanner.eat("(")) {
          param = this.pattern(parameters);
          this.trivia();
          scanner.expect(")", "NRS072", "Expected ')' after catch binding");
        }
        const body = this.block(depth, parameters);
        handler = { type: "CatchClause", param, body, start: next, end: body.end };
      } else scanner.pos = next;
      this.trivia();
      next = scanner.pos;
      if (scanner.read(IDENTIFIER) === "finally") finalizer = this.block(depth);
      else scanner.pos = next;
      if (!handler && !finalizer) scanner.error("NRS072", "Try requires catch or finally", { start });
      return { type: "TryStatement", block, handler, finalizer, start, end: finalizer?.end ?? handler.end };
    }
    if (kind === "switch") {
      this.trivia();
      scanner.expect("(", "NRS072", "Expected '(' after switch");
      const head = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
      const discriminant = head.expression();
      head.expect(")");
      scanner.pos = head.scanner.pos;
      this.trivia();
      scanner.expect("{", "NRS072", "Expected '{' after switch (...)");

      const cases = [];
      let seenDefault = false;
      // `break` is legal in a switch, `continue` is not, so the two are counted apart.
      this.switchDepth++;
      for (;;) {
        this.trivia();
        if (scanner.eat("}")) break;
        if (scanner.eof()) scanner.error("NRS072", "Switch is never closed", { start });

        const caseStart = scanner.pos;
        const word = scanner.read(IDENTIFIER);
        let test = null;
        if (word === "case") {
          const parser = new ExpressionParser(scanner.src, scanner.filename, scanner.pos, scanner.src.length);
          if (parser.peek().kind === ":") scanner.error("NRS072", "Case needs a value to match", { start: caseStart });
          test = parser.expression();
          parser.expect(":");
          scanner.pos = parser.scanner.pos;
        } else if (word === "default") {
          // Two defaults is a typo the runtime would silently ignore, so it
          // is rejected here where the author can still see both.
          if (seenDefault) scanner.error("NRS072", "Switch already has a default", { start: caseStart });
          seenDefault = true;
          this.trivia();
          scanner.expect(":", "NRS072", "Expected ':' after default");
        } else {
          scanner.error("NRS072", "Expected 'case' or 'default' inside a switch", { start: caseStart });
        }

        // Statements up to the next case, default or the closing brace, so
        // `case 1: return x` needs no braces. Each clause is its own scope:
        // JavaScript shares one, where a `let` skipped by jumping to a later
        // case throws when that case reads it.
        const names = new Set();
        const body = [];
        for (;;) {
          this.trivia();
          const probe = scanner.pos;
          if (scanner.peek() === "}") break;
          const next = scanner.read(IDENTIFIER);
          scanner.pos = probe;
          if (next === "case" || next === "default") break;
          if (scanner.eof()) scanner.error("NRS072", "Switch is never closed", { start });
          if (!scanner.eat(";")) body.push(...[this.statement(false, depth, names)].flat());
        }
        const disposed = body.find(node => node.using);
        if (disposed) scanner.error("NRS072", "using and defer in a case need a braced block, whose end is when they run", { start: disposed.start });
        cases.push({ type: "SwitchCase", test, body, start: caseStart, end: scanner.pos });
      }
      this.switchDepth--;

      if (cases.length === 0) scanner.error("NRS072", "Switch needs at least one case", { start });
      return { type: "SwitchStatement", discriminant, cases, start, end: scanner.pos };
    }
    if (kind === "throw") {
      const argumentStart = scanner.pos;
      const raw = readExpressionStatement(scanner, true);
      if (this.empty(raw)) scanner.error("NRS072", "Throw requires an expression on the same line", { start });
      const argument = parseExpression(scanner.src, scanner.filename, argumentStart, scanner.pos);
      scanner.eat(";");
      return { type: "ThrowStatement", argument, start, end: scanner.pos };
    }
    if (kind === "return") {
      if (!depth) scanner.error("NRS072", this.arm ? "A match arm cannot return from the function; let the match give a value and return that" : "Return is only valid inside a function", { start });
      const argumentStart = scanner.pos;
      const raw = readExpressionStatement(scanner, true);
      let argument = null;
      if (!this.empty(raw)) {
        const parser = new ExpressionParser(scanner.src, scanner.filename, argumentStart, scanner.pos);
        argument = parser.propagated(parser.expression(), true);
        parser.expect("eof");
      }
      scanner.eat(";");
      return { type: "ReturnStatement", argument, start, end: scanner.pos };
    }
    const isDelete = kind === "delete";
    if (!isDelete) scanner.pos = start;
    if (scanner.peek() === "{" && !isDelete) return this.block(depth);
    const expressionStart = scanner.pos;
    readExpressionStatement(scanner, true);
    const parser = new ExpressionParser(scanner.src, scanner.filename, expressionStart, scanner.pos);
    const statement = isDelete ? this.deletion(parser, start) : this.simpleStatement(parser);
    parser.expect("eof");
    scanner.eat(";");
    return { ...statement, start, end: scanner.pos };
  }

  // Removing a property writes to the object as much as assigning undefined does,
  // so that is what it is to every check; only the emitted code differs.
  deletion(parser, start) {
    let target = parser.unary();
    while (target.type === "ParenthesizedExpression") target = target.expression;
    if (target.type !== "MemberExpression") this.scanner.error("NRS072", "delete removes a property, such as delete item.name", { start });
    if (target.property.name?.startsWith("#")) this.scanner.error("NRS072", "Private members cannot be deleted", { start });
    const undefinedValue = { type: "Literal", value: undefined, start: target.start, end: target.end };
    return { type: "AssignmentStatement", left: parser.assignmentTarget(target), operator: "delete", right: undefinedValue, start, end: target.end };
  }

  // The comma-separated statements a for header may hold.
  simpleStatements(parser) {
    const list = [this.simpleStatement(parser)];
    while (parser.eat(",")) list.push(this.simpleStatement(parser));
    return list.length === 1 ? list[0] : { type: "StatementList", body: list, start: list[0].start, end: list.at(-1).end };
  }

  simpleStatement(parser) {
    const scanner = this.scanner;
    const start = parser.peek().start;
    const destructured = parser.destructuringAssignment();
    if (destructured) return destructured;
    const prefix = ["++", "--"].includes(parser.peek().kind) ? parser.take() : null;
    const expression = parser.asserted(parser.expression());
    if (!prefix && expression.type === "UpdateExpression") return expression.statement;
    const operator = prefix ?? parser.peek();
    let statement;
    if (["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??=", "++", "--"].includes(operator.kind)) {
      if (!prefix) parser.take();
      if (!["Identifier", "MemberExpression"].includes(expression.type)) scanner.error("NRS072", "Invalid assignment target", { start });
      for (let target = expression; target && ["MemberExpression", "CallExpression"].includes(target.type); target = target.object ?? target.callee) if (target.optional) scanner.error("NRS072", "Optional chains cannot be assignment targets", { start });
      const update = ["++", "--"].includes(operator.kind);
      const right = update ? { type: "Literal", value: 1, start: operator.start, end: operator.end } : operator.kind === "=" ? parser.propagated(parser.expression(), this.inside) : parser.expression();
      statement = { type: "AssignmentStatement", left: expression, operator: update ? operator.kind === "++" ? "+=" : "-=" : operator.kind, ...(update ? { update: true } : {}), right };
    } else {
      if (!["CallExpression", "NewExpression", "AwaitExpression", "YieldExpression", "ImportExpression", "MatchExpression"].includes(expression.type)) scanner.error("NRS072", "Only calls, construction, await, yield and assignments are expression statements", { start });
      statement = { type: "ExpressionStatement", expression: parser.propagated(expression, this.inside) };
      if (statement.expression !== expression) return { ...statement, start, end: statement.expression.end };
    }
    return { ...statement, start, end: Math.max(expression.end, statement.right?.end ?? expression.end) };
  }

  empty(raw) {
    return /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*$/.test(raw);
  }

  // Reads a value up to the end of its line or, in a list, to the comma after it.
  initializer(name, start, list = false) {
    const scanner = this.scanner;
    const expressionStart = scanner.pos;
    const text = readExpressionStatement(scanner, true);
    if (this.empty(text)) scanner.error("NRS070", `Expected an initializer for '${name}'`, { start });
    const parser = new ExpressionParser(scanner.src, scanner.filename, expressionStart, scanner.pos);
    const expression = parser.propagated(parser.expression(), this.inside);
    if (list && parser.peek().kind === ",") scanner.pos = parser.peek().start;
    else parser.expect("eof");
    return { ...expression, raw: scanner.src.slice(expressionStart, scanner.pos), start: expressionStart, end: scanner.pos };
  }
}

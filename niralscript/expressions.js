// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
import { Scanner, RESERVED_WORDS, readRegExp } from "./scanner.js";
import { StatementParser } from "./parser.js";
import { noteTypeSyntax, readType, readTypeParameters } from "./type-syntax.js";

const PRECEDENCE = new Map([
  ["??", 1], ["||", 1], ["&&", 2],
  ["|", 3], ["^", 4], ["&", 5],
  ["===", 6], ["!==", 6],
  ["<", 7], ["<=", 7], [">", 7], [">=", 7], ["instanceof", 7], ["in", 7],
  ["..", 7.5], ["..=", 7.5],
  ["<<", 8], [">>", 8], [">>>", 8],
  ["+", 9], ["-", 9], ["*", 10], ["/", 10], ["%", 10],
  ["**", 11],
]);
const RIGHT_ASSOCIATIVE = new Set(["**"]);
const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
const NUMBER = /0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*n?|0[bB][01](?:_?[01])*n?|0[oO][0-7](?:_?[0-7])*n?|(?:0|[1-9](?:_?\d)*)n|(?:(?:0|[1-9](?:_?\d)*)(?:\.(?!\.)(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?/y;
const SYMBOL = /\|>|>>>=?|<<=?|>>=?|===|!==|==|!=|<=|>=|&&=?|\|\|=?|\*\*=?|\+\+|--|=>|\?\?=?|\?\.|[&|^]=?|~|[+\-*/%!=<>]=?|[()[\]{},.;:?`|#@]/y;

export function parseExpression(source, filename, start, end) {
  const parser = new ExpressionParser(source, filename, start, end);
  const expression = parser.expression();
  parser.expect("eof");
  return expression;
}

export function patternBindings(pattern, shorthand = false, path = []) {
  if (!pattern) return [];
  if (pattern.type === "AssignmentPattern") return patternBindings(pattern.left, shorthand, path);
  if (pattern.type === "RestElement") return patternBindings(pattern.argument, false, path);
  if (pattern.type === "Identifier") return [{ id: pattern, shorthand, path }];
  if (pattern.type === "ArrayPattern") return pattern.elements.flatMap((item, index) => patternBindings(item, false, [...path, index]));
  return pattern.properties.flatMap(property => property.type === "RestElement" ? patternBindings(property, false, path) : patternBindings(property.value, property.shorthand, [...path, property.key.name ?? property.key.value]));
}

// Whether a node waits for a promise itself, rather than in a function inside it.
export function awaits(node) {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(awaits);
  if (node.type === "AwaitExpression" || node.type === "ForOfStatement" && node.await || node.using === "async") return true;
  if (["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration", "MethodDefinition", "PropertyDefinition", "TypeAnnotation"].includes(node.type)) return false;
  return Object.values(node).some(child => typeof child === "object" && awaits(child));
}

export function patternExpressions(pattern) {
  if (!pattern) return [];
  if (pattern.type === "AssignmentPattern") return [...patternExpressions(pattern.left), pattern.right];
  if (pattern.type === "RestElement") return patternExpressions(pattern.argument);
  if (pattern.type === "ArrayPattern") return pattern.elements.flatMap(patternExpressions);
  if (pattern.type === "ObjectPattern") return pattern.properties.flatMap(property => patternExpressions(property.value ?? property));
  return [];
}

export class ExpressionParser {
  constructor(source, filename, start, end) {
    this.scanner = new Scanner(source, filename);
    this.scanner.pos = start;
    this.end = end;
    this.current = null;
  }

  error(message, start = this.scanner.pos) {
    this.scanner.error("NRS071", message, { start, end: Math.min(start + 1, this.end) });
  }

  peek() {
    if (this.current) return this.current;
    const scanner = this.scanner;
    while (scanner.pos < this.end) {
      const code = scanner.src.charCodeAt(scanner.pos);
      if (code === 32 || (code >= 9 && code <= 13) || (code > 127 && /\s/.test(scanner.peek()))) scanner.pos++;
      else if (code === 47 && scanner.eat("//")) {
        while (scanner.pos < this.end && !/[\r\n]/.test(scanner.peek())) scanner.pos++;
      } else if (code === 47 && scanner.eat("/*")) {
        scanner.readUntil("*/");
        if (scanner.pos >= this.end) this.error("Unclosed expression comment");
        scanner.pos += 2;
      } else break;
    }
    const start = scanner.pos;
    const char = scanner.peek();
    const code = scanner.src.charCodeAt(start);
    let kind;
    let value;
    if (start >= this.end) kind = "eof";
    else if (char === '"' || char === "'") {
      kind = "string";
      const quote = char;
      scanner.pos++;
      value = this.text(quote);
      if (!scanner.eat(quote)) this.error("Expected closing quote", start);
    } else if ((code >= 48 && code <= 57) || (char === "." && scanner.src.charCodeAt(start + 1) >= 48 && scanner.src.charCodeAt(start + 1) <= 57)) {
      kind = "number";
      const raw = scanner.read(NUMBER);
      if (raw.endsWith("n")) value = BigInt(raw.slice(0, -1).replace(/_/g, ""));
      else value = Number(raw.replace(/_/g, ""));
    } else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36) {
      kind = "identifier";
      value = scanner.read(IDENTIFIER);
    } else if (scanner.startsWith("...")) {
      kind = value = "...";
      scanner.pos += 3;
    } else if (scanner.startsWith("..")) {
      kind = value = scanner.startsWith("..=") ? "..=" : "..";
      scanner.pos += kind.length;
    } else if ("()[]{},.:`;".includes(char)) {
      kind = value = char;
      scanner.pos++;
    }
    else if ((value = scanner.read(SYMBOL)) !== null) kind = value;
    else this.error(`Unsupported expression token '${scanner.peek()}'`);
    this.current = { kind, value, start, end: scanner.pos };
    return this.current;
  }

  take() {
    const token = this.peek();
    this.current = null;
    this.lastEnd = token.end;
    return token;
  }

  eat(kind) {
    if (this.peek().kind !== kind) return null;
    return this.take();
  }

  expect(kind) {
    const token = this.peek();
    if (token.kind !== kind) this.error(`Expected '${kind}', found '${token.value ?? token.kind}'`, token.start);
    return this.take();
  }

  // Closes a type-argument list. A `>>` or `>>>` token (shift operators) is split so
  // the leading `>` closes this list and the remaining `>` tokens stay for outer lists.
  expectClose() {
    const token = this.peek();
    if (/^>[>=]/.test(token.kind)) {
      this.current = null;
      this.lastEnd = this.scanner.pos = token.start + 1;
      return { kind: ">", value: ">", start: token.start, end: token.start + 1 };
    }
    return this.expect(">");
  }

  annotation(result = false) {
    const colon = this.eat(":");
    if (!colon) return null;
    const { value, end } = readType(this, { result });
    return { type: "TypeAnnotation", value, start: colon.start, end };
  }

  decorators(allowed) {
    if (this.peek().kind !== "@") return [];
    const list = [];
    while (this.peek().kind === "@") {
      const at = this.take();
      if (!allowed) this.error("Decorators require a class declaration", at.start);
      const token = this.peek();
      if (token.kind !== "identifier" || RESERVED_WORDS.has(token.value)) this.error("Expected a decorator name", token.start);
      this.take();
      let expression = { type: "Identifier", name: token.value, start: token.start, end: token.end };
      while (this.peek().kind === ".") {
        this.take();
        const property = this.expect("identifier");
        expression = { type: "MemberExpression", object: expression, property: { type: "Identifier", name: property.value, start: property.start, end: property.end }, computed: false, start: expression.start, end: property.end };
      }
      if (this.eat("(")) {
        const args = this.list(")", true);
        expression = { type: "CallExpression", callee: expression, arguments: args.items, start: expression.start, end: args.end };
      }
      list.push({ type: "Decorator", expression, start: at.start, end: expression.end });
    }
    return list;
  }

  parameter() {
    const node = this.expression();
    const typeAnnotation = this.annotation();
    return typeAnnotation ? { ...node, typeAnnotation } : node;
  }

  binding(names, defaults = true, annotation = false) {
    const token = this.take();
    let node;
    if (token.kind === "...") {
      const argument = this.binding(names, false, annotation);
      if (argument.type !== "Identifier") this.error("Rest requires an identifier", token.start);
      return { type: "RestElement", argument, typeAnnotation: argument.typeAnnotation, start: token.start, end: argument.typeAnnotation?.end ?? argument.end };
    }
    if (token.kind === "identifier") node = this.pattern({ type: "Identifier", name: token.value, start: token.start, end: token.end }, names);
    else if (token.kind === "[" || token.kind === "{") {
      const array = token.kind === "[";
      const close = array ? "]" : "}";
      const items = [];
      while (this.peek().kind !== close) {
        if (array && this.eat(",")) { items.push(null); continue; }
        let item;
        if (array || this.peek().kind === "...") item = this.binding(names);
        else {
          const key = this.take();
          if (!["identifier", "string", "number"].includes(key.kind)) this.error("Expected a binding property", key.start);
          const property = key.kind === "identifier" ? { type: "Identifier", name: key.value, start: key.start, end: key.end } : { type: "Literal", value: key.value, start: key.start, end: key.end };
          const shorthand = !this.eat(":");
          let value;
          if (shorthand) {
            if (key.kind !== "identifier") this.error("Expected a binding name", key.start);
            value = this.pattern({ ...property }, names);
            if (this.eat("=")) { const right = this.expression(); value = { type: "AssignmentPattern", left: value, right, start: value.start, end: right.end }; }
          } else value = this.binding(names);
          item = { type: "Property", key: property, value, shorthand, start: key.start, end: value.end };
        }
        items.push(item);
        if (item.type === "RestElement" && this.peek().kind !== close) this.error("Rest must be last without a trailing comma", item.start);
        if (!this.eat(",")) break;
      }
      node = { type: array ? "ArrayPattern" : "ObjectPattern", [array ? "elements" : "properties"]: items, start: token.start, end: this.expect(close).end };
    } else this.error("Expected a binding pattern", token.start);
    if (annotation) {
      const question = this.eat("?");
      const typeAnnotation = this.annotation();
      if (question) {
        if (!typeAnnotation) this.error("An optional parameter needs a type: name?: type", question.start);
        if (this.peek().kind === "=") this.error("A parameter with a default is already optional", question.start);
        // The mark goes from the output with the type.
        typeAnnotation.start = question.start;
        node.optional = true;
      }
      if (typeAnnotation) node.typeAnnotation = typeAnnotation;
    }
    if (defaults && this.eat("=")) {
      const right = this.expression();
      node = { type: "AssignmentPattern", left: node, right, typeAnnotation: node.typeAnnotation, start: node.start, end: right.end };
    }
    return node;
  }

  parameters() {
    const items = [];
    const names = new Set();
    while (this.peek().kind !== ")") {
      const item = this.binding(names, true, true);
      if (items.at(-1)?.optional && !item.optional && !["AssignmentPattern", "RestElement"].includes(item.type)) this.error("A required parameter cannot follow an optional one", item.start);
      items.push(item);
      if (item.type === "RestElement" && this.peek().kind !== ")") this.error("Rest must be the last parameter", item.start);
      if (!this.eat(",")) break;
    }
    return { items, end: this.expect(")").end };
  }

  arrowReturn() {
    const position = this.scanner.pos;
    const current = this.current;
    try {
      const annotation = this.annotation(true);
      if (annotation && this.peek().kind === "=>") return annotation;
    } catch (error) {
      if (error.name !== "NiralScriptError") throw error;
    }
    this.scanner.pos = position;
    this.current = current;
    return null;
  }

  expression() {
    if (this.peek().kind === "identifier" && this.peek().value === "yield") return this.yielded();
    let test = this.binary(1);
    // value |> f is f(value).
    while (this.eat("|>")) {
      if (test.type === "ArrowFunctionExpression") this.error("Arrow operands require parentheses", test.start);
      const callee = this.binary(1);
      if (callee.type === "ArrowFunctionExpression" || this.peek().kind === "=>") this.error("A function after |> needs parentheses", callee.start);
      test = { type: "CallExpression", pipe: true, callee, arguments: [test], start: test.start, end: callee.end };
    }
    if (this.eat("=>")) {
      if (test.type !== "Identifier") this.error("A destructured arrow parameter requires parentheses", test.start);
      return this.arrow([test], test.start, false, test.end);
    }
    if (this.peek().kind !== "?") return test;
    const mark = this.take();
    // Nothing after it: this is `value?`, which only a whole statement may end with.
    if (["eof", ";", ",", "}", ")", "]"].includes(this.peek().kind)) { this.scanner.pos = mark.end; this.current = mark; return test; }
    const consequent = this.expression();
    this.expect(":");
    const alternate = this.expression();
    return { type: "ConditionalExpression", test, consequent, alternate, start: test.start, end: alternate.end };
  }

  yielded() {
    const token = this.take();
    const next = this.peek();
    const sameLine = !/[\r\n]/.test(this.scanner.src.slice(token.end, next.start));
    const delegate = sameLine && !!this.eat("*");
    if (!delegate && (!sameLine || [")", "]", "}", ",", ":", ";", "eof"].includes(next.kind))) return { type: "YieldExpression", argument: null, start: token.start, end: token.end };
    const argument = this.expression();
    return { type: "YieldExpression", ...(delegate ? { delegate: true } : {}), argument, start: token.start, end: argument.end };
  }

  // `f()?` ending a statement: gives what succeeded, or returns what failed from the function.
  propagated(argument, inside) {
    const mark = this.eat("?");
    if (!mark) return argument;
    if (argument.type === "ArrowFunctionExpression") this.error("? returns from the function around it, which here needs a body in braces", mark.start);
    if (argument.type === "ConditionalExpression") this.error("Put parentheses around the choice before ?", mark.start);
    if (!inside) this.error("? returns from a function, so it needs to be inside one", mark.start);
    return { type: "PropagateExpression", argument, start: argument.start, end: mark.end };
  }

  // match (value) { pattern => result, ... }. Anything else named match is a call.
  match(start) {
    const saved = [this.scanner.pos, this.current, this.lastEnd];
    this.take();
    let subject = null;
    try { subject = this.expression(); if (!this.eat(")")) subject = null; }
    catch (error) { if (error.name !== "NiralScriptError") throw error; subject = null; }
    if (!subject || this.peek().kind !== "{" || /[\r\n]/.test(this.scanner.src.slice(this.lastEnd, this.peek().start))) { [this.scanner.pos, this.current, this.lastEnd] = saved; return null; }
    this.take();
    const arms = [];
    while (this.peek().kind !== "}") {
      const armStart = this.peek().start;
      const names = new Set();
      const patterns = [];
      do patterns.push(this.matchPattern(names)); while (this.eat("|"));
      if (patterns.length > 1 && names.size) this.error("Patterns joined by | cannot give names", armStart);
      const guard = this.peek().value === "if" && this.take() ? this.binary(1) : null;
      this.expect("=>");
      let body;
      const next = this.peek();
      const block = next.kind === "{";
      if (block) {
        const parser = new StatementParser(this.scanner.src, this.scanner.filename);
        parser.scanner.pos = next.start;
        parser.arm = true;
        body = parser.block(0, new Set(names));
        this.scanner.pos = this.lastEnd = body.end;
        this.current = null;
        if (body.body.some(node => node.using)) this.error("using and defer need a function or a block of their own", body.start);
      } else if (next.kind === "identifier" && next.value === "throw") {
        this.take();
        const argument = this.expression();
        body = { type: "ThrowStatement", argument, start: next.start, end: argument.end };
      } else body = this.expression();
      arms.push({ type: "MatchArm", patterns, guard, body, start: armStart, end: body.end });
      if (!this.eat(",") && !block && this.peek().kind !== "}") this.error("Expected ',' or '}' after a match arm", this.peek().start);
    }
    const { end } = this.take();
    if (!arms.length) this.error("match needs at least one arm", start);
    return { type: "MatchExpression", subject, arms, start, end };
  }

  matchPattern(names) {
    const { start } = this.peek();
    const name = token => {
      if (token.kind !== "identifier" || RESERVED_WORDS.has(token.value) || /^\$|^__/.test(token.value)) this.error("Expected a name or _", token.start);
      if (token.value === "_") return null;
      if (names.has(token.value)) this.error(`'${token.value}' is named twice in one pattern`, token.start);
      names.add(token.value);
      return { type: "Identifier", name: token.value, start: token.start, end: token.end };
    };
    const constant = value => ({ type: "MatchPattern", kind: value.type === "RangeExpression" ? "range" : "constant", value, start, end: value.end });
    const word = this.peek();
    if (word.kind === "identifier" && !["true", "false", "null", "undefined"].includes(word.value)) {
      this.take();
      if (this.peek().kind !== ".") { const id = name(word); return { type: "MatchPattern", kind: "any", names: [id], start, end: word.end }; }
      let member = { type: "Identifier", name: word.value, start, end: word.end };
      while (this.eat(".")) {
        const token = this.expect("identifier");
        member = { type: "MemberExpression", object: member, property: { type: "Identifier", name: token.value, start: token.start, end: token.end }, computed: false, start, end: token.end };
      }
      let given = null;
      if (this.eat("(")) {
        given = [];
        while (this.peek().kind !== ")") { given.push(name(this.take())); if (!this.eat(",")) break; }
        this.expect(")");
      }
      return { type: "MatchPattern", kind: "member", value: member, names: given, start, end: this.lastEnd };
    }
    const value = this.binary(7);
    const plain = node => node.type === "Literal" || node.type === "UnaryExpression" && node.operator === "-" && ["number", "bigint"].includes(typeof node.argument.value);
    const fixed = value.type === "RangeExpression" ? [value.left, value.right].every(node => plain(node) && typeof (node.argument ?? node).value === "number") : plain(value) || value.type === "Identifier" && value.name === "undefined";
    if (!fixed) this.error("A pattern is a fixed value, an enum member, a name or _", start);
    return constant(value);
  }

  // `i++` where its value is used. It writes, so it carries the assignment it
  // performs and every check on assignments applies to it.
  update(argument, operator, prefix, start, end) {
    argument = this.asserted(argument);
    while (argument.type === "ParenthesizedExpression") argument = this.asserted(argument.expression);
    if (!["Identifier", "MemberExpression"].includes(argument.type)) this.error("Invalid assignment target", start);
    this.assignmentTarget(argument);
    const statement = { type: "AssignmentStatement", left: argument, operator: operator.kind === "++" ? "+=" : "-=", update: true, right: { type: "Literal", value: 1, start: operator.start, end: operator.end }, start, end };
    return { type: "UpdateExpression", operator: operator.kind, prefix, statement, start, end };
  }

  // `value as T` and `value satisfies T` take everything to their left that binds
  // tighter than a comparison: n * 100 as Cents is (n * 100) as Cents.
  cast(expression) {
    const keyword = this.take();
    const typeStart = this.peek().start;
    if (keyword.value === "as" && this.peek().value === "const") {
      noteTypeSyntax();
      return { type: "CastExpression", operator: "const", expression, start: expression.start, end: this.take().end };
    }
    const { value, end } = readType(this);
    const castType = { type: "TypeAnnotation", value, start: typeStart, end };
    return { type: "CastExpression", operator: keyword.value, expression, castType, start: expression.start, end: this.lastEnd };
  }

  binary(minimum) {
    let left = this.unary();
    while (true) {
      if (minimum <= 7 && this.peek().kind === "identifier" && ["as", "satisfies"].includes(this.peek().value)) { left = this.cast(left); continue; }
      if ((PRECEDENCE.get(this.peek().kind === "identifier" ? this.peek().value : this.peek().kind) ?? 0) < minimum) return left;
      const token = this.take();
      const operator = token.kind === "identifier" ? token.value : token.kind;
      const range = operator.startsWith("..");
      const right = this.binary(range ? 8 : PRECEDENCE.get(operator) + (RIGHT_ASSOCIATIVE.has(operator) ? 0 : 1));
      if (left.type === "ArrowFunctionExpression" || right.type === "ArrowFunctionExpression") this.error("Arrow operands require parentheses", left.start);
      for (const operand of [left, right]) if (operand.type === "LogicalExpression" && (operator === "??" ? ["&&", "||"].includes(operand.operator) : ["&&", "||"].includes(operator) && operand.operator === "??")) this.error("Mixing ?? with && or || requires parentheses", operand.start);
      left = range ? { type: "RangeExpression", inclusive: operator === "..=", left, right, start: left.start, end: right.end } : {
        type: ["&&", "||", "??"].includes(operator) ? "LogicalExpression" : "BinaryExpression",
        operator, left, right, start: left.start, end: right.end,
      };
    }
  }

  unary() {
    if (this.peek().kind === "identifier" && this.peek().value === "typeof") {
      const token = this.take();
      const argument = this.unary();
      if (argument.type === "ArrowFunctionExpression") this.error("Arrow operands require parentheses", token.start);
      return { type: "UnaryExpression", operator: "typeof", argument, start: token.start, end: argument.end };
    }
    if (this.peek().kind === "identifier" && this.peek().value === "await") {
      const token = this.take();
      const argument = this.unary();
      if (argument.type === "ArrowFunctionExpression") this.error("Arrow operands require parentheses", token.start);
      return { type: "AwaitExpression", argument, start: token.start, end: argument.end };
    }
    if (["!", "+", "-", "~"].includes(this.peek().kind)) {
      const token = this.take();
      const argument = this.unary();
      if (argument.type === "ArrowFunctionExpression") this.error("Arrow operands require parentheses", token.start);
      return { type: "UnaryExpression", operator: token.kind, argument, start: token.start, end: argument.end };
    }
    if (["++", "--"].includes(this.peek().kind)) {
      const operator = this.take();
      const argument = this.unary();
      return this.update(argument, operator, true, operator.start, argument.end);
    }
    const operand = this.postfix(this.primary());
    if (["++", "--"].includes(this.peek().kind) && !/[\r\n]/.test(this.scanner.src.slice(operand.end, this.peek().start))) {
      const operator = this.take();
      return this.update(operand, operator, false, operand.start, operator.end);
    }
    return operand;
  }

  postfix(expression, construct = false) {
    if (expression.type === "ArrowFunctionExpression") return expression;
    while (true) {
      const optional = !!this.eat("?.");
      if (construct && optional) this.error("A constructor cannot use optional chaining", expression.start);
      if (optional && !["[", "("].includes(this.peek().kind) || !optional && this.eat(".")) {
        const privatePrefix = this.eat("#");
        const token = this.expect("identifier");
        const property = { type: "Identifier", name: (privatePrefix ? "#" : "") + token.value, start: privatePrefix?.start ?? token.start, end: token.end };
        expression = { type: "MemberExpression", ...(optional ? { optional: true } : {}), object: expression, property, computed: false, start: expression.start, end: property.end };
      } else if (this.eat("[")) {
        const property = this.expression();
        const close = this.expect("]");
        expression = { type: "MemberExpression", ...(optional ? { optional: true } : {}), object: expression, property, computed: true, start: expression.start, end: close.end };
      } else if (this.peek().kind === "<") {
        const position = this.scanner.pos;
        const current = this.current;
        let typeArguments;
        try {
          const opening = this.take();
          const values = [];
          do { values.push(readType(this).value); } while (this.eat(","));
          const close = this.expectClose();
          if (this.peek().kind === "(") typeArguments = { type: "TypeAnnotation", value: { kind: "arguments", values }, start: opening.start, end: close.end };
        } catch (error) { if (error.name !== "NiralScriptError") throw error; }
        if (!typeArguments) { this.scanner.pos = position; this.current = current; return expression; }
        this.expect("(");
        const args = this.list(")", true);
        expression = { type: construct ? "NewExpression" : "CallExpression", callee: expression, arguments: args.items, typeArguments, start: expression.start, end: args.end };
        if (construct) return expression;
      } else if (this.eat("(")) {
        const args = this.list(")", true);
        expression = { type: construct ? "NewExpression" : "CallExpression", ...(optional ? { optional: true } : {}), callee: expression, arguments: args.items, start: expression.start, end: args.end };
        if (construct) return expression;
      } else if (!construct && !optional && this.peek().kind === "`") {
        // tag`a${b}` calls the tag with the fixed text, then each value.
        const opening = this.take();
        const { quasis, expressions, end } = this.template(opening.start);
        const text = { type: "ArrayExpression", elements: quasis.map(quasi => ({ type: "Literal", value: quasi.value.cooked, start: quasi.start, end: quasi.end })), start: opening.start, end };
        expression = { type: "CallExpression", callee: expression, arguments: [text, ...expressions], template: { quasis }, start: expression.start, end };
      } else if (!construct && !optional && this.peek().kind === "!" && !/[\r\n]/.test(this.scanner.src.slice(expression.end, this.peek().start))) {
        noteTypeSyntax();
        expression = { type: "CastExpression", operator: "!", expression, start: expression.start, end: this.take().end };
      } else return construct ? { type: "NewExpression", callee: expression, arguments: [], start: expression.start, end: expression.end } : expression;
    }
  }

  primary() {
    const token = this.take();
    const { start, end, value } = token;
    if (token.kind === "number" || token.kind === "string") return { type: "Literal", value, start, end };
    if (token.kind === "identifier") {
      if (value === "contract" && this.peek().kind === "<") {
        this.expect("<");
        const typeStart = this.peek().start;
        const typeAnnotation = { type: "TypeAnnotation", start: typeStart, ...readType(this) };
        this.expectClose();
        this.expect("(");
        const argument = this.expression();
        const close = this.expect(")");
        return { type: "ContractExpression", argument, typeAnnotation, start, end: close.end };
      }
      if (value === "this" || value === "super") return { type: value === "this" ? "ThisExpression" : "Super", start, end };
      if (value === "new") {
        if (this.peek().kind === ".") {
          this.take();
          const property = this.expect("identifier");
          if (property.value !== "target") this.error("Only new.target is a valid meta-property", property.start);
          return { type: "MetaProperty", meta: "new", property: "target", start, end: property.end };
        }
        const constructed = this.postfix(this.primary(), true);
        if (constructed.type !== "NewExpression" || constructed.optional) this.error("Invalid constructor expression", start);
        return { ...constructed, start };
      }
      if (value === "class") {
        const parser = new StatementParser(this.scanner.src, this.scanner.filename);
        parser.scanner.pos = this.scanner.pos;
        const node = parser.classDeclaration(start, 0, new Set(), true);
        this.scanner.pos = node.end;
        this.current = null;
        return { ...node, type: "ClassExpression" };
      }
      if (value === "function") return this.functionExpression(start, false);
      if (value === "match" && this.peek().kind === "(") { const found = this.match(start); if (found) return found; }
      if (value === "import") {
        if (!this.eat("(")) this.error("Import declarations are only valid at top level; use import(\"...\") for a dynamic import", start);
        const argument = this.expression();
        this.eat(",");
        return { type: "ImportExpression", argument, start, end: this.expect(")").end };
      }
      if (value === "delete") this.error("delete is a statement; write it on a line of its own", start);
      if (value === "async") {
        try {
        const next = this.peek();
        let params;
        let parameterEnd;
        if (next.kind === "<") {
          if (/[\r\n]/.test(this.scanner.src.slice(end, next.start))) this.error("Async arrow headers require the same line", start);
          return this.genericArrow(next.start, true);
        }
        if (next.kind === "identifier") {
          const param = this.take();
          params = [{ type: "Identifier", name: param.value, start: param.start, end: param.end }];
          parameterEnd = param.end;
        } else if (this.eat("(")) {
          const list = this.parameters();
          params = list.items;
          parameterEnd = list.end;
        }
        const returnType = params ? this.arrowReturn() : null;
        if (params && this.eat("=>")) {
          if (/[\r\n]/.test(this.scanner.src.slice(end, next.start))) this.error("Async arrow headers require the same line", start);
          return this.arrow(params, start, true, parameterEnd, returnType);
        }
        } catch (error) { if (error.name !== "NiralScriptError") throw error; }
        this.scanner.pos = end;
        this.current = null;
        if (this.peek().value === "function") {
          if (/[\r\n]/.test(this.scanner.src.slice(end, this.peek().start))) this.error("Async function headers require the same line", start);
          this.take();
          return this.functionExpression(start, true);
        }
      }
      if (["true", "false", "null"].includes(value)) {
        return { type: "Literal", value: value === "null" ? null : value === "true", start, end };
      }
      if (RESERVED_WORDS.has(value)) this.error(`Unsupported expression keyword '${value}'`, start);
      return { type: "Identifier", name: value, start, end };
    }
    // nothing else can open an expression with '<', so a generic arrow needs no backtracking
    if (token.kind === "<") return this.genericArrow(start, false);
    if (token.kind === "(") {
      const savedPosition = this.scanner.pos;
      const savedCurrent = this.current;
      try {
        const parameters = this.parameters();
        const returnType = this.arrowReturn();
        if (this.eat("=>")) return this.arrow(parameters.items, start, false, parameters.end, returnType);
      } catch (error) { if (error.name !== "NiralScriptError") throw error; }
      this.scanner.pos = savedPosition;
      this.current = savedCurrent;
      const params = [];
      let trailingComma = false;
      if (this.peek().kind !== ")") {
        params.push(this.parameter());
        while (this.eat(",")) {
          if (this.peek().kind === ")") { trailingComma = true; break; }
          params.push(this.parameter());
        }
      }
      const close = this.expect(")");
      const returnType = this.arrowReturn();
      if (this.eat("=>")) return this.arrow(params, start, false, close.end, returnType);
      if (returnType || params.some(param => param.typeAnnotation)) this.error("Type annotations require an arrow function", start);
      if (params.length !== 1 || trailingComma) this.error("Expected one parenthesized expression", start);
      return { type: "ParenthesizedExpression", expression: params[0], start, end: close.end };
    }
    if (token.kind === "[") {
      const elements = this.list("]", true);
      return { type: "ArrayExpression", elements: elements.items, start, end: elements.end };
    }
    if (token.kind === "{") return this.object(start);
    if (token.kind === "`") return this.template(start);
    if (token.kind === "/" || token.kind === "/=") {
      this.scanner.pos = start;
      const literal = readRegExp(this.scanner);
      if (this.scanner.pos > this.end) this.error("Regular expression is never closed", start);
      return { type: "RegExpLiteral", ...literal, start, end: this.scanner.pos };
    }
    this.error(`Expected an expression, found '${value ?? token.kind}'`, start);
  }

  list(close, spread = false, parameters = false) {
    const items = [];
    while (this.peek().kind !== close) {
      items.push(spread && this.peek().kind === "..." ? this.spread() : parameters ? this.parameter() : this.expression());
      if (!this.eat(",")) break;
    }
    return { items, end: this.expect(close).end };
  }

  genericArrow(start, async) {
    this.scanner.pos = start;
    this.current = null;
    const typeParameters = readTypeParameters(this);
    this.expect("(");
    const parameters = this.parameters();
    const returnType = this.arrowReturn();
    if (!this.eat("=>")) this.error("Type parameters require an arrow function", start);
    return { ...this.arrow(parameters.items, start, async, parameters.end, returnType), typeParameters };
  }

  arrow(params, start, async = false, parameterEnd, returnType = null) {
    if (/[\r\n]/.test(this.scanner.src.slice(parameterEnd, this.scanner.pos))) this.error("Arrow parameters and => require the same line", start);
    const names = new Set();
    params = params.map(param => this.pattern(param, names));
    let body;
    if (this.peek().kind === "{") {
      const parser = new StatementParser(this.scanner.src, this.scanner.filename);
      parser.scanner.pos = this.peek().start;
      body = parser.block(1, names);
      if (body.end > this.end) this.error("Arrow body exceeds its expression", start);
      this.scanner.pos = body.end;
      this.current = null;
    } else body = this.expression();
    return { type: "ArrowFunctionExpression", ...(async ? { async: true } : {}), ...(returnType ? { returnType } : {}), params, body, start, end: body.end };
  }

  pattern(node, names) {
    if (["AssignmentPattern", "RestElement", "ArrayPattern", "ObjectPattern"].includes(node.type)) {
      for (const { id } of patternBindings(node)) this.pattern(id, names);
      return node;
    }
    if (node.type === "Identifier") {
      if (RESERVED_WORDS.has(node.name) || /^\$|^__/.test(node.name) || names.has(node.name)) this.error("Expected unique non-reserved binding names", node.start);
      names.add(node.name);
      return node;
    }
    if (node.type === "ArrayExpression") return { ...node, type: "ArrayPattern", elements: node.elements.map(item => this.pattern(item, names)) };
    if (node.type === "ObjectExpression") return { ...node, type: "ObjectPattern", properties: node.properties.map(property => {
      if (property.type !== "Property" || property.computed || property.kind) this.error("Expected a plain binding property", property.start);
      return { ...property, value: this.pattern(property.value, names) };
    }) };
    this.error("Expected an identifier or object/array binding pattern", node.start);
  }

  // `[a, b] = pair` or the parenthesised `({ a } = point)` JavaScript requires at statement start.
  destructuringAssignment() {
    const first = this.peek();
    if (!["[", "("].includes(first.kind)) return null;
    const position = this.scanner.pos;
    const current = this.current;
    try {
      const wrapped = first.kind === "(" ? !!this.take() : false;
      const target = this.expression();
      if (!["ArrayExpression", "ObjectExpression"].includes(target.type)) this.error("Expected a destructuring target", first.start);
      this.expect("=");
      const left = this.assignmentTarget(target);
      const right = this.expression();
      if (wrapped) this.expect(")");
      return { type: "AssignmentStatement", left, operator: "=", right, start: first.start, end: this.scanner.pos };
    } catch (error) {
      if (error.name !== "NiralScriptError") throw error;
      this.scanner.pos = position;
      this.current = current;
      return null;
    }
  }

  // `item.count! += 1`: the mark is about the type, the target is what it marks.
  asserted(node) {
    const { end } = node;
    while (node.type === "CastExpression" && node.operator === "!") node = node.expression;
    // Emitters that copy source text leave out what lies between.
    return end === node.end ? node : { ...node, mark: { start: node.end, end } };
  }

  assignmentTarget(node) {
    node = this.asserted(node);
    if (node.type === "Identifier") {
      if (RESERVED_WORDS.has(node.name)) this.error("Expected an assignable target", node.start);
      return node;
    }
    if (node.type === "MemberExpression") {
      for (let target = node; target && ["MemberExpression", "CallExpression"].includes(target.type); target = target.object ?? target.callee) {
        if (target.optional) this.error("Optional chains cannot be assignment targets", node.start);
      }
      return node;
    }
    if (node.type === "ArrayExpression") {
      return { ...node, type: "ArrayPattern", elements: node.elements.map((item, index) => {
        if (item.type !== "SpreadElement") return this.assignmentTarget(item);
        if (index !== node.elements.length - 1) this.error("A rest target must come last", item.start);
        return { ...item, type: "RestElement", argument: this.assignmentTarget(item.argument) };
      }) };
    }
    if (node.type === "ObjectExpression") {
      return { ...node, type: "ObjectPattern", properties: node.properties.map(property => {
        if (property.type !== "Property") this.error("Rest targets are not supported in object patterns", property.start);
        if (property.computed || property.kind) this.error("Destructuring targets take plain keys", property.start);
        return { ...property, value: this.assignmentTarget(property.value) };
      }) };
    }
    this.error("Expected an assignable destructuring target", node.start);
  }

  functionExpression(start, async) {
    const parser = new StatementParser(this.scanner.src, this.scanner.filename);
    parser.scanner.pos = this.scanner.pos;
    const node = parser.functionExpression(start, async);
    if (node.end > this.end) this.error("Function expression exceeds its enclosing expression", start);
    this.scanner.pos = node.end;
    this.current = null;
    return node;
  }

  spread() {
    const token = this.expect("...");
    const argument = this.expression();
    return { type: "SpreadElement", argument, start: token.start, end: argument.end };
  }

  object(start) {
    const properties = [];
    let hasPrototype = false;
    while (this.peek().kind !== "}") {
      if (this.peek().kind === "...") {
        properties.push(this.spread());
        if (!this.eat(",")) break;
        continue;
      }
      if (this.objectMember(properties)) {
        if (!this.eat(",")) break;
        continue;
      }
      const token = this.take();
      if (!["identifier", "string", "number"].includes(token.kind)) this.error("Expected an object key", token.start);
      const key = token.kind === "identifier"
        ? { type: "Identifier", name: token.value, start: token.start, end: token.end }
        : { type: "Literal", value: token.value, start: token.start, end: token.end };
      const shorthand = !this.eat(":");
      if (shorthand && (token.kind !== "identifier" || RESERVED_WORDS.has(token.value))) {
        this.error("Expected ':' after object key", token.start);
      }
      if (!shorthand && token.value === "__proto__") {
        if (hasPrototype) this.error("Duplicate __proto__ property", token.start);
        hasPrototype = true;
      }
      const value = shorthand ? { ...key } : this.expression();
      properties.push({ type: "Property", key, value, shorthand, start: key.start, end: value.end });
      if (!this.eat(",")) break;
    }
    return { type: "ObjectExpression", properties, start, end: this.expect("}").end };
  }

  // Parses `[key]: value`, `name() {}`, `get name() {}` and the like. Returns false,
  // having read nothing, for the plain `key: value` and `key` forms.
  objectMember(properties) {
    const start = this.peek().start;
    const saved = [this.scanner.pos, this.current];
    const isKey = token => ["identifier", "string", "number", "["].includes(token.kind);
    let kind = "method";
    let async = false;
    let token = this.take();
    if (token.kind === "identifier" && ["get", "set", "async"].includes(token.value) && (isKey(this.peek()) || token.value === "async" && this.peek().kind === "*")) {
      if (token.value === "async") {
        async = true;
        if (/[\r\n]/.test(this.scanner.src.slice(token.end, this.peek().start))) this.error("Async method headers require the same line", start);
      } else kind = token.value;
      token = this.take();
    }
    const generator = kind === "method" && token.kind === "*";
    if (generator) token = this.take();
    if (!isKey(token)) this.error("Expected an object key", token.start);
    let key = token.kind === "identifier" ? { type: "Identifier", name: token.value, start: token.start, end: token.end } : { type: "Literal", value: token.value, start: token.start, end: token.end };
    let computed;
    if (token.kind === "[") {
      computed = this.expression();
      key = { type: "ComputedKey", start: token.start, end: this.expect("]").end };
    }
    const entry = { type: "Property", key, ...(computed ? { computed } : {}), shorthand: false, start };
    if (["(", "<"].includes(this.peek().kind)) {
      const parser = new StatementParser(this.scanner.src, this.scanner.filename);
      parser.scanner.pos = this.peek().start;
      const value = { ...parser.functionRest(this.peek().start, 0, null, async, "FunctionExpression", generator), method: true };
      if (value.end > this.end) this.error("Method exceeds its object", start);
      if (kind === "get" && value.params.length || kind === "set" && (value.params.length !== 1 || value.params[0].type === "RestElement")) this.error("Invalid accessor parameters", key.start);
      this.scanner.pos = value.end;
      this.current = null;
      properties.push({ ...entry, kind, value, end: value.end });
      return true;
    }
    if (kind !== "method" || async || generator) this.error("Expected method parameters", this.peek().start);
    if (computed && this.eat(":")) {
      const value = this.expression();
      properties.push({ ...entry, value, end: value.end });
      return true;
    }
    if (computed) this.error("Expected ':' or a method after a computed key", this.peek().start);
    [this.scanner.pos, this.current] = saved;
    return false;
  }

  template(start) {
    const quasis = [];
    const expressions = [];
    const scanner = this.scanner;
    while (true) {
      const chunkStart = scanner.pos;
      const cooked = this.text("`");
      const chunkEnd = scanner.pos;
      const tail = scanner.eat("`");
      quasis.push({ type: "TemplateElement", value: { raw: scanner.src.slice(chunkStart, chunkEnd), cooked }, tail, start: chunkStart, end: chunkEnd });
      if (tail) break;
      if (!scanner.eat("${")) this.error("Expected closing template delimiter", start);
      expressions.push(this.expression());
      this.expect("}");
    }
    return { type: "TemplateLiteral", quasis, expressions, start, end: scanner.pos };
  }

  text(quote) {
    const scanner = this.scanner;
    let value = "";
    while (scanner.pos < this.end && scanner.peek() !== quote) {
      if (quote === "`" && scanner.startsWith("${")) break;
      const start = scanner.pos;
      const char = scanner.peek();
      scanner.pos++;
      if (char !== "\\") {
        if (quote !== "`" && /[\r\n]/.test(char)) this.error("Unescaped newline in string", start);
        if (char === "\r") {
          scanner.eat("\n");
          value += "\n";
        } else value += char;
        continue;
      }
      if (scanner.pos >= this.end) this.error("Incomplete string escape", start);
      const escape = scanner.peek();
      scanner.pos++;
      if (escape === "\n") continue;
      if (escape === "\r") { scanner.eat("\n"); continue; }
      if (escape === "x" || escape === "u") {
        const braced = escape === "u" && scanner.eat("{");
        const digits = braced ? scanner.read(/[0-9a-fA-F]+/y) : scanner.read(escape === "x" ? /[0-9a-fA-F]{2}/y : /[0-9a-fA-F]{4}/y);
        if (!digits || (braced && !scanner.eat("}")) || Number.parseInt(digits, 16) > 0x10ffff) this.error("Invalid hexadecimal escape", start);
        value += String.fromCodePoint(Number.parseInt(digits, 16));
      } else {
        if (/[1-9]/.test(escape) || (escape === "0" && /\d/.test(scanner.peek() ?? ""))) this.error("Legacy numeric escapes are not supported", start);
        const escapes = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };
        value += escapes[escape] ?? escape;
      }
    }
    return value;
  }
}
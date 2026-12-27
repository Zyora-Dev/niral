import { readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { isPrivatePath, isServableFile } from "../server/security.js";
import { parseNiralScript as parseLanguage, analyzeNiralScript, NiralScriptError } from "../../niralscript/parser.js";
import { linkNiralScript } from "../../niralscript/modules.js";
import { sourceLocation } from "../../niralscript/errors.js";
import { awaits } from "../../niralscript/expressions.js";
import { typeAnnotations, walk, hasTypeSyntax } from "../../niralscript/types.js";
import { decoratorExpressions } from "../../niralscript/analysis.js";
import { disposer, disposing, enumSource, externalImports, helperSource, matchTest, MATCH_FAILED, patternNames } from "../../niralscript/compile.js";
import { NiralError } from "./errors.js";

// Only inlined when the component actually declares a decorator.
const DECORATE = `const __nrsDecorate = (decorators, members, value, name) => {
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
};`;

export function loadNiralScriptSource(script, componentSource, options) {
  if (!Object.hasOwn(script.attrs, "src")) return null;
  const location = {
    source: componentSource, filename: options.filename, start: script.start, end: script.end,
  };
  if (script.code.trim()) throw new NiralError("NIRAL077", "An external NiralScript block cannot contain inline code", location);
  return readNiralScriptSource(script.attrs.src, options.sourceFile ?? options.filename, options, location);
}

function readNiralScriptSource(specifier, importer, options, location) {
  const fail = message => { throw new NiralError("NIRAL077", message, location); };
  if (typeof specifier !== "string" || !/^\.\.?\//.test(specifier) || !specifier.endsWith(".nrs") || /[\\?#%:\x00-\x1f\x7f]/.test(specifier)) {
    fail("NiralScript sources must be explicit relative .nrs file paths");
  }
  if (!options.root || !importer) fail("External NiralScript requires a project root and importer filename");
  const root = resolve(options.root);
  const component = resolve(root, importer);
  const filename = resolve(dirname(component), specifier);
  if (!isServableFile(root, component) || !isServableFile(root, filename) || isPrivatePath(relative(root, filename), { allowNiralScript: true })) {
    fail("NiralScript src must be an existing non-private file inside the project, without symlinks");
  }
  const input = { filename, source: readFileSync(filename, "utf8") };
  options.onSource?.(input);
  return input;
}

// Where a component's script finds an import that is not NiralScript. The path
// comes back relative to the component, whose compiled module does the importing.
function resolveComponentImport(specifier, importer, component, root, location) {
  const fail = message => { throw new NiralError("NIRAL077", message, location); };
  if (!/^\.\.?\//.test(specifier)) {
    fail(`'${specifier}' is an npm package, and browsers cannot load those from a Niral component; use it in a <server> block, or build the script with Vite or Next.js`);
  }
  const from = resolve(root, importer);
  const target = resolve(dirname(from), specifier);
  if (!/\.(js|mjs|ts|niral|jsx|tsx)$/.test(target)) fail("Components import .nrs, .js, .mjs, .ts, .niral, .jsx and .tsx files");
  if (!isServableFile(resolve(root), target) || isPrivatePath(relative(resolve(root), target))) fail(`Cannot import '${specifier}': it must be an existing, non-private file inside the project`);
  const path = relative(dirname(resolve(root, component)), target).split(sep).join("/");
  return path.startsWith(".") ? path : `./${path}`;
}

export function parseNiralScript(code, filename = "<anonymous>") {
  try {
    return parseLanguage(code, filename);
  } catch (error) {
    if (!(error instanceof NiralScriptError)) throw error;
    throw new NiralError(error.code.replace(/^NRS/, "NIRAL"), error.message, error);
  }
}

const GLOBALS = "undefined NaN Infinity Math JSON Object Array String Number Boolean Date RegExp Map Set WeakMap WeakSet BigInt Symbol Promise Error TypeError RangeError parseInt parseFloat isNaN isFinite encodeURI encodeURIComponent decodeURI decodeURIComponent console globalThis window document navigator location history localStorage sessionStorage performance fetch URL URLSearchParams setTimeout clearTimeout setInterval clearInterval queueMicrotask requestAnimationFrame cancelAnimationFrame live t process".split(" ");

export function emitNiralScript(program, options = {}) {
  return emitProgram(program, options, false).code;
}

function emitProgram(program, options, direct) {
  const pureGlobals = ["Number", "String", "Boolean", "parseInt", "parseFloat", "isNaN", "isFinite", "Number.isFinite", "Number.isInteger", "Number.isNaN", "Array.isArray",
    ..."abs ceil floor round trunc max min pow sqrt cbrt sign exp log log2 log10 sin cos tan asin acos atan atan2 hypot".split(" ").map(name => `Math.${name}`)];
  const pureMethods = {
    array: ["slice", "concat", "includes", "indexOf", "lastIndexOf", "join", "at", "map", "filter", "find", "findIndex", "some", "every", "forEach", "reduce"],
    string: ["slice", "substring", "includes", "indexOf", "lastIndexOf", "startsWith", "endsWith", "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "charAt", "charCodeAt", "at", "split", "replace", "replaceAll", "match", "search", "padStart", "padEnd", "repeat", "normalize", "localeCompare", "codePointAt"],
    regexp: ["test", "exec"],
  };
  const analysis = analyzeNiralScript(program, { globals: [...GLOBALS, ...(options.globals ?? [])], moduleGlobals: GLOBALS, reserved: options.reserved, pureGlobals, pureMethods, strictTypes: options.strictTypes, taintSources: options.taintSources, taintExportedParams: options.taintExportedParams });
  const processReference = analysis.references.find(reference => reference.binding.kind === "global" && reference.binding.name === "process");
  if (processReference) throw new NiralError("NIRAL044", "process is server-only; client code cannot read environment variables", sourceLocation(program, processReference.node));
  const typed = hasTypeSyntax(program);
  const edits = typed ? typeAnnotations(program).map(node => ({ start: node.start, end: node.end, text: "" })) : [];
  const references = new Map();
  const signals = new Set();
  const writable = new Set();
  const props = new Set();
  function name(binding) {
    return binding.name === "default" || binding.scope && binding.scope !== analysis.root ? `__nrs${binding.index}` : binding.name;
  }
  for (const binding of analysis.bindings) {
    if (binding.name === "default" || binding.scope !== analysis.root) edits.push({ start: binding.id.start, end: binding.id.end, text: (binding.shorthand ? `${binding.name}: ` : "") + name(binding) });
    if (binding.kind === "state" || binding.kind === "derive") signals.add(binding.name);
    if (binding.kind === "state") writable.add(binding.name);
    if (binding.kind === "input") props.add(binding.name);
  }
  for (const { node, binding, shorthand, localName } of analysis.references) {
    if (direct) references.set(node.start, binding);
    const read = name(binding) + (direct && ["state", "derive", "input"].includes(binding.kind) ? ".get()" : "");
    if (read !== localName) edits.push({ start: node.start, end: node.end, text: (shorthand ? `${localName}: ` : "") + read });
  }
  edits.sort((left, right) => left.start - right.start);

  function source(node) {
    let output = "";
    let cursor = node.start;
    let low = 0;
    let high = edits.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (edits[middle].start < node.start) low = middle + 1;
      else high = middle;
    }
    for (let index = low; index < edits.length && edits[index].start < node.end; index++) {
      const edit = edits[index];
      if (edit.start < cursor) continue;
      if (edit.end > node.end) continue;
      output += program.source.slice(cursor, edit.start) + edit.text;
      cursor = edit.end;
    }
    return output + program.source.slice(cursor, node.end);
  }

  // `count++` as a value: write the state, then give the number before or after.
  function updated(node) {
    const cell = name(references.get(node.statement.left.start));
    return `((__value) => (${cell}.set(__value ${node.operator[0]} 1), ${node.prefix ? `${cell}.get()` : "__value"}))(+${cell}.get())`;
  }

  function body(node, start, end) {
    let output = "";
    let cursor = start;
    for (const statement of node.body) {
      output += program.source.slice(cursor, statement.start) + emit(statement);
      cursor = statement.end;
    }
    return output + program.source.slice(cursor, end);
  }

  // `value?` ends a statement: work it out first, and return it if it failed.
  function attempted(node) {
    const found = ["VariableDeclaration", "AssignmentStatement", "ReturnStatement", "ExpressionStatement"].includes(node.type) && [node.init, node.right, node.argument, node.expression].find(child => child?.type === "PropagateExpression");
    return found ? `const __nrsTry${found.start} = (${source(found.argument)}\n); if (__nrsfailed(__nrsTry${found.start})) return __nrsTry${found.start};\n` : "";
  }

  // match (value) { ... } as a function called there and then, which tries each arm in turn.
  function matched(node) {
    const async = awaits(node.arms) ? "async " : "";
    const arms = node.arms.map(arm => {
      const test = matchTest(arm, analysis);
      const names = patternNames(arm.patterns[0], analysis).map(([id, from]) => ` const ${source(id)} = ${from};`).join("");
      const body = arm.body.type === "BlockStatement" ? `{ ${emit(arm.body)} return; }` : arm.body.type === "ThrowStatement" ? emit(arm.body) : `return (${source(arm.body)}\n);`;
      return `${test ? `if (${test}) ` : ""}{${names}${arm.guard ? ` if (${source(arm.guard)}\n)` : ""} ${body} }`;
    });
    if (!node.arms.some(arm => !arm.guard && matchTest(arm, analysis) === null)) arms.push(MATCH_FAILED);
    return `${async ? "(await " : ""}(${async}(__match) => {\n${arms.join("\n")}\n})(${source(node.subject)}\n)${async ? ")" : ""}`;
  }

  function emit(node) {
    return attempted(node) + emitted(node);
  }
  function emitted(node) {
    if (node.type === "ExpressionStatement" && node.expression.type === "PropagateExpression") return "";
    switch (node.type) {
      case "DeferStatement":
        return `__nrsDisposal.defer(${node.using === "async" ? "async " : ""}() => ${emit(node.body)});`;
      case "TypeAliasDeclaration": return "";
      case "InterfaceDeclaration": return "";
      case "EnumDeclaration":
        return `const ${source(node.id)} = ${enumSource(node)};`;
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
        if (node.typeOnly || node.external || !node.source) return "";
        return node.specifiers.map(specifier => {
          const { binding, scope } = analysis.imports.get(specifier);
          if (specifier.namespace) return `const ${name(binding)} = Object.freeze({ ${analysis.declarations.get(binding).init.properties.map(({ key, value }) => `${JSON.stringify(key.name)}: ${name(analysis.resolved.get(value))}`).join(", ")} });`;
          return scope === analysis.root ? `const ${specifier.local.name} = ${name(binding)};` : "";
        }).filter(Boolean).join("\n");
      case "Program":
        return body(node, node.start, node.end);
      case "InputDeclaration":
        return direct
          ? `const ${source(node.id)} = { get: __n.prop(__props, ${JSON.stringify(node.id.name)}).get };`
          : `const { ${source(node.id)} } = $props;`;
      case "StateDeclaration":
      case "DerivedDeclaration":
        if (direct) {
          const init = source(node.init);
          return node.type === "StateDeclaration"
            ? `const ${source(node.id)} = __n.signal(${init}\n);`
            : `const ${source(node.id)} = __n.derived(() => (${init}\n));`;
        }
        return `let ${source(node.id)} = $${node.type === "StateDeclaration" ? "state" : "derived"}(${source(node.init)}\n);`;
      case "VariableDeclaration":
        if (!node.init) return `${node.kind} ${source(node.id)};`;
        if (node.using) return `const ${source(node.id)} = __nrsDisposal.use(${source(node.init)}\n${node.using === "async" ? ", true" : ""});`;
        return `${node.kind} ${source(node.id)} = (${source(node.init)}\n);`;
      case "StatementList":
        return node.body[0].type === "VariableDeclaration"
          ? `${node.body[0].kind} ${node.body.map(child => `${source(child.id)} = (${source(child.init)}\n)`).join(", ")};`
          : node.body.map(child => emit(child).replace(/;$/, "")).join(", ") + ";";
      case "FunctionDeclaration":
        return `${node.async ? "async " : ""}function${node.generator ? "*" : ""} ${source(node.id)}(${node.params.map(source).join(", ")}) ${emit(node.body)}`;
      case "FunctionExpression":
        return `(${node.async ? "async " : ""}function${node.generator ? "*" : ""}${node.id ? " " + source(node.id) : ""}(${node.params.map(source).join(", ")}) ${emit(node.body)})`;
      case "ClassDeclaration":
      case "ClassExpression": {
        const text = `class${node.id ? " " + source(node.id) : ""}${node.superClass ? " extends " + source(node.superClass) : ""} {\n${node.members.map(emit).join("\n")}\n}`;
        const classDecorators = node.decorators ?? [];
        const decoratedMembers = node.members.filter(member => member.decorators?.length);
        if (!classDecorators.length && !decoratedMembers.length) return text;
        const entries = decoratedMembers.map(member => `[${JSON.stringify(member.key.name)}, ${JSON.stringify(member.type === "PropertyDefinition" ? "field" : member.kind)}, ${member.static}, [${member.decorators.map(decorator => source(decorator.expression)).join(", ")}]]`);
        const target = source(node.id);
        return `${text};\n${classDecorators.length ? target + " = " : ""}__nrsDecorate([${classDecorators.map(decorator => source(decorator.expression)).join(", ")}], [${entries.join(", ")}], ${target}, ${JSON.stringify(node.id.name)});`;
      }
      case "MethodDefinition":
        return `${node.static ? "static " : ""}${node.async ? "async " : ""}${["get", "set"].includes(node.kind) ? node.kind + " " : ""}${node.generator ? "*" : ""}${node.key.symbol || node.key.name.startsWith("#") ? node.key.name : JSON.stringify(node.key.name)}(${node.params.map(source).join(", ")}) ${emit(node.body)}`;
      case "PropertyDefinition":
        return `${node.static ? "static " : ""}${node.key.symbol || node.key.name.startsWith("#") ? node.key.name : JSON.stringify(node.key.name)}${node.value ? " = " + source(node.value) : ""};`;
      case "StaticBlock": return `static ${emit(node.body)}`;
      case "BlockStatement": {
        const [open, close] = disposing(node.body, "__nrsDisposal");
        // A block written without braces has none in the source to step inside.
        return `{${open}${node.bare ? body(node, node.start, node.end) : body(node, node.start + 1, node.end - 1)}${close}}`;
      }
      case "ForOfStatement":
        if (node.right.type === "RangeExpression" && !node.await) return `for (let __nrsAt = (${source(node.right.left)}\n), __nrsEnd = (${source(node.right.right)}\n); __nrsAt ${node.right.inclusive ? "<=" : "<"} __nrsEnd; __nrsAt++) { ${node.kind} ${source(node.id)} = __nrsAt; ${emit(node.body)} }`;
        return `for ${node.await ? "await " : ""}(${node.kind} ${source(node.id)} of ${source(node.right)}\n) ${emit(node.body)}`;
      case "ForInStatement":
        return `for (${node.kind} ${source(node.id)} in ${source(node.right)}\n) ${emit(node.body)}`;
      case "ForStatement":
        return `for (${node.init ? emit(node.init).replace(/;$/, "") : ""}; ${node.test ? source(node.test) : ""}; ${node.update ? emit(node.update).replace(/;$/, "") : ""}) ${emit(node.body)}`;
      case "WhileStatement":
        return `while (${source(node.test)}\n) ${emit(node.body)}`;
      case "DoWhileStatement":
        return `do ${emit(node.body)} while (${source(node.test)}\n);`;
      case "LabeledStatement": return `${node.label.name}: ${emit(node.body)}`;
      case "BreakStatement": return node.label ? `break ${node.label.name};` : "break;";
      case "ContinueStatement": return node.label ? `continue ${node.label.name};` : "continue;";
      case "IfStatement":
        return `if (${source(node.test)}\n) ${emit(node.consequent)}${node.alternate ? " else " + emit(node.alternate) : ""}`;
      case "SwitchStatement":
        return `switch (${source(node.discriminant)}\n) {${node.cases.map(clause =>
          `${clause.test ? `case (${source(clause.test)}\n)` : "default"}: ${clause.body.map(statement => emit(statement)).join("\n")}`
        ).join("\n")}\n}`;
      case "ReturnStatement":
        return node.argument ? `return (${source(node.argument)}\n);` : "return;";
      case "ThrowStatement":
        return `throw (${source(node.argument)}\n);`;
      case "TryStatement":
        return `try ${emit(node.block)}${node.handler ? " " + emit(node.handler) : ""}${node.finalizer ? " finally " + emit(node.finalizer) : ""}`;
      case "CatchClause":
        return `catch${node.param ? " (" + source(node.param) + ")" : ""} ${emit(node.body)}`;
      case "AssignmentStatement":
        if (node.operator === "delete") return `delete ${source(node.left)};`;
        if (direct && node.left.type === "Identifier" && references.get(node.left.start)?.kind === "state") {
          const target = name(references.get(node.left.start));
          if (node.update) return `${target}.set(+${target}.get() ${node.operator.slice(0, -1)} 1);`;
          const right = `(${source(node.right)}\n)`;
          return node.operator === "="
            ? `${target}.set((${right}));`
            : `${target}.set(${target}.get() ${node.operator.slice(0, -1)} (${right}));`;
        }
        // The JavaScript rewriter that lowered code goes through knows plain writes only.
        if (!direct && ["??=", "||=", "&&="].includes(node.operator) && signals.has(source(node.left))) return `${source(node.left)} = ${source(node.left)} ${node.operator.slice(0, -1)} (${source(node.right)}\n);`;
        if (node.update) return `${source(node.left)}${node.operator === "+=" ? "++" : "--"};`;
        // A statement that opens with `{` would parse as a block, so patterns stay parenthesised.
        const assignment = `${source(node.left)} ${node.operator} (${source(node.right)}\n)`;
        return ["ArrayPattern", "ObjectPattern"].includes(node.left.type) ? `(${assignment});` : `${assignment};`;
      case "ExpressionStatement":
        return `${source(node.expression)}\n;`;
      default:
        throw new TypeError(`Unsupported NiralScript declaration '${node.type}'`);
    }
  }
  const replacements = [
    ...analysis.arrows.filter(node => node.body.type === "BlockStatement").map(node => node.body),
    ...(analysis.contracts?.keys() ?? []),
  ];
  // Function expressions are spliced from source, so their bodies need the same rewrite arrows get.
  walk(program, node => {
    if (node.type === "FunctionExpression") replacements.push(node.body);
    if (node.mark) edits.push({ ...node.mark, text: "" });
    if (["MatchExpression", "RangeExpression"].includes(node.type) || node.pipe) replacements.push(node);
    if (node.type === "PropagateExpression") edits.push({ start: node.start, end: node.end, text: `__nrsgiven(__nrsTry${node.start})` });
    if (node.type === "UpdateExpression" && direct && references.get(node.statement.left.start)?.kind === "state") replacements.push(node);
    if (node.type === "ImportExpression" && node.external) edits.push({ start: node.argument.start, end: node.argument.end, text: JSON.stringify(node.external) });
  });
  if (typed) walk(program, node => { if (node.type === "CastExpression") replacements.push(node); });
  edits.sort((left, right) => left.start - right.start || right.end - left.end);
  replacements.sort((left, right) => (left.end - left.start) - (right.end - right.start));
  for (const node of replacements) {
    const text = node.type === "ContractExpression"
      ? `${analysis.contracts.get(node)}(${source(node.argument)}\n)`
      : node.type === "CastExpression" ? source(node.expression)
      : node.type === "UpdateExpression" ? updated(node)
      : node.type === "MatchExpression" ? matched(node)
      : node.type === "RangeExpression" ? `__nrsrange((${source(node.left)}\n), (${source(node.right)}\n)${node.inclusive ? ", true" : ""})`
      : node.pipe ? `(${source(node.callee)}\n)(${source(node.arguments[0])}\n)`
      : emit(node);
    edits.push({ start: node.start, end: node.end, text });
    edits.sort((left, right) => left.start - right.start || right.end - left.end);
  }
  const decorated = analysis.classes.some(node => decoratorExpressions(node).length);
  const imports = externalImports(analysis.externals, name);
  return { imports, code: [...(direct ? [] : imports), ...(analysis.disposes ? [disposer("__nrsDisposalr")] : []), ...(analysis.helpers.size ? [helperSource(analysis.helpers, "__nrs")] : []), ...(decorated ? [DECORATE] : []), ...(program.modules ?? []).map(emit), body(program, program.start, program.end)].join("\n"), signals, writable, props };
}

export function compileNiralScript(code, filename = "<anonymous>", options = {}) {
  try {
    const resolveModule = options.resolveModule ?? (options.root ? (specifier, importer, location) => readNiralScriptSource(specifier, importer === filename ? options.sourceFile ?? importer : importer, options, location) : undefined);
    const resolveExternal = options.resolveExternal ?? (options.root ? (specifier, importer, location) => resolveComponentImport(specifier, importer === filename ? options.sourceFile ?? importer : importer, options.componentFile ?? filename, options.root, location) : undefined);
    return emitProgram(linkNiralScript(parseNiralScript(code, filename), resolveModule, resolveExternal), options, true);
  } catch (error) {
    if (!(error instanceof NiralScriptError)) throw error;
    throw new NiralError(error.code.replace(/^NRS/, "NIRAL"), error.message, error);
  }
}

export function lowerNiralScript(code, filename = "<anonymous>", options = {}) {
  try {
    return emitNiralScript(linkNiralScript(parseNiralScript(code, filename), options.resolveModule, options.resolveExternal), options);
  } catch (error) {
    if (!(error instanceof NiralScriptError)) throw error;
    throw new NiralError(error.code.replace(/^NRS/, "NIRAL"), error.message, error);
  }
}

/**
 * Niral server — render components to HTML.
 *
 * A compiled component is a plain function of (target, props). We install
 * the DOM shim as `globalThis.document`, mount synchronously, serialize the
 * result, and tear everything down. One codegen, two environments.
 */

import { readFileSync, statSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compileClient } from "../compiler/codegen.js";
import { isServableFile } from "./security.js";
import { rewriteDynamicImports, rewriteImports, staticImports } from "./endpoint-modules.js";
import { componentCss } from "../compiler/style.js";
import { createDocument, serializeChildren } from "./dom-shim.js";
import * as ssrHelpers from "../runtime/ssr.js";
import "./stream.js"; // installs globalThis.__niralStream for streamed {#await}

// string-mode SSR helpers are SERVER-ONLY: compiled __ssr functions reach them
// through this global instead of the runtime bundle — the browser never pays
// for them (in bytes or eval).
globalThis.__niralSSR = ssrHelpers;

const RUNTIME_FILE_URL = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", "runtime", "index.js")
).href;

/** Render a component function to an HTML string. */
export function renderComponent(componentFn, props = {}) {
  // string-mode SSR — the compiler emitted a direct concatenation renderer
  if (typeof componentFn.__ssr === "function") return componentFn.__ssr(props);
  const hadDoc = "document" in globalThis;
  const prevDoc = globalThis.document;
  globalThis.document = createDocument();
  try {
    const container = globalThis.document.createElement("div");
    const inst = componentFn(container, props);
    const html = serializeChildren(container);
    inst?.destroy?.(); // release effects — signals must not leak between renders
    return html;
  } finally {
    if (hadDoc) globalThis.document = prevDoc;
    else delete globalThis.document;
  }
}

/* ── .niral file → server-importable module (cached by mtime) ── */

const moduleCache = new Map(); // absPath → { mtimeMs, mod, ast, url, deps }

/**
 * Compile and import a .niral file for server-side rendering.
 * Relative .niral imports (child components) are resolved recursively and
 * inlined as data: URLs — data: modules cannot resolve relative specifiers.
 * Returns { mod, ast } — ast carries block attrs (e.g. script mode).
 */
export async function loadComponent(absPath, _stack = [], root) {
  const abs = resolve(absPath);
  const cacheKey = `${root ?? ""}\0${abs}`;
  const script = /\.(js|mjs)$/.test(abs);
  const fileUrl = () => `${pathToFileURL(abs).href}?v=${statSync(abs).mtimeMs}`;
  // Plain modules may import each other in a circle; components may not.
  if (script && _stack.includes(abs)) return { url: fileUrl(), mtimeMs: statSync(abs).mtimeMs, deps: [], sources: [] };
  if (_stack.includes(abs)) {
    throw new Error(`circular component import: ${[..._stack, abs].join(" → ")}`);
  }
  const mtimeMs = statSync(abs).mtimeMs;
  const hit = moduleCache.get(cacheKey);
  if (
    hit &&
    hit.mtimeMs === mtimeMs &&
    hit.deps.every((d) => existsSync(d.abs) && statSync(d.abs).mtimeMs === d.mtimeMs) &&
    hit.sources.every(input => isServableFile(root, input.filename) && readFileSync(input.filename, "utf8") === input.source)
  ) {
    return hit;
  }

  const source = readFileSync(abs, "utf8");
  const sources = [];
  let code, ast;
  if (abs.endsWith(".ts")) {
    // plain TS module — type-strip, no component pipeline
    const { stripTypes } = await import("../compiler/typescript.js");
    code = stripTypes(source);
    ast = null;
  } else if (script) {
    code = source;
    ast = null;
  } else {
    ({ code, ast } = compileClient(source, { filename: abs, root, runtime: RUNTIME_FILE_URL, onSource: input => sources.push(input) }));
  }

  const deps = [];
  code = rewriteDynamicImports(code, specifier => {
    const target = resolve(dirname(abs), specifier);
    return /\.(js|mjs|ts)$/.test(target) && existsSync(target) ? pathToFileURL(target).href : null;
  });
  const urls = new Map();
  for (const { specifier, importable } of staticImports(code)) {
    if (!importable || urls.has(specifier)) continue;
    const childAbs = resolve(dirname(abs), specifier);
    const childEntry = await loadComponent(childAbs, [..._stack, abs], root);
    urls.set(specifier, childEntry.url);
    deps.push({ abs: childAbs, mtimeMs: childEntry.mtimeMs }, ...childEntry.deps);
    sources.push(...childEntry.sources);
  }

  // A data: module cannot find npm packages, so a script that uses one loads from its file.
  const packages = script && staticImports(code).some(({ specifier }) => !/^(\.|node:)/.test(specifier));
  const url = packages ? fileUrl() : `data:text/javascript;base64,${Buffer.from(rewriteImports(code, ({ specifier }) => urls.get(specifier))).toString("base64")}`;
  const mod = await import(url);
  const entry = { mtimeMs, mod, ast, url, deps, sources };
  moduleCache.set(cacheKey, entry);
  return entry;
}

/** Render a .niral file straight to HTML. */
export async function renderFile(absPath, props = {}, root) {
  const { mod, ast } = await loadComponent(absPath, [], root);
  return { html: renderComponent(mod.default, props), ast };
}

/**
 * Compose a page inside its layout chain (outermost first). Every layout
 * receives the route props and renders the next level through its <slot/>.
 * `runtime` must be the SAME runtime module instance the components import.
 */
export function composeComponent(runtime, layouts, Page) {
  function Composed(target, props = {}) {
    return runtime.mount(target, () => {
      const chain = (i) =>
        i === layouts.length
          ? runtime.child(Page, () => ({ ...props }))
          : runtime.child(layouts[i], () => ({ ...props }), () => [chain(i + 1)]);
      return [chain(0)];
    });
  }
  // string-mode composition — layouts wrap the page via sChild (same anchors)
  if (typeof Page.__ssr === "function" && layouts.every((l) => typeof l.__ssr === "function")) {
    Composed.__ssr = (props = {}) => {
      const chain = (i) =>
        i === layouts.length
          ? ssrHelpers.sChild(Page, { ...props })
          : ssrHelpers.sChild(layouts[i], { ...props }, () => chain(i + 1));
      return chain(0);
    };
  }
  return Composed;
}

/**
 * Load + compose a route inside its layouts WITHOUT rendering yet — returns
 * the composed component function. Streaming callers render this themselves
 * (inside a streaming store) so {#await} boundaries are collected per request.
 * layoutAbsList = outermost first.
 */
export async function preparePage(absPath, layoutAbsList = [], i18n = null, root) {
  const page = await loadComponent(absPath, [], root);
  const layouts = [];
  for (const labs of layoutAbsList) layouts.push(await loadComponent(labs, [], root));
  const runtime = await import(RUNTIME_FILE_URL);
  if (i18n) runtime._setI18n(i18n.messages, i18n.locale); // catalog for t() during SSR
  const fn = composeComponent(runtime, layouts.map((l) => l.mod.default), page.mod.default);
  return { fn, ast: page.ast, layoutAsts: layouts.map((l) => l.ast) };
}

/** Render a route wrapped in its layouts. layoutAbsList = outermost first. */
export async function renderPage(absPath, props = {}, layoutAbsList = [], i18n = null, root) {
  const { fn, ast, layoutAsts } = await preparePage(absPath, layoutAbsList, i18n, root);
  return { html: renderComponent(fn, props), ast, layoutAsts };
}

/**
 * All CSS a component contributes: its own scoped styles PLUS those of every
 * component it (transitively) imports — deps first, own styles last.
 */
export async function collectCss(absPath, root) {
  const entry = await loadComponent(absPath, [], root);
  const parts = [];
  const seen = new Set();
  for (const d of entry.deps) {
    if (seen.has(d.abs)) continue;
    seen.add(d.abs);
    const dep = await loadComponent(d.abs, [], root);
    const css = componentCss(dep.ast);
    if (css) parts.push(css);
  }
  const own = componentCss(entry.ast);
  if (own) parts.push(own);
  return parts.join("\n") || null;
}

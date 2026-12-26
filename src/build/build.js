/**
 * Niral build — content-hashed releases with guarded activation.
 *
 *   dist/
 *     releases/<hash>/        one immutable directory per build
 *       manifest.json         routes, modes, styles, shell
 *       assets/@niral/runtime/*   the client runtime (also used for SSR)
 *       assets/routes/**.js       compiled components (browser + Node)
 *       server/@niral/context.js  session context
 *       server/routes/**.server.js  <server> blocks
 *       static/**             copied public files
 *     current -> releases/<hash>   activated after a successful build
 *
 * Compilation completes before activation. POSIX activation is atomic; Windows
 * uses a locked junction swap with error restoration, not crash-atomic replacement.
 * Rollback = point `current` at any previous release.
 */

import {
  readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync,
  cpSync, renameSync, rmSync, mkdtempSync, lstatSync, chownSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, dirname, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compileClient, collectServerExports, parseComponent } from "../compiler/codegen.js";
import { stripTypes } from "../compiler/typescript.js";
import { authPrelude } from "../server/rpc.js";
import { scanRoutes, scanEndpoints, layoutChain } from "../server/router.js";
import { collectEndpointModules, writeEndpointModules, moduleSpecifiers, rewriteDynamicImports, rewriteImports } from "../server/endpoint-modules.js";
import { DEFAULT_SHELL } from "../server/page.js";
import { writeBundledRuntime } from "./bundle-runtime.js";
import { LANG_EXT } from "../server/polyglot.js";
import { loadRecipe, runTailwindOnce } from "../add/tailwind.js";
import { transcodeStatic } from "../add/imagetools.js";
import { componentCss } from "../compiler/style.js";
import { writeIntegrity, hashRelease, checkIntegrity } from "../server/integrity.js";
import { activateRelease } from "../server/recover.js";
import { isPrivatePath } from "../server/security.js";

const FRAMEWORK_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NIRALSCRIPT_DIR = resolve(FRAMEWORK_DIR, "..", "niralscript");
// data/ = server-side private storage (sqlite files etc.) — NEVER shipped or served
const SKIP_STATIC = new Set(["routes", "dist", "node_modules", "data", "migrations", "tests", "deploy"]);
// server-only project files — never shipped as public static assets

export function build({ root = ".", out } = {}) {
  const dir = resolve(root);
  const distDir = resolve(out ?? join(dir, "dist"));
  const routes = scanRoutes(join(dir, "routes"));
  const endpoints = scanEndpoints(join(dir, "routes"));
  const endpointFiles = collectEndpointModules(dir, endpoints, { validate: true });
  if (!routes.length && !endpoints.length) throw new Error(`no routes found in ${join(dir, "routes")}`);

  // recipes first: a failing tailwind pass fails the build BEFORE anything flips
  const twRecipe = loadRecipe(dir);
  if (twRecipe) runTailwindOnce(dir, twRecipe, { minify: true });
  const publicFiles = staticFiles(dir).filter((file) => !endpointFiles.has(file) && !/\.(niral|jsx|tsx)$/i.test(file));

  const shellFile = join(dir, "routes", "_shell.html");
  const shell = existsSync(shellFile) ? readFileSync(shellFile, "utf8") : DEFAULT_SHELL;

  /* ── compile routes + layouts + every component they import (throws before flip) ── */
  const routeLayouts = new Map(); // route rel → [layout rels]
  const layoutRels = new Set();
  for (const r of routes) {
    const chain = layoutChain(join(dir, "routes"), r.rel);
    routeLayouts.set(r.rel, chain.map((l) => l.rel));
    for (const l of chain) layoutRels.add(l.rel);
  }

  const modules = new Map(); // srcRel → { source, code, ast, deps: [childSrcRel] }
  const languageSources = new Map();
  const SPECIALS = ["_404.niral", "_error.niral"].filter((f) => existsSync(join(dir, "routes", f)));
  const queue = [
    ...routes.map((r) => "routes/" + r.rel),
    ...[...layoutRels].map((l) => "routes/" + l),
    ...SPECIALS.map((f) => "routes/" + f),
  ];
  while (queue.length) {
    const srcRel = queue.shift();
    if (modules.has(srcRel)) continue;
    const abs = join(dir, srcRel);
    if (!abs.startsWith(dir + sep) || !existsSync(abs)) {
      throw new Error(`component import escapes the project or is missing: ${srcRel}`);
    }
    const source = readFileSync(abs, "utf8");
    let ast = null;
    let code;
    if (srcRel.endsWith(".ts")) {
      // plain TS module dependency — strip types, ship as JS
      code = stripTypes(source);
    } else if (/\.(js|mjs)$/.test(srcRel)) {
      code = source;
    } else {
      ast = parseComponent(source, srcRel);
      const depth = srcRel.split("/").length - 1;
      ({ code } = compileClient(source, {
        filename: srcRel,
        root: dir,
        onSource: input => languageSources.set(relative(dir, input.filename).split(sep).join("/"), input.source),
        runtime: "../".repeat(depth) + "@niral/runtime/index.js",
        moduleId: "/" + srcRel,
      }));
    }
    // child components/modules: enqueue + point the import at the compiled .js neighbour
    const deps = [];
    const compiledPath = (specifier) => {
      const childRel = relative(dir, resolve(dirname(abs), specifier)).split(sep).join("/");
      if (endpointFiles.has(childRel) || /\.server\.(js|mjs|ts)$/.test(specifier)) throw new Error(`Client module ${srcRel} imports private endpoint code: ${specifier}`);
      queue.push(childRel);
      deps.push(childRel);
      return specifier.replace(/\.(niral|jsx|tsx|ts)$/, ".js");
    };
    code = rewriteImports(code, ({ specifier, importable }) => !importable || specifier.endsWith("/@niral/runtime/index.js") ? null : compiledPath(specifier));
    code = rewriteDynamicImports(code, (specifier) => {
      const target = resolve(dirname(abs), specifier);
      return target.startsWith(dir + sep) && existsSync(target) ? compiledPath(specifier) : null;
    });
    for (const spec of moduleSpecifiers(code)) {
      if (spec.startsWith(".")) {
        const imported = relative(dir, resolve(dirname(abs), spec)).split(sep).join("/");
        if (endpointFiles.has(imported) || /\.server\.(js|mjs|ts)$/.test(spec)) throw new Error(`Client module ${srcRel} imports private endpoint code: ${spec}`);
      }
    }
    modules.set(srcRel, { source, code, ast, deps });
  }

  /** Transitive css for a module: deps first, own last. */
  function moduleCss(srcRel, seen = new Set()) {
    if (seen.has(srcRel)) return [];
    seen.add(srcRel);
    const m = modules.get(srcRel);
    if (!m) return [];
    const parts = m.deps.flatMap((d) => moduleCss(d, seen));
    const own = componentCss(m.ast);
    if (own) parts.push(own);
    return parts;
  }

  /* ── content hash over every input ── */
  const hasher = createHash("sha256");
  for (const rel of [...modules.keys()].sort()) hasher.update(rel).update("\0").update(modules.get(rel).source);
  for (const [rel, source] of [...languageSources].sort(([left], [right]) => left.localeCompare(right))) hasher.update(rel).update("\0").update(source);
  for (const f of publicFiles) hasher.update(f).update("\0").update(readFileSync(join(dir, f)));
  for (const [rel, source] of [...endpointFiles].sort(([left], [right]) => left.localeCompare(right))) hasher.update(rel).update("\0").update(source);
  for (const file of staticFiles(FRAMEWORK_DIR)) hasher.update(`framework/${file}`).update("\0").update(readFileSync(join(FRAMEWORK_DIR, file)));
  for (const file of staticFiles(NIRALSCRIPT_DIR)) hasher.update(`niralscript/${file}`).update("\0").update(readFileSync(join(NIRALSCRIPT_DIR, file)));
  hasher.update(shell);
  let hash = hasher.digest("hex").slice(0, 12);

  mkdirSync(distDir, { recursive: true });
  const stage = mkdtempSync(join(distDir, ".stage-"));
  let release = stage;
  try {

  // Emitted server/client files use ESM `import`. Mark the release as ESM so Node
  // treats its .js as modules regardless of the host app's package.json "type".
  writeFileSync(join(release, "package.json"), '{ "type": "module" }\n');

  /* ── write compiled modules + server blocks ── */
  const manifestRoutes = [];
  if (endpoints.length) writeEndpointModules(join(release, "server", "endpoints"), endpointFiles);
  const usedLangs = new Set();
  for (const [srcRel, { code, ast }] of modules) {
    const clientOut = join(release, "assets", srcRel.replace(/\.(niral|jsx|tsx|ts)$/, ".js"));
    mkdirSync(dirname(clientOut), { recursive: true });
    writeFileSync(clientOut, code);

    if (ast?.server) {
      const lang = ast.server.attrs?.lang ?? "js";
      const depth = srcRel.split("/").length - 1;
      let serverCode, ext;
      if (lang === "js") {
        const ctxRel = "../".repeat(depth) + "@niral/context.js";
        const nRel = (f) => "../".repeat(depth) + "@niral/" + f;
        serverCode =
          `import { session } from ${JSON.stringify(ctxRel)};\n` +
          `const publish = (__ch, __data) => globalThis.__niralPublish?.(__ch, __data);\n` +
          `const user = () => session.get("user") ?? null;\n` +
          authPrelude(nRel("auth.js"), nRel("webauthn.js"), nRel("mail.js"), nRel("oauth.js"), nRel("validate.js"), nRel("observe.js"), nRel("ai.js"), nRel("rag.js"), nRel("postgres.js"), {
            cacheUrl: nRel("cache.js"), searchUrl: nRel("search.js"), storageUrl: nRel("storage.js"), limitUrl: nRel("rate-limit.js"),
          }) +
          ast.server.code;
        ext = "server.js";
      } else {
        usedLangs.add(lang);
        serverCode = ast.server.code; // ambient session comes from the language runner
        ext = `server.${LANG_EXT[lang] ?? lang}`;
      }
      const serverOut = join(release, "server", srcRel.replace(/\.niral$/, `.${ext}`));
      mkdirSync(dirname(serverOut), { recursive: true });
      writeFileSync(serverOut, serverCode);
    }
  }
  for (const r of routes) {
    const { ast } = modules.get("routes/" + r.rel);
    const lang = ast?.server ? ast.server.attrs?.lang ?? "js" : null;
    manifestRoutes.push({
      pattern: r.pattern,
      segments: r.segments,
      rel: r.rel,
      mode: ast?.script?.attrs?.mode ?? "client",
      stream: !!ast?.script?.attrs?.stream,
      cache: Number(ast?.script?.attrs?.cache) || null,
      auth: ast?.server?.attrs?.auth ?? null,
      client: `/assets/${hash}/routes/` + r.rel.replace(/\.(niral|jsx|tsx)$/, ".js"),
      style: moduleCss("routes/" + r.rel).join("\n") || null,
      head: ast?.head?.raw ?? null,
      hasServer: !!ast?.server,
      serverLang: lang,
      hasLoad: ast?.server ? collectServerExports(ast.server.code, lang).includes("load") : false,
      layoutChain: routeLayouts.get(r.rel) ?? [],
    });
  }
  const manifestLayouts = {};
  for (const lrel of layoutRels) {
    const { ast } = modules.get("routes/" + lrel);
    const llang = ast?.server ? ast.server.attrs?.lang ?? "js" : null;
    manifestLayouts[lrel] = {
      client: `/assets/${hash}/routes/` + lrel.replace(/\.niral$/, ".js"),
      style: moduleCss("routes/" + lrel).join("\n") || null,
      head: ast?.head?.raw ?? null,
      hasServer: !!ast?.server,
      serverLang: llang,
      hasLoad: ast?.server ? collectServerExports(ast.server.code, llang).includes("load") : false,
      auth: ast?.server?.attrs?.auth ?? null,
    };
  }
  const manifestSpecial = {};
  for (const f of SPECIALS) {
    const key = f === "_404.niral" ? "notFound" : "error";
    manifestSpecial[key] = {
      client: `/assets/${hash}/routes/` + f.replace(/\.niral$/, ".js"),
      style: moduleCss("routes/" + f).join("\n") || null,
      head: modules.get("routes/" + f).ast.head?.raw ?? null,
    };
  }

  /* ── runtime + context + runners + static files ── */
  // the runtime ships BUNDLED: one request instead of a 6-module fetch storm
  writeBundledRuntime(join(FRAMEWORK_DIR, "runtime"), join(release, "assets", "@niral", "runtime"));
  mkdirSync(join(release, "server", "@niral"), { recursive: true });
  cpSync(join(FRAMEWORK_DIR, "server", "context.js"), join(release, "server", "@niral", "context.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "auth.js"), join(release, "server", "@niral", "auth.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "webauthn.js"), join(release, "server", "@niral", "webauthn.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "mail.js"), join(release, "server", "@niral", "mail.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "oauth.js"), join(release, "server", "@niral", "oauth.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "observe.js"), join(release, "server", "@niral", "observe.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "ai.js"), join(release, "server", "@niral", "ai.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "rag.js"), join(release, "server", "@niral", "rag.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "postgres.js"), join(release, "server", "@niral", "postgres.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "cache.js"), join(release, "server", "@niral", "cache.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "search.js"), join(release, "server", "@niral", "search.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "storage.js"), join(release, "server", "@niral", "storage.js"));
  cpSync(join(FRAMEWORK_DIR, "server", "rate-limit.js"), join(release, "server", "@niral", "rate-limit.js"));
  cpSync(join(FRAMEWORK_DIR, "shared", "validate.js"), join(release, "server", "@niral", "validate.js"));
  for (const lang of usedLangs) {
    cpSync(join(FRAMEWORK_DIR, "langs", lang, `runner.${LANG_EXT[lang] ?? lang}`), join(release, "server", "@niral", `runner-${lang}.${LANG_EXT[lang] ?? lang}`));
  }
  const staticList = publicFiles;
  for (const f of staticList) {
    const dest = join(release, "static", f);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(dir, f), dest);
  }
  // images → responsive .webp variants (no-op without `niral add image --transcode`)
  transcodeStatic(dir, join(release, "static"), staticList);

  const artifacts = hashRelease(stage, { skip: [] }).files;
  const outputHash = createHash("sha256").update(hash);
  for (const file of Object.keys(artifacts).sort()) outputHash.update(file).update("\0").update(artifacts[file]);
  const previousPrefix = `/assets/${hash}/`;
  hash = outputHash.digest("hex").slice(0, 12);
  for (const entry of [...manifestRoutes, ...Object.values(manifestLayouts), ...Object.values(manifestSpecial)]) {
    entry.client = `/assets/${hash}/` + entry.client.slice(previousPrefix.length);
  }

  writeFileSync(
    join(release, "manifest.json"),
    JSON.stringify(
      { hash, createdAt: new Date().toISOString(), shell, routes: manifestRoutes, endpoints: endpoints.map(({ rel, pattern, segments }) => ({ rel, pattern, segments })), layouts: manifestLayouts, special: manifestSpecial },
      null,
      2
    )
  );

  /* ── a release must run on a machine that is not this one ── */
  // A path from the build machine baked into a release resolves only here:
  // the build passes, the site serves locally, and the server 500s. That is
  // how the cache/search/storage imports reached niral.site. Refuse first.
  const leaks = machinePaths(release, [resolve(FRAMEWORK_DIR, ".."), resolve(root)]);
  if (leaks.length) {
    rmSync(stage, { recursive: true, force: true });
    throw new Error(
      `release would only run on this machine — it names local paths:\n` +
      leaks.slice(0, 10).map(({ file, path }) => `  ${file}: ${path}`).join("\n") +
      (leaks.length > 10 ? `\n  …and ${leaks.length - 10} more` : "")
    );
  }

  /* ── tamper-detection manifest: sha256 of every file in the release ── */
  writeIntegrity(release);

  const destination = join(distDir, "releases", hash);
  mkdirSync(dirname(destination), { recursive: true });
  if (existsSync(destination)) {
    const integrity = checkIntegrity(destination);
    if (integrity.unavailable || !integrity.ok) throw new Error(`existing release ${hash} failed integrity validation; left unchanged`);
  } else {
    renameSync(stage, destination);
  }
  release = destination;

  // A sudo build makes the release root-owned; the service user then can't read
  // it and crash-loops on EACCES. Match the release to the dist dir's owner.
  adoptOwner(distDir, destination);

  activateRelease(distDir, hash);

  /* ── keep the last 5 releases for instant rollback ── */
  const releasesDir = join(distDir, "releases");
  const all = readdirSync(releasesDir)
    .map((name) => ({ name, mtime: statSync(join(releasesDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const old of all.slice(5)) {
    if (old.name !== hash) rmSync(join(releasesDir, old.name), { recursive: true });
  }

  return { hash, release, routes: manifestRoutes.length + endpoints.length };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Recursively chown a freshly built release to match the owner of the dist
 * directory (the service user). A no-op on Windows, when already matching, or
 * when the process can't chown (non-root without ownership) — a plain
 * non-sudo build already produces correctly owned files.
 */
function adoptOwner(distDir, release) {
  if (process.platform === "win32") return;
  let target;
  try {
    target = statSync(distDir);
  } catch {
    return;
  }
  const self = statSync(release);
  if (self.uid === target.uid && self.gid === target.gid) return;
  const walk = (abs) => {
    try { chownSync(abs, target.uid, target.gid); }
    catch { return; }
    const entry = lstatSync(abs);
    if (entry.isDirectory()) for (const name of readdirSync(abs)) walk(join(abs, name));
  };
  walk(release);
}

/** Project files copied verbatim (everything except routes/dist/node_modules/hidden). */
function staticFiles(dir) {
  const out = [];
  walk(dir, "");
  function walk(abs, prefix) {
    for (const name of readdirSync(abs)) {
      if (SKIP_STATIC.has(name.toLowerCase()) || isPrivatePath(name)) continue;
      const child = join(abs, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const entry = lstatSync(child);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(child, rel);
      else if (entry.isFile()) out.push(rel);
    }
  }
  return out.sort();
}

/**
 * Absolute paths of the build machine that appear in a release's text files.
 * Each hit is { file, path }, file relative to the release.
 *
 * A file:// URL is never legitimate in a release, so it always counts. A plain
 * path counts only when it is deep enough to be unambiguous: an app built in
 * /app has links like "/app/settings", which are routes, not leaks.
 */
export function machinePaths(dir, roots) {
  const deep = path => path.split(/[\\/]/).filter(Boolean).length >= 3;
  const needles = [...new Set(roots.flatMap(path => [pathToFileURL(path).href + "/", ...(deep(path) ? [path + "/"] : [])]))];
  const hits = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const abs = join(current, name);
      if (statSync(abs).isDirectory()) { walk(abs); continue; }
      if (!/\.(m?js|cjs|json|html|css|map|txt|xml)$/.test(name)) continue;
      const text = readFileSync(abs, "utf8");
      const found = needles.find(needle => text.includes(needle));
      if (found) hits.push({ file: relative(dir, abs).split(sep).join("/"), path: found });
    }
  };
  walk(dir);
  return hits;
}

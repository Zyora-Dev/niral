/**
 * Bundle the framework's compilers into the `niral-di` package.
 *
 * DI is published on its own, so it carries copies of the `.niral` compiler,
 * the NiralScript compiler, the checker and the language server. Those copies
 * belong to the framework: this script regenerates them, and `--check` fails
 * when they have drifted. It is the opposite direction to vendor-di.js, which
 * copies the DI engine from the package into the framework.
 *
 * Without it the copies froze on the day they were made. The published 0.3.0
 * hung forever on a `.niral` file with a stray `<`, a bug the framework had
 * already fixed, and reported `cache` and `search` as unknown names.
 *
 * Run from the repository root:  node scripts/bundle-di-compilers.js [--check]
 */

import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "packages", "niral-di", "src");
const check = process.argv.includes("--check");

// Each bundled directory and where it comes from. create.js is absent on
// purpose: the package ships a stub, because creating a project needs the
// whole framework.
const TREES = [
  { from: join(root, "src", "compiler"), to: "compiler" },
  { from: join(root, "src", "check"), to: "check" },
  { from: join(root, "src", "lsp"), to: "lsp" },
  { from: join(root, "niralscript"), to: "niralscript" },
];
// Single files a bundled module imports from outside its own tree.
const FILES = [
  { from: join(root, "src", "server", "security.js"), to: "server/security.js" },
];

/** In the framework NiralScript sits two levels up; in the package, one. */
function toPackage(code) {
  return code.replace(/"\.\.\/\.\.\/niralscript\//g, '"../niralscript/');
}

const jobs = [
  ...TREES.flatMap(({ from, to }) =>
    readdirSync(from).filter(name => name.endsWith(".js")).map(name => ({ from: join(from, name), to: `${to}/${name}` }))),
  ...FILES,
];

const stale = [];
for (const { from, to } of jobs) {
  const expected = toPackage(readFileSync(from, "utf8"));
  const path = join(target, to);
  const actual = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (actual === expected) continue;
  stale.push(to);
  if (!check) writeFileSync(path, expected);
}

if (check) {
  if (stale.length) {
    console.error(`niral-di carries stale compiler copies:\n${stale.map(f => `  ${f}`).join("\n")}\nRun: node scripts/bundle-di-compilers.js`);
    process.exit(1);
  }
  console.log("packages/niral-di compilers match the framework");
} else {
  console.log(stale.length ? `refreshed ${stale.length} file(s):\n${stale.map(f => `  ${f}`).join("\n")}` : "already up to date");
}

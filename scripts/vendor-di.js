/**
 * Vendor the DI engine from the `niral-di` package into the framework.
 *
 * `packages/niral-di` is the single source of truth for DI. The framework
 * keeps zero npm dependencies, so instead of depending on the package it
 * carries a generated copy in `src/di/`, refreshed by this script before a
 * release. The copy is generated, never edited: change DI in the package.
 *
 * The framework's copy differs in three ways, all mechanical:
 *   - compilers resolve to the framework's own `src/compiler` and
 *     `niralscript`, not to the copies bundled inside the package;
 *   - the command is `niral di`, not `niral-di`;
 *   - `niral dev` is named directly, because in the framework it always exists.
 *
 * Run from the repository root:  node scripts/vendor-di.js [--check]
 */

import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "packages", "niral-di", "src");
const target = join(root, "src", "di");
const check = process.argv.includes("--check");

const ENGINE = ["agent.js", "provider.js", "workspace.js", "project-tools.js", "audit.js", "autofix.js", "define-tool.js", "api-tools.js",
                "shell.js", "web.js", "github.js", "html.js", "net.js", "pdf.js", "cli.js"];

/** The package is self-contained; the framework resolves to its own trees. */
function toFramework(code) {
  return code
    .replace(/"\.\/compiler\//g, '"../compiler/')
    .replace(/"\.\/niralscript\//g, '"../../niralscript/')
    .replace(/"\.\/lsp\//g, '"../lsp/')
    .replace(/"\.\/create\.js"/g, '"../create.js"')
    // Inside the framework the binary is `niral di`, with a space.
    .replace(/niral-di(?= |-)/g, "niral di")
    // And `niral dev` is always present, so it can be named without hedging.
    .replace(
      /Niral projects only: the project must be running with \\`niral dev\\`\. In a project that does not use Niral, this tool returns nothing useful\./g,
      "The project must be running with \\`niral dev\\`.",
    )
    .replace(
      /If this is a Niral project, ask the user to run \\`niral dev\\`; otherwise this tool does not apply\./g,
      "Ask the user to run \\`niral dev\\`.",
    )
    // The framework ships its own CLI, so the lookup helper is unnecessary.
    .replace(
      /\n\/\*\*\n \* The framework CLI, if the user's project has Niral installed\.[\s\S]*?\n\}\n/,
      "\n",
    )
    .replace(
      /const cliPath = findFrameworkCli\(root\);/,
      'const cliPath = fileURLToPath(new URL("../../bin/niral.js", import.meta.url));',
    );
}

// Git on Windows can check files out with CRLF, and toFramework matches on LF:
// one rewrite then silently did nothing and --check called cli.js stale.
const readText = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

let stale = [];
for (const name of ENGINE) {
  const vendored = toFramework(readText(join(source, name)));
  // A file new to the package has no counterpart here yet: that is stale, not
  // an error.
  const current = existsSync(join(target, name)) ? readText(join(target, name)) : null;
  if (vendored === current) continue;
  stale.push(name);
  if (!check) writeFileSync(join(target, name), vendored);
}

if (check) {
  if (stale.length) {
    console.error(`src/di is stale against packages/niral-di: ${stale.join(", ")}`);
    console.error("Run: node scripts/vendor-di.js");
    process.exit(1);
  }
  console.log("src/di matches packages/niral-di");
} else {
  console.log(stale.length ? `vendored ${stale.length} file(s): ${stale.join(", ")}` : "src/di already current");
}

#!/usr/bin/env node
/**
 * niral-di — the DI coding agent, installable without the Niral framework.
 *
 * The same engine the framework ships, so a project that has Niral gets the
 * compiler-backed checks too; a project that does not still gets every other
 * tool.
 */

// Checked before the engine is loaded: a static import is hoisted, so on an
// unsupported runtime it would fail on a missing API before this could
// explain why. AbortSignal.any sets the floor at 20.3.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 20 || (major === 20 && minor < 3)) {
  console.error(
    `niral-di needs Node 20.3 or newer; this is Node ${process.versions.node}.\n` +
    `Upgrade Node, or run it with a newer one: https://nodejs.org`,
  );
  process.exit(1);
}

// Answered here rather than in the shared CLI: the framework reports its own
// version, and a standalone install should report the package the user
// actually installed.
if (process.argv[2] === "--version" || process.argv[2] === "-v") {
  const { readFileSync } = await import("node:fs");
  const manifest = new URL("../package.json", import.meta.url);
  console.log(JSON.parse(readFileSync(manifest, "utf8")).version);
  process.exit(0);
}

const { runDi } = await import("../src/cli.js");

try {
  process.exitCode = await runDi(process.argv.slice(2));
} catch (error) {
  console.error(error?.message ?? error);
  process.exitCode = 1;
}

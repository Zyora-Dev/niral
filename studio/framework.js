import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
let root;
try {
  root = fileURLToPath(new URL("../", import.meta.url));
  if (JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name !== "niral") throw new Error("No colocated framework.");
} catch { root = dirname(require.resolve("niral/package.json")); }

export const frameworkRoot = root;
export const frameworkCli = join(root, "bin/niral.js");
export const { createApp } = await import(pathToFileURL(join(root, "src/create.js")));
export const { TEMPLATE_NAMES } = await import(pathToFileURL(join(root, "src/templates.js")));
export const { hashPassword, verifyPassword } = await import(pathToFileURL(join(root, "src/server/auth.js")));
export const { signSession, verifySession } = await import(pathToFileURL(join(root, "src/server/session.js")));
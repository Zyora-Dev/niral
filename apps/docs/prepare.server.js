import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function preparePlayground(root = fileURLToPath(new URL("./", import.meta.url))) {
  const destination = join(root, "playground", "compiler");
  mkdirSync(destination, { recursive: true });
  mkdirSync(join(root, "lib"), { recursive: true });
  writeFileSync(join(root, "lib", "playground-sandbox.json"), JSON.stringify(readFileSync(new URL("./lib/playground-sandbox.js", import.meta.url), "utf8")));
  // The compiler and whatever it imports, so a new file in it is never left out.
  const files = ["compile.js"];
  for (const file of files) {
    const source = readFileSync(new URL(`../../niralscript/${file}`, import.meta.url), "utf8");
    writeFileSync(join(destination, file), source);
    for (const [, name] of source.matchAll(/ from "\.\/([\w-]+\.js)"/g)) if (!files.includes(name)) files.push(name);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) preparePlayground();
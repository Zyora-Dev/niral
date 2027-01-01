import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Copies the compiler into the playground. Run by `npm run build:docs` before every build.
export function preparePlayground(root = fileURLToPath(new URL("./", import.meta.url))) {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  mkdirSync(join(root, "lib"), { recursive: true });
  writeFileSync(join(root, "lib", "playground-sandbox.json"), JSON.stringify(read("./lib/playground-sandbox.js")));
  // The compiler and whatever it imports, so a new file in it is never left out.
  const files = new Map([["compile.js", null]]);
  for (const file of files.keys()) {
    const source = read(`../../niralscript/${file}`);
    files.set(file, source);
    for (const [, name] of source.matchAll(/ from "\.\/([\w-]+\.js)"/g)) if (!files.has(name)) files.set(name, null);
  }
  files.set("worker.js", read("./playground/compile-worker.js").replace("./compiler/compile.js", "./compile.js"));
  // Each compiler gets a folder named after its contents. A browser or proxy that kept
  // files from an earlier one can then never mix them with these.
  const hash = createHash("sha256");
  for (const [name, source] of files) hash.update(name).update("\0").update(source).update("\0");
  const version = hash.digest("hex").slice(0, 12);
  const generated = join(root, "playground", "compiler");
  rmSync(generated, { recursive: true, force: true });
  mkdirSync(join(generated, version), { recursive: true });
  for (const [name, source] of files) writeFileSync(join(generated, version, name), source);
  writeFileSync(join(root, "lib", "playground-compiler.js"), `// Written by prepare.server.js.\nexport const compilerWorker = "/playground/compiler/${version}/worker.js";\n`);
  return { version, directory: join(generated, version), files: [...files.keys()] };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { version, files } = preparePlayground();
  console.log(`playground compiler ${version} (${files.length} files)`);
}

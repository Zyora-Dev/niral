import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const nonceStyles = {
  name: "monaco-style-nonce",
  setup(bundler) {
    bundler.onLoad({ filter: /@xterm\/xterm\/lib\/xterm\.mjs$/ }, async ({ path }) => {
      const source = await readFile(path, "utf8");
      const anchor = /[\w$.]+\.createElement\(["']style["']\)/g;
      if ([...source.matchAll(anchor)].length !== 3) throw new Error(`Terminal stylesheet integration changed: ${path}`);
      return { contents: source.replace(anchor, match => `Object.assign(${match},{nonce:document.querySelector('meta[name="style-nonce"]').content})`), loader: "js" };
    });
    bundler.onLoad({ filter: /monaco-editor\/esm\/vs\/base\/browser\/(domStylesheets|ui\/contextview\/contextview)\.js$/ }, async ({ path }) => {
      const source = await readFile(path, "utf8");
      const anchor = "const style = document.createElement('style');";
      if (source.split(anchor).length !== 2) throw new Error(`Monaco stylesheet integration changed: ${path}`);
      return { contents: source.replace(anchor, `${anchor}\nstyle.nonce = document.querySelector('meta[name="style-nonce"]').content;`), loader: "js" };
    });
  },
};

export async function buildUI() {
await build({
  entryPoints: ["client/new-project.jsx", "client/ide.jsx"],
  bundle: true, minify: true, format: "esm", outdir: "public",
  loader: { ".ttf": "file" }, assetNames: "monaco/[name]",
  plugins: [nonceStyles],
});
await build({
  entryPoints: Object.fromEntries(Object.entries({
    "editor.worker": "editor/editor.worker.js",
    "typescript.worker": "language/typescript/ts.worker.js",
    "html.worker": "language/html/html.worker.js",
    "css.worker": "language/css/css.worker.js",
    "json.worker": "language/json/json.worker.js",
  }).map(([name, path]) => [name, fileURLToPath(import.meta.resolve(`monaco-editor/${path}`))])),
  bundle: true, minify: true, format: "iife", outdir: "public/monaco",
});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildUI();
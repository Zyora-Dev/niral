/**
 * Build a corpus of compiler errors and the edit that fixes each one.
 *
 * Real history does not contain these: people fix a compile error before they
 * commit, so the repository only ever records working files. The pairs are
 * made instead — take a file that compiles, break it the way the compiler has
 * a code for, and the reverse of that break is the fix.
 *
 * Every pair is verified both ways before it is kept: the broken version must
 * actually fail with the expected code, and applying the fix must actually
 * compile. A pair that does not round-trip is a bug in the generator, not
 * training data.
 *
 *   node scripts/fix-corpus.mjs            write corpus to data/fix-corpus.json
 *   node scripts/fix-corpus.mjs --summary  counts only, write nothing
 */

import { readFileSync, writeFileSync, readdirSync, mkdirSync, statSync } from "node:fs";
import { join, extname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const { compileClient } = await import(join(root, "src/compiler/codegen.js"));

const SKIP = /^(?:node_modules|dist|build|coverage|\.git|data|deploy|evidence)$/;

/** Does this source compile, and if not, which code does it fail with? */
function errorOf(source, filename) {
  try {
    compileClient(source, { filename });
    return null;
  } catch (error) {
    return error?.code ?? "UNKNOWN";
  }
}

/**
 * The mutations, each one the inverse of a fix a person would make.
 *
 * `apply` returns the broken source and the edit that restores it, or null
 * when this file has nothing of that shape to break. The edit is expressed as
 * a replacement at an offset so a model learns a position and a string, not a
 * whole-file rewrite.
 */
const MUTATIONS = [
  {
    name: "drop-closing-tag",
    apply(source) {
      const match = /<\/([a-z][a-z0-9]*)>/i.exec(source);
      if (!match) return null;
      return {
        broken: source.slice(0, match.index) + source.slice(match.index + match[0].length),
        fix: { at: match.index, insert: match[0] },
      };
    },
  },
  {
    name: "drop-closing-brace",
    apply(source) {
      const index = source.lastIndexOf("}");
      if (index === -1) return null;
      return {
        broken: source.slice(0, index) + source.slice(index + 1),
        fix: { at: index, insert: "}" },
      };
    },
  },
  {
    name: "drop-block-end",
    apply(source) {
      const match = /\{\/(for|if|await)\}/.exec(source);
      if (!match) return null;
      return {
        broken: source.slice(0, match.index) + source.slice(match.index + match[0].length),
        fix: { at: match.index, insert: match[0] },
      };
    },
  },
  {
    name: "unclosed-expression",
    apply(source) {
      const match = /\{([a-zA-Z_$][\w.$]*)\}/.exec(source);
      if (!match) return null;
      const closeAt = match.index + match[0].length - 1;
      return {
        broken: source.slice(0, closeAt) + source.slice(closeAt + 1),
        fix: { at: closeAt, insert: "}" },
      };
    },
  },
  {
    name: "unterminated-string",
    apply(source) {
      const match = /="([^"\n]{2,40})"/.exec(source);
      if (!match) return null;
      const closeAt = match.index + match[0].length - 1;
      return {
        broken: source.slice(0, closeAt) + source.slice(closeAt + 1),
        fix: { at: closeAt, insert: '"' },
      };
    },
  },
  {
    name: "env-in-client",
    apply(source) {
      const match = /<script>/.exec(source);
      if (!match) return null;
      const at = match.index + match[0].length;
      const inserted = '\n  const leaked = process.env.SECRET_KEY';
      return {
        broken: source.slice(0, at) + inserted + source.slice(at),
        fix: { at, remove: inserted.length },
      };
    },
  },
];

/** Characters either side of the break, which is what a model sees. */
function context(source, at, span = 120) {
  return {
    before: source.slice(Math.max(0, at - span), at),
    after: source.slice(at, at + span),
  };
}

function* sourceFiles(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP.test(entry.name)) continue;
      yield* sourceFiles(full);
    } else if (entry.isFile() && extname(entry.name) === ".niral") {
      yield full;
    }
  }
}

const pairs = [];
const byCode = new Map();
const byMutation = new Map();
let compilable = 0;
let examined = 0;

for (const file of sourceFiles(root)) {
  examined += 1;
  let source;
  try {
    if (statSync(file).size > 256 * 1024) continue;
    source = readFileSync(file, "utf8");
  } catch { continue; }

  // Only files that compile can teach what a fix restores.
  if (errorOf(source, file) !== null) continue;
  compilable += 1;

  for (const mutation of MUTATIONS) {
    let result;
    try { result = mutation.apply(source); } catch { continue; }
    if (!result) continue;

    const code = errorOf(result.broken, file);
    if (!code) continue; // the mutation did not actually break it

    // Verify the fix restores a compiling file, so no pair is wishful.
    const repaired = result.fix.insert !== undefined
      ? result.broken.slice(0, result.fix.at) + result.fix.insert + result.broken.slice(result.fix.at)
      : result.broken.slice(0, result.fix.at) + result.broken.slice(result.fix.at + result.fix.remove);
    if (errorOf(repaired, file) !== null) continue;

    pairs.push({
      file: relative(root, file),
      mutation: mutation.name,
      code,
      fix: result.fix,
      context: context(result.broken, result.fix.at),
    });
    byCode.set(code, (byCode.get(code) ?? 0) + 1);
    byMutation.set(mutation.name, (byMutation.get(mutation.name) ?? 0) + 1);
  }
}

console.log(`files examined: ${examined}  (${compilable} compile cleanly)`);
console.log(`verified pairs: ${pairs.length}`);
console.log("\nby error code:");
for (const [code, count] of [...byCode].sort((a, b) => b[1] - a[1])) console.log(`  ${code.padEnd(12)} ${count}`);
console.log("\nby mutation:");
for (const [name, count] of [...byMutation].sort((a, b) => b[1] - a[1])) console.log(`  ${name.padEnd(22)} ${count}`);

if (!process.argv.includes("--summary")) {
  mkdirSync(join(root, "data"), { recursive: true });
  const out = join(root, "data", "fix-corpus.json");
  writeFileSync(out, JSON.stringify({ generated: new Date().toISOString(), pairs }, null, 1));
  console.log(`\nwritten: ${relative(root, out)}`);
}

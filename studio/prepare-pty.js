import { chmodSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

if (process.platform === "darwin") {
  const root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
  for (const folder of ["build/Release", `prebuilds/${process.platform}-${process.arch}`]) {
    const helper = join(root, folder, "spawn-helper");
    if (existsSync(helper)) chmodSync(helper, 0o755);
  }
}
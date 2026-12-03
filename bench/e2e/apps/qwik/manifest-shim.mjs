// Qwik's server bundle imports "@qwik-client-manifest", an alias Vite injects
// at build time. Running the output directly with node bypasses that, so the
// manifest is supplied here from the file the client build wrote.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const path = fileURLToPath(new URL("./dist/q-manifest.json", import.meta.url));
export const manifest = JSON.parse(readFileSync(path, "utf8"));
export default manifest;

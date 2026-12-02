import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { frameworkRoot } from "./framework.js";

/** Web access lives in the framework so the CLI and editors share it. Studio
 *  re-exports it rather than keeping a second copy. */
const web = await import(pathToFileURL(join(frameworkRoot, "src/di/web.js")));

export const { createWebTools, extractStructured } = web;

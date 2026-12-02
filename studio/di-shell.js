import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { frameworkRoot } from "./framework.js";

/** The shell tool lives in the framework so every DI surface shares one
 *  implementation. Studio re-exports it rather than keeping a second copy. */
const shell = await import(pathToFileURL(join(frameworkRoot, "src/di/shell.js")));

export const { tokenize, classify, createShellTool } = shell;

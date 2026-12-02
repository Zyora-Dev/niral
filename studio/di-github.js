import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { frameworkRoot } from "./framework.js";

/** GitHub reading lives in the framework so every DI surface shares it. */
const github = await import(pathToFileURL(join(frameworkRoot, "src/di/github.js")));

export const { createGithubTool, parseRepo } = github;

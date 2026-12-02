import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { frameworkRoot } from "./framework.js";

/** PDF text extraction lives in the framework so every DI surface shares it. */
const pdf = await import(pathToFileURL(join(frameworkRoot, "src/di/pdf.js")));

export const { extractPdfText } = pdf;

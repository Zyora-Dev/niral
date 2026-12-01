import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { frameworkRoot } from "./framework.js";

process.once("message", async options => {
  try {
    const { runProjectTests, testRunnerProtocol } = await import(pathToFileURL(join(frameworkRoot, "src/test-runner.js")));
    if (testRunnerProtocol !== 1) throw new Error("This framework does not support Studio test discovery and selection. Use the current repository framework or update Niral before running tests here.");
    const result = await runProjectTests({ ...options, onEvent: event => process.send?.(event) });
    process.send?.({ type: "finished", result }, () => process.exit(result.fail ? 1 : 0));
  } catch (error) {
    process.send?.({ type: "fatal", error: String(error.stack || error).slice(0, 16384) }, () => process.exit(1));
  }
});
process.on("disconnect", () => process.exit());
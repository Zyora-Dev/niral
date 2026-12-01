import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { frameworkRoot } from "./framework.js";

const [root, requestedPort] = process.argv.slice(2);
const { createDevServer } = await import(pathToFileURL(join(frameworkRoot, "src/dev/server.js")));
const app = createDevServer({ root, port: Number(requestedPort) });
app.server.once("error", error => {
  console.error(error.code === "EADDRINUSE" ? "Port is already occupied. Stop the process using it or choose another port in project details." : error.message);
  app.close();
  process.exit(1);
});
app.server.listen(Number(requestedPort), "127.0.0.1", () => {
  const port = app.server.address().port;
  console.log(`Project ready at http://127.0.0.1:${port}`);
  process.send?.({ type: "ready", port });
});
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  app.close();
  process.exit(0);
}
process.on("message", message => { if (message === "stop") stop(); });
process.on("disconnect", stop);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
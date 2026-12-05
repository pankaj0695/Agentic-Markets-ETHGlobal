/** `pnpm card:attestor` / `card:evaluator` / `card:arbiter`: one signer service (see `live.ts`). */
import type { SignerRole } from "./config.js";
import { loadSignerEnv, signerLogLine, startSigner } from "./live.js";

const role = process.argv[2] as SignerRole | undefined;
if (role !== "attestor" && role !== "evaluator" && role !== "arbiter") {
  console.error("usage: main.ts attestor|evaluator|arbiter");
  process.exit(2);
}
const log = (line: string, fields?: Record<string, unknown>) => console.log(signerLogLine(role, line, fields));
const env = loadSignerEnv();
let started: Awaited<ReturnType<typeof startSigner>>;
try {
  started = await startSigner(role, env, log);
} catch (err) {
  // Only the message (each start-up error is written to name no secret), never a stack or a cause.
  console.error(signerLogLine(role, `cannot start: ${err instanceof Error ? err.message : "unknown error"}`));
  process.exit(1);
}
const { app, port, host } = started;
const server = app.listen(port, host, (error?: Error) => {
  if (error) throw error;
  log(`listening on http://${host}:${port}`);
});
const shutdown = (signal: string) => {
  log(`${signal}: stopping`);
  server.close(() => process.exit(0));
  server.closeAllConnections();
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

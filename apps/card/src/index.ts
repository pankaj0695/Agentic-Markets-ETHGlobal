/** `pnpm card` (`pnpm -F @casheth/card start`): the card job service, with a sweep every 30 seconds. */
import { listenHost, loadEnv } from "@casheth/shared";
import { loadCardConfig } from "./config.js";
import { liveCard, logLine, startSweeper } from "./live.js";
import { createCardApp } from "./server.js";

const env = loadEnv();
const cfg = loadCardConfig(env as unknown as Record<string, string | undefined>);
const log = (line: string, fields?: Record<string, unknown>) => console.log(logLine(line, fields));
const card = await liveCard(env, cfg, log);
const host = listenHost(env);
const server = createCardApp(card.app).listen(cfg.port, host, (error?: Error) => {
  if (error) throw error;
  log(`listening on http://${host}:${cfg.port} (${card.describe})`);
});
const stopSweeper = startSweeper(() => card.app.service.sweep(), card.sweepEveryMs, log);

/**
 * Stops the sweeper, closes the server and every open connection, closes the MCP agents' connections (the guarantor's
 * and every seller and worker agent connected so far), then exits: open MCP connections or a running
 * worker would otherwise keep the process alive. Every step is persisted, so the next start's sweep resumes.
 */
const shutdown = (signal: string) => {
  log(`${signal}: stopping`);
  stopSweeper();
  server.close(() => {
    // A connection that does not close within 5 s must not keep the process alive.
    void Promise.race([card.close(), new Promise((resolve) => setTimeout(resolve, 5_000))]).finally(() => process.exit(0));
  });
  server.closeAllConnections();
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

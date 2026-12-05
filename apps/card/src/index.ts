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

const shutdown = (signal: string) => {
  log(`${signal}: stopping`);
  stopSweeper();
  server.close();
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

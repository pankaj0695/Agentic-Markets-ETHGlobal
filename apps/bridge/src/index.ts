/** `pnpm -F @credeth/bridge start`: the CredETH bridge (broadcaster API + Base Sepolia -> Hedera relayer). */
import { listenHost, loadEnv } from "@credeth/shared";
import { loadBridgeConfig } from "./config.js";
import { liveBridge } from "./live.js";
import { createBridgeApp } from "./server.js";
import { watch } from "./watch.js";

const env = loadEnv();
const cfg = loadBridgeConfig(env as unknown as Record<string, string | undefined>);
const log = (line: string, fields?: Record<string, unknown>) => console.log(`[bridge] ${line}${fields ? ` ${JSON.stringify(fields)}` : ""}`);
const bridge = await liveBridge(env, cfg, log);
const host = listenHost(env);
createBridgeApp(bridge.app).listen(cfg.port, host, (error?: Error) => {
  if (error) throw error;
  log(`listening on http://${host}:${cfg.port} (${bridge.describe})`);
});
if (bridge.watch) {
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  void watch(bridge.watch, cfg.pollMs, stop.signal);
} else {
  log("BRIDGE_RESERVE_ACCOUNT is not set: TopUp events are not relayed");
}

/** The officer's optional live ports: the x402 data buyer (WP5) and the governed treasury (WP7), when configured. */
import type { Env } from "@credeth/shared";
import type { Ports } from "./cli.js";
import { buyPriceFeed, DEFAULT_PRICE_FEED_URL } from "./data.js";
import { accountPrefix, loadMandate } from "./mandate.js";
import { liveTreasuryPort } from "./treasury.js";

export async function livePorts(env: Env): Promise<Ports> {
  const raw = env as unknown as Record<string, string | undefined>;
  const account = accountPrefix(raw.OFFICER_ACCOUNT ?? "lenderA");
  const accountId = raw[`${account}_ID`];
  const privateKey = raw[`${account}_KEY`];
  const ports: Ports = {};
  if (accountId && privateKey) {
    // One purchase can never cost more than the whole daily data budget.
    const maxPriceUnits = loadMandate(raw).dataBudgetDailyUsdc;
    ports.data = buyPriceFeed({ url: raw.OFFICER_DATA_URL?.trim() || DEFAULT_PRICE_FEED_URL, accountId, privateKey, maxPriceUnits });
  }
  const treasury = liveTreasuryPort(raw);
  if (treasury) ports.treasury = treasury;
  return ports;
}

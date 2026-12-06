/**
 * Live smoke test against the deployed treasury on Base Sepolia (reads only, no key). Runs only with TREASURY_LIVE=1:
 *   TREASURY_LIVE=1 pnpm -F @credeth/treasury test
 */
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { publicClientFor } from "./clients.js";
import { readTopUpRecord, readTreasuryConfig, readTreasuryRecord } from "./config.js";
import { checkReadiness, formatReadiness, readerFor } from "./configure.js";

const live = process.env.TREASURY_LIVE === "1";

describe.skipIf(!live)("treasury on Base Sepolia (TREASURY_LIVE=1)", () => {
  it("reports every flow open", { timeout: 60_000 }, async () => {
    const cfg = readTreasuryConfig(process.env);
    const record = readTreasuryRecord(cfg);
    const topUp = readTopUpRecord(cfg);
    if (!record || !topUp) throw new Error("deployments/base-sepolia/{treasury,topup}.json are required");
    const publicClient = publicClientFor(cfg.rpcUrl);
    const readiness = await checkReadiness(readerFor(publicClient, record.account, record.owner), record.account, {
      topUp: getAddress(topUp.topUp),
      usdc: getAddress(topUp.usdc),
    });
    expect(readiness.open, formatReadiness(readiness)).toBe(true);
  });
});

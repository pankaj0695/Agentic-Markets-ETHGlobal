/** Shared setup of the treasury CLIs: env, clients, and the deployment records they need. */
import { loadEnv } from "@credeth/shared";
import { getAddress, type PublicClient, type WalletClient } from "viem";
import type { TreasuryTargets } from "../batches.js";
import { publicClientFor, walletFor } from "../clients.js";
import { need, readTopUpRecord, readTreasuryConfig, readTreasuryRecord, topUpPath, treasuryPath, type TreasuryConfig, type TreasuryRecord } from "../config.js";

export type Setup = {
  cfg: TreasuryConfig;
  publicClient: PublicClient;
  owner: () => WalletClient;
  broadcaster: () => WalletClient;
  officer: () => WalletClient;
};

export function setup(): Setup {
  const env = loadEnv() as Record<string, string | undefined>;
  const cfg = readTreasuryConfig(env);
  const publicClient = publicClientFor(cfg.rpcUrl);
  return {
    cfg,
    publicClient,
    owner: () => walletFor(cfg.rpcUrl, need(cfg.ownerKey, "TREASURY_OWNER_KEY")),
    broadcaster: () => walletFor(cfg.rpcUrl, need(cfg.broadcasterKey, "TREASURY_BROADCASTER_KEY")),
    officer: () => walletFor(cfg.rpcUrl, need(cfg.officerKey, "TREASURY_OFFICER_KEY")),
  };
}

export function requireTreasury(cfg: TreasuryConfig): TreasuryRecord {
  const record = readTreasuryRecord(cfg);
  if (!record) throw new Error(`${treasuryPath(cfg)} not found: run pnpm -F @credeth/treasury treasury:provision first`);
  return record;
}

export function requireTargets(cfg: TreasuryConfig): TreasuryTargets {
  const topUp = readTopUpRecord(cfg);
  if (!topUp) throw new Error(`${topUpPath(cfg)} not found: deploy CredEthTopUp first (contracts/script/DeployTopUp.s.sol)`);
  const usdc = getAddress(topUp.usdc);
  if (cfg.usdc && cfg.usdc !== usdc) throw new Error(`BASE_USDC ${cfg.usdc} differs from the TopUp's USDC ${usdc}`);
  return { topUp: getAddress(topUp.topUp), usdc };
}

export async function main(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

export function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
}

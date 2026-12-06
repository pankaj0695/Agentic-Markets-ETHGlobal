/**
 * `pnpm -F @credeth/treasury treasury:provision`: mints the treasury BasicAccount on Base Sepolia (owner key sends the
 * mint directly; it needs Base Sepolia ETH) and writes deployments/base-sepolia/treasury.json. Safe to re-run.
 */
import { addressOf } from "../clients.js";
import { need, readTreasuryRecord, treasuryPath, writeTreasuryRecord } from "../config.js";
import { provision } from "../provision.js";
import { main, setup } from "./common.js";

await main(async () => {
  const { cfg, publicClient, owner, broadcaster } = setup();
  const ownerWallet = owner();
  const ownerAddress = addressOf(ownerWallet);
  if (cfg.ownerAddress && cfg.ownerAddress !== ownerAddress) {
    throw new Error(`TREASURY_OWNER_KEY is ${ownerAddress}, but TREASURY_OWNER_ADDRESS says ${cfg.ownerAddress}`);
  }
  const { record, minted } = await provision({
    publicClient,
    ownerWallet,
    broadcaster: addressOf(broadcaster()),
    recovery: need(cfg.recoveryAddress, "TREASURY_RECOVERY_ADDRESS"),
    timeLockPeriodSec: cfg.timeLockPeriodSec,
    existing: readTreasuryRecord(cfg),
    log: console.log,
  });
  if (minted) {
    writeTreasuryRecord(cfg, record);
    console.log(`wrote ${treasuryPath(cfg)}`);
  }
  console.log(`treasury account: ${record.account}\nhttps://sepolia.basescan.org/address/${record.account}`);
});

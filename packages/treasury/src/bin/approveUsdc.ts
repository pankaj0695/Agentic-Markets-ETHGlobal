/**
 * `pnpm -F @credeth/treasury treasury:approve-usdc --amount 40`: sets the treasury's exact USDC allowance to
 * CredEthTopUp (owner signs, broadcaster submits). Moves no funds itself, but the allowance caps everything the
 * officer can ever move, so it is a one-time owner decision.
 */
import { readAllowance, signUsdcApproval } from "../allowance.js";
import { addressOf } from "../clients.js";
import { formatUsdcUnits, parseUsdcUnits, writeTreasuryRecord } from "../config.js";
import { submitSigned } from "../metatx.js";
import { flag, main, requireTargets, requireTreasury, setup } from "./common.js";

await main(async () => {
  const amountArg = flag(process.argv.slice(2), "--amount");
  if (!amountArg) throw new Error("usage: treasury:approve-usdc --amount <USDC, e.g. 40>");
  const amount = parseUsdcUnits(amountArg);
  const { cfg, publicClient, owner, broadcaster } = setup();
  const record = requireTreasury(cfg);
  const targets = requireTargets(cfg);
  const t = { publicClient, account: record.account, ...targets };
  const before = await readAllowance(t);
  if (before.allowance === amount) {
    console.log(`allowance is already ${formatUsdcUnits(amount)} USDC; nothing sent`);
    return;
  }
  const signed = await signUsdcApproval(t, owner(), amount);
  const b = broadcaster();
  const sent = await submitSigned({ publicClient, wallet: b, account: record.account }, signed);
  const after = await readAllowance(t);
  if (after.allowance !== amount) throw new Error(`allowance reads ${formatUsdcUnits(after.allowance)} after ${sent.hash}, expected ${amountArg}`);
  writeTreasuryRecord(cfg, { ...record, allowanceTx: sent.hash });
  console.log(`allowance ${formatUsdcUnits(amount)} USDC from ${record.account} to ${targets.topUp} (submitted by ${addressOf(b)})`);
  console.log(`https://sepolia.basescan.org/tx/${sent.hash}`);
});

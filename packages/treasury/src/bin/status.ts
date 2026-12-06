/** `pnpm -F @credeth/treasury treasury:status [--json]`: read-only; needs no key. */
import { formatStatus, treasuryStatus } from "../status.js";
import { main, requireTargets, requireTreasury, setup } from "./common.js";

await main(async () => {
  const { cfg, publicClient } = setup();
  const record = requireTreasury(cfg);
  const status = await treasuryStatus(publicClient, record.account, requireTargets(cfg));
  console.log(process.argv.includes("--json") ? JSON.stringify(status, null, 2) : formatStatus(status));
  if (!status.open) process.exitCode = 2;
});

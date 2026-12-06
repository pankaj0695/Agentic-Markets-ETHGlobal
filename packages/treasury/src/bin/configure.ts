/**
 * `pnpm -F @credeth/treasury treasury:configure`: sends the guard-config and role-config batches the account still
 * lacks (owner signs, broadcaster submits), then requires every flow to be open. Safe to re-run.
 */
import { ROLE_SET_VERSION } from "../batches.js";
import { addressOf } from "../clients.js";
import { writeTreasuryRecord } from "../config.js";
import { configure, formatReadiness } from "../configure.js";
import { main, requireTargets, requireTreasury, setup } from "./common.js";

await main(async () => {
  const { cfg, publicClient, owner, broadcaster, officer } = setup();
  const record = requireTreasury(cfg);
  const targets = requireTargets(cfg);
  const officerAddress = addressOf(officer());
  const result = await configure({
    publicClient,
    account: record.account,
    owner: owner(),
    broadcaster: broadcaster(),
    officer: officerAddress,
    targets,
    log: console.log,
  });
  writeTreasuryRecord(cfg, {
    ...record,
    officer: officerAddress,
    roleSetVersion: ROLE_SET_VERSION,
    ...(result.guardBatchTx ? { guardBatchTx: result.guardBatchTx } : {}),
    ...(result.roleBatchTx ? { roleBatchTx: result.roleBatchTx } : {}),
  });
  console.log(formatReadiness(result.readiness));
});

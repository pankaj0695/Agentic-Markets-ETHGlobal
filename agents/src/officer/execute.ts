/**
 * Execute step: one policy-approved action, mapped in code to one MCP tool or helper. The idempotency key of an
 * action is `officer:<cycleId>:<index>`, so a retried cycle replays instead of acting twice.
 */
import type { OfficerAction, Verdict } from "@credeth/engine";
import { hashscan } from "@credeth/shared";
import { keccak256, toHex, type Hex } from "viem";
import type { ToolCaller } from "../mcpClient.js";
import { sendInOrder, type CallSender, type Calldata } from "../sendCalls.js";
import type { ExecResult, PriceSample } from "./types.js";

/** The governed treasury (WP7): instant top-ups execute at once, reviewed ones wait for the owner. */
export interface TreasuryPort {
  /** `txId`: the pending Bloxchain tx id of a reviewed request, for the owner to approve or cancel. */
  requestTopUp(route: "instant" | "reviewed", amountUsdc: bigint, ref: Hex): Promise<{ txHash: string; explorer: string; txId?: string }>;
}

/** Paid market data (WP5): `quote` reads the 402 price without paying, `buy` pays from the officer's account. */
export interface DataPort {
  quote(): Promise<bigint>;
  buy(): Promise<{ sample: PriceSample; transactionId: string; priceUnits: bigint; hashscan: string }>;
}

export type ExecDeps = {
  client: ToolCaller;
  /** The lender wallet, for calldata the MCP server returns when it does not hold the lender key. */
  send?: CallSender;
  treasury?: TreasuryPort;
  data?: DataPort;
};

export const actionKey = (cycleId: string, index: number): string => `officer:${cycleId}:${index}`;

/** bytes32 reference of a top-up request: links the treasury request back to this decision. */
export const topUpRef = (cycleId: string, index: number): Hex => keccak256(toHex(actionKey(cycleId, index)));

type TxResult = { mode?: string; txHash?: Hex; hashscan?: string; calls?: Calldata[] };

async function sentOrSigned(result: TxResult, send: CallSender | undefined): Promise<{ txHash?: string; hashscan?: string }> {
  if (result.mode === "calldata") {
    const hashes = await sendInOrder(send, result.calls ?? []);
    const last = hashes.at(-1);
    return last ? { txHash: last, hashscan: hashscan.tx(last) } : {};
  }
  return { ...(result.txHash ? { txHash: result.txHash } : {}), ...(result.hashscan ? { hashscan: result.hashscan } : {}) };
}

export async function executeAction(
  a: OfficerAction,
  verdict: Verdict,
  deps: ExecDeps,
  cycleId: string,
  index: number,
): Promise<ExecResult & { sample?: PriceSample }> {
  if (!verdict.ok) throw new Error(`refusing to execute a rejected ${a.kind}: ${verdict.reason}`);
  const idempotencyKey = actionKey(cycleId, index);
  switch (a.kind) {
    case "ship_credit": {
      const r = await deps.client.call<TxResult & { credit?: { strategyHash: Hex; txHash: Hex; hashscan: string }; strategies?: { credit: Hex } }>(
        "fund_agents",
        { slabs: a.slabs, ...(a.sellers?.length ? { sellers: a.sellers } : {}), creditUsdc: a.creditUsdc.toString(), idempotencyKey },
      );
      const strategyHash = r.credit?.strategyHash ?? r.strategies?.credit;
      const tx = r.mode === "shipped" && r.credit ? { txHash: r.credit.txHash, hashscan: r.credit.hashscan } : await sentOrSigned(r, deps.send);
      return { kind: a.kind, ...tx, ...(strategyHash ? { ref: strategyHash } : {}), amount: a.creditUsdc.toString() };
    }
    case "dock_strategy": {
      const r = await deps.client.call<TxResult>("close_strategy", { strategyHash: a.strategyHash, idempotencyKey });
      return { kind: a.kind, ...(await sentOrSigned(r, deps.send)), ref: a.strategyHash };
    }
    case "place_hold":
      await deps.client.call("place_hold", { id: a.facilityId, reason: a.reason, evidence: a.evidence, idempotencyKey });
      return { kind: a.kind, ref: a.facilityId };
    case "release_hold":
      await deps.client.call("release_hold", { id: a.facilityId, idempotencyKey });
      return { kind: a.kind, ref: a.facilityId };
    case "mark_overdue": {
      const r = await deps.client.call<TxResult>("mark_overdue", { id: a.receivableId, idempotencyKey });
      return { kind: a.kind, ...(await sentOrSigned(r, deps.send)), ref: a.receivableId };
    }
    case "request_topup": {
      if (!deps.treasury) throw new Error("request_topup: the treasury is not configured (TREASURY_OFFICER_KEY, deployments/base-sepolia/treasury.json)");
      const ref = topUpRef(cycleId, index);
      const r = await deps.treasury.requestTopUp(verdict.route ?? "reviewed", a.amountUsdc, ref);
      return { kind: a.kind, txHash: r.txHash, hashscan: r.explorer, ref, amount: a.amountUsdc.toString() };
    }
    case "buy_data": {
      if (!deps.data) throw new Error("buy_data: the data buyer is not configured (OFFICER_DATA_URL)");
      const r = await deps.data.buy();
      return { kind: a.kind, ref: r.transactionId, hashscan: r.hashscan, amount: r.priceUnits.toString(), sample: r.sample };
    }
    case "no_op":
      return { kind: a.kind };
  }
}

/**
 * CredETH risk tools for lenders and their Credit Officer agent:
 * - `place_hold` / `release_hold`: a lender with a position in a facility puts a spending hold on it. The hold is
 *   enforced off chain on `reserve_spend` (every worker payment goes through it, and the co-signer refuses payments
 *   without a reservation), so no contract changes.
 * - `mark_overdue`: `CreditFacility.markOverdue(id)` from the caller's own key when the server holds it, else from
 *   the coordinator (the contract lets anyone call it from `dueDate + 7 days`).
 * - `get_officer_context`: everything the officer needs in one call, amounts as USDC unit strings.
 * - `record_officer_decision`: one officer cycle into the audit trail (full text locally, hashes on HCS), plus a
 *   `DataPurchased` event per paid x402 data purchase it reports (counted against the daily data budget).
 */
import { slabsOf } from "@credeth/aqua";
import type { Hold } from "@credeth/engine";
import { CreditFacilityAbi } from "@credeth/shared";
import { encodeFunctionData, getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { record } from "./audit.js";
import { actor, bytes32, sameAddress, STATE, txLink } from "./common.js";
import { fail, ToolError } from "./errors.js";
import type { Caller, Orchestrator } from "./types.js";

/** `CreditFacility._OVERDUE_AFTER`. */
export const OVERDUE_AFTER_SECONDS = 7n * 86_400n;
const HOUR = 3_600;
const DAY = 86_400;

export type PlaceHoldInput = { id: string; reason: string; evidence: string[]; expiresInHours?: number };

export async function placeHold(o: Orchestrator, caller: Caller, input: PlaceHoldInput) {
  const id = bytes32(input.id, "id");
  const position = await o.chain.position(id, caller.agent);
  if (position.principal <= 0n) {
    fail("HOLD_NOT_ALLOWED", `${caller.agent} has no position in facility ${id}; only a lender that funded it may hold it`, { id });
  }
  const now = Number(o.now());
  const hold: Hold = {
    facilityId: id,
    placedBy: caller.agent,
    reason: input.reason,
    evidence: input.evidence,
    placedAt: now,
    ...(input.expiresInHours !== undefined ? { expiresAt: now + input.expiresInHours * HOUR } : {}),
  };
  o.holds.place(hold);
  await record(o, {
    type: "HoldPlaced",
    id,
    placedBy: caller.agent,
    reason: input.reason,
    evidence: input.evidence,
    ...(hold.expiresAt !== undefined ? { expiresAt: hold.expiresAt } : {}),
    ...actor(caller),
  });
  return hold;
}

export async function releaseHold(o: Orchestrator, caller: Caller, input: { id: string }) {
  const id = bytes32(input.id, "id");
  if (!o.holds.release(id, caller.agent)) {
    fail("HOLD_NOT_ALLOWED", `${caller.agent} holds no active hold on facility ${id}; only the lender that placed a hold may release it`, { id });
  }
  await record(o, { type: "HoldReleased", id, releasedBy: caller.agent, ...actor(caller) });
  return { id, released: true as const };
}

export async function markOverdue(o: Orchestrator, caller: Caller, input: { id: string }) {
  const id = bytes32(input.id, "id");
  const from = o.chain.holdsKey(caller.agent) ? { agent: caller.agent } : ("coordinator" as const);
  let txHash: Hex;
  try {
    ({ txHash } = await o.chain.send(from, {
      to: o.chain.addresses().creditFacility,
      data: encodeFunctionData({ abi: CreditFacilityAbi, functionName: "markOverdue", args: [id] }),
      description: "CreditFacility.markOverdue(id)",
    }));
  } catch (err) {
    if (err instanceof ToolError && err.code === "NOT_DUE") {
      const { dueDate } = await o.chain.facilityInfo(id);
      const eligibleAt = Number(dueDate + OVERDUE_AFTER_SECONDS);
      fail("NOT_DUE", `receivable ${id} can be marked overdue from its due date + 7 days (${new Date(eligibleAt * 1000).toISOString()})`, {
        id,
        eligibleAt,
      });
    }
    throw err;
  }
  await record(o, {
    type: "MarkedOverdue",
    id,
    signer: typeof from === "string" ? from : "caller",
    txHash,
    hashscan: txLink(txHash),
    ...actor(caller),
  });
  return { id, txHash, hashscan: txLink(txHash) };
}

const ts = (iso: unknown): number => (typeof iso === "string" ? Math.floor(Date.parse(iso) / 1000) : 0);
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0));

/** The officer's own counters from the audit trail: executed actions in the last hour and data spend today (UTC). */
function counters(o: Orchestrator, agent: Address, now: number): { actionsLastHour: number; dataSpentToday: bigint } {
  const dayStart = now - (now % DAY);
  let actionsLastHour = 0;
  let dataSpentToday = 0n;
  for (const e of o.events.list()) {
    if (typeof e.agent !== "string" || !sameAddress(e.agent, agent)) continue;
    const at = ts(e.ts);
    if (e.type === "OfficerDecision" && at > now - HOUR) actionsLastHour += num(e.actionsExecuted);
    if (e.type === "DataPurchased" && at >= dayStart) dataSpentToday += BigInt(String(e.amount ?? "0"));
  }
  return { actionsLastHour, dataSpentToday };
}

/**
 * One situation report for the officer. Definitions:
 * - walletUsdc: the lender wallet's USDC. Aqua is non-custodial, so that same balance backs every open strategy.
 * - committedUsdc: USDC virtually committed to the lender's open credit strategies; idle = walletUsdc - committed.
 * - lent: outstanding principal over the lender's positions; capital = walletUsdc + lent.
 * - overdueEligible: the lender's receivables still Financed with `now >= dueDate + 7 days`.
 */
export async function officerContext(o: Orchestrator, caller: Caller) {
  const lender = caller.agent;
  const now = Number(o.now());
  const [walletUsdc, discovered, positions, yieldRow] = await Promise.all([
    o.chain.usdcBalance(lender),
    o.aqua.discover().then((d) => d.strategies),
    o.stats.lenderPositions(lender),
    o.stats.lenderYield(lender).catch(() => undefined),
  ]);
  const usdc = o.chain.addresses().usdc;
  const own = discovered.filter((s) => sameAddress(s.maker, lender));
  const usdcOf = (virtual: Record<string, bigint>) =>
    Object.entries(virtual).find(([token]) => sameAddress(token, usdc))?.[1] ?? 0n;
  const openStrategies = own.map((s) => ({
    strategyHash: s.strategyHash,
    kind: s.kind,
    ...(s.args ? { slabs: slabsOf(s.args.slabMask), sellers: s.args.sellerSet.map((a) => getAddress(a)) } : {}),
    ...(s.feeBps !== undefined ? { feeBps: s.feeBps } : {}),
    usdc: usdcOf(s.virtual).toString(),
  }));
  const committed = own.filter((s) => s.kind === "credit").reduce((sum, s) => sum + usdcOf(s.virtual), 0n);
  const idle = walletUsdc > committed ? walletUsdc - committed : 0n;

  const positionsByFacility: Record<string, string> = {};
  const exposure = new Map<string, bigint>();
  const overdueEligible: Hex[] = [];
  let lent = 0n;
  const rows = await Promise.all(
    positions.map(async (p) => ({ p, live: await o.chain.position(p.id, lender), receivable: await o.chain.receivable(p.id) })),
  );
  for (const { p, live, receivable } of rows) {
    const outstanding = live.principal > live.paidPrincipal ? live.principal - live.paidPrincipal : 0n;
    if (outstanding === 0n) continue;
    lent += outstanding;
    positionsByFacility[p.id] = outstanding.toString();
    const seller = getAddress(receivable.seller !== `0x${"0".repeat(40)}` ? receivable.seller : p.seller);
    exposure.set(seller, (exposure.get(seller) ?? 0n) + outstanding);
    if (receivable.state === STATE.Financed && BigInt(now) >= receivable.dueDate + OVERDUE_AFTER_SECONDS) overdueEligible.push(p.id);
  }

  const holds = o.holds.list(now);
  const { actionsLastHour, dataSpentToday } = counters(o, lender, now);
  return {
    lender,
    now,
    walletUsdc: walletUsdc.toString(),
    committedUsdc: committed.toString(),
    idle: idle.toString(),
    lent: lent.toString(),
    capital: (walletUsdc + lent).toString(),
    openStrategies,
    positionsByFacility,
    exposureBySeller: Object.fromEntries([...exposure.entries()].map(([k, v]) => [k, v.toString()])),
    overdueEligible,
    holds,
    heldFacilities: holds.filter((h) => sameAddress(h.placedBy, lender)).map((h) => h.facilityId),
    actionsLastHour,
    dataSpentToday: dataSpentToday.toString(),
    apr: yieldRow ? { base: yieldRow.baseApr, credit: yieldRow.creditApr, blended: yieldRow.blendedApr } : { base: 0, credit: 0, blended: 0 },
  };
}

export type OfficerContextDto = Awaited<ReturnType<typeof officerContext>>;

export type OfficerDecisionInput = {
  cycleId: string;
  signals?: Record<string, unknown>[];
  proposals: Record<string, unknown>[];
  verdicts: { kind: string; ok: boolean; reason?: string; route?: string }[];
  executed: { kind: string; txHash?: string; hashscan?: string; ref?: string; amount?: string; error?: string }[];
  rationale: string;
};

/**
 * Records one officer cycle. The local event keeps everything; the HCS copy keeps the counts, the action kinds, the
 * executed tx hashes and `rationaleHash` (keccak256 of the full rationale), within one 1024-byte message.
 */
export async function recordOfficerDecision(o: Orchestrator, caller: Caller, input: OfficerDecisionInput) {
  // Paid data first, so the decision's own seq comes after the purchases it reports.
  for (const e of input.executed) {
    if (e.kind !== "buy_data" || e.error || !e.amount) continue;
    await record(o, {
      type: "DataPurchased",
      service: "price-feed",
      cycleId: input.cycleId,
      amount: e.amount,
      ...(e.ref ? { txId: e.ref } : {}),
      ...(e.hashscan ? { hashscan: e.hashscan } : {}),
      ...actor(caller),
    });
  }
  const rationaleHash = keccak256(toHex(input.rationale));
  const txHashes = input.executed.map((e) => e.txHash).filter((h): h is string => typeof h === "string").slice(0, 6);
  const event = await record(o, {
    type: "OfficerDecision",
    cycleId: input.cycleId,
    kinds: input.verdicts.map((v) => `${v.kind}:${v.ok ? "ok" : "rejected"}`).slice(0, 6),
    actionsProposed: input.proposals.length,
    actionsAllowed: input.verdicts.filter((v) => v.ok).length,
    actionsExecuted: input.executed.filter((e) => !e.error && e.kind !== "no_op").length,
    txHashes,
    rationaleHash,
    rationale: input.rationale,
    proposals: input.proposals,
    verdicts: input.verdicts,
    executed: input.executed,
    ...(input.signals ? { signals: input.signals } : {}),
    ...actor(caller),
  });
  return { cycleId: input.cycleId, seq: event.seq, rationaleHash, ...(typeof event.hcsSeq === "number" ? { hcsSequence: event.hcsSeq } : {}) };
}

/** `GET /officer/decisions`: newest first. */
export function officerDecisions(o: Orchestrator, limit: number) {
  return o.events
    .list()
    .filter((e) => e.type === "OfficerDecision")
    .reverse()
    .slice(0, limit)
    .map((e) => ({
      cycleId: e.cycleId,
      agent: e.agent,
      at: e.ts,
      signals: e.signals ?? [],
      proposals: e.proposals ?? [],
      verdicts: e.verdicts ?? [],
      executed: e.executed ?? [],
      rationale: e.rationale,
      rationaleHash: e.rationaleHash,
      hcsSequence: e.hcsSeq ?? null,
      seq: e.seq,
    }));
}

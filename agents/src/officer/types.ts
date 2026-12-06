/** Shared shapes of the CredETH Credit Officer (`agents/src/officer`). */
import type { OfficerAction, OfficerContext, Verdict } from "@credeth/engine";
import type { Hex } from "viem";

export type SignalKind =
  | "newReceivable"
  | "repaidOnTime"
  | "repaidLate"
  | "defaulted"
  | "overdueEligible"
  | "scoreDrop"
  | "concentration"
  | "idleTooHigh"
  | "idleTooLow"
  | "marketStress";

/** One observation that may call for an action, with the numbers behind it. */
export type Signal = { kind: SignalKind; detail: string; data: Record<string, string | number> };

/** One paid price-feed answer (the merchant's `token-prices`). */
export type PriceSample = {
  asOf: string;
  prices: { symbol: string; price: number; change24hPct: number }[];
  /** Hedera transaction id of the x402 payment that bought it. */
  transactionId?: string;
};

/** `get_officer_context` as the MCP server returns it (USDC amounts as unit strings). */
export type OfficerContextDto = {
  lender: string;
  now: number;
  walletUsdc: string;
  committedUsdc: string;
  idle: string;
  lent: string;
  capital: string;
  openStrategies: { strategyHash: Hex; kind: "credit" | "base"; slabs?: string[]; sellers?: string[]; feeBps?: number; usdc: string }[];
  positionsByFacility: Record<string, string>;
  exposureBySeller: Record<string, string>;
  overdueEligible: Hex[];
  holds: { facilityId: string; placedBy: string; reason: string; evidence: string[]; placedAt: number; expiresAt?: number }[];
  heldFacilities: string[];
  actionsLastHour: number;
  dataSpentToday: string;
  apr: { base: number; credit: number; blended: number };
};

/** A `GET /events` entry (only the fields the officer reads). */
export type AuditEventLike = { type: string; seq: number; ts: string; [k: string]: unknown };

/** A `GET /agents` row (only the fields the officer reads). */
export type AgentRow = { address: string; label: string; role: string; score: number; slab: string };

/** A `GET /officer/decisions` entry, as fed back to the model. */
export type PastDecision = {
  cycleId: string;
  at: string;
  verdicts: { kind: string; ok: boolean; reason?: string }[];
  executed: { kind: string; txHash?: string; error?: string }[];
  rationale?: string;
};

export type Observation = {
  dto: OfficerContextDto;
  context: OfficerContext;
  signals: Signal[];
  recentDecisions: PastDecision[];
  price?: PriceSample;
  /** Highest audit seq seen, so the next cycle only reads newer events. */
  lastEventSeq: number;
  /** Seller slabs seen this cycle (address -> slab), compared next cycle for `scoreDrop`. */
  sellerSlabs: Record<string, string>;
};

/** What one executed action produced. */
export type ExecResult = {
  kind: OfficerAction["kind"];
  txHash?: string;
  hashscan?: string;
  /** Top-up reference (bytes32) or Hedera transaction id of a data purchase. */
  ref?: string;
  /** USDC units moved or paid (top-ups, data purchases). */
  amount?: string;
  error?: string;
};

export type CycleResult = {
  cycleId: string;
  skipped?: string;
  signals: Signal[];
  proposals: OfficerAction[];
  dropped: { reason: string; item: unknown }[];
  verdicts: Verdict[];
  executed: ExecResult[];
  rationale: string;
  recorded?: { seq: number; rationaleHash: string; hcsSequence?: number };
};

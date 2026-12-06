/**
 * The `OfficerDecision` record of one cycle, sent through `record_officer_decision`: the server keeps the full
 * record (signals, proposals, verdicts, executed transactions, rationale) and publishes counts, tx hashes and the
 * rationale's keccak256 to HCS.
 */
import type { OfficerAction, Verdict } from "@credeth/engine";
import type { ToolCaller } from "../mcpClient.js";
import type { ExecResult, Signal } from "./types.js";

/** Bigint amounts as unit strings (the read API's convention). */
function plain(a: OfficerAction): Record<string, unknown> {
  return JSON.parse(JSON.stringify(a, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as Record<string, unknown>;
}

export type DecisionRecord = {
  cycleId: string;
  signals: Signal[];
  proposals: OfficerAction[];
  verdicts: Verdict[];
  executed: ExecResult[];
  rationale: string;
};

export function decisionArgs(d: DecisionRecord): Record<string, unknown> {
  return {
    cycleId: d.cycleId,
    signals: d.signals.slice(0, 20),
    proposals: d.proposals.map(plain),
    verdicts: d.verdicts.map((v) => ({
      kind: v.action.kind,
      ok: v.ok,
      ...(v.ok ? (v.route ? { route: v.route } : {}) : { reason: v.reason.slice(0, 400) }),
    })),
    executed: d.executed.map((e) => ({
      kind: e.kind,
      ...(e.txHash ? { txHash: e.txHash } : {}),
      ...(e.hashscan ? { hashscan: e.hashscan } : {}),
      ...(e.ref ? { ref: e.ref } : {}),
      ...(e.amount ? { amount: e.amount } : {}),
      ...(e.error ? { error: e.error.slice(0, 400) } : {}),
    })),
    rationale: d.rationale.slice(0, 4_000),
    idempotencyKey: `officer:${d.cycleId}:decision`,
  };
}

export function recordDecision(client: ToolCaller, d: DecisionRecord) {
  return client.call<{ cycleId: string; seq: number; rationaleHash: string; hcsSequence?: number }>("record_officer_decision", decisionArgs(d));
}

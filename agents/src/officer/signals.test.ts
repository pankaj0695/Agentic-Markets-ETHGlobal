import type { OfficerContext, OfficerMandate } from "@credeth/engine";
import { describe, expect, it } from "vitest";
import { extractSignals } from "./signals.js";
import type { AuditEventLike } from "./types.js";

const U = 1_000_000n;
const SELLER = "0x00000000000000000000000000000000000000C1";
const RCV = `0x${"ab".repeat(32)}` as const;
const RCV2 = `0x${"cd".repeat(32)}` as const;
const NOW = 1_800_000_000;
const iso = (t: number) => new Date(t * 1000).toISOString();

const mandate: OfficerMandate = {
  allowedSlabs: ["low", "medium"],
  maxActionUsdc: 5n * U,
  maxSellerShareBps: 4000,
  minIdleBps: 2000,
  maxActionsPerHour: 6,
  dataBudgetDailyUsdc: 500_000n,
  instantTopUpUsdc: 2n * U,
  reviewedTopUpUsdc: 20n * U,
};

function ctx(over: Partial<OfficerContext> = {}): OfficerContext {
  return {
    now: NOW,
    capital: 20n * U,
    idle: 6n * U, // 30%: neither too high (> 40%) nor too low (< 20%)
    exposureBySeller: {},
    openStrategies: [],
    overdueEligible: [],
    positionsByFacility: {},
    heldFacilities: [],
    actionsLastHour: 0,
    dataSpentToday: 0n,
    ...over,
  };
}

/** Recorded `/events` fixture: a confirmed receivable, then an on-time and a late repayment. */
const EVENTS: AuditEventLike[] = [
  { type: "ReceivableConfirmed", seq: 10, ts: iso(NOW - 40 * 86_400), id: RCV2, seller: SELLER, amount: "3000000", dueDate: String(NOW - 20 * 86_400), decision: { score: 680, slab: "medium" } },
  { type: "ReceivableConfirmed", seq: 11, ts: iso(NOW - 100), id: RCV, seller: SELLER, amount: "5000000", dueDate: String(NOW + 30 * 86_400), decision: { score: 720, slab: "low", aprBps: 760 } },
  { type: "Repaid", seq: 12, ts: iso(NOW - 50), id: RCV, amount: "5000000" },
  { type: "Repaid", seq: 13, ts: iso(NOW - 40), id: RCV2, amount: "3000000" },
  { type: "Defaulted", seq: 14, ts: iso(NOW - 30), id: RCV2 },
];

const kinds = (s: { kind: string }[]) => s.map((x) => x.kind);

describe("extractSignals", () => {
  it("reads new receivables, on-time and late repayments and defaults from events after lastEventSeq", () => {
    const s = extractSignals({ context: ctx(), mandate, events: EVENTS, lastEventSeq: 10, agents: [], previousSlabs: {}, stressBps: 500 });
    expect(kinds(s)).toEqual(["newReceivable", "repaidOnTime", "repaidLate", "defaulted"]);
    expect(s[0]).toMatchObject({ data: { id: RCV, seller: SELLER, amountUsdc: "5", score: 720, slab: "low" } });
    expect(s[2]).toMatchObject({ data: { id: RCV2, daysLate: 20 } });
  });

  it("ignores events at or below lastEventSeq", () => {
    expect(extractSignals({ context: ctx(), mandate, events: EVENTS, lastEventSeq: 14, agents: [], previousSlabs: {}, stressBps: 500 })).toEqual([]);
  });

  it("flags receivables eligible for markOverdue", () => {
    const s = extractSignals({ context: ctx({ overdueEligible: [RCV] }), mandate, events: [], lastEventSeq: 0, agents: [], previousSlabs: {}, stressBps: 500 });
    expect(s).toEqual([expect.objectContaining({ kind: "overdueEligible", data: { id: RCV } })]);
  });

  it("flags a seller whose slab moved down since the last cycle", () => {
    const s = extractSignals({
      context: ctx(),
      mandate,
      events: [],
      lastEventSeq: 0,
      agents: [{ address: SELLER, label: "seller", role: "seller", score: 640, slab: "medium" }],
      previousSlabs: { [SELLER.toLowerCase()]: "low" },
      stressBps: 500,
    });
    expect(s).toEqual([expect.objectContaining({ kind: "scoreDrop", data: { seller: SELLER, from: "low", to: "medium", score: 640 } })]);
  });

  it("does not flag a slab that improved or stayed", () => {
    const agents = [{ address: SELLER, label: "seller", role: "seller", score: 720, slab: "low" }];
    expect(extractSignals({ context: ctx(), mandate, events: [], lastEventSeq: 0, agents, previousSlabs: { [SELLER.toLowerCase()]: "medium" }, stressBps: 500 })).toEqual([]);
  });

  it("flags concentration when one seller is above 80% of the share cap", () => {
    // cap 40% of 20 = 8; 80% of it = 6.4; exposure 7 > 6.4
    const s = extractSignals({ context: ctx({ exposureBySeller: { [SELLER]: 7n * U } }), mandate, events: [], lastEventSeq: 0, agents: [], previousSlabs: {}, stressBps: 500 });
    expect(s).toEqual([expect.objectContaining({ kind: "concentration", data: expect.objectContaining({ seller: SELLER, exposureUsdc: "7", capUsdc: "8" }) })]);
  });

  it("flags idle too high above twice the minimum idle share, and too low below it", () => {
    const high = extractSignals({ context: ctx({ idle: 9n * U }), mandate, events: [], lastEventSeq: 0, agents: [], previousSlabs: {}, stressBps: 500 });
    expect(kinds(high)).toEqual(["idleTooHigh"]);
    const low = extractSignals({ context: ctx({ idle: 3n * U }), mandate, events: [], lastEventSeq: 0, agents: [], previousSlabs: {}, stressBps: 500 });
    expect(kinds(low)).toEqual(["idleTooLow"]);
    expect(low[0]).toMatchObject({ data: { idleUsdc: "3", floorUsdc: "4" } });
  });

  it("flags market stress when a price moved more than OFFICER_STRESS_BPS in 24 h", () => {
    const price = { asOf: iso(NOW), prices: [{ symbol: "HBAR", price: 0.25, change24hPct: -6.2 }, { symbol: "ETH", price: 3400, change24hPct: 1 }] };
    const s = extractSignals({ context: ctx(), mandate, events: [], lastEventSeq: 0, agents: [], previousSlabs: {}, price, stressBps: 500 });
    expect(s).toEqual([expect.objectContaining({ kind: "marketStress", data: { symbol: "HBAR", change24hPct: -6.2, thresholdPct: 5 } })]);
    const calm = { ...price, prices: [{ symbol: "HBAR", price: 0.27, change24hPct: 2 }] };
    expect(extractSignals({ context: ctx(), mandate, events: [], lastEventSeq: 0, agents: [], previousSlabs: {}, price: calm, stressBps: 500 })).toEqual([]);
  });
});

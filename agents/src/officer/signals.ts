/**
 * Pure feature extraction for the Credit Officer: turns the situation (context, new audit events, seller slabs, the
 * latest paid price sample) into signals with the numbers behind them. The model sees these; it is not told what
 * to do about them.
 */
import { usdcString, type OfficerContext, type OfficerMandate } from "@credeth/engine";
import type { AgentRow, AuditEventLike, PriceSample, Signal } from "./types.js";

const DAY = 86_400;
/** Worse slabs rank higher; "none" (unfinanceable) is the worst. */
const SLAB_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, none: 3 };
/** `concentration` fires when one seller is above this share of the per-seller cap. */
const CONCENTRATION_OF_CAP_BPS = 8_000n;

export type SignalInput = {
  context: OfficerContext;
  mandate: OfficerMandate;
  /** Every audit event from `GET /events`; only those with `seq > lastEventSeq` produce event signals. */
  events: AuditEventLike[];
  lastEventSeq: number;
  agents: AgentRow[];
  /** Seller slabs from the previous cycle (lower-case address -> slab). */
  previousSlabs: Record<string, string>;
  price?: PriceSample;
  /** OFFICER_STRESS_BPS: a 24 h price move above this is market stress. */
  stressBps: number;
};

const seconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);
const str = (v: unknown): string => (typeof v === "string" ? v : String(v ?? ""));
const units = (v: unknown): bigint => (/^\d+$/.test(str(v)) ? BigInt(str(v)) : 0n);

function eventSignals(events: AuditEventLike[], lastEventSeq: number): Signal[] {
  const dueById = new Map<string, number>();
  for (const e of events) if (e.type === "ReceivableConfirmed") dueById.set(str(e.id).toLowerCase(), Number(e.dueDate));
  const out: Signal[] = [];
  for (const e of events) {
    if (e.seq <= lastEventSeq) continue;
    const id = str(e.id);
    if (e.type === "ReceivableConfirmed") {
      const d = (e.decision ?? {}) as { score?: number; slab?: string };
      out.push({
        kind: "newReceivable",
        detail: `new receivable ${id} from ${str(e.seller)}: ${usdcString(units(e.amount))} USDC, seller score ${d.score ?? "?"} (${d.slab ?? "?"})`,
        data: { id, seller: str(e.seller), amountUsdc: usdcString(units(e.amount)), score: d.score ?? 0, slab: d.slab ?? "none" },
      });
    } else if (e.type === "Repaid") {
      const due = dueById.get(id.toLowerCase());
      const late = due !== undefined && seconds(e.ts) > due;
      const amountUsdc = usdcString(units(e.amount));
      if (late) {
        const daysLate = Math.ceil((seconds(e.ts) - due) / DAY);
        out.push({ kind: "repaidLate", detail: `receivable ${id} repaid ${daysLate} days late (${amountUsdc} USDC)`, data: { id, amountUsdc, daysLate } });
      } else {
        out.push({ kind: "repaidOnTime", detail: `receivable ${id} repaid on time (${amountUsdc} USDC)`, data: { id, amountUsdc } });
      }
    } else if (e.type === "Defaulted") {
      out.push({ kind: "defaulted", detail: `receivable ${id} defaulted`, data: { id } });
    }
  }
  return out;
}

function scoreDrops(agents: AgentRow[], previous: Record<string, string>): Signal[] {
  const out: Signal[] = [];
  for (const a of agents) {
    if (a.role !== "seller") continue;
    const before = previous[a.address.toLowerCase()];
    if (before === undefined || (SLAB_RANK[a.slab] ?? 3) <= (SLAB_RANK[before] ?? 3)) continue;
    out.push({
      kind: "scoreDrop",
      detail: `seller ${a.address} moved from the ${before} to the ${a.slab} risk slab (score ${a.score})`,
      data: { seller: a.address, from: before, to: a.slab, score: a.score },
    });
  }
  return out;
}

function capitalSignals(c: OfficerContext, m: OfficerMandate): Signal[] {
  const out: Signal[] = [];
  if (c.capital <= 0n) return out;
  const cap = (c.capital * BigInt(m.maxSellerShareBps)) / 10_000n;
  for (const [seller, exposure] of Object.entries(c.exposureBySeller)) {
    if (exposure * 10_000n > cap * CONCENTRATION_OF_CAP_BPS) {
      out.push({
        kind: "concentration",
        detail: `seller ${seller} holds ${usdcString(exposure)} USDC of exposure, above 80% of the ${usdcString(cap)} USDC per-seller cap`,
        data: { seller, exposureUsdc: usdcString(exposure), capUsdc: usdcString(cap) },
      });
    }
  }
  const floor = (c.capital * BigInt(m.minIdleBps)) / 10_000n;
  const idleBps = Number((c.idle * 10_000n) / c.capital);
  if (c.idle > floor * 2n) {
    out.push({
      kind: "idleTooHigh",
      detail: `idle ${usdcString(c.idle)} USDC is ${idleBps / 100}% of capital ${usdcString(c.capital)}, more than twice the ${m.minIdleBps / 100}% minimum`,
      data: { idleUsdc: usdcString(c.idle), capitalUsdc: usdcString(c.capital), idleBps },
    });
  } else if (c.idle < floor) {
    out.push({
      kind: "idleTooLow",
      detail: `idle ${usdcString(c.idle)} USDC is below the ${usdcString(floor)} USDC minimum (${m.minIdleBps / 100}% of capital)`,
      data: { idleUsdc: usdcString(c.idle), floorUsdc: usdcString(floor) },
    });
  }
  return out;
}

function stress(price: PriceSample | undefined, stressBps: number): Signal[] {
  if (!price) return [];
  const worst = [...price.prices].sort((a, b) => Math.abs(b.change24hPct) - Math.abs(a.change24hPct))[0];
  if (!worst || Math.abs(worst.change24hPct) * 100 <= stressBps) return [];
  return [
    {
      kind: "marketStress",
      detail: `${worst.symbol} moved ${worst.change24hPct}% in 24 h (threshold ${stressBps / 100}%), price ${worst.price} USD as of ${price.asOf}`,
      data: { symbol: worst.symbol, change24hPct: worst.change24hPct, thresholdPct: stressBps / 100 },
    },
  ];
}

export function extractSignals(input: SignalInput): Signal[] {
  return [
    ...eventSignals(input.events, input.lastEventSeq),
    ...input.context.overdueEligible.map((id): Signal => ({
      kind: "overdueEligible",
      detail: `receivable ${id} is past its due date + 7 days and still Financed: it can be marked overdue`,
      data: { id },
    })),
    ...scoreDrops(input.agents, input.previousSlabs),
    ...capitalSignals(input.context, input.mandate),
    ...stress(input.price, input.stressBps),
  ];
}

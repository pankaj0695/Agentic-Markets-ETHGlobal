/**
 * The per-agent revenue and cost ledger: one entry per finished job (settled, covered, or released without a loan),
 * built only from facts the job record holds and that a transaction proves (the SettlementVault's `Settled` split, the
 * vault's `Covered` split, the finance record, the worker's x402 purchases, the guarantor's repayment and the tip
 * payout). Nothing is estimated: a figure that no transaction proves is left out and named in `unproven`.
 *
 * The model, for the operator of the job's agent:
 * - revenue: the price and the operator's share of the tip (governed: `tipUsdc - lenderTip - 10% reserve`);
 * - costs: each x402 purchase (paid from the advance, which the price repays), the lenders' fee (what they were paid
 *   above the advance), the platform fee (`feeKept`), and, for a lost chargeback, the stake slashed and the debt left;
 * - a cover's `fromStake` is not a cost in itself: it repays the operator's own advance, whose unspent part the router
 *   returns to the operator (and StakeVaultV2 recaptures into its stake), so a covered job costs its purchases plus the
 *   lenders' fee. When the reserve or the lenders paid part of the cover, the operator's share depends on the
 *   recapture and the debt, which this ledger does not read: the fee is then unproven.
 */
import { hashscan } from "@credeth/shared";
import { keccak256, toHex, type Hex } from "viem";
import type { CardDb } from "./db.js";
import type { Job } from "./store.js";

export type LedgerLine = {
  side: "revenue" | "cost";
  kind: "price" | "tip" | "purchase" | "lenders_fee" | "platform_fee" | "stake_slashed" | "chargeback_debt";
  /** USDC base units, decimal. */
  amountUsdc: string;
  merchant?: string;
  /** The transaction that proves the line: an EVM hash or a Hedera transaction id. */
  tx: string;
  url: string;
};

export type AgentLedgerEntry = {
  /** The job id, or `<jobId>:chargeback` for a lost chargeback's entry. */
  entryId: string;
  kind: "job" | "chargeback";
  agentId: string;
  operatorId: string;
  jobId: string;
  /** When the job finished (its last history entry). */
  at: number;
  /** `passed` for a settled job, `failed` for a covered or released one (a chargeback entry keeps its job's). */
  outcome: "passed" | "failed";
  state: Job["state"];
  lines: LedgerLine[];
  revenueUsdc: string;
  costsUsdc: string;
  netUsdc: string;
  /** Figures left out because nothing proves them. */
  unproven: string[];
};

/** `entriesWithUnproven`: entries that left a figure out, so the net may be overstated (or understated) by it. */
export type LedgerTotals = { revenueUsdc: string; costsUsdc: string; netUsdc: string; jobsPassed: number; jobsFailed: number; entriesWithUnproven: number };

/** SettlementVault's `TIP_RESERVE_BPS`: the reserve's share of a tip (the operator gets what the lenders and the reserve do not). */
const TIP_RESERVE_BPS = 1_000n;
const CENT_USDC = 10_000n;

const line = (side: LedgerLine["side"], kind: LedgerLine["kind"], amount: bigint, tx: string, merchant?: string): LedgerLine => ({
  side,
  kind,
  amountUsdc: amount.toString(),
  ...(merchant ? { merchant } : {}),
  tx,
  url: hashscan.tx(tx),
});

/** Whether the job reached the end its entry describes (an entry is written once, so it must not change afterwards). */
function finished(job: Job, governed: boolean): boolean {
  if (job.state === "covered") return true;
  if (job.state === "released") return !job.receivableId && !job.financeUnconfirmed;
  if (job.state === "settled") return governed ? job.settlement !== undefined : job.tip !== undefined;
  return false;
}

function purchaseLines(job: Job, lines: LedgerLine[], unproven: string[]): void {
  if (!job.receivableId) return;
  if (!job.purchases?.length) {
    unproven.push("x402 purchases: none recorded for this job");
    return;
  }
  for (const p of job.purchases) {
    if (p.amountUsdc === undefined || !p.merchant) unproven.push(`x402 purchase ${p.txId}: paid, amount and merchant not recorded`);
    else lines.push(line("cost", "purchase", BigInt(p.amountUsdc), p.txId, p.merchant));
  }
}

function governedSettled(job: Job, lines: LedgerLine[], unproven: string[]): void {
  const s = job.settlement!;
  if (s.covered) {
    unproven.push("revenue and cover: a cover paid the lenders before the settlement (ALREADY_COVERED); the captured card dollars stayed with the platform and this service holds no split of that cover");
    return;
  }
  if (!s.split || !s.tx) {
    unproven.push("revenue and fees: the settlement was found on chain without its Settled split");
    return;
  }
  const split = s.split;
  const tip = BigInt(split.tipUsdc);
  const operatorTip = tip - BigInt(split.lenderTip) - (tip * TIP_RESERVE_BPS) / 10_000n;
  lines.unshift(line("revenue", "price", BigInt(split.priceUsdc), s.tx));
  if (operatorTip > 0n) lines.splice(1, 0, line("revenue", "tip", operatorTip, s.tx));
  const funded = BigInt(job.fundedUsdc ?? "0");
  const toLenders = BigInt(split.toLenders);
  if (toLenders >= funded) {
    if (toLenders > funded) lines.push(line("cost", "lenders_fee", toLenders - funded, s.tx));
  } else {
    unproven.push(`lenders' fee: the lenders were paid ${toLenders}, less than the ${funded} they advanced`);
  }
  if (BigInt(split.feeKept) > 0n) lines.push(line("cost", "platform_fee", BigInt(split.feeKept), s.tx));
}

function covered(job: Job, governed: boolean, lines: LedgerLine[], unproven: string[]): void {
  const c = job.cover;
  if (!c) return;
  if (c.fromGuarantor) {
    unproven.push("cover: the guarantor repaid the lenders (the stake lock never confirmed); the operator's share is not proven");
    return;
  }
  if (!governed) {
    unproven.push("lenders' fee: ledger and vault mode do not record the cover's split against the advance");
    return;
  }
  if (BigInt(c.fromReserve) > 0n || BigInt(c.lenderLoss) > 0n || !c.repayTx) {
    unproven.push("lenders' fee: the reserve or the lenders paid part of the cover (or it has no transaction); the operator's share depends on the recapture and the debt, which this ledger does not read");
    return;
  }
  const owed = BigInt(c.owedUsdc);
  const funded = BigInt(job.fundedUsdc ?? "0");
  if (owed > funded) lines.push(line("cost", "lenders_fee", owed - funded, c.repayTx));
}

function plainSettled(job: Job, lines: LedgerLine[], unproven: string[]): void {
  if (job.repayTx) lines.unshift(line("revenue", "price", BigInt(job.priceCents) * CENT_USDC, job.repayTx));
  else unproven.push("price: no repayment transaction on record");
  const operatorTip = BigInt(job.tip?.operator ?? 0) * CENT_USDC;
  if (operatorTip > 0n) {
    if (job.tipTx) lines.splice(job.repayTx ? 1 : 0, 0, line("revenue", "tip", operatorTip, job.tipTx));
    else unproven.push(`tip: ${operatorTip} owed to the operator, no payout on record`);
  }
  unproven.unshift("lenders' fee and platform fee: ledger and vault mode do not record the repayment's split");
}

function sums(lines: LedgerLine[]): Pick<AgentLedgerEntry, "revenueUsdc" | "costsUsdc" | "netUsdc"> {
  const total = (side: LedgerLine["side"]) => lines.filter((l) => l.side === side).reduce((s, l) => s + BigInt(l.amountUsdc), 0n);
  const revenue = total("revenue");
  const costs = total("cost");
  return { revenueUsdc: revenue.toString(), costsUsdc: costs.toString(), netUsdc: (revenue - costs).toString() };
}

/** The ledger entry of a finished job, or undefined while it is not finished. */
export function agentLedgerEntry(job: Job, o: { governed: boolean; operatorId: string }): AgentLedgerEntry | undefined {
  if (!finished(job, o.governed)) return undefined;
  const lines: LedgerLine[] = [];
  const unproven: string[] = [];
  purchaseLines(job, lines, unproven);
  if (job.state === "settled") {
    if (o.governed) governedSettled(job, lines, unproven);
    else plainSettled(job, lines, unproven);
  } else if (job.state === "covered") {
    covered(job, o.governed, lines, unproven);
  }
  return {
    entryId: job.id,
    kind: "job",
    agentId: job.agentId,
    operatorId: o.operatorId,
    jobId: job.id,
    at: job.history.at(-1)?.at ?? job.createdAt,
    outcome: job.state === "settled" ? "passed" : "failed",
    state: job.state,
    lines,
    ...sums(lines),
    unproven,
  };
}

/**
 * The entry of a lost chargeback (`<jobId>:chargeback`), written once the loss is recorded: the stake the vault slashed
 * into the float and the shortfall left as the operator's debt, both proven by the resolving transaction. Undefined
 * while the job has no lost chargeback.
 */
export function chargebackLedgerEntry(job: Job, o: { operatorId: string }): AgentLedgerEntry | undefined {
  const c = job.chargeback;
  if (c?.status !== "lost") return undefined;
  const lines: LedgerLine[] = [];
  const unproven: string[] = [];
  if (c.onChain === false) {
    unproven.push(`chargeback of ${c.claimedUsdc}: lost before it was opened on chain, so nothing was slashed or recorded as debt`);
  } else if (!c.resolveTx) {
    unproven.push("chargeback: found resolved on chain without its transaction on record");
  } else {
    if (BigInt(c.slashedUsdc ?? "0") > 0n) lines.push(line("cost", "stake_slashed", BigInt(c.slashedUsdc!), c.resolveTx));
    if (BigInt(c.shortfallUsdc ?? "0") > 0n) lines.push(line("cost", "chargeback_debt", BigInt(c.shortfallUsdc!), c.resolveTx));
  }
  const at = [...job.history].reverse().find((e) => e.event === "chargeback_lost")?.at ?? job.history.at(-1)?.at ?? job.createdAt;
  return {
    entryId: `${job.id}:chargeback`,
    kind: "chargeback",
    agentId: job.agentId,
    operatorId: o.operatorId,
    jobId: job.id,
    at,
    outcome: job.state === "settled" ? "passed" : "failed",
    state: job.state,
    lines,
    ...sums(lines),
    unproven,
  };
}

/** Revenue, costs and net over `entries`, and the jobs that passed and failed (chargeback entries count no job). */
export function ledgerTotals(entries: AgentLedgerEntry[]): LedgerTotals {
  let revenue = 0n;
  let costs = 0n;
  for (const e of entries) {
    revenue += BigInt(e.revenueUsdc);
    costs += BigInt(e.costsUsdc);
  }
  const jobs = entries.filter((e) => e.kind === "job");
  return {
    revenueUsdc: revenue.toString(),
    costsUsdc: costs.toString(),
    netUsdc: (revenue - costs).toString(),
    jobsPassed: jobs.filter((e) => e.outcome === "passed").length,
    jobsFailed: jobs.filter((e) => e.outcome === "failed").length,
    entriesWithUnproven: entries.filter((e) => e.unproven.length > 0).length,
  };
}

/** JSON with object keys sorted at every level, so one value always has one text (and one digest). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** keccak256 of the entry's canonical JSON: what HCS carries, so anyone can check the served entry against it. */
export function entryDigest(entry: AgentLedgerEntry): Hex {
  return keccak256(toHex(canonicalJson(entry)));
}

/** The one HCS message for an entry: its figures and digest, never a line's detail (one 1024-byte message). */
export function ledgerHcsMessage(entry: AgentLedgerEntry, digest: Hex, ts: string): Record<string, unknown> {
  return {
    v: 1,
    source: "card",
    type: "agent_ledger_entry",
    entryId: entry.entryId,
    agentId: entry.agentId,
    operatorId: entry.operatorId,
    jobId: entry.jobId,
    outcome: entry.outcome,
    revenueUsdc: entry.revenueUsdc,
    costsUsdc: entry.costsUsdc,
    netUsdc: entry.netUsdc,
    unproven: entry.unproven.length,
    digest,
    ts,
  };
}

export type HcsReceipt = { sequenceNumber: number; txId: string };

/** The HCS topic as the ledger and the reconciliation use it: publish, and find a message already on it. */
export type HcsTopic = {
  publish(message: Record<string, unknown>): Promise<HcsReceipt>;
  /** The recent message of `type` whose `key` field equals `value`, if the topic (its mirror) shows one. */
  find?(match: { type: string; key: string; value: string }): Promise<HcsReceipt | undefined>;
};

/** A publication whose answer was lost is looked for on the topic; after this long without finding it, it is sent again. */
export const HCS_LAG_SEC = 60;

/**
 * Publishes one message at most once: the attempt is marked before it is sent (`markPending`), and a marked attempt
 * is first looked for on the topic (by `match`) before anything is sent again; while the topic may still lag
 * (`HCS_LAG_SEC`) nothing is sent. A duplicate is then possible only if the mirror lags longer, and each message carries
 * its own key (entry id, report digest), so a duplicate is detectable. Returns how it ended.
 */
export async function publishOnce(o: {
  hcs: HcsTopic;
  pendingAt: number | undefined;
  now: number;
  message: Record<string, unknown>;
  match: { type: string; key: string; value: string };
  markPending(at: number): void;
  markPublished(r: HcsReceipt): void;
}): Promise<"published" | "found" | "waiting"> {
  if (o.pendingAt !== undefined) {
    const found = o.hcs.find ? await o.hcs.find(o.match) : undefined;
    if (found) {
      o.markPublished(found);
      return "found";
    }
    if (o.now - o.pendingAt < HCS_LAG_SEC) return "waiting";
  }
  o.markPending(o.now);
  o.markPublished(await o.hcs.publish(o.message));
  return "published";
}

type Row = { data: string; digest: string };

/** The `agent_ledger` table: entries written once each, and the HCS message that published each. */
export class AgentLedger {
  constructor(private readonly db: CardDb) {}

  has(entryId: string): boolean {
    return this.db.sql.prepare("SELECT 1 FROM agent_ledger WHERE entry_id = ?").get(entryId) !== undefined;
  }

  /** Stores the entry unless one with its id exists (entries never change); true when it was stored now. */
  put(entry: AgentLedgerEntry): boolean {
    const r = this.db.sql
      .prepare("INSERT OR IGNORE INTO agent_ledger (entry_id, agent_id, job_id, at, digest, data) VALUES (?, ?, ?, ?, ?, ?)")
      .run(entry.entryId, entry.agentId, entry.jobId, entry.at, entryDigest(entry), JSON.stringify(entry));
    return Number(r.changes) > 0;
  }

  /** An agent's entries, oldest first. */
  entries(agentId: string): AgentLedgerEntry[] {
    const rows = this.db.sql.prepare("SELECT data FROM agent_ledger WHERE agent_id = ? ORDER BY at, entry_id").all(agentId) as Row[];
    return rows.map((r) => JSON.parse(r.data) as AgentLedgerEntry);
  }

  /** Entries not yet published to HCS, oldest first, with their stored digest and the time a send was last begun. */
  unpublished(): { entry: AgentLedgerEntry; digest: Hex; pendingAt?: number }[] {
    const rows = this.db.sql.prepare("SELECT data, digest, hcs_pending_at FROM agent_ledger WHERE hcs_seq IS NULL ORDER BY at, entry_id").all() as (Row & { hcs_pending_at: number | null })[];
    return rows.map((r) => ({ entry: JSON.parse(r.data) as AgentLedgerEntry, digest: r.digest as Hex, ...(r.hcs_pending_at !== null ? { pendingAt: Number(r.hcs_pending_at) } : {}) }));
  }

  /** Write-ahead: a send of the entry's HCS message begins now. */
  markPending(entryId: string, at: number): void {
    this.db.sql.prepare("UPDATE agent_ledger SET hcs_pending_at = ? WHERE entry_id = ?").run(at, entryId);
  }

  markPublished(entryId: string, hcs: HcsReceipt): void {
    this.db.sql.prepare("UPDATE agent_ledger SET hcs_seq = ?, hcs_tx = ? WHERE entry_id = ?").run(hcs.sequenceNumber, hcs.txId, entryId);
  }

  hcsOf(entryId: string): HcsReceipt | undefined {
    const row = this.db.sql.prepare("SELECT hcs_seq, hcs_tx FROM agent_ledger WHERE entry_id = ? AND hcs_seq IS NOT NULL").get(entryId) as { hcs_seq: number; hcs_tx: string } | undefined;
    return row ? { sequenceNumber: Number(row.hcs_seq), txId: row.hcs_tx } : undefined;
  }
}

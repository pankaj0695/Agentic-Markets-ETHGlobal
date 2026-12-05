/**
 * The card job's money events on the Hedera Consensus Service audit trail (`CARD_HCS_TOPIC_ID`): one message per job
 * and event (`<jobId>:<event>`), in the MCP server's style so one reader shows both sides of a receivable: `{ v: 1,
 * source: "card", type: "Card…", id: <receivable id>, jobId, at, tx?, hashscan?, …amounts in USDC base units }`. Only
 * whitelisted fields are carried: never a payment intent id, a card fingerprint, a token, customer data or error text.
 * Messages are kept in the `card_events` table and published by the sweep, each at most once (`publishOnce`).
 */
import { hashscan } from "@casheth/shared";
import type { HcsReceipt } from "./agentLedger.js";
import type { CardDb } from "./db.js";
import type { Job } from "./store.js";

/** The money-relevant audit events, and their HCS message type. */
export const CARD_EVENT_TYPES: Record<string, string> = {
  hold_attested: "CardHoldAttested",
  funded: "CardFunded",
  stake_locked: "CardStakeLocked",
  captured: "CardCaptured",
  settled_on_chain: "CardSettled",
  capture_noted: "CardCaptureNoted",
  stake_released: "CardStakeReleased",
  hold_closed: "CardHoldClosed",
  customerRejected: "CardCustomerRejected",
  hold_voided: "CardHoldVoided",
  covered: "CardCovered",
  chargeback_opened: "CardChargebackOpened",
  chargeback_won: "CardChargebackWon",
  chargeback_lost: "CardChargebackLost",
  operator_suspended: "CardOperatorSuspended",
};

/** Amount fields (USDC base units) a message may carry, in the order they are dropped last. */
const AMOUNTS = [
  "amountUsdc",
  "fundedUsdc",
  "capturedUsdc",
  "priceUsdc",
  "tipUsdc",
  "toLenders",
  "feeKept",
  "lenderTip",
  "reserveIn",
  "owedUsdc",
  "fromStake",
  "fromReserve",
  "lenderLoss",
  "fromGuarantor",
  "claimedUsdc",
  "frozenUsdc",
  "slashedUsdc",
  "shortfallUsdc",
] as const;
/** Codes (never free text) a message may carry. */
const CODES = ["operatorId", "reason", "lockRefusal"] as const;
const MAX_BYTES = 1024;

export type CardAuditEvent = { type: string; jobId: string; at: number; fields: Record<string, unknown> };
export type CardEventMessage = Record<string, unknown> & { key: string; type: string; jobId: string };

const isAmount = (v: unknown): v is string => typeof v === "string" && /^\d+$/.test(v);
const isCode = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const isTx = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);

/** The HCS message of a money event, or undefined for any other event. `job` fills what the event does not carry. */
export function cardEventMessage(e: CardAuditEvent, job?: Pick<Job, "receivableId" | "cover" | "capturedCents">): CardEventMessage | undefined {
  const type = CARD_EVENT_TYPES[e.type];
  if (!type) return undefined;
  const fields: Record<string, unknown> = { ...e.fields };
  if (e.type === "covered" && job?.cover) {
    const { owedUsdc, fromStake, fromReserve, lenderLoss, fromGuarantor, repayTx } = job.cover;
    Object.assign(fields, { owedUsdc, fromStake, fromReserve, lenderLoss, ...(fromGuarantor ? { fromGuarantor } : {}), ...(repayTx ? { txHash: repayTx } : {}) });
  }
  if (e.type === "captured" && job?.capturedCents !== undefined) fields.capturedUsdc = (BigInt(job.capturedCents) * 10_000n).toString();
  const id = typeof fields.receivableId === "string" ? fields.receivableId : job?.receivableId;
  const tx = isTx(fields.txHash) ? fields.txHash : undefined;
  const event = e.type === "customerRejected" ? "customer_rejected" : e.type;
  const out: CardEventMessage = { v: 1, source: "card", type, key: `${e.jobId}:${event}`, ...(id ? { id } : {}), jobId: e.jobId, at: e.at };
  if (tx) Object.assign(out, { tx, hashscan: hashscan.tx(tx) });
  for (const k of AMOUNTS) if (isAmount(fields[k])) out[k] = fields[k];
  for (const k of CODES) if (isCode(fields[k])) out[k] = fields[k];
  return fit(out);
}

/** Drops optional fields (the link, then codes, then amounts from the last, then the tx) until the message fits one HCS chunk. */
function fit(m: CardEventMessage): CardEventMessage {
  const order = ["hashscan", ...CODES, ...[...AMOUNTS].reverse(), "tx"];
  for (const k of order) {
    if (Buffer.byteLength(JSON.stringify(m), "utf8") <= MAX_BYTES) break;
    delete m[k];
  }
  return m;
}

type Row = { key: string; job_id: string; type: string; message: string; hcs_seq: number | null; hcs_pending_at: number | null; published_at: number | null };

/** The `card_events` table: each job's money events, once each, and their HCS publication. */
export class CardEventLog {
  constructor(private readonly db: CardDb) {}

  /** Keeps the message unless its key exists; true when kept now. */
  put(m: CardEventMessage): boolean {
    const r = this.db.sql.prepare("INSERT OR IGNORE INTO card_events (key, job_id, type, at, message) VALUES (?, ?, ?, ?, ?)").run(m.key, m.jobId, m.type, Number(m.at), JSON.stringify(m));
    return Number(r.changes) > 0;
  }

  unpublished(limit = 1_000): { key: string; message: CardEventMessage; pendingAt?: number }[] {
    const rows = this.db.sql.prepare("SELECT key, message, hcs_pending_at FROM card_events WHERE hcs_seq IS NULL ORDER BY rowid LIMIT ?").all(limit) as Row[];
    return rows.map((r) => ({ key: r.key, message: JSON.parse(r.message) as CardEventMessage, ...(r.hcs_pending_at !== null ? { pendingAt: Number(r.hcs_pending_at) } : {}) }));
  }

  markPending(key: string, at: number): void {
    this.db.sql.prepare("UPDATE card_events SET hcs_pending_at = ? WHERE key = ?").run(at, key);
  }

  markPublished(key: string, r: HcsReceipt, at: number): void {
    this.db.sql.prepare("UPDATE card_events SET hcs_seq = ?, hcs_tx = ?, published_at = ? WHERE key = ?").run(r.sequenceNumber, r.txId, at, key);
  }

  /** What was kept for a job, in order, with the HCS sequence and time once published. */
  forJob(jobId: string): { type: string; sequence?: number; publishedAt?: number }[] {
    const rows = this.db.sql.prepare("SELECT type, hcs_seq, published_at FROM card_events WHERE job_id = ? ORDER BY rowid").all(jobId) as Row[];
    return rows.map((r) => ({ type: r.type, ...(r.hcs_seq !== null ? { sequence: Number(r.hcs_seq) } : {}), ...(r.published_at !== null ? { publishedAt: Number(r.published_at) } : {}) }));
  }
}

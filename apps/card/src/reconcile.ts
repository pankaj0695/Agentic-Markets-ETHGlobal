/**
 * Reconciliation and proof of reserves (`pnpm card:reconcile`, and the service once a day): what Stripe captured
 * against what the chain settled, and what the platform holds against what it owes.
 *
 * A report holds the SettlementVault's float, the stake vault's USDC and reserve, HoldAttestor's open total, the
 * lenders still owed on financed jobs not yet settled or covered (`lenderDue` read per job), and every job captured in
 * the last 30 days with Stripe's `amount_received` against the on-chain `Settled` price plus tip. Mismatches: a capture
 * with no settlement after an hour, an amount difference, a settlement whose charge Stripe does not show captured.
 * Two lists need a person rather than a fix: `coveredThenCaptured` (a cover paid the lenders before the settlement, so
 * the captured card dollars stayed with the platform off chain) and `capturedThenFailed` (the customer was charged for
 * a job whose verdict ended Fail, for example a dispute after the capture: a refund must be made by hand). Outside
 * governed mode the report covers what exists and names the absent parts. Reports are stored (`reports` table), the
 * latest is public (`GET /audit/reserves`), and each one's keccak256 is published to HCS (`card_reconciliation`).
 */
import { keccak256, toHex, type Hex } from "viem";
import { canonicalJson, publishOnce, type HcsReceipt, type HcsTopic } from "./agentLedger.js";
import type { CardDb } from "./db.js";
import type { SettledSplit } from "./governed/settlement.js";
import type { Job } from "./store.js";

/** A report is due this long after the last one. */
export const RECONCILE_EVERY_SEC = 86_400;
/** Captures this recent are reconciled. */
export const RECONCILE_WINDOW_SEC = 30 * 86_400;
/** A capture with no settlement this long after it is a mismatch. */
export const SETTLEMENT_GRACE_SEC = 3_600;
const CENT_USDC = 10_000n;
const FAIL = 2;

/** What a report reads; the optional parts exist only in the modes that have them. */
export type ReconcileReads = {
  mode: "governed" | "vault" | "ledger";
  /** `RepaymentRouter.lenderDue(id)`. */
  lenderDue(receivableId: Hex): Promise<bigint>;
  /** Stripe's payment intent: its status and `amount_received` in cents. */
  stripeReceived(paymentIntentId: string): Promise<{ status: string; amountReceivedCents: number }>;
  /** Governed: the SettlementVault. */
  float?(): Promise<{ available: bigint; outstanding: bigint; revenue: bigint; maxOutstanding: bigint }>;
  /** Vault and governed: the stake vault's USDC balance and its reserve. */
  stake?(): Promise<{ vaultBalance: bigint; reserve: bigint }>;
  /** Governed: `HoldAttestor.openTotal()`. */
  holdsOpenTotal?(): Promise<bigint>;
  /** Governed: `SettlementVault.settled(id)`. */
  isSettled?(receivableId: Hex): Promise<boolean>;
  /** Governed: the `Settled` split of a settle transaction. */
  settledIn?(txHash: Hex, receivableId: Hex): Promise<SettledSplit | undefined>;
  /** Governed: `VerdictRegistry.outcomeOf(id)` (1 Pass, 2 Fail, 0 none). */
  verdictOutcome?(receivableId: Hex): Promise<number>;
};

export type Mismatch = { jobId: string; kind: "missing_settlement" | "amount_difference" | "settlement_without_capture"; detail: string };

/**
 * The report format: 2 since errors are stable codes (fix round 1 of S3). A stored report of another version (one
 * written before an upgrade, which may carry raw error text) is never served.
 */
export const REPORT_VERSION = 2;

export type ReconReport = {
  version: number;
  at: number;
  mode: ReconcileReads["mode"];
  float?: { availableUsdc: string; outstandingUsdc: string; revenueUsdc: string; maxOutstandingUsdc: string };
  stake?: { vaultBalanceUsdc: string; reserveUsdc: string };
  holds?: { openTotalUsdc: string };
  obligations: { openJobs: number; lendersOwedUsdc: string };
  jobs: { jobId: string; receivableId?: Hex; capturedAt: number; stripeReceivedUsdc?: string; settledUsdc?: string; settleTx?: Hex }[];
  mismatches: Mismatch[];
  coveredThenCaptured: { jobId: string; receivableId?: Hex; capturedUsdc: string }[];
  capturedThenFailed: { jobId: string; receivableId?: Hex; capturedUsdc: string; reason: string }[];
  /** The parts this mode does not have. */
  absent: ("float" | "stake" | "holds")[];
  /** Where `settledUsdc` comes from: the chain's `Settled` events (governed), or the job record (the guarantor's repayment). */
  settlementSource: "chain" | "job_record";
  /**
   * The parts that could not be read (a report with any is not ok), as stable codes: a public report never carries an
   * error's text, which may hold a URL, a payment intent id or a request body; the text goes to the log, redacted.
   */
  errors: { part: string; jobId?: string; code: "UNREADABLE" | "NOT_FOUND" }[];
  errorCount: number;
  ok: boolean;
};

/** An error's text with URLs, Stripe object ids and request bodies removed, for the log. */
export function redact(text: string): string {
  return text
    .replace(/Request body:[^\n]*/g, "<request body removed>")
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/\b(pi|ch|py|dp|re|cus|pm|seti|src|cs)_[A-Za-z0-9]+/g, "$1_<id>");
}

/** A Stripe "no such object" answer is NOT_FOUND; anything else UNREADABLE. */
const errorCode = (err: unknown): "UNREADABLE" | "NOT_FOUND" => {
  const e = err as { code?: unknown; message?: unknown };
  return e?.code === "resource_missing" || (typeof e?.message === "string" && /\bNo such\b/.test(e.message)) ? "NOT_FOUND" : "UNREADABLE";
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const FAILED_STATES: ReadonlySet<Job["state"]> = new Set(["failed", "released", "covered"]);

/** When the job's hold was captured (its `captured` history entry), or undefined. */
function capturedAt(job: Job): number | undefined {
  if (job.capturedCents === undefined) return undefined;
  return job.history.find((e) => e.event === "captured")?.at;
}

/** Builds one report at `now` from `jobs` and the chain and Stripe reads. */
export async function buildReport(r: ReconcileReads, jobs: Job[], now: number, o: { log?(line: string, fields?: Record<string, unknown>): void } = {}): Promise<ReconReport> {
  const errors: ReconReport["errors"] = [];
  const read = async <T,>(label: string, fn: (() => Promise<T>) | undefined): Promise<T | undefined> => {
    if (!fn) return undefined;
    try {
      return await fn();
    } catch (err) {
      const [part, jobId] = label.split(" ");
      errors.push({ part: part!, ...(jobId ? { jobId } : {}), code: errorCode(err) });
      o.log?.("card reconciliation: a part is unreadable", { part, ...(jobId ? { jobId } : {}), error: redact(message(err)) });
      return undefined;
    }
  };
  const report: ReconReport = {
    version: REPORT_VERSION,
    at: now,
    mode: r.mode,
    obligations: { openJobs: 0, lendersOwedUsdc: "0" },
    jobs: [],
    mismatches: [],
    coveredThenCaptured: [],
    capturedThenFailed: [],
    absent: [],
    settlementSource: r.mode === "governed" ? "chain" : "job_record",
    errors,
    errorCount: 0,
    ok: false,
  };
  const float = await read("float", r.float && (() => r.float!()));
  if (float) report.float = { availableUsdc: float.available.toString(), outstandingUsdc: float.outstanding.toString(), revenueUsdc: float.revenue.toString(), maxOutstandingUsdc: float.maxOutstanding.toString() };
  const stake = await read("stake", r.stake && (() => r.stake!()));
  if (stake) report.stake = { vaultBalanceUsdc: stake.vaultBalance.toString(), reserveUsdc: stake.reserve.toString() };
  const open = await read("holds", r.holdsOpenTotal && (() => r.holdsOpenTotal!()));
  if (open !== undefined) report.holds = { openTotalUsdc: open.toString() };
  if (!r.float) report.absent.push("float");
  if (!r.stake) report.absent.push("stake");
  if (!r.holdsOpenTotal) report.absent.push("holds");

  let owed = 0n;
  for (const job of jobs) {
    if (!job.receivableId || job.state === "settled" || job.state === "covered" || job.state === "cancelled") continue;
    const due = await read(`lenderDue ${job.id}`, () => r.lenderDue(job.receivableId!));
    report.obligations.openJobs++;
    owed += due ?? 0n;
  }
  report.obligations.lendersOwedUsdc = owed.toString();

  for (const job of jobs) {
    const at = capturedAt(job);
    if (at === undefined || at < now - RECONCILE_WINDOW_SEC) continue;
    await reconcileJob(r, job, at, now, report, read);
  }
  report.errorCount = errors.length;
  report.ok = errors.length === 0 && report.mismatches.length === 0 && report.capturedThenFailed.length === 0;
  return report;
}

async function reconcileJob(
  r: ReconcileReads,
  job: Job,
  at: number,
  now: number,
  report: ReconReport,
  read: <T>(part: string, fn: (() => Promise<T>) | undefined) => Promise<T | undefined>,
): Promise<void> {
  const capturedUsdc = (BigInt(job.capturedCents!) * CENT_USDC).toString();
  const id = job.receivableId;
  const row: ReconReport["jobs"][number] = { jobId: job.id, ...(id ? { receivableId: id } : {}), capturedAt: at };
  report.jobs.push(row);
  const stripe = job.paymentIntentId ? await read(`stripe ${job.id}`, () => r.stripeReceived(job.paymentIntentId!)) : undefined;
  if (stripe) row.stripeReceivedUsdc = (BigInt(stripe.amountReceivedCents) * CENT_USDC).toString();
  // Amounts are compared only for a charge Stripe shows captured; any other is a settlement without a capture.
  const charged = stripe && stripe.status === "succeeded" && stripe.amountReceivedCents > 0 ? stripe : undefined;

  if (job.settlement?.covered) {
    report.coveredThenCaptured.push({ jobId: job.id, ...(id ? { receivableId: id } : {}), capturedUsdc });
    return;
  }
  if (FAILED_STATES.has(job.state)) {
    report.capturedThenFailed.push({ jobId: job.id, ...(id ? { receivableId: id } : {}), capturedUsdc, reason: `job ${job.state}: ${job.failure ?? "no failure recorded"}` });
    return;
  }

  // What was settled: governed, the chain's Settled split; otherwise the guarantor's repayment and the job's capture.
  let settled: bigint | undefined;
  if (r.mode === "governed") {
    const split = job.settlement?.tx && id && r.settledIn ? await read(`settlement ${job.id}`, () => r.settledIn!(job.settlement!.tx!, id)) : undefined;
    if (split) {
      settled = split.priceUsdc + split.tipUsdc;
      row.settleTx = job.settlement!.tx!;
      if (charged && BigInt(charged.amountReceivedCents) * CENT_USDC !== settled) {
        report.mismatches.push({ jobId: job.id, kind: "amount_difference", detail: `Stripe received ${BigInt(charged.amountReceivedCents) * CENT_USDC}, the settlement priced ${split.priceUsdc} plus tip ${split.tipUsdc}` });
      }
    } else if (id && r.isSettled && (await read(`settlement ${job.id}`, () => r.isSettled!(id)))) {
      settled = -1n; // settled on chain, split not readable from this job's record
    }
    if (settled === undefined && id && r.verdictOutcome && (await read(`verdict ${job.id}`, () => r.verdictOutcome!(id))) === FAIL) {
      report.capturedThenFailed.push({ jobId: job.id, receivableId: id, capturedUsdc, reason: "verdict Fail on chain" });
      return;
    }
  } else if (job.repayTx) {
    settled = BigInt(job.capturedCents!) * CENT_USDC;
    row.settleTx = job.repayTx;
    if (charged && BigInt(charged.amountReceivedCents) * CENT_USDC !== settled) {
      report.mismatches.push({ jobId: job.id, kind: "amount_difference", detail: `Stripe received ${BigInt(charged.amountReceivedCents) * CENT_USDC}, the job captured ${settled}` });
    }
  }
  if (settled !== undefined && settled >= 0n) row.settledUsdc = settled.toString();

  if (settled === undefined) {
    if (now - at > SETTLEMENT_GRACE_SEC) report.mismatches.push({ jobId: job.id, kind: "missing_settlement", detail: `captured ${now - at} s ago, no settlement on chain` });
  } else if (stripe && !charged) {
    report.mismatches.push({ jobId: job.id, kind: "settlement_without_capture", detail: `settled on chain, but Stripe shows ${stripe.status} with ${stripe.amountReceivedCents} received` });
  }
}

/** keccak256 of the report's canonical JSON. */
export function reportDigest(report: ReconReport): Hex {
  return keccak256(toHex(canonicalJson(report)));
}

/** One line a person can read: the float, the stake and what is owed, with the mismatch count. */
export function reportSummary(r: ReconReport): string {
  const parts = [
    r.float ? `float ${r.float.availableUsdc} available, ${r.float.outstandingUsdc} outstanding` : undefined,
    r.stake ? `stake vault ${r.stake.vaultBalanceUsdc} (reserve ${r.stake.reserveUsdc})` : undefined,
    r.holds ? `open holds ${r.holds.openTotalUsdc}` : undefined,
    `lenders owed ${r.obligations.lendersOwedUsdc} on ${r.obligations.openJobs} jobs`,
    `${r.jobs.length} captures, ${r.mismatches.length} mismatches, ${r.coveredThenCaptured.length} covered then captured, ${r.capturedThenFailed.length} captured then failed, ${r.errors.length} unread`,
  ];
  return parts.filter(Boolean).join("; ");
}

/** The HCS message of a report: its digest and the one-line summary (one 1024-byte message). */
export function reportHcsMessage(report: ReconReport, digest: Hex): Record<string, unknown> {
  return {
    v: 1,
    source: "card",
    type: "card_reconciliation",
    at: report.at,
    mode: report.mode,
    ok: report.ok,
    mismatches: report.mismatches.length,
    digest,
    summary: reportSummary(report).slice(0, 600),
    ts: new Date(report.at * 1000).toISOString(),
  };
}

type Row = { id: number; data: string; digest: string };

/** The `reports` table: every report, the latest served, and each one's HCS message once published. */
export class ReportStore {
  constructor(private readonly db: CardDb) {}

  put(report: ReconReport): number {
    const r = this.db.sql.prepare("INSERT INTO reports (at, ok, digest, data) VALUES (?, ?, ?, ?)").run(report.at, report.ok ? 1 : 0, reportDigest(report), JSON.stringify(report));
    return Number(r.lastInsertRowid);
  }

  /** The latest report of the current version (`REPORT_VERSION`). */
  latest(): { id: number; report: ReconReport; digest: Hex; hcs?: HcsReceipt } | undefined {
    const row = this.db.sql.prepare("SELECT id, data, digest, hcs_seq, hcs_tx FROM reports WHERE json_extract(data, '$.version') = ? ORDER BY at DESC, id DESC LIMIT 1").get(REPORT_VERSION) as (Row & { hcs_seq: number | null; hcs_tx: string | null }) | undefined;
    if (!row) return undefined;
    const hcs = row.hcs_seq !== null ? { sequenceNumber: Number(row.hcs_seq), txId: row.hcs_tx! } : undefined;
    return { id: Number(row.id), report: JSON.parse(row.data) as ReconReport, digest: row.digest as Hex, ...(hcs ? { hcs } : {}) };
  }

  unpublished(): { id: number; report: ReconReport; digest: Hex; pendingAt?: number }[] {
    const rows = this.db.sql.prepare("SELECT id, data, digest, hcs_pending_at FROM reports WHERE hcs_seq IS NULL AND json_extract(data, '$.version') = ? ORDER BY at, id").all(REPORT_VERSION) as (Row & { hcs_pending_at: number | null })[];
    return rows.map((r) => ({ id: Number(r.id), report: JSON.parse(r.data) as ReconReport, digest: r.digest as Hex, ...(r.hcs_pending_at !== null ? { pendingAt: Number(r.hcs_pending_at) } : {}) }));
  }

  /** Write-ahead: a send of the report's HCS message begins now. */
  markPending(id: number, at: number): void {
    this.db.sql.prepare("UPDATE reports SET hcs_pending_at = ? WHERE id = ?").run(at, id);
  }

  markPublished(id: number, hcs: HcsReceipt): void {
    this.db.sql.prepare("UPDATE reports SET hcs_seq = ?, hcs_tx = ? WHERE id = ?").run(hcs.sequenceNumber, hcs.txId, id);
  }
}

export type ReconcileDeps = {
  reads: ReconcileReads;
  reports: ReportStore;
  jobs(): Job[];
  now(): number;
  hcs?: HcsTopic;
  /** Publish only the report this run writes (`pnpm card:reconcile`), never the service's pending ones. */
  ownOnly?: boolean;
  audit?(event: { type: string; jobId: string; at: number; fields: Record<string, unknown> }): void;
  log?(line: string, fields?: Record<string, unknown>): void;
};

/**
 * Builds a report, stores it, writes its `card_reconciliation` audit line (and one `reconciliation_mismatch` line when
 * anything mismatched), then publishes every stored report not yet on HCS. Returns the report.
 */
export async function runReconciliation(d: ReconcileDeps): Promise<ReconReport> {
  const report = await buildReport(d.reads, d.jobs(), d.now(), d.log ? { log: d.log } : {});
  const id = d.reports.put(report);
  const digest = reportDigest(report);
  d.audit?.({ type: "card_reconciliation", jobId: "", at: report.at, fields: { digest, ok: report.ok, summary: reportSummary(report) } });
  if (report.mismatches.length > 0 || report.capturedThenFailed.length > 0) {
    d.audit?.({ type: "reconciliation_mismatch", jobId: "", at: report.at, fields: { digest, mismatches: report.mismatches, capturedThenFailed: report.capturedThenFailed.map((c) => c.jobId) } });
  }
  await publishReports({ ...d, now: d.now, ...(d.ownOnly ? { only: id } : {}) });
  return report;
}

/**
 * Publishes the stored reports not yet on HCS (or only report `only`), oldest first, each at most once
 * (`publishOnce`); stops at the first failure (the next run tries again).
 */
export async function publishReports(d: Pick<ReconcileDeps, "reports" | "hcs" | "log"> & { only?: number; now?: () => number }): Promise<void> {
  const hcs = d.hcs;
  if (!hcs) return;
  for (const { id, report, digest, pendingAt } of d.reports.unpublished()) {
    if (d.only !== undefined && id !== d.only) continue;
    try {
      await publishOnce({
        hcs,
        pendingAt,
        now: d.now ? d.now() : Math.floor(Date.now() / 1000),
        message: reportHcsMessage(report, digest),
        match: { type: "card_reconciliation", key: "digest", value: digest },
        markPending: (at) => d.reports.markPending(id, at),
        markPublished: (r) => d.reports.markPublished(id, r),
      });
    } catch (err) {
      d.log?.("card reconciliation: HCS publish failed; the next run tries again", { at: report.at, error: redact(message(err)) });
      return;
    }
  }
}

/** Whether a report is due: none yet, or the latest is at least `RECONCILE_EVERY_SEC` old. */
export function reconcileDue(reports: ReportStore, now: number): boolean {
  const latest = reports.latest();
  return !latest || now - latest.report.at >= RECONCILE_EVERY_SEC;
}

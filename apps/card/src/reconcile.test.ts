/** Reconciliation and proof of reserves: Stripe's captures against the chain's settlements, the float, the stake and the obligations. */
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { CardDb } from "./db.js";
import { REPORT_VERSION, ReportStore, buildReport, reconcileDue, redact, reportDigest, reportHcsMessage, runReconciliation, type ReconcileReads } from "./reconcile.js";
import { FakeHcs } from "./test/fakes.js";
import type { Job } from "./store.js";

const NOW = 1_800_100_000;
const HOUR = 3_600;
const SELLER: Address = "0x1111111111111111111111111111111111111111";
const rid = (n: number): Hex => `0x${n.toString(16).padStart(2, "0").repeat(32)}`;
const tx = (n: number): Hex => `0x${(n + 100).toString(16).padStart(2, "0").repeat(32)}`;

function job(n: number, over: Partial<Job> = {}): Job {
  return {
    id: `job_${String(n).padStart(16, "0")}`,
    agentId: "research-bot",
    operatorId: "acme",
    seller: SELLER,
    brief: "b",
    criteria: { minChars: 1, minSources: 0, mustInclude: [] },
    priceCents: 2_000,
    maxTipCents: 600,
    state: "settled",
    tokenHash: "0".repeat(64),
    createdAt: NOW - 10 * HOUR,
    paymentIntentId: `pi_${n}`,
    receivableId: rid(n),
    fundedUsdc: "8000000",
    history: [{ at: NOW - 10 * HOUR, event: "created" }],
    ...over,
  };
}

/** A job captured `ago` seconds before NOW for `cents`. */
const captured = (n: number, ago: number, cents: number, over: Partial<Job> = {}) =>
  job(n, { capturedCents: cents, history: [{ at: NOW - 10 * HOUR, event: "created" }, { at: NOW - ago, event: "captured" }], ...over });

const SPLIT = { priceUsdc: 20_000_000n, tipUsdc: 6_000_000n, toLenders: 8_000_000n, feeKept: 400_000n, lenderTip: 600_000n, reserveIn: 800_000n };

function reads(over: Partial<ReconcileReads> = {}): ReconcileReads & { stripe: Map<string, { status: string; amountReceivedCents: number }>; settled: Map<string, typeof SPLIT>; outcomes: Map<string, number> } {
  const stripe = new Map<string, { status: string; amountReceivedCents: number }>();
  const settled = new Map<string, typeof SPLIT>();
  const outcomes = new Map<string, number>();
  return {
    mode: "governed",
    stripe,
    settled,
    outcomes,
    lenderDue: async () => 8_050_000n,
    stripeReceived: async (pi) => stripe.get(pi) ?? { status: "requires_capture", amountReceivedCents: 0 },
    float: async () => ({ available: 90_000_000n, outstanding: 26_000_000n, revenue: 200_000n, maxOutstanding: 1_000_000_000n }),
    stake: async () => ({ vaultBalance: 15_000_000n, reserve: 5_000_000n }),
    holdsOpenTotal: async () => 20_000_000n,
    isSettled: async (id) => settled.has(id.toLowerCase()),
    settledIn: async (_tx, id) => settled.get(id.toLowerCase()),
    verdictOutcome: async (id) => outcomes.get(id.toLowerCase()) ?? 1,
    ...over,
  };
}

describe("buildReport", () => {
  it("a settled job whose Stripe capture equals the on-chain price plus tip: float, stake, holds and obligations, ok", async () => {
    const r = reads();
    const settledJob = captured(1, 5 * HOUR, 2_600, { settlement: { tx: tx(1) } });
    r.stripe.set("pi_1", { status: "succeeded", amountReceivedCents: 2_600 });
    r.settled.set(rid(1), SPLIT);
    const financed = job(2, { state: "financed" });
    const neverFinanced = job(3, { state: "released", receivableId: undefined, fundedUsdc: undefined });
    const report = await buildReport(r, [settledJob, financed, neverFinanced], NOW);
    expect(report).toMatchObject({
      at: NOW,
      mode: "governed",
      float: { availableUsdc: "90000000", outstandingUsdc: "26000000", revenueUsdc: "200000", maxOutstandingUsdc: "1000000000" },
      stake: { vaultBalanceUsdc: "15000000", reserveUsdc: "5000000" },
      holds: { openTotalUsdc: "20000000" },
      obligations: { openJobs: 1, lendersOwedUsdc: "8050000" },
      mismatches: [],
      coveredThenCaptured: [],
      capturedThenFailed: [],
      absent: [],
      settlementSource: "chain",
      errors: [],
      errorCount: 0,
      ok: true,
    });
    expect(report.jobs).toEqual([{ jobId: settledJob.id, receivableId: rid(1), capturedAt: NOW - 5 * HOUR, stripeReceivedUsdc: "26000000", settledUsdc: "26000000", settleTx: tx(1) }]);
  });

  it("a capture with no settlement after an hour is a mismatch; one captured minutes ago is not yet", async () => {
    const r = reads();
    r.stripe.set("pi_1", { status: "succeeded", amountReceivedCents: 2_600 });
    r.stripe.set("pi_2", { status: "succeeded", amountReceivedCents: 2_600 });
    const report = await buildReport(r, [captured(1, 2 * HOUR, 2_600, { state: "captured" }), captured(2, 10 * 60, 2_600, { state: "captured" })], NOW);
    expect(report.mismatches).toEqual([{ jobId: job(1).id, kind: "missing_settlement", detail: expect.stringMatching(/captured .* ago, no settlement on chain/) }]);
    expect(report.ok).toBe(false);
  });

  it("an amount that differs, and a settlement whose charge Stripe does not show captured, are mismatches", async () => {
    const r = reads();
    r.stripe.set("pi_1", { status: "succeeded", amountReceivedCents: 2_500 });
    r.settled.set(rid(1), SPLIT);
    r.settled.set(rid(2), SPLIT);
    const report = await buildReport(r, [captured(1, 5 * HOUR, 2_600, { settlement: { tx: tx(1) } }), captured(2, 5 * HOUR, 2_600, { settlement: { tx: tx(2) } })], NOW);
    expect(report.mismatches).toEqual([
      { jobId: job(1).id, kind: "amount_difference", detail: "Stripe received 25000000, the settlement priced 20000000 plus tip 6000000" },
      { jobId: job(2).id, kind: "settlement_without_capture", detail: "settled on chain, but Stripe shows requires_capture with 0 received" },
    ]);
  });

  it("a job a cover paid before its settlement is listed with the captured dollars the platform kept, not as a mismatch", async () => {
    const r = reads();
    r.stripe.set("pi_1", { status: "succeeded", amountReceivedCents: 2_600 });
    const report = await buildReport(r, [captured(1, 5 * HOUR, 2_600, { settlement: { covered: true } })], NOW);
    expect(report.coveredThenCaptured).toEqual([{ jobId: job(1).id, receivableId: rid(1), capturedUsdc: "26000000" }]);
    expect(report.mismatches).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("a charged job whose verdict ended Fail (a dispute after the capture) is listed for a refund by hand (S2 review M10)", async () => {
    const r = reads();
    r.stripe.set("pi_1", { status: "succeeded", amountReceivedCents: 2_600 });
    r.stripe.set("pi_2", { status: "succeeded", amountReceivedCents: 2_000 });
    r.outcomes.set(rid(1), 2);
    const stuck = captured(1, 5 * HOUR, 2_600, { state: "captured" });
    const failedAfter = captured(2, 5 * HOUR, 2_000, { state: "covered", failure: "DISPUTE_UPHELD" });
    const report = await buildReport(r, [stuck, failedAfter], NOW);
    expect(report.capturedThenFailed).toEqual([
      { jobId: stuck.id, receivableId: rid(1), capturedUsdc: "26000000", reason: "verdict Fail on chain" },
      { jobId: failedAfter.id, receivableId: rid(2), capturedUsdc: "20000000", reason: "job covered: DISPUTE_UPHELD" },
    ]);
    expect(report.ok).toBe(false);
  });

  it("ledger mode covers what exists: Stripe against the guarantor's repayment, and says which parts are absent", async () => {
    const r = reads({ mode: "ledger", float: undefined, stake: undefined, holdsOpenTotal: undefined, isSettled: undefined, settledIn: undefined, verdictOutcome: undefined });
    r.stripe.set("pi_1", { status: "succeeded", amountReceivedCents: 2_600 });
    const report = await buildReport(r, [captured(1, 5 * HOUR, 2_600, { repayTx: tx(1), tip: { operator: 480, lenders: 60, reserve: 60 } })], NOW);
    expect(report.absent).toEqual(["float", "stake", "holds"]);
    expect(report.settlementSource).toBe("job_record");
    expect(report.float).toBeUndefined();
    expect(report.jobs).toEqual([{ jobId: job(1).id, receivableId: rid(1), capturedAt: NOW - 5 * HOUR, stripeReceivedUsdc: "26000000", settledUsdc: "26000000", settleTx: tx(1) }]);
    expect(report.ok).toBe(true);
  });

  it("a part that cannot be read is a stable code in the report (never its message, which goes to the log redacted); old captures are left out", async () => {
    const logs: { line: string; fields?: Record<string, unknown> }[] = [];
    const r = reads({
      stripeReceived: async () => Promise.reject(new Error("No such payment_intent: 'pi_3Secret123'")),
      float: async () => Promise.reject(new Error('HTTP request failed.\n\nURL: https://relay.example/api?key=sk_abc\nRequest body: {"method":"eth_call"}')),
    });
    const report = await buildReport(r, [captured(1, 5 * HOUR, 2_600, { state: "captured" }), captured(2, 31 * 86_400, 2_600)], NOW, { log: (line, fields) => logs.push({ line, ...(fields ? { fields } : {}) }) });
    expect(report.jobs.map((j) => j.jobId)).toEqual([job(1).id]);
    expect(report.errors).toEqual([
      { part: "float", code: "UNREADABLE" },
      { part: "stripe", jobId: job(1).id, code: "NOT_FOUND" },
    ]);
    expect(report.errorCount).toBe(2);
    expect(report.float).toBeUndefined();
    expect(report.ok).toBe(false);
    const text = JSON.stringify(report);
    expect(text).not.toMatch(/pi_3Secret|relay\.example|sk_abc|eth_call/);
    const logged = JSON.stringify(logs);
    expect(logged).toMatch(/unreadable/);
    expect(logged).not.toMatch(/pi_3Secret|relay\.example|sk_abc|eth_call/);
  });

  it("redact removes URLs, payment intent and other Stripe ids, and request bodies", () => {
    expect(redact('failed at https://x.io/a?key=1 for pi_ABC and ch_9 dp_7\nRequest body: {"a":1}\nmore')).toBe("failed at <url> for pi_<id> and ch_<id> dp_<id>\n<request body removed>\nmore");
  });

  it("the digest is the keccak256 of the canonical report and the HCS message fits one message", async () => {
    const report = await buildReport(reads(), [], NOW);
    expect(reportDigest(report)).toMatch(/^0x[0-9a-f]{64}$/);
    const msg = reportHcsMessage(report, reportDigest(report));
    expect(msg).toMatchObject({ v: 1, type: "card_reconciliation", at: NOW, ok: true, mismatches: 0, digest: reportDigest(report) });
    expect(typeof msg.summary).toBe("string");
    expect(Buffer.byteLength(JSON.stringify(msg))).toBeLessThanOrEqual(1024);
  });
});

describe("ReportStore (the reports table)", () => {
  it("keeps every report, serves the latest, and tracks the HCS publication", async () => {
    const store = new ReportStore(CardDb.open());
    expect(store.latest()).toBeUndefined();
    const a = await buildReport(reads(), [], NOW);
    const b = await buildReport(reads(), [], NOW + 86_400);
    const ida = store.put(a);
    store.put(b);
    expect(store.latest()).toMatchObject({ report: { at: NOW + 86_400 }, digest: reportDigest(b) });
    expect(store.unpublished().map((u) => u.report.at)).toEqual([NOW, NOW + 86_400]);
    store.markPublished(ida, { sequenceNumber: 3, txId: "0.0.2@1.2" });
    expect(store.unpublished().map((u) => u.report.at)).toEqual([NOW + 86_400]);
  });
});

describe("report versions (S3 re-review 2 N-7)", () => {
  it("a report written before the redaction (no version) is never served and makes a new report due at once", async () => {
    const db = CardDb.open();
    const store = new ReportStore(db);
    db.sql.prepare("INSERT INTO reports (at, ok, digest, data) VALUES (?, 0, ?, ?)").run(NOW, `0x${"00".repeat(32)}`, JSON.stringify({ at: NOW, errors: ["stripe job_1: No such payment_intent: 'pi_x'"] }));
    expect(store.latest()).toBeUndefined();
    expect(store.unpublished()).toEqual([]); // nor published
    expect(reconcileDue(store, NOW + 60)).toBe(true);
    const report = await buildReport(reads(), [], NOW + 60);
    expect(report.version).toBe(REPORT_VERSION);
    store.put(report);
    expect(store.latest()?.report.at).toBe(NOW + 60);
    expect(reconcileDue(store, NOW + 120)).toBe(false);
  });
});

describe("runReconciliation for pnpm card:reconcile (S3 review M-8)", () => {
  it("publishes only its own report, never the service's pending ones", async () => {
    const store = new ReportStore(CardDb.open());
    store.put(await buildReport(reads(), [], NOW - 86_400)); // the service's, not yet published
    const hcs = new FakeHcs();
    const report = await runReconciliation({ reads: reads(), reports: store, jobs: () => [], now: () => NOW, hcs, ownOnly: true });
    expect(hcs.messages).toEqual([expect.objectContaining({ type: "card_reconciliation", digest: reportDigest(report) })]);
    expect(store.unpublished().map((u) => u.report.at)).toEqual([NOW - 86_400]);
  });
});

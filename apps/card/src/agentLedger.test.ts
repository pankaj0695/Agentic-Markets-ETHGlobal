/** The per-agent revenue and cost ledger: one entry per finished job, built only from the job record's proven facts. */
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { AgentLedger, agentLedgerEntry, chargebackLedgerEntry, entryDigest, ledgerHcsMessage, ledgerTotals } from "./agentLedger.js";
import { CardDb } from "./db.js";
import type { Job } from "./store.js";

const SELLER: Address = "0x1111111111111111111111111111111111111111";
const RID: Hex = `0x${"ab".repeat(32)}`;
const FINANCE_TX: Hex = `0x${"f1".repeat(32)}`;
const SETTLE_TX: Hex = `0x${"5e".repeat(32)}`;
const COVER_TX: Hex = `0x${"c0".repeat(32)}`;
const PURCHASE_TX = "0.0.5005@1800000100.000000001";
const MERCHANT = "0.0.4004";

function base(over: Partial<Job> = {}): Job {
  return {
    id: "job_0123456789abcdef",
    agentId: "research-bot",
    operatorId: "acme",
    seller: SELLER,
    brief: "Summarise USDC payments on Hedera",
    criteria: { minChars: 1, minSources: 0, mustInclude: [] },
    priceCents: 2_000,
    maxTipCents: 600,
    state: "settled",
    tokenHash: "0".repeat(64),
    createdAt: 1_800_000_000,
    history: [
      { at: 1_800_000_000, event: "created" },
      { at: 1_800_000_500, event: "repaid" },
    ],
    ...over,
  };
}

/** A governed job settled through the SettlementVault: price 20, tip 6, 8 funded, lenders paid 8.1, fee 0.4. */
const settled = (over: Partial<Job> = {}) =>
  base({
    receivableId: RID,
    fundedUsdc: "8000000",
    financeTx: FINANCE_TX,
    capturedCents: 2_600,
    repayTx: SETTLE_TX,
    purchases: [{ spendId: `0x${"01".repeat(32)}`, txId: PURCHASE_TX, merchant: MERCHANT, amountUsdc: "250000", at: 1_800_000_200 }],
    settlement: { tx: SETTLE_TX, split: { priceUsdc: "20000000", tipUsdc: "6000000", toLenders: "8100000", feeKept: "400000", lenderTip: "600000", reserveIn: "800000" } },
    tip: { operator: 480, lenders: 60, reserve: 60 },
    ...over,
  });

const covered = (over: Partial<Job> = {}) =>
  base({
    state: "covered",
    failure: "EVALUATION_FAILED",
    receivableId: RID,
    fundedUsdc: "2000000",
    financeTx: FINANCE_TX,
    purchases: [{ spendId: `0x${"02".repeat(32)}`, txId: PURCHASE_TX, merchant: MERCHANT, amountUsdc: "250000", at: 1_800_000_200 }],
    cover: { owedUsdc: "2010849", fromStake: "2010849", fromReserve: "0", lenderLoss: "0", repayTx: COVER_TX },
    ...over,
  });

const gov = { governed: true, operatorId: "acme" };
const hashscan = (tx: string) => `https://hashscan.io/testnet/transaction/${tx}`;

describe("agentLedgerEntry", () => {
  it("a governed settled job: price and the operator's tip share in, each purchase, the lenders' fee and the platform fee out, each line with its proof", () => {
    const e = agentLedgerEntry(settled(), gov)!;
    expect(e).toMatchObject({ entryId: "job_0123456789abcdef", kind: "job", agentId: "research-bot", operatorId: "acme", jobId: "job_0123456789abcdef", at: 1_800_000_500, outcome: "passed", state: "settled" });
    expect(e.lines).toEqual([
      { side: "revenue", kind: "price", amountUsdc: "20000000", tx: SETTLE_TX, url: hashscan(SETTLE_TX) },
      // tip 6 - lenders 10% - reserve 10%
      { side: "revenue", kind: "tip", amountUsdc: "4800000", tx: SETTLE_TX, url: hashscan(SETTLE_TX) },
      { side: "cost", kind: "purchase", amountUsdc: "250000", merchant: MERCHANT, tx: PURCHASE_TX, url: hashscan(PURCHASE_TX) },
      // toLenders 8.1 - the 8 they advanced
      { side: "cost", kind: "lenders_fee", amountUsdc: "100000", tx: SETTLE_TX, url: hashscan(SETTLE_TX) },
      { side: "cost", kind: "platform_fee", amountUsdc: "400000", tx: SETTLE_TX, url: hashscan(SETTLE_TX) },
    ]);
    expect(e).toMatchObject({ revenueUsdc: "24800000", costsUsdc: "750000", netUsdc: "24050000", unproven: [] });
  });

  it("a governed covered job: no revenue; its purchases and the lenders' fee its stake paid (the cover's own event) are the costs", () => {
    const e = agentLedgerEntry(covered(), gov)!;
    expect(e.outcome).toBe("failed");
    expect(e.lines).toEqual([
      { side: "cost", kind: "purchase", amountUsdc: "250000", merchant: MERCHANT, tx: PURCHASE_TX, url: hashscan(PURCHASE_TX) },
      { side: "cost", kind: "lenders_fee", amountUsdc: "10849", tx: COVER_TX, url: hashscan(COVER_TX) },
    ]);
    expect(e).toMatchObject({ revenueUsdc: "0", costsUsdc: "260849", netUsdc: "-260849", unproven: [] });
  });

  it("a cover the reserve or the lenders paid part of: the operator's share is not proven, so the fee is omitted and listed", () => {
    const e = agentLedgerEntry(covered({ cover: { owedUsdc: "2010849", fromStake: "1000000", fromReserve: "1010849", lenderLoss: "0", repayTx: COVER_TX } }), gov)!;
    expect(e.lines.map((l) => l.kind)).toEqual(["purchase"]);
    expect(e.unproven).toEqual([expect.stringMatching(/^lenders' fee: the reserve or the lenders paid part of the cover/)]);
    expect(e.netUsdc).toBe("-250000");
  });

  it("a job attested but never financed (released, no receivable) is an entry with no revenue and no cost", () => {
    const e = agentLedgerEntry(base({ state: "released", failure: "CREDIT_DECLINED", purchases: undefined }), gov)!;
    expect(e).toMatchObject({ outcome: "failed", lines: [], revenueUsdc: "0", costsUsdc: "0", netUsdc: "0", unproven: [] });
  });

  it("a job not finished yet has no entry: financed, released while waiting for its cover or its lookup, settled before its tip step", () => {
    expect(agentLedgerEntry(base({ state: "financed", receivableId: RID }), gov)).toBeUndefined();
    expect(agentLedgerEntry(base({ state: "released", receivableId: RID }), gov)).toBeUndefined();
    expect(agentLedgerEntry(base({ state: "released", financeUnconfirmed: true }), gov)).toBeUndefined();
    expect(agentLedgerEntry(base({ state: "cancelled" }), gov)).toBeUndefined();
    expect(agentLedgerEntry(settled({ tip: undefined, settlement: undefined }), { governed: false, operatorId: "acme" })).toBeUndefined();
  });

  it("a funded job with no purchase on record, or a purchase without its amount, lists the purchases as unproven", () => {
    const none = agentLedgerEntry(settled({ purchases: undefined }), gov)!;
    expect(none.lines.map((l) => l.kind)).toEqual(["price", "tip", "lenders_fee", "platform_fee"]);
    expect(none.unproven).toEqual(["x402 purchases: none recorded for this job"]);
    const partial = agentLedgerEntry(settled({ purchases: [{ spendId: `0x${"03".repeat(32)}`, txId: PURCHASE_TX, at: 1 }] }), gov)!;
    expect(partial.lines.map((l) => l.kind)).not.toContain("purchase");
    expect(partial.unproven).toEqual([`x402 purchase ${PURCHASE_TX}: paid, amount and merchant not recorded`]);
  });

  it("a settlement refused ALREADY_COVERED: the captured card dollars stayed with the platform, nothing is proven for the operator", () => {
    const e = agentLedgerEntry(settled({ settlement: { covered: true }, repayTx: undefined }), gov)!;
    expect(e.lines.map((l) => l.kind)).toEqual(["purchase"]);
    expect(e.unproven).toEqual([expect.stringMatching(/^revenue and cover: a cover paid the lenders before the settlement/)]);
  });

  it("ledger and vault mode: the guarantor's repayment of the price and the tip payout, the lenders' fee unproven", () => {
    const j = settled({ settlement: undefined, repayTx: SETTLE_TX, tipTx: "0.0.9999@1800000600.000000000" });
    const e = agentLedgerEntry(j, { governed: false, operatorId: "acme" })!;
    expect(e.lines).toEqual([
      { side: "revenue", kind: "price", amountUsdc: "20000000", tx: SETTLE_TX, url: hashscan(SETTLE_TX) },
      { side: "revenue", kind: "tip", amountUsdc: "4800000", tx: "0.0.9999@1800000600.000000000", url: hashscan("0.0.9999@1800000600.000000000") },
      { side: "cost", kind: "purchase", amountUsdc: "250000", merchant: MERCHANT, tx: PURCHASE_TX, url: hashscan(PURCHASE_TX) },
    ]);
    expect(e.unproven).toEqual(["lenders' fee and platform fee: ledger and vault mode do not record the repayment's split"]);
    const unpaid = agentLedgerEntry({ ...j, tipTx: undefined }, { governed: false, operatorId: "acme" })!;
    expect(unpaid.unproven).toContain("tip: 4800000 owed to the operator, no payout on record");
  });

  it("the digest is stable for one entry and the HCS message fits one 1024-byte message", () => {
    const e = agentLedgerEntry(settled(), gov)!;
    expect(entryDigest(e)).toBe(entryDigest(structuredClone(e)));
    expect(entryDigest(e)).toMatch(/^0x[0-9a-f]{64}$/);
    const msg = ledgerHcsMessage(e, entryDigest(e), "2027-01-15T08:00:00.000Z");
    expect(msg).toMatchObject({ v: 1, type: "agent_ledger_entry", entryId: e.entryId, agentId: "research-bot", netUsdc: "24050000", digest: entryDigest(e) });
    expect(Buffer.byteLength(JSON.stringify(msg))).toBeLessThanOrEqual(1024);
  });

  it("totals add revenue, costs and net, and count passed and failed jobs", () => {
    const t = ledgerTotals([agentLedgerEntry(settled(), gov)!, agentLedgerEntry(covered(), gov)!]);
    expect(t).toEqual({ revenueUsdc: "24800000", costsUsdc: "1010849", netUsdc: "23789151", jobsPassed: 1, jobsFailed: 1, entriesWithUnproven: 0 });
    expect(ledgerTotals([agentLedgerEntry(settled({ purchases: undefined }), gov)!]).entriesWithUnproven).toBe(1);
  });
});

describe("chargebackLedgerEntry", () => {
  const RESOLVE: Hex = `0x${"d0".repeat(32)}`;
  it("a lost chargeback costs the slashed stake and the debt left, proven by the resolving transaction", () => {
    const j = settled({ chargeback: { status: "lost", claimedUsdc: "26000000", frozenUsdc: "10000000", slashedUsdc: "10000000", shortfallUsdc: "16000000", resolveTx: RESOLVE } });
    const e = chargebackLedgerEntry(j, { operatorId: "acme" })!;
    expect(e).toMatchObject({ entryId: `${j.id}:chargeback`, kind: "chargeback", outcome: "passed", costsUsdc: "26000000", netUsdc: "-26000000", unproven: [] });
    expect(e.lines.map((l) => l.kind)).toEqual(["stake_slashed", "chargeback_debt"]);
  });

  it("none for an open or won chargeback; a loss never recorded on chain is unproven", () => {
    expect(chargebackLedgerEntry(settled({ chargeback: { status: "won", claimedUsdc: "1", frozenUsdc: "1" } }), { operatorId: "acme" })).toBeUndefined();
    const e = chargebackLedgerEntry(settled({ chargeback: { status: "lost", claimedUsdc: "26000000", frozenUsdc: "0", onChain: false } }), { operatorId: "acme" })!;
    expect(e.lines).toEqual([]);
    expect(e.unproven).toEqual([expect.stringMatching(/lost before it was opened on chain/)]);
  });
});

describe("AgentLedger (the agent_ledger table)", () => {
  it("stores an entry once, lists an agent's entries oldest first, and tracks what is published to HCS", () => {
    const ledger = new AgentLedger(CardDb.open());
    const a = agentLedgerEntry(settled(), gov)!;
    const b = agentLedgerEntry(covered({ id: "job_ffffffffffffffff", history: [{ at: 1_800_000_900, event: "covered" }] }), gov)!;
    expect(ledger.put(a)).toBe(true);
    expect(ledger.put({ ...a, netUsdc: "1" })).toBe(false);
    expect(ledger.put(b)).toBe(true);
    expect(ledger.has(a.entryId)).toBe(true);
    expect(ledger.entries("research-bot").map((e) => e.entryId)).toEqual([a.entryId, b.entryId]);
    expect(ledger.entries("research-bot")[0]!.netUsdc).toBe("24050000");
    expect(ledger.entries("other")).toEqual([]);
    expect(ledger.unpublished().map((r) => r.entry.entryId)).toEqual([a.entryId, b.entryId]);
    expect(ledger.unpublished()[0]!.digest).toBe(entryDigest(a));
    ledger.markPublished(a.entryId, { sequenceNumber: 7, txId: "0.0.2@1.2" });
    expect(ledger.unpublished().map((r) => r.entry.entryId)).toEqual([b.entryId]);
    expect(ledger.hcsOf(a.entryId)).toEqual({ sequenceNumber: 7, txId: "0.0.2@1.2" });
  });
});

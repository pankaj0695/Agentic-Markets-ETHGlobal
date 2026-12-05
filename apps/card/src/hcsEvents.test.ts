/** The card job's money events on the HCS audit trail: one message per job and event, safe fields only, under 1024 bytes. */
import { describe, expect, it } from "vitest";
import { CardDb } from "./db.js";
import { CardEventLog, cardEventMessage, CARD_EVENT_TYPES } from "./hcsEvents.js";
import { GOOD, hire, job, rid, setup } from "./test/governedHarness.js";

const RID = `0x${"ab".repeat(32)}` as const;
const TX = `0x${"cd".repeat(32)}` as const;

describe("cardEventMessage", () => {
  it("maps a money event to the MCP server's style: v 1, source card, PascalCase type, receivable id, tx, HashScan link and USDC amounts", () => {
    const m = cardEventMessage({ type: "settled_on_chain", jobId: "job_1", at: 1_800_000_000, fields: { receivableId: RID, txHash: TX, priceUsdc: "20000000", tipUsdc: "6000000", toLenders: "8000000", feeKept: "400000", paymentIntentId: "pi_secret", signers: ["0x1"] } })!;
    expect(m).toEqual({
      v: 1,
      source: "card",
      type: "CardSettled",
      key: "job_1:settled_on_chain",
      id: RID,
      jobId: "job_1",
      at: 1_800_000_000,
      tx: TX,
      hashscan: `https://hashscan.io/testnet/transaction/${TX}`,
      priceUsdc: "20000000",
      tipUsdc: "6000000",
      toLenders: "8000000",
      feeKept: "400000",
    });
    expect(JSON.stringify(m)).not.toMatch(/pi_secret|signers/);
  });

  it("keys a rejection as <jobId>:customer_rejected", () => {
    expect(cardEventMessage({ type: "customerRejected", jobId: "job_1", at: 1, fields: { from: "passed", to: "failed" } }, { receivableId: RID } as never)).toMatchObject({ type: "CardCustomerRejected", key: "job_1:customer_rejected", id: RID });
  });

  it("names every money event and ignores the rest", () => {
    expect(CARD_EVENT_TYPES).toMatchObject({ hold_attested: "CardHoldAttested", customerRejected: "CardCustomerRejected", covered: "CardCovered", operator_suspended: "CardOperatorSuspended" });
    expect(Object.keys(CARD_EVENT_TYPES)).toHaveLength(15);
    expect(cardEventMessage({ type: "error", jobId: "job_1", at: 1, fields: {} })).toBeUndefined();
  });

  it("enriches covered and captured from the job record", () => {
    const covered = cardEventMessage({ type: "covered", jobId: "job_1", at: 1, fields: { from: "released", to: "covered" } }, { receivableId: RID, cover: { owedUsdc: "8000000", fromStake: "8000000", fromReserve: "0", lenderLoss: "0", repayTx: TX } } as never)!;
    expect(covered).toMatchObject({ type: "CardCovered", id: RID, tx: TX, owedUsdc: "8000000", fromStake: "8000000" });
    expect(covered).not.toHaveProperty("from");
    const captured = cardEventMessage({ type: "captured", jobId: "job_1", at: 1, fields: {} }, { receivableId: RID, capturedCents: 2_600 } as never)!;
    expect(captured).toMatchObject({ type: "CardCaptured", capturedUsdc: "26000000" });
  });

  it("drops optional fields, the link first, before a message could exceed 1024 bytes", () => {
    const long = "9".repeat(150);
    const m = cardEventMessage({ type: "settled_on_chain", jobId: "job_1", at: 1, fields: { receivableId: RID, txHash: TX, priceUsdc: long, tipUsdc: long, toLenders: long, feeKept: long, lenderTip: long, reserveIn: long } })!;
    expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThanOrEqual(1024);
    expect(m).not.toHaveProperty("hashscan");
    expect(m).toMatchObject({ type: "CardSettled", id: RID, jobId: "job_1", key: "job_1:settled_on_chain" });
  });
});

describe("CardEventLog", () => {
  it("keeps each job's event once and records its publication", () => {
    const log = new CardEventLog(CardDb.open());
    const m = cardEventMessage({ type: "funded", jobId: "job_1", at: 5, fields: { receivableId: RID, fundedUsdc: "8000000" } })!;
    expect(log.put(m)).toBe(true);
    expect(log.put({ ...m, fundedUsdc: "1" })).toBe(false);
    expect(log.unpublished().map((u) => u.key)).toEqual(["job_1:funded"]);
    log.markPublished("job_1:funded", { sequenceNumber: 9, txId: "0.0.2@1.1" }, 7);
    expect(log.forJob("job_1")).toEqual([{ type: "CardFunded", sequence: 9, publishedAt: 7 }]);
    expect(log.unpublished()).toEqual([]);
  });
});

describe("the card's money events in the service", () => {
  it("a settled governed job publishes its money events to HCS once each, and the audit view lists them", async () => {
    const h = setup();
    const { jobId, pi } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    await h.service.accept(jobId, 5);
    await h.service.sweep();
    await h.service.sweep();
    const types = h.hcs.messages.filter((m) => m.jobId === jobId && String(m.type).startsWith("Card")).map((m) => m.type);
    expect(types).toEqual(["CardHoldAttested", "CardFunded", "CardStakeLocked", "CardCaptured", "CardSettled", "CardStakeReleased", "CardHoldClosed"]);
    expect(new Set(h.hcs.messages.filter((m) => m.jobId === jobId && String(m.type).startsWith("Card")).map((m) => m.id))).toEqual(new Set([rid(h, pi)]));
    expect(JSON.stringify(h.hcs.messages)).not.toMatch(/pi_\d|fp_card/);
    const view = h.service.auditView(jobId).hcs!;
    expect(view.map((e) => e.type)).toEqual(types);
    expect(view.every((e) => e.sequence !== undefined && e.publishedAt !== undefined)).toBe(true);
    expect(job(h, jobId).state).toBe("settled");
  });

  it("an HCS outage never fails a job; the events are published by a later sweep", async () => {
    const h = setup();
    h.hcs.fail = 99;
    const { jobId } = await hire(h);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
    expect(h.service.auditView(jobId).hcs!.every((e) => e.sequence === undefined)).toBe(true);
    h.hcs.fail = 0;
    h.clock.advance(61);
    await h.service.sweep();
    expect(h.hcs.messages.filter((m) => m.jobId === jobId && String(m.type).startsWith("Card")).map((m) => m.type)).toEqual(["CardHoldAttested", "CardFunded", "CardStakeLocked"]);
  });
});

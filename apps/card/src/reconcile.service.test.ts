/** Reconciliation in the service: a report a day from the sweep, audited, published to HCS once, served publicly. */
import request from "supertest";
import { describe, expect, it } from "vitest";
import { reportDigest } from "./reconcile.js";
import { createCardApp } from "./server.js";
import { DAY, GOOD, audited, hire, setup } from "./test/governedHarness.js";

describe("reconciliation in the sweep", () => {
  it("writes a report on the first sweep and then once a day, audits it, publishes its digest to HCS, and serves the latest", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    await h.service.accept(jobId, 5);
    await h.service.sweep();
    const first = h.service.latestReport();
    expect(first).toMatchObject({ mode: "governed", ok: true, mismatches: [], obligations: { openJobs: 0 } });
    expect(first.jobs).toEqual([expect.objectContaining({ jobId, stripeReceivedUsdc: "26000000", settledUsdc: "26000000" })]);
    const { digest, hcs, ...report } = first;
    expect(digest).toBe(reportDigest(report));
    expect(hcs).toEqual({ sequenceNumber: expect.any(Number), txId: expect.any(String) });
    expect(h.hcs.messages.filter((m) => m.type === "card_reconciliation")).toEqual([expect.objectContaining({ digest, ok: true })]);
    expect(audited(h, "card_reconciliation")).toHaveLength(1);
    await h.service.sweep();
    expect(audited(h, "card_reconciliation")).toHaveLength(1);
    h.clock.advance(DAY);
    await h.service.sweep();
    expect(audited(h, "card_reconciliation")).toHaveLength(2);

    const app = createCardApp({ service: h.service, stripe: h.stripe, config: h.config, now: () => 1_800_000_000_000 });
    const res = await request(app).get("/audit/reserves");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ at: h.clock.now(), ok: true, digest: expect.stringMatching(/^0x/) });
  });

  it("a mismatch writes one reconciliation_mismatch audit line", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    h.gov.refuse["SettlementVault.settle"] = { reason: "FLOAT_TOO_LOW", times: 99 };
    await h.service.accept(jobId, 5);
    h.clock.advance(2 * 3_600);
    await h.service.sweep();
    expect(h.service.latestReport()).toMatchObject({ ok: false, mismatches: [expect.objectContaining({ jobId, kind: "missing_settlement" })] });
    expect(audited(h, "reconciliation_mismatch")).toHaveLength(1);
  });

  it("without a report GET /audit/reserves is 404", async () => {
    const h = setup();
    const app = createCardApp({ service: h.service, stripe: h.stripe, config: h.config, now: () => 1_800_000_000_000 });
    expect((await request(app).get("/audit/reserves")).status).toBe(404);
  });
});

/** The agent ledger in the service: purchases recorded, one entry per finished job, published to HCS once, served publicly. */
import request from "supertest";
import { describe, expect, it } from "vitest";
import { entryDigest } from "./agentLedger.js";
import { createCardApp } from "./server.js";
import { GOOD, agent, audited, hire, job, setup, type H } from "./test/governedHarness.js";

const SPEND = `0x${"0a".repeat(32)}` as const;
const PURCHASE_TX = "0.0.5005@1800000100.000000001";

async function settledJob(h: H) {
  const r = await hire(h);
  await h.service.recordPurchase(r.jobId, { spendId: SPEND, txId: PURCHASE_TX, merchant: "0.0.4004", amountUsdc: "250000" });
  await h.service.deliver(r.jobId, GOOD);
  await h.service.accept(r.jobId, 5);
  return r;
}

describe("purchases on the job record", () => {
  it("records each purchase once by spend id, completing an uncommitted one when its amount is known", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    await h.service.recordPurchase(jobId, { spendId: SPEND, txId: PURCHASE_TX });
    await h.service.recordPurchase(jobId, { spendId: SPEND.toUpperCase().replace("0X", "0x") as `0x${string}`, txId: PURCHASE_TX, merchant: "0.0.4004", amountUsdc: "250000" });
    expect(job(h, jobId).purchases).toEqual([{ spendId: SPEND, txId: PURCHASE_TX, merchant: "0.0.4004", amountUsdc: "250000", at: expect.any(Number) }]);
  });
});

describe("the agent ledger in the sweep", () => {
  it("writes one entry per finished job, audits it once and publishes it to HCS once", async () => {
    const h = setup();
    const { jobId } = await settledJob(h);
    await h.service.sweep();
    await h.service.sweep();
    const view = h.service.agentLedger(agent.id);
    expect(view.entries).toHaveLength(1);
    const e = view.entries[0]!;
    expect(e).toMatchObject({ jobId, outcome: "passed", revenueUsdc: "24800000", netUsdc: "24150000" });
    expect(e.lines.map((l) => l.kind)).toEqual(["price", "tip", "purchase", "platform_fee"]);
    expect(e.hcs).toEqual({ sequenceNumber: expect.any(Number), txId: expect.any(String) });
    const { hcs: _hcs, digest, ...stored } = e;
    expect(digest).toBe(entryDigest(stored));
    expect(view.totals).toEqual({ revenueUsdc: "24800000", costsUsdc: "650000", netUsdc: "24150000", jobsPassed: 1, jobsFailed: 0, entriesWithUnproven: 0 });
    expect(audited(h, "agent_ledger_entry")).toEqual([expect.objectContaining({ jobId, fields: expect.objectContaining({ digest, netUsdc: "24150000" }) })]);
    expect(h.hcs.messages.filter((m) => m.type === "agent_ledger_entry")).toEqual([expect.objectContaining({ type: "agent_ledger_entry", jobId, digest })]);
  });

  it("an HCS outage leaves the entry unpublished; a sweep after the topic's lag window publishes it", async () => {
    const h = setup();
    await settledJob(h);
    h.hcs.fail = 1;
    await h.service.sweep();
    expect(h.service.agentLedger(agent.id).entries[0]!.hcs).toBeUndefined();
    await h.service.sweep(); // within the lag window: it looks, finds nothing, and waits
    expect(h.service.agentLedger(agent.id).entries[0]!.hcs).toBeUndefined();
    h.clock.advance(61);
    await h.service.sweep();
    expect(h.service.agentLedger(agent.id).entries[0]!.hcs).toBeDefined();
    expect(h.hcs.messages.filter((m) => m.type === "agent_ledger_entry")).toHaveLength(1);
  });

  it("a message that reached the topic with its answer lost is found there, never sent twice (S3 review M-3)", async () => {
    const h = setup();
    await settledJob(h);
    h.hcs.loseReceipt = 1;
    await h.service.sweep();
    h.clock.advance(3_600);
    await h.service.sweep();
    expect(h.hcs.messages.filter((m) => m.type === "agent_ledger_entry")).toHaveLength(1);
    expect(h.service.agentLedger(agent.id).entries[0]!.hcs).toEqual({ sequenceNumber: expect.any(Number), txId: expect.any(String) });
    expect(h.hcs.messages[0]).toMatchObject({ source: "card" });
  });

  it("a covered job and a job never financed are failed entries; an unfinished job has none", async () => {
    const h = setup();
    const funded = await hire(h);
    h.credit.decline = ["NO_ELIGIBLE_LIQUIDITY"];
    const unfunded = await hire(h);
    await h.service.sweep();
    const entries = h.service.agentLedger(agent.id).entries;
    expect(entries.map((e) => [e.jobId, e.outcome, e.netUsdc])).toEqual([[unfunded.jobId, "failed", "0"]]);
    expect(job(h, funded.jobId).state).toBe("financed");
  });

  it("GET /audit/agents/:id/ledger serves the entries and totals; an unknown agent is 404", async () => {
    const h = setup();
    await settledJob(h);
    await h.service.sweep();
    const app = createCardApp({ service: h.service, stripe: h.stripe, config: h.config, now: () => 1_800_000_000_000 });
    const res = await request(app).get(`/audit/agents/${agent.id}/ledger`);
    expect(res.status).toBe(200);
    expect(res.body.agentId).toBe(agent.id);
    expect(res.body.totals.jobsPassed).toBe(1);
    expect(res.body.entries[0].lines[0]).toMatchObject({ kind: "price", url: expect.stringMatching(/^https:\/\/hashscan\.io\/testnet\/transaction\//) });
    expect((await request(app).get("/audit/agents/nobody/ledger")).status).toBe(404);
  });
});

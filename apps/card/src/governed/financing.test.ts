/**
 * Financing-only mode (`SettlementVault.VERDICTS()` is zero): nobody judges the work. A delivery makes the job
 * `passed` at once; the customer accepts (capture, settle) or rejects (hold cancelled, void, cover from the operator's
 * stake); silence until `acceptBy` is acceptance. The operator must be staked for the advance (plus the lock buffer),
 * and a capture the float cannot settle yet is noted on chain so the operator's stake is shielded.
 */
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createCardApp } from "../server.js";
import { BRIEF, DAY, GOOD, TOKEN_ACME, agent, audited, events, expectJobError, hire, job, rid, seller, setup, type H } from "../test/governedHarness.js";

const fin = (o: { stake?: bigint } = {}) => setup({ financingOnly: true, stake: o.stake ?? 40_000_000n, allowance: 60_000_000n });
const appOf = (h: H) => createCardApp({ service: h.service, stripe: h.stripe, config: h.config, now: () => 1_800_000_000_000 });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

describe("financing-only mode: delivery, accept, reject", () => {
  it("a delivery makes the job passed at once; no evaluator is asked and no evaluation is recorded", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    expect(job(h, jobId).state).toBe("passed");
    expect(job(h, jobId).evaluation).toBeUndefined();
    expect(job(h, jobId).verdict).toBeUndefined();
    expect(h.gov.asked.some((a) => a.role !== "attestors")).toBe(false);
    expect(events(h, jobId).slice(-2)).toEqual(["delivered", "evaluatedPass"]);
  });

  it("an external operator's delivery needs no Delivery signature", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    const res = await request(appOf(h)).post(`/jobs/${jobId}/deliver`).set(bearer(TOKEN_ACME)).send({ text: GOOD });
    expect(res.status).toBe(200);
    expect(res.body.state).toBe("passed");
  });

  it("accept captures and settles through the SettlementVault", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    await h.service.accept(jobId, 5);
    expect(job(h, jobId)).toMatchObject({ state: "settled", capturedCents: 2_600 });
  });

  it("silence until acceptBy is acceptance, with no verdict to wait for", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    h.clock.advance(3_600 + DAY + 1);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "settled", rating: null, capturedCents: 2_000 });
  });

  it("POST /jobs/:id/reject fails a passed job (CUSTOMER_REJECTED): hold cancelled, voided, covered from the operator's stake", async () => {
    const h = fin();
    const { jobId, pi, token } = await hire(h);
    expect((await request(appOf(h)).post(`/jobs/${jobId}/reject`).set(bearer(token)).send({})).status).toBe(409); // financed, not passed
    await h.service.deliver(jobId, GOOD);
    expect((await request(appOf(h)).post(`/jobs/${jobId}/reject`).send({})).status).toBe(401);
    const res = await request(appOf(h)).post(`/jobs/${jobId}/reject`).set(bearer(token)).send({});
    expect(res.status).toBe(200);
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "covered", failure: "CUSTOMER_REJECTED", rejected: { at: expect.any(Number) }, holdVoided: expect.any(Object) });
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    expect(j.cover).toMatchObject({ owedUsdc: "8000000", fromStake: "8000000" });
    expect(audited(h, "customerRejected")).toHaveLength(1);
    expect(res.body.rejected).toEqual({ at: j.rejected!.at });
    expect(h.service.auditView(jobId).rejected).toEqual({ at: j.rejected!.at });
  });

  it("disputes do not exist in this mode (VERDICTS_OFF), and the verdict mode refuses reject", async () => {
    const h = fin();
    const { jobId, token } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    const res = await request(appOf(h)).post(`/jobs/${jobId}/dispute`).set(bearer(token));
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("VERDICTS_OFF");
    const v = setup();
    const other = await hire(v);
    await v.service.deliver(other.jobId, GOOD);
    await expectJobError(v.service.reject(other.jobId), "VERDICTS_ON", 404);
  });
});

describe("financing-only mode: lenders backed by stake", () => {
  it("refuses a job whose operator's free stake is below the largest advance plus the lock buffer (OPERATOR_UNDER_STAKED)", async () => {
    // 20 USDC price: 80% advance x 1.10 buffer = 17.6 USDC
    await expectJobError(fin({ stake: 17_599_999n }).service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 }), "OPERATOR_UNDER_STAKED", 409);
    await fin({ stake: 17_600_000n }).service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
  });

  it("the guarantor's check uses the same figure, counting the seller's funded jobs still waiting for their lock", async () => {
    const h = fin({ stake: 20_000_000n });
    const created = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
    h.stake.stakes.set(seller.toLowerCase(), 17_000_000n);
    await h.service.onCardEvent(h.stripe.placeHold(created.jobId, { amountCents: 2_000, captureBefore: 1_800_000_000 + 7 * DAY, fingerprint: "fp_b" }));
    await h.service.idle();
    expect(job(h, created.jobId).receivableId).toBeUndefined();
    expect(job(h, created.jobId).history.at(-1)!.detail).toMatch(/OPERATOR_UNDER_STAKED/);
  });
});

describe("financing-only mode: GET /operator/stake", () => {
  it("shows the operator its vault position and, per agent, the free stake one job needs; it needs the operator's token", async () => {
    const h = fin();
    const res = await request(appOf(h)).get("/operator/stake").set(bearer(TOKEN_ACME));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      operatorId: "acme",
      operator: seller,
      minLockUsdc: "1000000",
      stakeUsdc: "40000000",
      freeUsdc: "40000000",
      debtUsdc: "0",
      locks: 0,
      frozenUsdc: "0",
      allowanceUsdc: "60000000",
      lockBufferBps: "1000",
      withdrawHoldSec: 7 * DAY,
      // 20 USDC price: 80% advance x 1.10 buffer
      agents: [{ agentId: agent.id, priceCents: 2_000, requiredFreeUsdc: "17600000" }],
    });
    const { token } = await hire(h);
    for (const auth of [undefined, "Bearer wrong", `Bearer ${token}`]) {
      const r = request(appOf(h)).get("/operator/stake");
      if (auth) r.set("Authorization", auth);
      expect((await r).status).toBe(401);
    }
  });

  it("an open job's lock lowers the free stake, and an agent the rest cannot back says so (OPERATOR_UNDER_STAKED)", async () => {
    const h = fin({ stake: 20_000_000n });
    await hire(h);
    const res = await request(appOf(h)).get("/operator/stake").set(bearer(TOKEN_ACME));
    expect(res.body.locks).toBe(1);
    expect(BigInt(res.body.freeUsdc)).toBeLessThan(17_600_000n);
    expect(res.body.agents).toEqual([expect.objectContaining({ agentId: agent.id, refusal: "OPERATOR_UNDER_STAKED" })]);
  });

  it("shows a withdrawal request with the time it can be taken", async () => {
    const h = fin();
    h.stake.withdrawRequests.set(seller.toLowerCase(), { amount: 5_000_000n, availableAt: 1_800_600_000n });
    const res = await request(appOf(h)).get("/operator/stake").set(bearer(TOKEN_ACME));
    expect(res.body.withdrawRequest).toEqual({ amountUsdc: "5000000", availableAt: 1_800_600_000 });
  });

  it("a vault that cannot be read is 503 STAKE_UNAVAILABLE, and the read failure is logged", async () => {
    const h = fin();
    h.stake.errors.position = 1;
    const res = await request(appOf(h)).get("/operator/stake").set(bearer(TOKEN_ACME));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: "STAKE_UNAVAILABLE" });
    expect(h.logs.some((l) => l.line === "card operator: stake position read failed")).toBe(true);
  });
});

describe("financing-only mode: the captured shield", () => {
  it("a settlement the float cannot pay yet notes the attested capture once on chain, then settles when the float allows", async () => {
    const h = fin();
    const { jobId, pi } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    h.gov.refuse["SettlementVault.settle"] = { reason: "FLOAT_TOO_LOW", times: 2 };
    await h.service.accept(jobId, 5);
    expect(job(h, jobId).state).toBe("captured");
    expect(h.gov.notedRows.has(rid(h, pi).toLowerCase())).toBe(true);
    expect(job(h, jobId).captureNoted).toEqual({ tx: expect.stringMatching(/^0x/) });
    expect(audited(h, "capture_noted")).toHaveLength(1);
    await h.service.sweep();
    expect(h.gov.writes.filter((w) => w === "SettlementVault.noteCapture")).toHaveLength(1);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("settled");
  });

  it("GET /audit/stack says verdicts are not required and shows the lock buffer and the withdrawal hold", async () => {
    const res = await request(appOf(fin())).get("/audit/stack");
    expect(res.body).toMatchObject({ verdictsRequired: false, lockBufferBps: "1000", withdrawHoldSec: 7 * DAY });
  });
});

describe("financing-only mode: review fixes (RB I1, I2, M1, M3, M4, M5)", () => {
  it("two jobs created together for stake that backs one: the second is refused at creation (I1)", async () => {
    const h = fin({ stake: 20_000_000n }); // backs one 17.6 USDC job
    const results = await Promise.allSettled([
      h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 }),
      h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "OPERATOR_UNDER_STAKED", status: 409 });
  });

  it("an unfinanced job's coming lock counts with the lock buffer (M1)", async () => {
    // 35 USDC: one job needs 17.6; a second is refused because the first's lock (16 x 1.1) leaves 17.4
    const h = fin({ stake: 35_000_000n });
    await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
    await expectJobError(h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 }), "OPERATOR_UNDER_STAKED", 409);
  });

  it("after acceptBy a reject is refused (ACCEPT_WINDOW_CLOSED): silence was already acceptance (I2)", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    h.clock.advance(3_600 + DAY + 1);
    await expectJobError(h.service.reject(jobId), "ACCEPT_WINDOW_CLOSED", 409);
  });

  it("a repeated reject answers the job's view (idempotent), and the route is rate-limited (M3, M4)", async () => {
    const h = fin();
    const { jobId, token } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    const app = appOf(h);
    expect((await request(app).post(`/jobs/${jobId}/reject`).set(bearer(token)).send({})).status).toBe(200);
    const again = await request(app).post(`/jobs/${jobId}/reject`).set(bearer(token)).send({});
    expect(again.status).toBe(200);
    expect(again.body.failure).toBe("CUSTOMER_REJECTED");
    for (let i = 0; i < 8; i++) await request(app).post(`/jobs/${jobId}/reject`).set(bearer(token)).send({});
    expect((await request(app).post(`/jobs/${jobId}/reject`).set(bearer(token)).send({})).status).toBe(429);
  });

  it("noteCapture stops after 5 failures with one audit line (M5)", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    h.gov.refuse["SettlementVault.settle"] = { reason: "FLOAT_TOO_LOW", times: 99 };
    h.gov.refuse["SettlementVault.noteCapture"] = { reason: "QUORUM_NOT_MET", times: 99 };
    await h.service.accept(jobId, 5);
    for (let i = 0; i < 7; i++) await h.service.sweep();
    expect(h.gov.writes.filter((w) => w === "SettlementVault.noteCapture")).toHaveLength(5);
    expect(audited(h, "capture_note_failed")).toHaveLength(1);
    expect(job(h, jobId).state).toBe("captured");
  });
});

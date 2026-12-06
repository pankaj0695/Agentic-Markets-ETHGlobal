/**
 * Pay to unlock and reputation on both sides (financing-only mode). The customer sees a preview and the hash of the
 * delivered work; the full text unlocks once the card is charged, so a rejected job leaves the customer without the
 * work. Each card has a record (decided, accepted, rejected, chargebacks), and an operator may set rules for its agent
 * that refuse a card at the hold, before anything is financed. The platform applies the rules; it never judges work.
 */
import request from "supertest";
import { keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { CustomerRules } from "@credeth/engine";
import { createCardApp } from "./server.js";
import { GOOD, TOKEN_ACME, agent, hire, job, setup, type H } from "./test/governedHarness.js";

const LONG = `Research report: USDC on Hedera\n\n${"Hedera settles stablecoin payments in seconds with predictable fees. ".repeat(20)}\n\nSources:\n- https://example.com/hedera-usdc`;
const fin = (o: { rules?: CustomerRules } = {}) => setup({ financingOnly: true, stake: 400_000_000n, allowance: 600_000_000n, ...(o.rules ? { agent: { customerRules: o.rules } } : {}) });
const appOf = (h: H) => createCardApp({ service: h.service, stripe: h.stripe, config: h.config, now: () => 1_800_000_000_000 });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

async function accepted(h: H, fingerprint?: string) {
  const j = await hire(h, fingerprint ? { fingerprint } : {});
  await h.service.deliver(j.jobId, GOOD);
  await h.service.accept(j.jobId, 5);
  return j;
}

async function rejected(h: H, fingerprint?: string) {
  const j = await hire(h, fingerprint ? { fingerprint } : {});
  await h.service.deliver(j.jobId, GOOD);
  await h.service.reject(j.jobId);
  return j;
}

describe("pay to unlock", () => {
  it("before the card is charged the customer sees a preview, the hash and the length, never the full text", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, LONG);
    const v = h.service.view(jobId);
    expect(v.state).toBe("passed");
    expect(v.deliverable).toEqual({ preview: expect.any(String), hash: keccak256(toHex(LONG)), chars: LONG.length, unlocked: false });
    expect(LONG.startsWith(v.deliverable!.preview.replace(/…$/, ""))).toBe(true);
    expect(v.deliverable!.preview.length).toBeLessThan(LONG.length / 2);
    expect(JSON.stringify(v)).not.toContain(LONG.slice(-60));
  });

  it("once the card is charged the full text unlocks, and it matches the hash committed at delivery", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, LONG);
    await h.service.accept(jobId, 5);
    const v = h.service.view(jobId);
    expect(v.state).toBe("settled");
    expect(v.deliverable).toMatchObject({ text: LONG, unlocked: true, hash: keccak256(toHex(LONG)) });
  });

  it("silence until the deadline captures the card and unlocks the work", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, LONG);
    h.clock.advance(3_600 + 86_400 + 1);
    await h.service.sweep();
    expect(h.service.view(jobId).deliverable).toMatchObject({ text: LONG, unlocked: true });
  });

  it("a rejected job keeps only the preview: the customer never gets the work", async () => {
    const h = fin();
    const { jobId, token } = await hire(h);
    await h.service.deliver(jobId, LONG);
    const res = await request(appOf(h)).post(`/jobs/${jobId}/reject`).set(bearer(token)).send({});
    expect(res.status).toBe(200);
    expect(res.body.state).toBe("covered");
    expect(res.body.deliverable).toMatchObject({ unlocked: false, hash: keccak256(toHex(LONG)) });
    expect(res.body.deliverable.text).toBeUndefined();
    const again = await request(appOf(h)).get(`/jobs/${jobId}`).set(bearer(token));
    expect(again.body.deliverable.text).toBeUndefined();
  });

  it("an operator may send its own preview with the delivery, at most 2,000 characters", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    const tooLong = await request(appOf(h)).post(`/jobs/${jobId}/deliver`).set(bearer(TOKEN_ACME)).send({ text: LONG, preview: "x".repeat(2_001) });
    expect(tooLong.status).toBe(400);
    const res = await request(appOf(h)).post(`/jobs/${jobId}/deliver`).set(bearer(TOKEN_ACME)).send({ text: LONG, preview: "Three sections: fees, speed, adoption. Sample: Hedera settles in seconds." });
    expect(res.status).toBe(200);
    expect(h.service.view(jobId).deliverable).toMatchObject({ preview: "Three sections: fees, speed, adoption. Sample: Hedera settles in seconds.", unlocked: false });
  });

  it("the operator's view and the public audit view still never carry the deliverable", async () => {
    const h = fin();
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, LONG);
    expect(JSON.stringify(h.service.operatorJobs("acme"))).not.toContain("Hedera settles");
    expect(JSON.stringify(h.service.auditView(jobId))).not.toContain("Hedera settles");
  });
});

describe("the customer's record", () => {
  it("counts each card's decided jobs: accepted (with silence), rejected and chargebacks", async () => {
    const h = fin();
    await accepted(h);
    const last = await rejected(h);
    expect(h.service.view(last.jobId).customerRecord).toEqual({ decided: 2, accepted: 1, rejected: 1, chargebacks: 0 });
    const other = await hire(h, { fingerprint: "fp_card_2" });
    expect(h.service.view(other.jobId).customerRecord).toEqual({ decided: 0, accepted: 0, rejected: 0, chargebacks: 0 });
  });

  it("the operator sees the record of each job's card, never the card itself", async () => {
    const h = fin();
    await rejected(h);
    const open = await hire(h);
    const mine = h.service.operatorJobs("acme").find((j) => j.id === open.jobId)!;
    expect(mine.customer).toEqual({ decided: 1, accepted: 0, rejected: 1, chargebacks: 0 });
    expect(JSON.stringify(mine)).not.toContain("fp_card_1");
  });

  it("the catalogue shows each agent's own record and rules", async () => {
    const h = fin({ rules: { maxRejects: { rejects: 2, ofLast: 5 } } });
    await accepted(h);
    await rejected(h);
    const res = await request(appOf(h)).get("/agents");
    expect(res.body[0]).toMatchObject({ id: agent.id, record: { decided: 2, accepted: 1, rejected: 1 }, customerRules: { maxRejects: { rejects: 2, ofLast: 5 } } });
  });
});

describe("the operator's rules for its agent", () => {
  it("a card over the reject rule is refused at the hold: nothing is financed and the hold is released", async () => {
    const h = fin({ rules: { maxRejects: { rejects: 1, ofLast: 5 } } });
    await rejected(h);
    const { jobId, pi } = await hire(h);
    expect(job(h, jobId)).toMatchObject({ state: "cancelled", failure: "CUSTOMER_REJECTS_TOO_MANY" });
    expect(job(h, jobId).fundedUsdc).toBeUndefined();
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    const fresh = await hire(h, { fingerprint: "fp_card_2" });
    expect(job(h, fresh.jobId).state).toBe("financed");
  });

  it("a first-time card is limited to the operator's new-customer cap", async () => {
    const h = fin({ rules: { newCustomerMaxCents: 2_000 } });
    const first = await hire(h); // holds 2,600
    expect(job(h, first.jobId)).toMatchObject({ state: "cancelled", failure: "NEW_CUSTOMER_LIMIT" });
  });

  it("GET and PUT /operator/agents/:id/rules: the operator's token sets rules for its own agents, which apply to the next hold", async () => {
    const h = fin();
    const app = appOf(h);
    expect((await request(app).get(`/operator/agents/${agent.id}/rules`)).status).toBe(401);
    expect((await request(app).get(`/operator/agents/${agent.id}/rules`).set(bearer(TOKEN_ACME))).body).toEqual({ agentId: agent.id, rules: {} });
    expect((await request(app).put(`/operator/agents/${agent.id}/rules`).set(bearer(TOKEN_ACME)).send({ maxRejects: { rejects: 6, ofLast: 5 } })).status).toBe(400);
    expect((await request(app).put("/operator/agents/someone-else/rules").set(bearer(TOKEN_ACME)).send({})).status).toBe(404);
    const put = await request(app).put(`/operator/agents/${agent.id}/rules`).set(bearer(TOKEN_ACME)).send({ maxRejects: { rejects: 1, ofLast: 3 } });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ agentId: agent.id, rules: { maxRejects: { rejects: 1, ofLast: 3 } } });
    expect(h.audits.some((a) => a.type === "agent_rules_set")).toBe(true);
    await rejected(h);
    const { jobId } = await hire(h);
    expect(job(h, jobId).failure).toBe("CUSTOMER_REJECTS_TOO_MANY");
    // An empty body clears the rules.
    await request(app).put(`/operator/agents/${agent.id}/rules`).set(bearer(TOKEN_ACME)).send({});
    const after = await hire(h);
    expect(job(h, after.jobId).state).toBe("financed");
  });

  it("GET /operator/agents lists only the operator's own agents, with their rules and record", async () => {
    const h = fin({ rules: { maxChargebacks: 2 } });
    await rejected(h);
    const res = await request(appOf(h)).get("/operator/agents").set(bearer(TOKEN_ACME));
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ agentId: agent.id, name: agent.name, priceCents: agent.priceCents, rules: { maxChargebacks: 2 }, record: { decided: 1, accepted: 0, rejected: 1 } }]);
    expect((await request(appOf(h)).get("/operator/agents")).status).toBe(401);
  });

  it("rules set by the operator outlive the process: they are kept in the card database", async () => {
    const h = fin();
    h.service.setAgentRules("acme", agent.id, { maxChargebacks: 1 });
    expect(h.store.db.agentRules(agent.id)).toEqual({ maxChargebacks: 1 });
  });
});

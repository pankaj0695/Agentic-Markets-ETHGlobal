/** The HTTP routes governed mode adds or changes: `POST /jobs/:id/dispute` and the delivery's `deliverySignature`. */
import { cardTypedData, verdictsDomain } from "@casheth/shared";
import request from "supertest";
import { keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import { createCardApp } from "../server.js";
import { STACK } from "../test/governedFakes.js";
import { GOOD, TOKEN_ACME, hire, job, rid, sellerAccount, setup } from "../test/governedHarness.js";

const appOf = (h: ReturnType<typeof setup>) =>
  createCardApp({ service: h.service, stripe: h.stripe, config: h.config, now: () => 1_800_000_000_000 });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

describe("governed routes", () => {
  it("POST /jobs/:id/deliver needs deliverySignature from an external operator, and takes the seller's", async () => {
    const h = setup();
    const app = appOf(h);
    const { jobId, pi } = await hire(h);
    const url = `/jobs/${jobId}/deliver`;
    const missing = await request(app).post(url).set(bearer(TOKEN_ACME)).send({ text: GOOD });
    expect(missing.status).toBe(422);
    expect(missing.body.error).toBe("DELIVERY_NOT_SIGNED");
    expect((await request(app).post(url).set(bearer(TOKEN_ACME)).send({ text: GOOD, deliverySignature: "0x12" })).status).toBe(400);
    const deliverySignature = await sellerAccount.signTypedData(cardTypedData("Delivery", verdictsDomain(STACK.verdictRegistry, 296), { id: rid(h, pi), deliverableHash: keccak256(toHex(GOOD)) }) as never);
    const ok = await request(app).post(url).set(bearer(TOKEN_ACME)).send({ text: GOOD, deliverySignature });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ state: "passed", verdict: "pass" });
  });

  it("POST /jobs/:id/dispute: the customer's token disputes, the operator's is told what to send, anything else is 401", async () => {
    const h = setup();
    const app = appOf(h);
    const { jobId, token } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    const url = `/jobs/${jobId}/dispute`;
    expect((await request(app).post(url)).status).toBe(401);
    expect((await request(app).post(url).set(bearer("not-a-token-at-all-0123456789"))).status).toBe(401);
    const op = await request(app).post(url).set(bearer(TOKEN_ACME));
    expect(op.status).toBe(409);
    expect(op.body.error).toBe("BAD_STATE");
    const res = await request(app).post(url).set(bearer(token));
    expect(res.status).toBe(200);
    expect(res.body.state).toBe("passed");
    expect(job(h, jobId).dispute?.status).toBe("open");
    const again = await request(app).post(url).set(bearer(token));
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("ALREADY_DISPUTED");
    const accept = await request(app).post(`/jobs/${jobId}/accept`).set(bearer(token)).send({ rating: 5 });
    expect(accept.status).toBe(409);
    expect(accept.body.error).toBe("DISPUTE_OPEN");
  });

  it("GET /audit/stack publishes the stack's addresses", async () => {
    const h = setup();
    const res = await request(appOf(h)).get("/audit/stack");
    expect(res.status).toBe(200);
    expect(res.body).toEqual(STACK);
  });
});

describe("the dispute route's rate limit", () => {
  it("answers 429 after 10 calls a minute from one client, wrong tokens included", async () => {
    const h = setup();
    const app = appOf(h);
    for (let i = 0; i < 10; i++) expect((await request(app).post("/jobs/job_x/dispute").set(bearer("wrong-token-0123456789-abcdef"))).status).toBe(401);
    expect((await request(app).post("/jobs/job_x/dispute").set(bearer("wrong-token-0123456789-abcdef"))).status).toBe(429);
  });
});

import type { Address } from "viem";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { AgentOffer, CardConfig } from "./config.js";
import { ReserveLedger } from "./reserve.js";
import { createCardApp } from "./server.js";
import { JobError, JobService } from "./service.js";
import { JobStore } from "./store.js";
import { FakeCredit, FakePayout, FakeStripe, FakeWorker } from "./test/fakes.js";

const T0 = 1_800_000_000;
const DAY = 86_400;
const seller: Address = "0x1111111111111111111111111111111111111111";
const agent: AgentOffer = {
  id: "research-bot",
  name: "Research Bot",
  description: "researches things",
  seller,
  priceCents: 2_000,
  maxDurationSec: 3_600,
  criteria: { minChars: 40, minSources: 1, mustInclude: ["hedera"] },
  operatorToken: "operator-token-0123456789abcdef",
  stakeUsdc: "0",
};
const other: AgentOffer = { ...agent, id: "other-bot", operatorToken: "other-operator-token-0123456789" };
const GOOD = "A report on Hedera stablecoin payments, see https://example.com/hedera-usdc for details.";
const BRIEF = "Summarise USDC payments on Hedera";
const ORIGIN = "https://app.test";
const SIG = "test-signature";

function setup() {
  const config: CardConfig = {
    port: 0,
    dbFile: ":memory:",
    dataFile: "unused.json",
    publicUrl: ORIGIN,
    corsOrigins: [ORIGIN],
    reserveUsdc: "0",
    agents: [agent, other],
  };
  const store = new JobStore();
  const stripe = new FakeStripe();
  const reserve = new ReserveLedger(undefined, { reserveUsdc: 50_000_000n, stakes: { [seller]: 3_000_000n } }, { now: () => T0 });
  let seq = 0;
  const worker = new FakeWorker();
  const credit = new FakeCredit();
  const service = new JobService({
    config,
    store,
    stripe,
    credit,
    reserve,
    worker,
    payout: new FakePayout(),
    now: () => T0,
    randomBytes: (n) => Buffer.alloc(n, ++seq),
  });
  const app = createCardApp({ service, stripe, config, log: () => {} });
  return { app, service, stripe, worker, config, credit };
}
type H = ReturnType<typeof setup>;

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function create(h: H, agentId = "research-bot") {
  const res = await request(h.app).post("/jobs").send({ agentId, brief: BRIEF, maxTipCents: 600 });
  expect(res.status).toBe(201);
  return res.body as { jobId: string; token: string; checkoutUrl: string };
}

function webhook(h: H, body: unknown, sig: string | null = SIG) {
  const r = request(h.app).post("/webhooks/stripe").set("Content-Type", "application/json");
  if (sig !== null) r.set("stripe-signature", sig);
  return r.send(JSON.stringify(body));
}

async function financed(h: H) {
  const c = await create(h);
  const event = h.stripe.placeHold(c.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp_1" });
  expect((await webhook(h, event)).status).toBe(200);
  await h.service.idle(); // financing runs after the webhook answered
  return { ...c, event };
}

describe("GET /health and /agents", () => {
  it("answers health", async () => {
    const res = await request(setup().app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it("lists the catalogue and leaks no secret field", async () => {
    const res = await request(setup().app).get("/agents");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { id: "research-bot", name: "Research Bot", description: "researches things", priceCents: 2_000, maxDurationSec: 3_600, maxTipCentsLimit: 600 },
      { id: "other-bot", name: "Research Bot", description: "researches things", priceCents: 2_000, maxDurationSec: 3_600, maxTipCentsLimit: 600 },
    ]);
    const text = JSON.stringify(res.body);
    for (const secret of ["operatorToken", "seller", "stakeUsdc", agent.operatorToken, seller]) expect(text).not.toContain(secret);
  });
});

describe("POST /jobs", () => {
  it("creates a job", async () => {
    const res = await request(setup().app).post("/jobs").send({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ jobId: expect.stringMatching(/^job_/), token: expect.any(String), checkoutUrl: expect.stringContaining("https://checkout.test/") });
  });

  it("rejects an invalid body with BAD_REQUEST", async () => {
    const h = setup();
    for (const body of [{}, { agentId: "research-bot", brief: BRIEF }, { agentId: "research-bot", brief: BRIEF, maxTipCents: "6" }, { agentId: 1, brief: BRIEF, maxTipCents: 1 }]) {
      const res = await request(h.app).post("/jobs").send(body);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: "BAD_REQUEST", message: expect.any(String) });
    }
    const bad = await request(h.app).post("/jobs").set("Content-Type", "application/json").send("{not json");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("BAD_REQUEST");
  });

  it("maps a JobError to its status and code", async () => {
    const res = await request(setup().app).post("/jobs").send({ agentId: "nope", brief: BRIEF, maxTipCents: 0 });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "UNKNOWN_AGENT" });
  });
});

describe("GET /jobs/:id", () => {
  it("returns the public job to the customer", async () => {
    const h = setup();
    const c = await create(h);
    const res = await request(h.app).get(`/jobs/${c.jobId}`).set(bearer(c.token));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: c.jobId, agentId: "research-bot", state: "requested" });
  });

  it("answers 401 identically for a wrong token, a missing token and an unknown job", async () => {
    const h = setup();
    const c = await create(h);
    const wrong = await request(h.app).get(`/jobs/${c.jobId}`).set(bearer("x".repeat(64)));
    const none = await request(h.app).get(`/jobs/${c.jobId}`);
    const unknown = await request(h.app).get("/jobs/job_unknown").set(bearer(c.token));
    for (const r of [wrong, none, unknown]) expect(r.status).toBe(401);
    expect(wrong.body).toEqual(none.body);
    expect(wrong.body).toEqual(unknown.body);
  });
});

describe("POST /jobs/:id/accept", () => {
  it("accepts a passed job", async () => {
    const h = setup();
    const f = await financed(h);
    const del = await request(h.app).post(`/jobs/${f.jobId}/deliver`).set(bearer(agent.operatorToken)).send({ text: GOOD });
    expect(del.body.state).toBe("passed");
    const res = await request(h.app).post(`/jobs/${f.jobId}/accept`).set(bearer(f.token)).send({ rating: 5 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: f.jobId, rating: 5 });
    expect(["accepted", "captured", "settled"]).toContain(res.body.state);
  });

  it("accepts a null rating", async () => {
    const h = setup();
    const f = await financed(h);
    await request(h.app).post(`/jobs/${f.jobId}/deliver`).set(bearer(agent.operatorToken)).send({ text: GOOD });
    const res = await request(h.app).post(`/jobs/${f.jobId}/accept`).set(bearer(f.token)).send({ rating: null });
    expect(res.status).toBe(200);
    expect(res.body.rating).toBeNull();
  });

  it("rejects a bad rating, a missing rating, a wrong token and a wrong state", async () => {
    const h = setup();
    const f = await financed(h);
    const url = `/jobs/${f.jobId}/accept`;
    for (const body of [{ rating: 9 }, { rating: "5" }, {}]) {
      const res = await request(h.app).post(url).set(bearer(f.token)).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("BAD_REQUEST");
    }
    expect((await request(h.app).post(url).set(bearer("bad")).send({ rating: 5 })).status).toBe(401);
    const state = await request(h.app).post(url).set(bearer(f.token)).send({ rating: 5 });
    expect(state.status).toBe(409);
    expect(state.body.error).toBe("BAD_STATE");
  });
});

describe("POST /jobs/:id/deliver", () => {
  it("accepts the operator's delivery and reports the verdict", async () => {
    const h = setup();
    const f = await financed(h);
    const res = await request(h.app).post(`/jobs/${f.jobId}/deliver`).set(bearer(agent.operatorToken)).send({ text: GOOD });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: "passed", verdict: "pass" });
  });

  it("answers 401 identically for a missing token, the wrong token, another agent's token and an unknown job", async () => {
    const h = setup();
    const f = await financed(h);
    const url = `/jobs/${f.jobId}/deliver`;
    const rs = [
      await request(h.app).post(url).send({ text: GOOD }),
      await request(h.app).post(url).set(bearer("wrong")).send({ text: GOOD }),
      await request(h.app).post(url).set(bearer(other.operatorToken)).send({ text: GOOD }),
      await request(h.app).post(url).set(bearer(f.token)).send({ text: GOOD }),
      await request(h.app).post("/jobs/job_unknown/deliver").set(bearer(agent.operatorToken)).send({ text: GOOD }),
    ];
    for (const r of rs) {
      expect(r.status).toBe(401);
      expect(r.body).toEqual(rs[0]!.body);
    }
    expect(h.service.view(f.jobId).state).toBe("financed");
  });

  it("rejects a missing text and a wrong state", async () => {
    const h = setup();
    const c = await create(h);
    const url = `/jobs/${c.jobId}/deliver`;
    const bad = await request(h.app).post(url).set(bearer(agent.operatorToken)).send({});
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("BAD_REQUEST");
    const state = await request(h.app).post(url).set(bearer(agent.operatorToken)).send({ text: GOOD });
    expect(state.status).toBe(409);
  });
});

describe("POST /webhooks/stripe", () => {
  it("finances the job on a verified hold event", async () => {
    const h = setup();
    const f = await financed(h);
    expect(h.service.view(f.jobId).state).toBe("financed");
    expect(h.worker.started).toHaveLength(1);
  });

  it("answers the hold event once the job is stored as held, before financing finishes", async () => {
    const h = setup();
    const c = await create(h);
    const event = h.stripe.placeHold(c.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp_1" });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = h.credit.finance.bind(h.credit);
    h.credit.finance = async (i) => {
      await gate;
      return real(i);
    };
    const res = await webhook(h, event);
    expect(res.status).toBe(200);
    expect(h.service.view(c.jobId).state).toBe("held");
    release();
    await h.service.idle();
    expect(h.service.view(c.jobId).state).toBe("financed");
  });

  it("answers 200 { received: true }", async () => {
    const h = setup();
    const res = await webhook(h, { id: "evt_x", type: "ignored" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
  });

  it("rejects a tampered or missing signature with 400 and does nothing", async () => {
    const h = setup();
    const c = await create(h);
    const event = h.stripe.placeHold(c.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp_1" });
    expect((await webhook(h, event, "tampered")).status).toBe(400);
    expect((await webhook(h, event, null)).status).toBe(400);
    expect(h.service.view(c.jobId).state).toBe("requested");
  });

  it("handles a webhook delivered twice once", async () => {
    const h = setup();
    const f = await financed(h);
    expect((await webhook(h, f.event)).status).toBe(200);
    expect(h.worker.started).toHaveLength(1);
  });

  it("returns 500 when the handler throws and processes the redelivery", async () => {
    const h = setup();
    const c = await create(h);
    const event = h.stripe.placeHold(c.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp_1" });
    const real = h.stripe.getHold.bind(h.stripe);
    let failures = 1;
    h.stripe.getHold = async (id) => {
      if (failures-- > 0) throw new Error("stripe down");
      return real(id);
    };
    const first = await webhook(h, event);
    expect(first.status).toBe(500);
    expect(first.body).toEqual({ error: "INTERNAL" });
    expect(h.service.view(c.jobId).state).toBe("requested");
    expect((await webhook(h, event)).status).toBe(200);
    await h.service.idle();
    expect(h.service.view(c.jobId).state).toBe("financed");
  });
});

describe("bearer scheme", () => {
  it("is case-insensitive", async () => {
    const h = setup();
    const c = await create(h);
    const res = await request(h.app).get(`/jobs/${c.jobId}`).set("Authorization", `bearer ${c.token}`);
    expect(res.status).toBe(200);
  });
});

describe("webhook handler JobError", () => {
  it("returns 500 even for a 4xx JobError and processes the redelivery", async () => {
    const h = setup();
    const c = await create(h);
    const event = h.stripe.placeHold(c.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp_1" });
    const real = h.stripe.getHold.bind(h.stripe);
    let failures = 1;
    h.stripe.getHold = async (id) => {
      if (failures-- > 0) throw new JobError("BAD_STATE", 409, "conflict");
      return real(id);
    };
    const first = await webhook(h, event);
    expect(first.status).toBe(500);
    expect(first.body).toEqual({ error: "INTERNAL" });
    expect((await webhook(h, event)).status).toBe(200);
    await h.service.idle();
    expect(h.service.view(c.jobId).state).toBe("financed");
  });
});

describe("CORS", () => {
  it("never reflects an arbitrary origin, even for a wildcard entry", async () => {
    const h = setup();
    const config = { ...h.config, corsOrigins: ["*"] };
    const app = createCardApp({ service: h.service, stripe: h.stripe, config, log: () => {} });
    const res = await request(app).get("/health").set("Origin", "https://evil.test");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("allows a configured origin and answers preflight", async () => {
    const h = setup();
    const res = await request(h.app).get("/health").set("Origin", ORIGIN);
    expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
    const pre = await request(h.app)
      .options("/jobs")
      .set("Origin", ORIGIN)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "authorization,content-type");
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(pre.headers["access-control-allow-headers"]).toMatch(/Authorization/i);
    expect(pre.headers["access-control-allow-headers"]).toMatch(/Content-Type/i);
  });

  it("sends no allow-origin header to an unlisted origin", async () => {
    const h = setup();
    const res = await request(h.app).get("/health").set("Origin", "https://evil.test");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const pre = await request(h.app).options("/jobs").set("Origin", "https://evil.test");
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("unknown errors", () => {
  it("returns INTERNAL without leaking the message", async () => {
    const h = setup();
    h.stripe.createCheckout = async () => {
      throw new Error("secret sk_live_123 detail");
    };
    const res = await request(h.app).post("/jobs").send({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "INTERNAL" });
    expect(res.text).not.toContain("sk_live");
  });
});

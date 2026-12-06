import type { Address } from "viem";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { AgentOffer, CardConfig, OperatorConfig } from "./config.js";
import { ReserveLedger } from "./reserve.js";
import { createCardApp } from "./server.js";
import { JobError, JobService } from "./service.js";
import { OperatorRegistry } from "./operators.js";
import { JobStore } from "./store.js";
import { FakeCredit, FakePayout, FakeStripe, FakeWorker } from "./test/fakes.js";

const T0 = 1_800_000_000;
const DAY = 86_400;
const seller: Address = "0x1111111111111111111111111111111111111111";
const SELLER_B: Address = "0x2222222222222222222222222222222222222222";
const TOKEN_ACME = "acme-operator-token-0123456789";
const TOKEN_BETA = "beta-operator-token-0123456789";
const operators: OperatorConfig[] = [
  { id: "acme", name: "Acme", seller: "SELLER", token: TOKEN_ACME },
  { id: "beta", name: "Beta", seller: "SELLER_B", token: TOKEN_BETA },
];
const agent: AgentOffer = {
  id: "research-bot",
  name: "Research Bot",
  description: "researches things",
  operatorId: "acme",
  worker: "WORKER_RESEARCH",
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

function setup(over: Partial<CardConfig> = {}) {
  let ms = T0 * 1000;
  const clock = {
    now: () => ms,
    advance: (seconds: number) => {
      ms += seconds * 1000;
    },
  };
  const config: CardConfig = {
    port: 0,
    dbFile: ":memory:",
    dataFile: "unused.json",
    publicUrl: ORIGIN,
    corsOrigins: [ORIGIN],
    reserveUsdc: "0",
    createRatePerMin: 6,
    maxUnpaidPerClient: 5,
    trustProxy: false,
    agents: [agent, other],
    operators,
    ...over,
  };
  const store = new JobStore();
  const registry = new OperatorRegistry(store.db);
  registry.load(operators, { acme: { address: seller }, beta: { address: SELLER_B } });
  const stripe = new FakeStripe();
  const reserve = new ReserveLedger(undefined, { reserveUsdc: 50_000_000n, stakes: { [seller]: 3_000_000n } }, { now: () => T0 });
  let seq = 0;
  const worker = new FakeWorker();
  const credit = new FakeCredit();
  const service = new JobService({
    config,
    store,
    operators: registry,
    stripe,
    credit,
    reserve,
    worker,
    payout: new FakePayout(),
    now: () => T0,
    randomBytes: (n) => Buffer.alloc(n, ++seq),
  });
  const app = createCardApp({ service, stripe, config, log: () => {}, now: clock.now });
  return { app, service, stripe, worker, config, credit, store, clock, registry };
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
      { id: "research-bot", name: "Research Bot", description: "researches things", priceCents: 2_000, maxDurationSec: 3_600, maxTipCentsLimit: 600, record: { decided: 0, accepted: 0, rejected: 0 }, customerRules: {} },
      { id: "other-bot", name: "Research Bot", description: "researches things", priceCents: 2_000, maxDurationSec: 3_600, maxTipCentsLimit: 600, record: { decided: 0, accepted: 0, rejected: 0 }, customerRules: {} },
    ]);
    const text = JSON.stringify(res.body);
    for (const secret of ["operatorToken", "seller", "stakeUsdc", "operatorId", "worker", agent.operatorToken!, seller]) expect(text).not.toContain(secret);
  });

  it("hides the agents of a suspended operator", async () => {
    const h = setup();
    h.registry.setStatus("acme", "suspended");
    expect((await request(h.app).get("/agents")).body).toEqual([]);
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
    const del = await request(h.app).post(`/jobs/${f.jobId}/deliver`).set(bearer(agent.operatorToken!)).send({ text: GOOD });
    expect(del.body.state).toBe("passed");
    const res = await request(h.app).post(`/jobs/${f.jobId}/accept`).set(bearer(f.token)).send({ rating: 5 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: f.jobId, rating: 5 });
    expect(["accepted", "captured", "settled"]).toContain(res.body.state);
  });

  it("accepts a null rating", async () => {
    const h = setup();
    const f = await financed(h);
    await request(h.app).post(`/jobs/${f.jobId}/deliver`).set(bearer(agent.operatorToken!)).send({ text: GOOD });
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

describe("operators", () => {
  const ADMIN = "admin-token-0123456789abcdef0123456789";

  it("POST /jobs answers 409 OPERATOR_SUSPENDED for an agent of a suspended operator", async () => {
    const h = setup();
    h.registry.setStatus("acme", "suspended");
    const res = await request(h.app).post("/jobs").send({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "OPERATOR_SUSPENDED" });
  });

  it("delivery accepts the operator's token for any of its agents, but not another operator's", async () => {
    const h = setup();
    const f = await financed(h);
    const url = `/jobs/${f.jobId}/deliver`;
    expect((await request(h.app).post(url).set(bearer(TOKEN_BETA)).send({ text: GOOD })).status).toBe(401);
    const res = await request(h.app).post(url).set(bearer(TOKEN_ACME)).send({ text: GOOD });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: "passed", verdict: "pass" });
  });

  it("GET /operator/jobs lists the operator's own jobs with brief and criteria but no customer secret, and needs its token", async () => {
    const h = setup();
    const f = await financed(h);
    const res = await request(h.app).get("/operator/jobs").set(bearer(TOKEN_ACME));
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      expect.objectContaining({ id: f.jobId, agentId: "research-bot", state: "financed", priceCents: 2_000, fundedUsdc: "8000000", brief: BRIEF, criteria: agent.criteria }),
    ]);
    const j = h.store.get(f.jobId)!;
    for (const secret of [j.tokenHash, "fp_1", j.paymentIntentId!]) expect(JSON.stringify(res.body)).not.toContain(secret);
    expect(JSON.stringify(res.body)).not.toMatch(/tokenHash|cardFingerprint|paymentIntentId|clientRef/);
    expect((await request(h.app).get("/operator/jobs").set(bearer(TOKEN_BETA))).body).toEqual([]);
    for (const auth of [undefined, "Bearer wrong", `Bearer ${agent.operatorToken}`]) {
      const r = request(h.app).get("/operator/jobs");
      if (auth) r.set("Authorization", auth);
      expect((await r).status).toBe(401);
    }
  });

  it("GET /operator/jobs is rate-limited per client at 60 a minute, in its own bucket", async () => {
    const h = setup();
    const c = await create(h);
    for (let i = 0; i < 60; i++) expect((await request(h.app).get("/operator/jobs").set(bearer(TOKEN_ACME))).status).toBe(200);
    const limited = await request(h.app).get("/operator/jobs").set(bearer(TOKEN_ACME));
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: "RATE_LIMITED" });
    expect(limited.headers["retry-after"]).toBe("1");
    // a wrong token also spends the bucket, so guessing tokens is limited
    expect((await request(h.app).get("/operator/jobs").set(bearer("guess-0123456789abcdefghij"))).status).toBe(429);
    expect((await request(h.app).get(`/audit/jobs/${c.jobId}`)).status).toBe(200);
    expect((await request(h.app).post("/jobs").send({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 })).status).toBe(201);
    h.clock.advance(60);
    expect((await request(h.app).get("/operator/jobs").set(bearer(TOKEN_ACME))).status).toBe(200);
  });

  it("GET /operator/stake is 404 NO_VAULT without a stake vault, needs the operator's token, and shares the /operator/jobs bucket", async () => {
    const h = setup();
    expect((await request(h.app).get("/operator/stake")).status).toBe(401);
    const res = await request(h.app).get("/operator/stake").set(bearer(TOKEN_ACME));
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "NO_VAULT" });
    for (let i = 0; i < 58; i++) expect((await request(h.app).get("/operator/jobs").set(bearer(TOKEN_ACME))).status).toBe(200);
    expect((await request(h.app).get("/operator/stake").set(bearer(TOKEN_ACME))).status).toBe(429);
  });

  it("the admin API lists operators without tokens, and suspends and activates them", async () => {
    const h = setup({ adminToken: ADMIN });
    const list = await request(h.app).get("/admin/operators").set(bearer(ADMIN));
    expect(list.status).toBe(200);
    expect(list.body.map((o: { id: string; status: string }) => [o.id, o.status])).toEqual([
      ["acme", "active"],
      ["beta", "active"],
    ]);
    expect(JSON.stringify(list.body)).not.toContain(TOKEN_ACME);
    expect(JSON.stringify(list.body)).not.toMatch(/token_hash|tokenHash/);
    const suspended = await request(h.app).post("/admin/operators/acme/suspend").set(bearer(ADMIN));
    expect(suspended.status).toBe(200);
    expect(suspended.body).toMatchObject({ id: "acme", status: "suspended" });
    expect((await request(h.app).get("/agents")).body).toEqual([]);
    expect((await request(h.app).post("/admin/operators/acme/activate").set(bearer(ADMIN))).body).toMatchObject({ status: "active" });
    expect((await request(h.app).post("/admin/operators/nobody/suspend").set(bearer(ADMIN))).status).toBe(404);
    expect((await request(h.app).post("/admin/operators/acme/suspend")).status).toBe(401);
    expect((await request(setup().app).get("/admin/operators").set(bearer(ADMIN))).status).toBe(404);
  });
});

describe("POST /jobs/:id/deliver", () => {
  it("accepts the operator's delivery and reports the verdict", async () => {
    const h = setup();
    const f = await financed(h);
    const res = await request(h.app).post(`/jobs/${f.jobId}/deliver`).set(bearer(agent.operatorToken!)).send({ text: GOOD });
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
      await request(h.app).post(url).set(bearer(other.operatorToken!)).send({ text: GOOD }),
      await request(h.app).post(url).set(bearer(f.token)).send({ text: GOOD }),
      await request(h.app).post("/jobs/job_unknown/deliver").set(bearer(agent.operatorToken!)).send({ text: GOOD }),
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
    const bad = await request(h.app).post(url).set(bearer(agent.operatorToken!)).send({});
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("BAD_REQUEST");
    const state = await request(h.app).post(url).set(bearer(agent.operatorToken!)).send({ text: GOOD });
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

describe("POST /jobs abuse limits", () => {
  const body = { agentId: "research-bot", brief: BRIEF, maxTipCents: 600 };

  it("answers 429 RATE_LIMITED with Retry-After once a client used its per-minute rate, and lets it in again later", async () => {
    const h = setup({ maxUnpaidPerClient: 100 });
    for (let i = 0; i < 6; i++) expect((await request(h.app).post("/jobs").send(body)).status).toBe(201);
    const limited = await request(h.app).post("/jobs").send(body);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: "RATE_LIMITED" });
    expect(limited.headers["retry-after"]).toBe("10");
    h.clock.advance(10);
    expect((await request(h.app).post("/jobs").send(body)).status).toBe(201);
    expect(h.store.list()).toHaveLength(7);
  });

  it("follows CARD_CREATE_RATE_PER_MIN", async () => {
    const h = setup({ createRatePerMin: 1 });
    expect((await request(h.app).post("/jobs").send(body)).status).toBe(201);
    const limited = await request(h.app).post("/jobs").send(body);
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
  });

  it("answers 429 TOO_MANY_UNPAID for a client with too many jobs still requested", async () => {
    const h = setup({ maxUnpaidPerClient: 2 });
    for (let i = 0; i < 2; i++) expect((await request(h.app).post("/jobs").send(body)).status).toBe(201);
    const refused = await request(h.app).post("/jobs").send(body);
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ error: "TOO_MANY_UNPAID" });
  });

  it("identifies the client by the forwarding proxy's address only with CARD_TRUST_PROXY", async () => {
    const direct = setup({ createRatePerMin: 1 });
    expect((await request(direct.app).post("/jobs").set("X-Forwarded-For", "203.0.113.1").send(body)).status).toBe(201);
    expect((await request(direct.app).post("/jobs").set("X-Forwarded-For", "203.0.113.2").send(body)).status).toBe(429);

    const proxied = setup({ createRatePerMin: 1, trustProxy: true });
    expect((await request(proxied.app).post("/jobs").set("X-Forwarded-For", "203.0.113.1").send(body)).status).toBe(201);
    expect((await request(proxied.app).post("/jobs").set("X-Forwarded-For", "203.0.113.2").send(body)).status).toBe(201);
    expect((await request(proxied.app).post("/jobs").set("X-Forwarded-For", "203.0.113.1").send(body)).status).toBe(429);
  });

  it("with CARD_TRUST_PROXY trusts one hop only: a client-written left-most X-Forwarded-For entry is ignored", async () => {
    const proxied = setup({ createRatePerMin: 1, trustProxy: true });
    // The proxy appends the address it saw (203.0.113.1); the entries before it are the client's own and change freely.
    expect((await request(proxied.app).post("/jobs").set("X-Forwarded-For", "198.51.100.9, 203.0.113.1").send(body)).status).toBe(201);
    expect((await request(proxied.app).post("/jobs").set("X-Forwarded-For", "198.51.100.77, 203.0.113.1").send(body)).status).toBe(429);
  });

  it("with CARD_CREATE_KEYS requires one of the keys as a bearer token", async () => {
    const keys = ["create-key-one-0123456789abcdef", "create-key-two-0123456789abcdef"];
    const h = setup({ createKeys: keys });
    for (const auth of [undefined, "Bearer wrong", `Bearer ${keys[0]}x`, `Basic ${keys[0]}`]) {
      const r = request(h.app).post("/jobs");
      if (auth) r.set("Authorization", auth);
      const res = await r.send(body);
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: "UNAUTHORIZED" });
    }
    expect((await request(h.app).post("/jobs").set(bearer(keys[1]!)).send(body)).status).toBe(201);
    expect(h.store.list()).toHaveLength(1);
  });
});

describe("GET /audit/jobs/:id", () => {
  it("publishes the job's safe facts without auth, and 404 for an unknown job", async () => {
    const h = setup();
    const f = await financed(h);
    const res = await request(h.app).get(`/audit/jobs/${f.jobId}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: f.jobId, state: "financed", priceCents: 2_000, holdHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), fundedUsdc: "8000000" });
    expect(JSON.stringify(res.body)).not.toContain(BRIEF);
    const unknown = await request(h.app).get("/audit/jobs/job_unknown");
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ error: "NOT_FOUND" });
  });

  it("is rate-limited per client at 60 a minute, in its own bucket", async () => {
    const h = setup();
    const c = await create(h);
    for (let i = 0; i < 60; i++) expect((await request(h.app).get(`/audit/jobs/${c.jobId}`)).status).toBe(200);
    const limited = await request(h.app).get(`/audit/jobs/${c.jobId}`);
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBe("1");
    expect((await request(h.app).post("/jobs").send({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 })).status).toBe(201);
  });
});

describe("/admin", () => {
  const ADMIN = "admin-token-0123456789abcdef0123456789";

  it("answers 404 on every admin route when CARD_ADMIN_TOKEN is not set", async () => {
    const h = setup();
    const c = await create(h);
    for (const r of [
      request(h.app).get("/admin/jobs").set(bearer(ADMIN)),
      request(h.app).get("/admin/summary"),
      request(h.app).post(`/admin/jobs/${c.jobId}/clear-cover-halt`).set(bearer(ADMIN)),
      request(h.app).get("/admin"),
    ]) {
      const res = await r;
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: "NOT_FOUND" });
    }
  });

  it("needs the admin bearer token", async () => {
    const h = setup({ adminToken: ADMIN });
    for (const auth of [undefined, "Bearer wrong", `Bearer ${ADMIN}x`]) {
      const r = request(h.app).get("/admin/summary");
      if (auth) r.set("Authorization", auth);
      const res = await r;
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: "UNAUTHORIZED" });
    }
  });

  it("lists full job records without the token hash, filtered by state, and refuses an unknown state", async () => {
    const h = setup({ adminToken: ADMIN });
    const f = await financed(h);
    await create(h);
    const all = await request(h.app).get("/admin/jobs").set(bearer(ADMIN));
    expect(all.status).toBe(200);
    expect(all.body).toHaveLength(2);
    for (const j of all.body as Record<string, unknown>[]) expect(j).not.toHaveProperty("tokenHash");
    const financedOnly = await request(h.app).get("/admin/jobs?state=financed").set(bearer(ADMIN));
    expect(financedOnly.body.map((j: { id: string }) => j.id)).toEqual([f.jobId]);
    expect(financedOnly.body[0]).toMatchObject({ brief: BRIEF, paymentIntentId: expect.stringMatching(/^pi_/) });
    const bad = await request(h.app).get("/admin/jobs?state=nope").set(bearer(ADMIN));
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: "BAD_REQUEST" });
  });

  it("summarises job counts and the ledger", async () => {
    const h = setup({ adminToken: ADMIN });
    await financed(h);
    const res = await request(h.app).get("/admin/summary").set(bearer(ADMIN));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ jobs: { financed: 1 }, ledger: { reserveUsdc: "50000000", stakes: { [seller]: "3000000" }, lenderBonus: {} } });
  });

  it("clear-cover-halt answers 409 BAD_STATE for a job that is not halted and 404 for an unknown one", async () => {
    const h = setup({ adminToken: ADMIN });
    const f = await financed(h);
    const res = await request(h.app).post(`/admin/jobs/${f.jobId}/clear-cover-halt`).set(bearer(ADMIN));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "BAD_STATE" });
    expect((await request(h.app).post("/admin/jobs/job_unknown/clear-cover-halt").set(bearer(ADMIN))).status).toBe(404);
  });

  it("clear-cover-halt clears a halted job and returns its record", async () => {
    const h = setup({ adminToken: ADMIN });
    const f = await financed(h);
    h.store.put({ ...h.store.get(f.jobId)!, coverHalted: "ROUTER_FAILED", coverReverts: 3 });
    const res = await request(h.app).post(`/admin/jobs/${f.jobId}/clear-cover-halt`).set(bearer(ADMIN));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: f.jobId });
    expect(res.body).not.toHaveProperty("coverHalted");
    expect(res.body).not.toHaveProperty("tokenHash");
    expect(res.body.history.at(-1)).toMatchObject({ event: "cover_halt_cleared" });
  });
});

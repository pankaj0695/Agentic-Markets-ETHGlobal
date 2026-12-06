import { createHash } from "node:crypto";
import { keccak256, toHex, type Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import type { AgentOffer, CardConfig, OperatorConfig } from "./config.js";
import { CreditDeclined, holdRef, jobCommitment } from "./credit.js";
import { ReserveLedger } from "./reserve.js";
import { previewOf } from "@credeth/engine";
import { RELAY_REQUEST_MAX_MS } from "@credeth/hedera";
import { COVER_TX_EXPIRY_NO_BROADCAST_END_SEC, COVER_TX_EXPIRY_SEC, JobError, JobService, MIRROR_FRESHNESS_MARGIN_SEC } from "./service.js";
import { OperatorRegistry, OperatorUnavailable } from "./operators.js";
import { JobStore } from "./store.js";
import { VaultReverted } from "./stake.js";
import { FakeCredit, FakeJudge, FakePayout, FakeStake, FakeStripe, FakeWorker } from "./test/fakes.js";

const T0 = 1_800_000_000;
const DAY = 86_400;
const seller: Address = "0x1111111111111111111111111111111111111111";
const bigSeller: Address = "0x2222222222222222222222222222222222222222";

const TOKEN_ACME = "acme-operator-token-0123456789";
const TOKEN_BIG = "big-operator-token-01234567890";
const operators: OperatorConfig[] = [
  { id: "acme", name: "Acme", seller: "SELLER", token: TOKEN_ACME },
  { id: "big", name: "Big", seller: "SELLER_BIG", token: TOKEN_BIG },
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
const bigAgent: AgentOffer = { ...agent, id: "big-bot", name: "Big Bot", operatorId: "big", priceCents: 10_000 };

const GOOD = "A report on Hedera stablecoin payments, see https://example.com/hedera-usdc for details.";
const BAD = "too short";
const BRIEF = "Summarise USDC payments on Hedera";

function setup(o: { stake?: bigint; reserve?: bigint; payout?: boolean; judge?: FakeJudge; vault?: { stake?: bigint; reserve?: bigint }; recheck?: () => Promise<void>; agents?: AgentOffer[] } = {}) {
  let t = T0;
  const clock = {
    now: () => t,
    advance: (s: number) => {
      t += s;
    },
  };
  const config: CardConfig = {
    port: 0,
    dbFile: ":memory:",
    dataFile: "unused.json",
    publicUrl: "https://app.test",
    corsOrigins: [],
    reserveUsdc: "0",
    createRatePerMin: 6,
    maxUnpaidPerClient: 5,
    trustProxy: false,
    agents: o.agents ?? [agent, bigAgent],
    operators,
  };
  const store = new JobStore();
  const registry = new OperatorRegistry(store.db, { now: clock.now });
  registry.load(operators, { acme: { address: seller }, big: { address: bigSeller } });
  const stripe = new FakeStripe();
  const credit = new FakeCredit();
  const reserve = new ReserveLedger(
    undefined,
    { reserveUsdc: o.reserve ?? 50_000_000n, stakes: { [seller]: o.stake ?? 3_000_000n } },
    { now: clock.now },
  );
  const worker = new FakeWorker();
  const payout = new FakePayout();
  const stake = new FakeStake(credit);
  stake.mirrorNow = clock.now; // the mirror's latest block follows the test clock unless stalled
  if (o.vault) {
    stake.bond(seller, o.vault.stake ?? 10_000_000n);
    stake.reserve = o.vault.reserve ?? 50_000_000n;
  }
  let seq = 0;
  const randomBytes = (n: number) => Buffer.alloc(n, ++seq);
  const audits: { type: string; jobId: string; at: number; fields: Record<string, unknown> }[] = [];
  const deps: ConstructorParameters<typeof JobService>[0] = {
    config,
    store,
    operators: registry,
    stripe,
    credit,
    reserve,
    worker,
    ...(o.payout === false ? {} : { payout }),
    ...(o.judge ? { judge: o.judge } : {}),
    ...(o.vault ? { stake } : {}),
    ...(o.recheck ? { recheckOperators: o.recheck } : {}),
    now: clock.now,
    randomBytes,
    audit: (e) => audits.push(e),
  };
  const service = new JobService(deps);
  /** A new process over the same store, ledger and ports: in-memory state (queues, started workers) is gone. */
  const restart = () => new JobService(deps);
  return { clock, config, store, registry, stripe, credit, reserve, worker, payout, stake, service, audits, restart };
}
type H = ReturnType<typeof setup>;

/** Creates a job and places a matching hold on it; by default the hold lasts a week. */
async function hire(
  h: H,
  o: { agentId?: string; maxTipCents?: number; fingerprint?: string; captureBefore?: number; amountCents?: number } = {},
) {
  const a = o.agentId === "big-bot" ? bigAgent : agent;
  const maxTipCents = o.maxTipCents ?? 600;
  const created = await h.service.createJob({ agentId: a.id, brief: BRIEF, maxTipCents });
  const event = h.stripe.placeHold(created.jobId, {
    amountCents: o.amountCents ?? a.priceCents + maxTipCents,
    captureBefore: o.captureBefore ?? T0 + 7 * DAY,
    fingerprint: o.fingerprint ?? "fp_card_1",
  });
  if (event.type !== "hold_placed") throw new Error("expected a hold_placed event");
  await h.service.onCardEvent(event);
  await h.service.idle(); // financing runs after the webhook, on the job's queue
  return { ...created, event, pi: event.paymentIntentId };
}

const job = (h: H, id: string) => {
  const j = h.store.get(id);
  if (!j) throw new Error(`no job ${id}`);
  return j;
};
const events = (h: H, id: string) => job(h, id).history.map((e) => e.event);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

async function expectJobError(p: Promise<unknown>, code: string, status: number) {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(JobError);
  expect(err).toMatchObject({ code, status });
}

describe("createJob", () => {
  it("stores a requested job with only the token's hash and opens a checkout for price plus max tip", async () => {
    const h = setup();
    const spy = vi.spyOn(h.stripe, "createCheckout");
    const out = await h.service.createJob({ agentId: "research-bot", brief: `  ${BRIEF}  `, maxTipCents: 600 });

    expect(out.jobId).toMatch(/^job_[0-9a-f]{16}$/);
    expect(out.token).toMatch(/^[0-9a-f]{64}$/);
    expect(out.checkoutUrl).toBe(`https://checkout.test/cs_1?job=${out.jobId}`);
    expect(spy).toHaveBeenCalledWith({
      jobId: out.jobId,
      amountCents: 2_600,
      description: expect.any(String),
      successUrl: `https://app.test/hire/${out.jobId}?token=${out.token}`,
      cancelUrl: `https://app.test/hire?cancelled=${out.jobId}`,
    });

    const j = job(h, out.jobId);
    expect(j).toMatchObject({
      id: out.jobId,
      agentId: "research-bot",
      operatorId: "acme",
      seller,
      brief: BRIEF,
      criteria: agent.criteria,
      priceCents: 2_000,
      maxTipCents: 600,
      state: "requested",
      tokenHash: sha256(out.token),
      createdAt: T0,
      checkoutSessionId: "cs_1",
    });
    expect(JSON.stringify(j)).not.toContain(out.token);
  });

  it("refuses an unknown agent, a bad brief and bad tips", async () => {
    const h = setup();
    const ok = { agentId: "research-bot", brief: BRIEF, maxTipCents: 0 };
    await expectJobError(h.service.createJob({ ...ok, agentId: "nobody" }), "UNKNOWN_AGENT", 404);
    await expectJobError(h.service.createJob({ ...ok, brief: "   short   " }), "BAD_BRIEF", 400);
    await expectJobError(h.service.createJob({ ...ok, brief: "x".repeat(2_001) }), "BAD_BRIEF", 400);
    await expectJobError(h.service.createJob({ ...ok, maxTipCents: 601 }), "TIP_TOO_HIGH", 400);
    await expectJobError(h.service.createJob({ ...ok, maxTipCents: -1 }), "NEGATIVE_TIP", 400);
    await expectJobError(h.service.createJob({ ...ok, maxTipCents: 1.5 }), "BAD_TIP", 400);
    expect(h.store.list()).toEqual([]);
    expect((await h.service.createJob({ ...ok, brief: "x".repeat(2_000), maxTipCents: 600 })).jobId).toMatch(/^job_/);
  });

  it("refuses a brief without a link for an agent that reads web pages, before any hold", async () => {
    const h = setup({ agents: [{ ...agent, needsLink: true }, bigAgent] });
    await expectJobError(h.service.createJob({ agentId: "research-bot", brief: "Digest the CredETH landing page please", maxTipCents: 0 }), "BAD_BRIEF", 400);
    expect(h.store.list()).toEqual([]);
    await h.service.createJob({ agentId: "research-bot", brief: "Digest https://credeth.vercel.app for a new lender", maxTipCents: 0 });
    expect(h.store.list()).toHaveLength(1);
  });
});

describe("checkToken and view", () => {
  it("checkToken is true only for the job's own token", async () => {
    const h = setup();
    const a = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    const b = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    expect(h.service.checkToken(a.jobId, a.token)).toBe(true);
    expect(h.service.checkToken(a.jobId, b.token)).toBe(false);
    expect(h.service.checkToken(a.jobId, "")).toBe(false);
    expect(h.service.checkToken(a.jobId, sha256(a.token))).toBe(false);
    expect(h.service.checkToken("job_unknown", a.token)).toBe(false);
  });

  it("view throws NOT_FOUND for an unknown job", () => {
    const h = setup();
    expect(() => h.service.view("job_unknown")).toThrow(JobError);
    try {
      h.service.view("job_unknown");
    } catch (e) {
      expect(e).toMatchObject({ code: "NOT_FOUND", status: 404 });
    }
  });
});

describe("hold_placed", () => {
  it("records the hold, finances the price against it and starts the worker", async () => {
    const h = setup();
    const financeSpy = vi.spyOn(h.credit, "finance");
    const { jobId, pi } = await hire(h);

    const j = job(h, jobId);
    expect(j).toMatchObject({
      state: "financed",
      paymentIntentId: pi,
      cardFingerprint: "fp_card_1",
      captureBefore: T0 + 7 * DAY,
      deadline: T0 + 3_600,
      acceptBy: T0 + 3_600 + DAY,
      fundedUsdc: "8000000",
      workerStartedAt: T0,
    });
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financed"]);
    expect(financeSpy).toHaveBeenCalledWith({
      jobId,
      agentId: "research-bot",
      operatorId: "acme",
      seller,
      amountUsdc: 20_000_000n,
      dueDate: BigInt(T0 + 7 * DAY),
      buyerRef: holdRef(pi),
      detailsCommitment: jobCommitment(j),
    });
    const r = [...h.credit.receivables.values()][0]!;
    expect(j.receivableId).toBe(r.receivableId);
    expect(j.financeTx).toBe(r.txHash);
    expect(h.worker.started.map((s) => [s.id, s.state, s.receivableId])).toEqual([[jobId, "financed", r.receivableId]]);
    expect(h.stripe.holds.get(pi)!.status).toBe("requires_capture");
  });

  it("the webhook returns once the job is stored as held; financing then runs on the job's queue and starts the worker", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    const placed = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realFinance = h.credit.finance.bind(h.credit);
    const finance = vi.spyOn(h.credit, "finance").mockImplementationOnce(async (i) => {
      await gate;
      return realFinance(i);
    });
    await h.service.onCardEvent(placed);
    expect(job(h, created.jobId).state).toBe("held");
    expect(h.store.seenEvent(placed.id)).toBe(true);
    await vi.waitFor(() => expect(finance).toHaveBeenCalledTimes(1));
    expect(job(h, created.jobId)).toMatchObject({ state: "held", financeUnconfirmed: true });
    release();
    await h.service.idle();
    expect(job(h, created.jobId).state).toBe("financed");
    expect(events(h, created.jobId)).toEqual(["created", "holdConfirmed", "financed"]);
    expect(h.worker.started.map((j) => j.id)).toEqual([created.jobId]);
  });

  it("a crash after the webhook stored the job held (before financing) is recovered by the sweep", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    const placed = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    vi.spyOn(h.credit, "finance").mockImplementationOnce(() => new Promise<never>(() => {})); // the process dies
    await h.service.onCardEvent(placed);
    expect(job(h, created.jobId).state).toBe("held");
    const after = h.restart();
    await after.sweep();
    expect(job(h, created.jobId).state).toBe("financed");
    expect(h.worker.started.map((j) => j.id)).toEqual([created.jobId]);
  });

  it("ignores an unknown job and a job that is no longer requested", async () => {
    const h = setup();
    const financeSpy = vi.spyOn(h.credit, "finance");
    const stray = h.stripe.placeHold("job_unknown", { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    await h.service.onCardEvent(stray);
    const { jobId, pi } = await hire(h);
    await h.service.onCardEvent({ id: "evt_again", type: "hold_placed", paymentIntentId: pi, jobId });
    expect(financeSpy).toHaveBeenCalledTimes(1);
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financed"]);
  });

  it("a hold for the wrong amount is cancelled and the job is cancelled", async () => {
    const h = setup();
    const { jobId, pi } = await hire(h, { amountCents: 2_500 });
    expect(job(h, jobId)).toMatchObject({ state: "cancelled", failure: "HOLD_AMOUNT_MISMATCH" });
    expect(events(h, jobId)).toEqual(["created", "holdFailed"]);
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    expect(h.credit.calls).toEqual([]);
    expect(h.worker.started).toEqual([]);
  });

  it("refuses a job whose agent left the catalogue: the hold is cancelled, the job cancelled, nothing thrown", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    h.config.agents = h.config.agents.filter((a) => a.id !== "research-bot");
    const event = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    if (event.type !== "hold_placed") throw new Error("expected hold_placed");
    await h.service.onCardEvent(event);
    expect(job(h, created.jobId)).toMatchObject({ state: "cancelled", failure: "UNKNOWN_AGENT" });
    expect(events(h, created.jobId)).toEqual(["created", "holdFailed"]);
    expect(h.stripe.holds.get(event.paymentIntentId)!.status).toBe("canceled");
    expect(h.store.seenEvent(event.id)).toBe(true);
    expect(h.credit.calls).toEqual([]);
  });

  it("a hold already cancelled when hold_placed is processed is a lost hold: the job is cancelled, nothing thrown", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    const event = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    if (event.type !== "hold_placed") throw new Error("expected hold_placed");
    h.stripe.holds.get(event.paymentIntentId)!.status = "canceled";
    const cancel = vi.spyOn(h.stripe, "cancel");
    await h.service.onCardEvent(event);
    expect(job(h, created.jobId)).toMatchObject({ state: "cancelled", failure: "HOLD_LOST", paymentIntentId: event.paymentIntentId });
    expect(events(h, created.jobId)).toEqual(["created", "holdFailed"]);
    expect(cancel).not.toHaveBeenCalled();
    expect(h.store.seenEvent(event.id)).toBe(true);
    expect(h.credit.calls).toEqual([]);
  });

  it("refuses a fourth open job on the same card", async () => {
    const h = setup();
    for (let i = 0; i < 3; i++) expect(job(h, (await hire(h, { maxTipCents: 0 })).jobId).state).toBe("financed");
    const { jobId, pi } = await hire(h, { maxTipCents: 0 });
    expect(job(h, jobId)).toMatchObject({ state: "cancelled", failure: "TOO_MANY_OPEN_JOBS" });
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "limitsExceeded"]);
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    expect(h.credit.calls.filter((c) => c.method === "finance")).toHaveLength(3);
    // another card is not affected
    expect(job(h, (await hire(h, { maxTipCents: 0, fingerprint: "fp_card_2" })).jobId).state).toBe("financed");
  });

  it("refuses a job that would take the card's open exposure over the limit", async () => {
    const h = setup();
    expect(job(h, (await hire(h, { agentId: "big-bot", maxTipCents: 3_000 })).jobId).state).toBe("financed");
    const { jobId, pi } = await hire(h, { agentId: "big-bot", maxTipCents: 3_000 });
    expect(job(h, jobId)).toMatchObject({ state: "cancelled", failure: "EXPOSURE_EXCEEDED" });
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    // 13,000 open + 2,600 new is within 20,000
    expect(job(h, (await hire(h)).jobId).state).toBe("financed");
  });

  it("refuses a hold that ends too soon after the deadline and acceptance window", async () => {
    const h = setup();
    const { jobId, pi } = await hire(h, { captureBefore: T0 + 3_600 + DAY + 21_599 });
    expect(job(h, jobId)).toMatchObject({ state: "cancelled", failure: "HOLD_TOO_SHORT" });
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "limitsExceeded"]);
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    expect(h.credit.calls).toEqual([]);
    expect(job(h, (await hire(h, { captureBefore: T0 + 3_600 + DAY + 21_600 })).jobId).state).toBe("financed");
  });

  it("credit declined: the hold is released, the job is terminal and nothing is owed", async () => {
    const h = setup();
    h.credit.decline = ["BUYER_LIMIT"];
    const { jobId, pi } = await hire(h);
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "released", failure: "CREDIT_DECLINED" });
    expect(j.receivableId).toBeUndefined();
    expect(j.cover).toBeUndefined();
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financingFailed", "released"]);
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    expect(h.credit.calls.map((c) => c.method)).toEqual(["finance"]);
    expect(h.worker.started).toEqual([]);
    expect(h.audits.some((a) => a.type === "finance_unconfirmed")).toBe(false);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("released");
    expect(h.credit.calls.map((c) => c.method)).toEqual(["finance"]);
  });

  it("a generic finance error leaves the job held with the hold intact and the error in history", async () => {
    const h = setup();
    h.credit.financeErrors = 1;
    const { jobId, pi } = await hire(h);
    const j = job(h, jobId);
    expect(j.state).toBe("held");
    expect(j.financeUnconfirmed).toBe(true);
    expect(j.failure).toBeUndefined();
    expect(j.history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("upstream unavailable") });
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error"]);
    expect(h.stripe.holds.get(pi)!.status).toBe("requires_capture");
    expect(h.worker.started).toEqual([]);
  });

  describe("a sweep retry after an unconfirmed finance attempt", () => {
    const methods = (h: H) => h.credit.calls.map((c) => c.method);
    const finances = (h: H) => h.credit.calls.filter((c) => c.method === "finance").map((c) => c.args[0]);

    it("finance failed after funding: the receivable is looked up and adopted, finance is not called again", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      h.credit.financeErrorAfterFunding = true; // the first attempt really funded; only its response was lost
      const { jobId, pi } = await hire(h);
      expect(job(h, jobId).state).toBe("held");
      await h.service.sweep();
      await h.service.sweep();
      const j = job(h, jobId);
      const r = [...h.credit.receivables.values()][0]!;
      expect(j).toMatchObject({ state: "financed", receivableId: r.receivableId, fundedUsdc: "8000000", financeTx: r.txHash });
      expect(j.financeUnconfirmed).toBeUndefined();
      expect(methods(h)).toEqual(["finance", "lookup"]);
      expect(h.credit.calls[1]!.args).toEqual([holdRef(pi)]);
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "finance_recovered", "financed"]);
      expect(h.audits.filter((a) => a.type === "finance_recovered")).toEqual([
        { type: "finance_recovered", jobId, at: T0, fields: { receivableId: r.receivableId, fundedUsdc: "8000000", txHash: r.txHash } },
      ]);
      expect(h.worker.started.map((s) => s.id)).toEqual([jobId]);
    });

    it("finance failed before funding: looked up, nothing found, finance is called a second time and the job is financed", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      const { jobId } = await hire(h);
      expect(h.credit.receivables.size).toBe(0);
      await h.service.sweep();
      const j = job(h, jobId);
      const r = [...h.credit.receivables.values()][0]!;
      expect(j).toMatchObject({ state: "financed", receivableId: r.receivableId, fundedUsdc: "8000000", financeTx: r.txHash });
      expect(j.financeUnconfirmed).toBeUndefined();
      expect(methods(h)).toEqual(["finance", "lookup", "finance"]);
      expect(finances(h)[1]).toEqual(finances(h)[0]);
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "financed"]);
      expect(h.audits.some((a) => a.type === "finance_recovered")).toBe(false);
      expect(h.worker.started.map((s) => s.id)).toEqual([jobId]);
    });

    it("a lookup error leaves the job held with the error recorded and finance not called; the next sweep retries", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      h.credit.lookupErrors = 1;
      const { jobId } = await hire(h);
      await h.service.sweep();
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "held", financeUnconfirmed: true });
      expect(j.history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("lookup: read failed") });
      expect(methods(h)).toEqual(["finance", "lookup"]);
      expect(h.worker.started).toEqual([]);
      await h.service.sweep();
      expect(job(h, jobId).state).toBe("financed");
    });
  });

  describe("a held job with an unconfirmed finance attempt that leaves held", () => {
    const unconfirmedAudits = (h: H) => h.audits.filter((a) => a.type === "finance_unconfirmed");
    const finances = (h: H) => h.credit.calls.filter((c) => c.method === "finance");
    const cancelHold = async (h: H, jobId: string, pi: string) => {
      h.stripe.holds.get(pi)!.status = "canceled";
      await h.service.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: pi, jobId });
    };

    it("finance failed before funding, then hold_canceled: looked up, no loan, released with nothing owed and no audit", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      const { jobId, pi } = await hire(h);
      await cancelHold(h, jobId, pi);
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "released", failure: "HOLD_LOST" });
      expect(j.receivableId).toBeUndefined();
      expect(j.cover).toBeUndefined();
      expect(j.financeUnconfirmed).toBeUndefined();
      expect(h.credit.calls.map((c) => c.method)).toEqual(["finance", "lookup"]);
      expect(h.credit.receivables.size).toBe(0);
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "holdLost", "released"]);
      expect(h.audits.filter((a) => a.type === "finance_unconfirmed" || a.type === "finance_recovered")).toEqual([]);
      expect(h.reserve.stakeOf(seller)).toBe(3_000_000n);
      expect(h.worker.started).toEqual([]);
    });

    it("finance failed after funding, then hold_canceled: the receivable is adopted and the lenders covered, finance once", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      h.credit.financeErrorAfterFunding = true;
      const { jobId, pi } = await hire(h);
      const r = [...h.credit.receivables.values()][0]!;
      await cancelHold(h, jobId, pi);
      const j = job(h, jobId);
      expect(j).toMatchObject({
        state: "covered",
        failure: "HOLD_LOST",
        receivableId: r.receivableId,
        fundedUsdc: "8000000",
        financeTx: r.txHash,
        cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000", lenderLoss: "0" },
      });
      expect(j.financeUnconfirmed).toBeUndefined();
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "finance_recovered", "holdLost", "released", "covered"]);
      expect(finances(h)).toHaveLength(1);
      expect(h.reserve.stakeOf(seller)).toBe(0n);
      expect(h.reserve.reserve()).toBe(45_000_000n);
      expect(h.credit.receivables.size).toBe(1);
      expect(h.worker.started).toEqual([]);
      expect(unconfirmedAudits(h)).toEqual([]);
    });

    it("the lookup throws on hold_canceled: released with the error recorded, one finance_unconfirmed audit and the marker kept", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      h.credit.financeErrorAfterFunding = true;
      h.credit.lookupErrors = 3; // this read and the next two sweeps' reads fail
      const { jobId, pi } = await hire(h);
      await cancelHold(h, jobId, pi);
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "released", failure: "HOLD_LOST", financeUnconfirmed: true });
      expect(j.receivableId).toBeUndefined();
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "error", "holdLost", "released"]);
      expect(j.history[3]!.detail).toContain("lookup: read failed");
      expect(unconfirmedAudits(h)).toEqual([{ type: "finance_unconfirmed", jobId, at: T0, fields: { paymentIntentId: pi } }]);
      expect(h.reserve.stakeOf(seller)).toBe(3_000_000n);
      await h.service.sweep();
      await h.service.sweep();
      expect(job(h, jobId)).toMatchObject({ state: "released", financeUnconfirmed: true });
      expect(h.credit.calls.filter((c) => c.method === "lookup")).toHaveLength(3);
      expect(unconfirmedAudits(h)).toHaveLength(1);
      expect(finances(h)).toHaveLength(1);
      expect(h.worker.started).toEqual([]);
    });

    it("released after a failed lookup: a later sweep finds the funded receivable, adopts it and covers the lenders", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      h.credit.financeErrorAfterFunding = true;
      h.credit.lookupErrors = 1;
      const { jobId, pi } = await hire(h);
      const r = [...h.credit.receivables.values()][0]!;
      await cancelHold(h, jobId, pi);
      expect(job(h, jobId)).toMatchObject({ state: "released", financeUnconfirmed: true });
      await h.service.sweep();
      const j = job(h, jobId);
      expect(j).toMatchObject({
        state: "covered",
        failure: "HOLD_LOST",
        receivableId: r.receivableId,
        cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000", lenderLoss: "0" },
      });
      expect(j.financeUnconfirmed).toBeUndefined();
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "error", "holdLost", "released", "finance_recovered", "covered"]);
      expect(finances(h)).toHaveLength(1);
      expect(unconfirmedAudits(h)).toHaveLength(1);
      expect(h.reserve.stakeOf(seller)).toBe(0n);
      await h.service.sweep();
      expect(h.credit.calls.filter((c) => c.method === "lookup")).toHaveLength(2);
    });

    it("released after a failed lookup: a later sweep that finds no receivable clears the marker with one finance_absent audit", async () => {
      const h = setup();
      h.credit.financeErrors = 1; // failed before funding
      h.credit.lookupErrors = 1;
      const { jobId, pi } = await hire(h);
      await cancelHold(h, jobId, pi);
      expect(job(h, jobId)).toMatchObject({ state: "released", financeUnconfirmed: true });
      await h.service.sweep();
      expect(job(h, jobId).financeUnconfirmed).toBeUndefined();
      expect(job(h, jobId).state).toBe("released");
      expect(h.audits.filter((a) => a.type === "finance_absent")).toEqual([
        { type: "finance_absent", jobId, at: T0, fields: { paymentIntentId: pi, state: "none" } },
      ]);
      await h.service.sweep();
      await h.service.sweep();
      expect(h.credit.calls.filter((c) => c.method === "lookup")).toHaveLength(2);
      expect(h.audits.filter((a) => a.type === "finance_absent")).toHaveLength(1);
      expect(unconfirmedAudits(h)).toHaveLength(1);
      expect(h.reserve.stakeOf(seller)).toBe(3_000_000n);
    });

    it("a crash during the finance call leaves the marker on disk; after a restart, hold_canceled adopts and covers the loan", async () => {
      const h = setup();
      const real = h.credit.finance.bind(h.credit);
      vi.spyOn(h.credit, "finance").mockImplementationOnce(async (i) => {
        await real(i); // the receivable is funded on chain...
        return new Promise<never>(() => {}); // ...and the process dies before the answer comes back
      });
      const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
      const placed = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
      if (placed.type !== "hold_placed") throw new Error("expected hold_placed");
      void h.service.onCardEvent(placed);
      await vi.waitFor(() => expect(h.credit.receivables.size).toBe(1));
      expect(job(h, created.jobId)).toMatchObject({ state: "held", financeUnconfirmed: true });

      const after = h.restart();
      h.stripe.holds.get(placed.paymentIntentId)!.status = "canceled";
      await after.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: placed.paymentIntentId, jobId: created.jobId });
      const r = [...h.credit.receivables.values()][0]!;
      expect(job(h, created.jobId)).toMatchObject({
        state: "covered",
        failure: "HOLD_LOST",
        receivableId: r.receivableId,
        cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000" },
      });
      expect(job(h, created.jobId).financeUnconfirmed).toBeUndefined();
    });

    it("an uploaded but unfunded receivable on hold_canceled is no loan: released with nothing owed and no audit", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      const { jobId, pi } = await hire(h);
      vi.spyOn(h.credit, "lookup").mockResolvedValueOnce({ state: "unfunded", receivableId: keccak256(toHex("uploaded")) });
      await cancelHold(h, jobId, pi);
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "released", failure: "HOLD_LOST" });
      expect(j.receivableId).toBeUndefined();
      expect(j.financeUnconfirmed).toBeUndefined();
      expect(finances(h)).toHaveLength(1);
      expect(h.audits.filter((a) => a.type === "finance_unconfirmed" || a.type === "finance_recovered")).toEqual([]);
      expect(h.audits.filter((a) => a.type === "finance_absent")).toEqual([{ type: "finance_absent", jobId, at: T0, fields: { paymentIntentId: pi, state: "unfunded" } }]);
    });

    it("declined on the sweep retry after a failure before funding: looked up again, released with nothing owed and no audit", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      const { jobId, pi } = await hire(h);
      h.credit.decline = ["BUYER_LIMIT"];
      await h.service.sweep();
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "released", failure: "CREDIT_DECLINED" });
      expect(j.receivableId).toBeUndefined();
      expect(j.cover).toBeUndefined();
      expect(j.financeUnconfirmed).toBeUndefined();
      expect(h.credit.calls.map((c) => c.method)).toEqual(["finance", "lookup", "finance", "lookup"]);
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "financingFailed", "released"]);
      expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
      expect(unconfirmedAudits(h)).toEqual([]);
      expect(h.worker.started).toEqual([]);
    });
  });

  describe("a held job with an unconfirmed finance attempt past its deadline", () => {
    const deadlineAudits = (h: H) => h.audits.filter((a) => a.type === "finance_unconfirmed" || a.type === "finance_recovered");

    it("never funded: looked up, nothing found, released with CREDIT_DECLINED, no cover and one finance_absent audit", async () => {
      const h = setup();
      h.credit.financeErrors = 99;
      const { jobId, pi } = await hire(h);
      h.clock.advance(1_800);
      await h.service.sweep();
      expect(job(h, jobId).state).toBe("held");
      h.clock.advance(1_801); // past the deadline
      await h.service.sweep();
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "released", failure: "CREDIT_DECLINED" });
      expect(j.receivableId).toBeUndefined();
      expect(j.cover).toBeUndefined();
      expect(j.financeUnconfirmed).toBeUndefined();
      expect(h.audits.filter((a) => a.type === "finance_absent")).toEqual([
        { type: "finance_absent", jobId, at: T0 + 3_601, fields: { paymentIntentId: pi, state: "none" } },
      ]);
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "financingFailed", "released"]);
      expect(j.history[2]).toMatchObject({ event: "error", count: 2, at: T0 + 1_800 }); // the same error twice, kept as one entry
      expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
      expect(h.credit.calls.map((c) => c.method)).toEqual(["finance", "lookup", "finance", "lookup"]);
      expect(deadlineAudits(h)).toEqual([]);
      expect(h.reserve.stakeOf(seller)).toBe(3_000_000n);
      expect(h.worker.started).toEqual([]);
      await h.service.sweep();
      expect(job(h, jobId).state).toBe("released");
      expect(deadlineAudits(h)).toEqual([]);
    });

    it("funded with the response lost: the receivable is adopted and the lenders covered, finance once", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      h.credit.financeErrorAfterFunding = true;
      const { jobId, pi } = await hire(h);
      const r = [...h.credit.receivables.values()][0]!;
      h.clock.advance(3_601); // the first sweep runs past the deadline
      await h.service.sweep();
      const j = job(h, jobId);
      expect(j).toMatchObject({
        state: "covered",
        failure: "FINANCE_UNCONFIRMED",
        receivableId: r.receivableId,
        fundedUsdc: "8000000",
        financeTx: r.txHash,
        cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000", lenderLoss: "0" },
      });
      expect(j.financeUnconfirmed).toBeUndefined();
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "finance_recovered", "financingFailed", "released", "covered"]);
      expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
      expect(h.credit.calls.filter((c) => c.method === "finance")).toHaveLength(1);
      expect(deadlineAudits(h)).toEqual([
        { type: "finance_recovered", jobId, at: T0 + 3_601, fields: { receivableId: r.receivableId, fundedUsdc: "8000000", txHash: r.txHash } },
      ]);
      expect(h.reserve.stakeOf(seller)).toBe(0n);
      expect(h.reserve.reserve()).toBe(45_000_000n);
      expect(h.worker.started).toEqual([]);
    });

    it("the lookup throws: released with FINANCE_UNCONFIRMED, the error recorded, one finance_unconfirmed audit and the marker kept", async () => {
      const h = setup();
      h.credit.financeErrors = 1;
      h.credit.financeErrorAfterFunding = true;
      h.credit.lookupErrors = 2; // this read and the next sweep's read fail
      const { jobId, pi } = await hire(h);
      h.clock.advance(3_601);
      await h.service.sweep();
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "released", failure: "FINANCE_UNCONFIRMED", financeUnconfirmed: true });
      expect(j.receivableId).toBeUndefined();
      expect(j.cover).toBeUndefined();
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "error", "financingFailed", "released"]);
      expect(j.history[3]!.detail).toContain("lookup: read failed");
      expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
      expect(deadlineAudits(h)).toEqual([{ type: "finance_unconfirmed", jobId, at: T0 + 3_601, fields: { paymentIntentId: pi } }]);
      expect(h.credit.calls.filter((c) => c.method === "finance")).toHaveLength(1);
      expect(h.reserve.stakeOf(seller)).toBe(3_000_000n);
      await h.service.sweep();
      expect(job(h, jobId).state).toBe("released");
      expect(deadlineAudits(h)).toHaveLength(1);
      await h.service.sweep(); // the read works again: the funded receivable is adopted and covered
      expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "FINANCE_UNCONFIRMED", cover: { owedUsdc: "8000000" } });
      expect(deadlineAudits(h).map((a) => a.type)).toEqual(["finance_unconfirmed", "finance_recovered"]);
    });

    it("a crash during the finance call leaves the marker on disk; a restarted sweep past the deadline adopts and covers the loan", async () => {
      const h = setup();
      const real = h.credit.finance.bind(h.credit);
      vi.spyOn(h.credit, "finance").mockImplementationOnce(async (i) => {
        await real(i);
        return new Promise<never>(() => {});
      });
      const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
      const placed = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
      if (placed.type !== "hold_placed") throw new Error("expected hold_placed");
      void h.service.onCardEvent(placed);
      await vi.waitFor(() => expect(h.credit.receivables.size).toBe(1));
      expect(job(h, created.jobId)).toMatchObject({ state: "held", financeUnconfirmed: true });

      h.clock.advance(3_601);
      await h.restart().sweep();
      const r = [...h.credit.receivables.values()][0]!;
      expect(job(h, created.jobId)).toMatchObject({
        state: "covered",
        failure: "FINANCE_UNCONFIRMED",
        receivableId: r.receivableId,
        cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000" },
      });
      expect(h.credit.calls.filter((c) => c.method === "finance")).toHaveLength(1);
      expect(h.stripe.holds.get(placed.paymentIntentId)!.status).toBe("canceled");
    });
  });

  it("a worker that fails is recorded, not thrown, and retried by the sweep: at most 3 attempts, at least 60 s apart", async () => {
    const h = setup();
    h.worker.fail = new Error("budget refused");
    const { jobId } = await hire(h);
    const failedOnce = () => job(h, jobId).history.some((e) => e.event === "error" && e.detail?.includes("budget refused"));
    await vi.waitFor(() => expect(failedOnce()).toBe(true));
    expect(job(h, jobId)).toMatchObject({ state: "financed", workerAttempts: 1, workerStartedAt: T0, workerFailedAt: T0 });

    h.clock.advance(59);
    await h.service.sweep();
    expect(h.worker.started).toHaveLength(1); // too soon

    h.clock.advance(1);
    await h.service.sweep();
    expect(h.worker.started).toHaveLength(2);
    await vi.waitFor(() => expect(job(h, jobId).workerFailedAt).toBe(T0 + 60));
    expect(job(h, jobId)).toMatchObject({ workerAttempts: 2, workerStartedAt: T0 + 60 });

    h.clock.advance(60);
    await h.service.sweep();
    await vi.waitFor(() => expect(job(h, jobId).workerFailedAt).toBe(T0 + 120));
    expect(job(h, jobId).workerAttempts).toBe(3);

    h.clock.advance(600);
    await h.service.sweep();
    await h.restart().sweep(); // a new process does not reset the count either
    expect(h.worker.started).toHaveLength(3);
    expect(job(h, jobId).history.filter((e) => e.event === "error")).toEqual([
      expect.objectContaining({ detail: expect.stringContaining("budget refused"), count: 3 }),
    ]);
  });

  it("a retried worker that succeeds delivers, and a worker still running is not started twice", async () => {
    const h = setup();
    h.worker.fail = new Error("purchase rejected");
    const { jobId } = await hire(h);
    await vi.waitFor(() => expect(job(h, jobId).workerFailedAt).toBe(T0));
    h.worker.fail = undefined;
    h.clock.advance(60);
    await h.service.sweep();
    await h.service.sweep();
    expect(h.worker.started).toHaveLength(2);
    expect(job(h, jobId)).toMatchObject({ workerAttempts: 2, workerStartedAt: T0 + 60, workerFailedAt: T0 });
    h.clock.advance(600);
    await h.service.sweep();
    expect(h.worker.started).toHaveLength(2);
    expect((await h.service.deliver(jobId, GOOD)).state).toBe("passed");
  });

  it("a failed worker is never retried after the job's deadline", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    h.clock.advance(3_590);
    h.store.put({ ...job(h, jobId), workerFailedAt: T0 + 3_590 }); // the first attempt failed just before the deadline
    h.clock.advance(60);
    // The sweep's own deadline check (resume) would fail the job first; switch it off to reach the worker's guard.
    const resume = vi.spyOn(h.service as unknown as { resume(id: string): Promise<void> }, "resume").mockResolvedValue(undefined);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
    expect(h.worker.started).toHaveLength(1);
    resume.mockRestore();
    await h.service.sweep();
    expect(h.worker.started).toHaveLength(1);
    expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "DEADLINE_PASSED" });
  });

  it("a new process restarts the worker of a financed job an earlier process started, once, and records the new start", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    expect(job(h, jobId).workerStartedAt).toBe(T0);
    h.clock.advance(120);
    const after = h.restart();
    await after.sweep();
    await after.sweep();
    expect(h.worker.started.map((s) => s.id)).toEqual([jobId, jobId]);
    expect(job(h, jobId).workerStartedAt).toBe(T0 + 120);
    h.clock.advance(60);
    await after.sweep();
    expect(h.worker.started).toHaveLength(2);
  });

  it("a job whose worker this process started is not started again, even in the same second it booted", async () => {
    const h = setup();
    const { jobId } = await hire(h); // started at T0, the second the service was built
    await h.service.sweep();
    h.clock.advance(60);
    await h.service.sweep();
    expect(h.worker.started.map((s) => s.id)).toEqual([jobId]);
    expect(job(h, jobId).workerStartedAt).toBe(T0);
  });
});

describe("onCardEvent", () => {
  it("handles a duplicate webhook event once", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    const event = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    const getHold = vi.spyOn(h.stripe, "getHold");
    await Promise.all([h.service.onCardEvent(event), h.service.onCardEvent(event)]);
    await h.service.onCardEvent(event);
    await h.service.idle();
    expect(getHold).toHaveBeenCalledTimes(1);
    expect(h.credit.calls.filter((c) => c.method === "finance")).toHaveLength(1);
    expect(h.store.seenEvent(event.id)).toBe(true);
  });

  it("does not mark an event seen when its handling fails, so a redelivery is processed", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    const event = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    vi.spyOn(h.stripe, "getHold").mockRejectedValueOnce(new Error("stripe down"));
    await expect(h.service.onCardEvent(event)).rejects.toThrow("stripe down");
    expect(h.store.seenEvent(event.id)).toBe(false);
    expect(job(h, created.jobId).state).toBe("requested");
    await h.service.onCardEvent(event);
    await h.service.idle();
    expect(h.store.seenEvent(event.id)).toBe(true);
    expect(job(h, created.jobId).state).toBe("financed");
  });

  it("ignored events do nothing", async () => {
    const h = setup();
    await h.service.onCardEvent({ id: "evt_x", type: "ignored" });
    expect(h.store.seenEvent("evt_x")).toBe(false);
  });

  it("dispute_opened marks the job disputed and audits it, without a state change", async () => {
    const h = setup();
    const { jobId, pi } = await hire(h);
    await h.service.onCardEvent({ id: "evt_d", type: "dispute_opened", paymentIntentId: pi });
    expect(job(h, jobId)).toMatchObject({ state: "financed", disputed: true });
    expect(h.service.view(jobId).disputed).toBe(true);
    expect(h.audits.filter((a) => a.type === "dispute_opened")).toEqual([
      { type: "dispute_opened", jobId, at: T0, fields: { paymentIntentId: pi } },
    ]);
  });
});

describe("deliver, accept and the capture path", () => {
  const cases = [
    { name: "rating 5", rating: 5 as number | null, captured: 2_600, tip: { operator: 480, lenders: 60, reserve: 60 } },
    { name: "rating 4", rating: 4, captured: 2_300, tip: { operator: 240, lenders: 30, reserve: 30 } },
    { name: "rating 3", rating: 3, captured: 2_000, tip: { operator: 0, lenders: 0, reserve: 0 } },
    { name: "acceptance by timeout", rating: null, captured: 2_000, tip: { operator: 0, lenders: 0, reserve: 0 } },
  ];

  it.each(cases)("happy path, $name: captures, repays the lenders first, then splits the tip", async (c) => {
    const h = setup();
    const repaySpy = vi.spyOn(h.credit, "repay");
    const { jobId, pi } = await hire(h);
    const receivableId = job(h, jobId).receivableId!;

    h.clock.advance(600);
    const delivered = await h.service.deliver(jobId, GOOD);
    expect(delivered.state).toBe("passed");
    expect(delivered.deliverable).toEqual({ text: GOOD, hash: keccak256(toHex(GOOD)), deliveredAt: T0 + 600, preview: previewOf(GOOD) });
    expect(delivered.evaluation?.verdict).toBe("pass");

    if (c.rating === null) {
      h.clock.advance(3_000 + DAY); // exactly acceptBy: still the customer's to decide
      await h.service.sweep();
      expect(job(h, jobId).state).toBe("passed");
      h.clock.advance(1);
      await h.service.sweep();
    } else {
      expect((await h.service.accept(jobId, c.rating)).state).toBe("settled");
    }

    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "settled", rating: c.rating, capturedCents: c.captured, tip: c.tip });
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financed", "delivered", "evaluatedPass", "accepted", "captured", "repaid"]);
    expect(h.stripe.holds.get(pi)).toMatchObject({ status: "captured", capturedCents: c.captured });
    expect(repaySpy.mock.calls).toEqual([[receivableId, 20_000_000n, "1"]]);
    expect(j.repayTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(h.credit.receivables.get(receivableId)!.repaidUsdc).toBe(20_000_000n);

    const operatorUsdc = BigInt(c.tip.operator) * 10_000n;
    expect(h.payout.transfers).toEqual(c.tip.operator > 0 ? [{ to: seller, usdc: operatorUsdc, memo: `c2e-tip:${jobId}`, txId: expect.any(String) }] : []);
    expect(j.tipTx).toBe(h.payout.transfers[0]?.txId);
    expect(h.reserve.reserve()).toBe(50_000_000n + BigInt(c.tip.reserve) * 10_000n);
    expect(h.reserve.lenderBonus(receivableId)).toBe(BigInt(c.tip.lenders) * 10_000n);
    expect(h.reserve.stakeOf(seller)).toBe(3_000_000n);
  });

  it("deliver needs a financed job, and accept a passed job with a valid rating", async () => {
    const h = setup();
    await expectJobError(h.service.deliver("job_unknown", GOOD), "NOT_FOUND", 404);
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    await expectJobError(h.service.deliver(created.jobId, GOOD), "BAD_STATE", 409);
    const { jobId } = await hire(h);
    await expectJobError(h.service.accept(jobId, 5), "BAD_STATE", 409);
    await h.service.deliver(jobId, GOOD);
    await expectJobError(h.service.deliver(jobId, GOOD), "BAD_STATE", 409);
    for (const bad of [0, 6, 4.5, Number.NaN]) await expectJobError(h.service.accept(jobId, bad), "BAD_RATING", 400);
    expect(job(h, jobId).state).toBe("passed");
  });

  it("a delivery after the deadline fails the job with DEADLINE_PASSED", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    h.clock.advance(3_601);
    await expectJobError(h.service.deliver(jobId, GOOD), "DEADLINE_PASSED", 409);
    expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "DEADLINE_PASSED" });
    expect(job(h, jobId).deliverable).toBeUndefined();
  });

  it("an evaluator error leaves the job delivered; sweep re-runs the evaluation", async () => {
    const judge = new FakeJudge();
    const h = setup({ judge });
    const { jobId } = await hire(h);
    vi.spyOn(judge, "judge").mockRejectedValueOnce(new Error("judge unavailable"));
    await expect(h.service.deliver(jobId, GOOD)).rejects.toThrow("judge unavailable");
    expect(job(h, jobId).state).toBe("delivered");
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "passed", evaluation: { verdict: "pass", judge: { pass: true } } });
  });

  it("evaluator fail: the hold is released and the lenders are covered from stake, then reserve", async () => {
    const h = setup({ stake: 3_000_000n, reserve: 50_000_000n });
    h.credit.feeUsdc = 500_000n;
    const repaySpy = vi.spyOn(h.credit, "repay");
    const { jobId, pi } = await hire(h);
    const receivableId = job(h, jobId).receivableId!;

    const out = await h.service.deliver(jobId, BAD);
    expect(out.state).toBe("covered");
    const j = job(h, jobId);
    expect(j).toMatchObject({
      failure: "EVALUATION_FAILED",
      evaluation: { verdict: "fail" },
      cover: { owedUsdc: "8500000", fromStake: "3000000", fromReserve: "5500000", lenderLoss: "0", repayTx: expect.stringMatching(/^0x/) },
    });
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financed", "delivered", "evaluatedFail", "released", "covered"]);
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    expect(h.reserve.stakeOf(seller)).toBe(0n);
    expect(h.reserve.reserve()).toBe(44_500_000n);
    expect(repaySpy.mock.calls).toEqual([[receivableId, 8_500_000n, "cover"]]);
    expect(await h.credit.owed(receivableId)).toBe(0n);
    expect(h.payout.transfers).toEqual([]);
  });

  it("lender loss when stake and reserve are too small", async () => {
    const h = setup({ stake: 1_000_000n, reserve: 2_000_000n });
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    expect(job(h, jobId)).toMatchObject({
      state: "covered",
      cover: { owedUsdc: "8000000", fromStake: "1000000", fromReserve: "2000000", lenderLoss: "5000000" },
    });
    expect(h.reserve.stakeOf(seller)).toBe(0n);
    expect(h.reserve.reserve()).toBe(0n);
    expect(await h.credit.owed(job(h, jobId).receivableId!)).toBe(5_000_000n);
  });

  it("nothing in stake or reserve: covered with the whole loss on the lenders and no repayment", async () => {
    const h = setup({ stake: 0n, reserve: 0n });
    const repaySpy = vi.spyOn(h.credit, "repay");
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    expect(job(h, jobId)).toMatchObject({ state: "covered", cover: { lenderLoss: "8000000" } });
    expect(job(h, jobId).cover?.repayTx).toBeUndefined();
    expect(repaySpy).not.toHaveBeenCalled();
  });

  it("capture succeeds but repay fails: sweep settles without a second capture", async () => {
    const h = setup();
    const capture = vi.spyOn(h.stripe, "capture");
    const repay = vi.spyOn(h.credit, "repay").mockRejectedValueOnce(new Error("hedera timeout"));
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    const out = await h.service.accept(jobId, 5);
    expect(out.state).toBe("captured");
    expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("hedera timeout") });
    expect(h.payout.transfers).toEqual([]);

    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "settled", capturedCents: 2_600 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(repay).toHaveBeenCalledTimes(2);
    expect(h.credit.receivables.get(job(h, jobId).receivableId!)!.repaidUsdc).toBe(20_000_000n);
    expect(h.payout.transfers).toHaveLength(1);
    await h.service.sweep();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(repay).toHaveBeenCalledTimes(2);
  });

  it("a capture failure leaves the job accepted; sweep retries with the same idempotency key", async () => {
    const h = setup();
    const capture = vi.spyOn(h.stripe, "capture").mockRejectedValueOnce(new Error("stripe 500"));
    const { jobId, pi } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    expect((await h.service.accept(jobId, 4)).state).toBe("accepted");
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "settled", capturedCents: 2_300 });
    expect(capture.mock.calls).toEqual([
      [pi, 2_300, `capture:${jobId}`],
      [pi, 2_300, `capture:${jobId}`],
    ]);
  });

  it("a capture that finds the hold cancelled or expired fails the accepted job as a lost hold and covers the lenders", async () => {
    const h = setup();
    const { jobId, pi } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    h.stripe.holds.get(pi)!.status = "canceled"; // expired: Stripe cancelled the authorisation
    const capture = vi.spyOn(h.stripe, "capture");
    const j = await h.service.accept(jobId, 5);
    expect(j).toMatchObject({ state: "covered", failure: "HOLD_LOST", rating: 5, cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000" } });
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financed", "delivered", "evaluatedPass", "accepted", "holdLost", "released", "covered"]);
    expect(j.capturedCents).toBeUndefined();
    await h.service.sweep();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(job(h, jobId).state).toBe("covered");
  });

  it("a capture left accepted by an outage takes the lost-hold path on the sweep once the hold is gone", async () => {
    const h = setup();
    vi.spyOn(h.stripe, "capture").mockRejectedValueOnce(new Error("stripe 500"));
    const { jobId, pi } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    expect((await h.service.accept(jobId, 5)).state).toBe("accepted");
    h.stripe.holds.get(pi)!.status = "canceled";
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "HOLD_LOST" });
  });

  it("hold_canceled for an accepted job whose capture failed is a lost hold", async () => {
    const h = setup();
    vi.spyOn(h.stripe, "capture").mockRejectedValueOnce(new Error("stripe 500"));
    const { jobId, pi } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    await h.service.accept(jobId, 5);
    h.stripe.holds.get(pi)!.status = "canceled";
    await h.service.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: pi, jobId });
    expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "HOLD_LOST" });
  });

  it("two concurrent accept calls capture once", async () => {
    const h = setup();
    const capture = vi.spyOn(h.stripe, "capture");
    const repay = vi.spyOn(h.credit, "repay");
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    const results = await Promise.allSettled([h.service.accept(jobId, 5), h.service.accept(jobId, 4)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "BAD_STATE", status: 409 });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(repay).toHaveBeenCalledTimes(1);
    expect(job(h, jobId)).toMatchObject({ state: "settled", rating: 5, capturedCents: 2_600 });
    expect(h.payout.transfers).toHaveLength(1);
  });

  it("a tip payout failure is recorded, does not undo settlement and is not retried", async () => {
    const h = setup();
    h.payout.fail = new Error("payout account empty");
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    expect((await h.service.accept(jobId, 5)).state).toBe("settled");
    const j = job(h, jobId);
    expect(j.tip).toEqual({ operator: 480, lenders: 60, reserve: 60 });
    expect(j.tipTx).toBeUndefined();
    expect(j.history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("payout account empty") });
    expect(h.reserve.reserve()).toBe(50_600_000n);
    h.payout.fail = undefined;
    await h.service.sweep();
    expect(h.payout.transfers).toEqual([]);
  });

  it("without a payout port the operator's share is not paid; reserve and lender bonus still accrue", async () => {
    const h = setup({ payout: false });
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    await h.service.accept(jobId, 5);
    expect(job(h, jobId)).toMatchObject({ state: "settled", tip: { operator: 480, lenders: 60, reserve: 60 } });
    expect(job(h, jobId).tipTx).toBeUndefined();
    expect(h.reserve.reserve()).toBe(50_600_000n);
    expect(h.reserve.lenderBonus(job(h, jobId).receivableId!)).toBe(600_000n);
  });

  it("a crash in the tip step is resumed by sweep, crediting the reserve and paying the operator once", async () => {
    const h = setup();
    const credit = vi.spyOn(h.reserve, "accrueLenderBonus").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    expect((await h.service.accept(jobId, 5)).state).toBe("settled");
    expect(job(h, jobId).tip).toBeUndefined();
    await h.service.sweep();
    await h.service.sweep();
    expect(job(h, jobId).tip).toEqual({ operator: 480, lenders: 60, reserve: 60 });
    expect(credit).toHaveBeenCalledTimes(2);
    expect(h.reserve.reserve()).toBe(50_600_000n);
    expect(h.reserve.lenderBonus(job(h, jobId).receivableId!)).toBe(600_000n);
    expect(h.payout.transfers).toHaveLength(1);
  });
});

describe("hold lost, sweep and view", () => {
  it("hold_canceled on a financed job fails it and covers the lenders", async () => {
    const h = setup();
    const { jobId, pi } = await hire(h);
    h.stripe.holds.get(pi)!.status = "canceled"; // Stripe released the hold on its own
    await h.service.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: pi, jobId });
    expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "HOLD_LOST", cover: { owedUsdc: "8000000", fromStake: "3000000" } });
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financed", "holdLost", "released", "covered"]);
    await expectJobError(h.service.deliver(jobId, GOOD), "BAD_STATE", 409);
  });

  it("a hold_canceled that arrives while financing is in flight waits for it, then fails and covers the job", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    const placed = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    if (placed.type !== "hold_placed") throw new Error("expected hold_placed");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realFinance = h.credit.finance.bind(h.credit);
    vi.spyOn(h.credit, "finance").mockImplementationOnce(async (i) => {
      await gate;
      return realFinance(i);
    });
    const first = h.service.onCardEvent(placed);
    await vi.waitFor(() => expect(job(h, created.jobId).state).toBe("held"));
    h.stripe.holds.get(placed.paymentIntentId)!.status = "canceled";
    const second = h.service.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: placed.paymentIntentId, jobId: created.jobId });
    release();
    await Promise.all([first, second]);
    await h.service.idle();
    expect(events(h, created.jobId)).toEqual(["created", "holdConfirmed", "financed", "holdLost", "released", "covered"]);
    expect(job(h, created.jobId)).toMatchObject({ state: "covered", failure: "HOLD_LOST", fundedUsdc: "8000000", cover: { owedUsdc: "8000000" } });
    expect(h.worker.started).toEqual([]);
    expect(job(h, created.jobId).workerStartedAt).toBeUndefined();
  });

  it("a hold_canceled that arrives while the hold is being read is applied before financing: released, no loan taken", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
    const placed = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    if (placed.type !== "hold_placed") throw new Error("expected hold_placed");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realGetHold = h.stripe.getHold.bind(h.stripe);
    const getHold = vi.spyOn(h.stripe, "getHold").mockImplementationOnce(async (pi) => {
      const hold = await realGetHold(pi);
      await gate;
      return hold;
    });
    const first = h.service.onCardEvent(placed);
    await vi.waitFor(() => expect(getHold).toHaveBeenCalled());
    h.stripe.holds.get(placed.paymentIntentId)!.status = "canceled";
    const second = h.service.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: placed.paymentIntentId, jobId: created.jobId });
    release();
    await Promise.all([first, second]);
    await h.service.idle();
    expect(job(h, created.jobId)).toMatchObject({ state: "released", failure: "HOLD_LOST" });
    expect(events(h, created.jobId)).toEqual(["created", "holdConfirmed", "holdLost", "released"]);
    expect(h.credit.calls).toEqual([]);
    expect(h.worker.started).toEqual([]);
  });

  it("hold_canceled is ignored for a job that is not holding funds, or for another payment intent", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    await h.service.onCardEvent({ id: "evt_other", type: "hold_canceled", paymentIntentId: "pi_other", jobId });
    expect(job(h, jobId).state).toBe("financed");
    await h.service.deliver(jobId, GOOD);
    await h.service.accept(jobId, 3);
    const { pi } = { pi: job(h, jobId).paymentIntentId! };
    await h.service.onCardEvent({ id: "evt_late", type: "hold_canceled", paymentIntentId: pi, jobId });
    expect(job(h, jobId).state).toBe("settled");
  });

  it("the deadline sweep fails a financed job that never delivered and covers it", async () => {
    const h = setup();
    const { jobId, pi } = await hire(h);
    h.clock.advance(3_600);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
    h.clock.advance(1);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "DEADLINE_PASSED", cover: { fromStake: "3000000", fromReserve: "5000000" } });
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financed", "deadlinePassed", "released", "covered"]);
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
  });

  it("sweep retries the cancel for a job stuck in failed, and the cover for one stuck in released", async () => {
    const h = setup();
    const cancel = vi.spyOn(h.stripe, "cancel").mockRejectedValueOnce(new Error("stripe down"));
    const owed = vi.spyOn(h.credit, "owed");
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    expect(job(h, jobId).state).toBe("failed");
    owed.mockRejectedValueOnce(new Error("mirror node down"));
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("released");
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("covered");
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(h.reserve.entries().filter((e) => e.kind === "cover")).toHaveLength(1);
  });

  it("collapses repeated errors of one stage into one entry with the latest message and a count", async () => {
    const judge = new FakeJudge();
    const h = setup({ judge });
    let n = 0;
    vi.spyOn(judge, "judge").mockImplementation(async () => {
      throw new Error(`judge 503 (request req_${++n})`); // the text differs on every attempt
    });
    const { jobId } = await hire(h);
    await expect(h.service.deliver(jobId, GOOD)).rejects.toThrow(/judge 503/);
    for (let i = 0; i < 99; i++) {
      h.clock.advance(30);
      await h.service.sweep();
    }
    const errors = job(h, jobId).history.filter((e) => e.event === "error");
    expect(errors).toEqual([{ at: T0 + 99 * 30, event: "error", detail: "evaluation: judge 503 (request req_100)", count: 100 }]);
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financed", "delivered", "error"]);
  });

  it("an error of another stage in between starts a new entry", async () => {
    const h = setup();
    h.credit.financeErrors = 99;
    const { jobId } = await hire(h); // finance error 1
    await h.service.sweep(); // lookup ok, finance error 2: same stage
    h.credit.lookupErrors = 1;
    await h.service.sweep(); // finance lookup error
    await h.service.sweep(); // lookup ok, finance error 3: a new entry
    await h.service.sweep(); // finance error 4: collapsed into it
    const errors = job(h, jobId).history.filter((e) => e.event === "error");
    expect(errors.map((e) => [e.detail?.slice(0, e.detail.indexOf(": ")), e.count])).toEqual([
      ["finance", 2],
      ["finance lookup", undefined],
      ["finance", 2],
    ]);
  });

  it("sweep cancels the hold of a job whose financing failed and whose cancel failed", async () => {
    const h = setup();
    h.credit.decline = ["NO_LENDER_FUNDS"];
    vi.spyOn(h.stripe, "cancel").mockRejectedValueOnce(new Error("stripe down"));
    const { jobId, pi } = await hire(h);
    expect(job(h, jobId)).toMatchObject({ state: "failed", failure: "CREDIT_DECLINED" });
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("released");
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
  });

  it("sweep finances a job left in held by a crash", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    const j = job(h, jobId);
    // the record a crash between storing the hold and financing it leaves behind
    h.store.put({
      ...j,
      state: "held",
      receivableId: undefined,
      fundedUsdc: undefined,
      financeTx: undefined,
      workerStartedAt: undefined,
      history: j.history.slice(0, 2),
    });
    h.worker.started.length = 0;
    await h.restart().sweep();
    expect(job(h, jobId)).toMatchObject({ state: "financed", receivableId: j.receivableId, fundedUsdc: "8000000" });
    expect(h.worker.started.map((s) => s.id)).toEqual([jobId]);
  });

  it("sweep starts the worker for a financed job a crash left unstarted, once", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    h.store.put({ ...job(h, jobId), workerStartedAt: undefined }); // crashed between storing financed and starting
    h.worker.started.length = 0;
    h.clock.advance(60);
    const after = h.restart();
    await after.sweep();
    await after.sweep();
    expect(h.worker.started.map((s) => s.id)).toEqual([jobId]);
    expect(job(h, jobId)).toMatchObject({ state: "financed", workerStartedAt: T0 + 60 });
    // a redelivered hold_placed does not start it again either
    await after.onCardEvent({ id: "evt_redelivered", type: "hold_placed", paymentIntentId: job(h, jobId).paymentIntentId!, jobId });
    expect(h.worker.started).toHaveLength(1);
  });

  it("one job's error does not stop the sweep", async () => {
    const h = setup();
    const a = await hire(h);
    const b = await hire(h, { fingerprint: "fp_card_2" });
    h.clock.advance(3_601);
    const owed = vi.spyOn(h.credit, "owed").mockRejectedValueOnce(new Error("boom"));
    await h.service.sweep();
    expect([job(h, a.jobId).state, job(h, b.jobId).state].sort()).toEqual(["covered", "released"]);
    expect(owed).toHaveBeenCalledTimes(2);
  });

  it("view hides the deliverable before passed, shows only its preview until the card is charged, and never exposes secret fields", async () => {
    const judge = new FakeJudge();
    const h = setup({ judge });
    const { jobId, token, pi } = await hire(h);
    vi.spyOn(judge, "judge").mockRejectedValueOnce(new Error("judge unavailable"));
    await h.service.deliver(jobId, GOOD).catch(() => undefined);

    const delivered = h.service.view(jobId);
    expect(delivered.state).toBe("delivered");
    expect(delivered.deliverable).toBeUndefined();
    expect(JSON.stringify(delivered)).not.toContain("Hedera stablecoin");

    await h.service.sweep();
    const passed = h.service.view(jobId);
    expect(passed.deliverable).toEqual({ preview: previewOf(GOOD), hash: keccak256(toHex(GOOD)), chars: GOOD.length, unlocked: false });
    expect(passed.evaluation).toEqual({ verdict: "pass", checks: expect.any(Array) });
    expect(passed.history.every((e) => Object.keys(e).sort().join() === "at,event")).toBe(true);
    await h.service.accept(jobId, 5);

    const settled = h.service.view(jobId);
    expect(settled).toMatchObject({ id: jobId, agentId: "research-bot", state: "settled", priceCents: 2_000, maxTipCents: 600, capturedCents: 2_600, rating: 5 });
    expect(settled.tipCents).toBe(600);
    expect(settled.tipSplit).toEqual({ operator: 480, lenders: 60, reserve: 60 });
    expect(settled.deliverable).toEqual({ preview: previewOf(GOOD), hash: keccak256(toHex(GOOD)), chars: GOOD.length, unlocked: true, text: GOOD });
    const j = job(h, jobId);
    const json = JSON.stringify(settled);
    for (const secret of [token, j.tokenHash, pi, "fp_card_1", TOKEN_ACME, j.receivableId!, "judge"]) expect(json).not.toContain(secret);
    expect(Object.keys(settled)).not.toEqual(expect.arrayContaining(["tokenHash"]));
    for (const k of ["tokenHash", "cardFingerprint", "paymentIntentId", "seller", "brief", "cover", "tip", "repayTx"]) expect(settled).not.toHaveProperty(k);

    const h2 = setup();
    const failed = await hire(h2);
    await h2.service.deliver(failed.jobId, BAD);
    expect(h2.service.view(failed.jobId).deliverable).toBeUndefined();
  });
});

describe("access, abuse limits and the abandoned-job sweep", () => {
  const create = (h: H, client?: string) => h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600, ...(client ? { client } : {}) });

  it("refuses a client's sixth unpaid job with TOO_MANY_UNPAID (429), counting only jobs still requested, and stores only a hash of the client", async () => {
    const h = setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await create(h, "203.0.113.7")).jobId);
    await expectJobError(create(h, "203.0.113.7"), "TOO_MANY_UNPAID", 429);
    expect(h.store.list()).toHaveLength(5);
    await create(h, "198.51.100.1"); // another client
    await create(h); // no client (a direct call): not limited

    const j = job(h, ids[0]!);
    expect(j.clientRef).toBe(sha256("203.0.113.7"));
    expect(JSON.stringify(h.store.list())).not.toContain("203.0.113.7");

    const placed = h.stripe.placeHold(ids[0]!, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    await h.service.onCardEvent(placed);
    await h.service.idle();
    await create(h, "203.0.113.7"); // one of the five was paid
  });

  it("the sweep closes a job still requested more than 24 hours after creation as ABANDONED, without calling Stripe", async () => {
    const h = setup();
    const { jobId } = await create(h);
    const cancel = vi.spyOn(h.stripe, "cancel");
    h.clock.advance(DAY);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("requested");
    h.clock.advance(1);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "cancelled", failure: "ABANDONED" });
    expect(events(h, jobId)).toEqual(["created", "holdFailed"]);
    expect(cancel).not.toHaveBeenCalled();
    expect(h.audits.map((a) => a.type)).toEqual(["holdFailed"]);
  });

  it("a hold placed after its job was abandoned is cancelled at once, so the card is not left held", async () => {
    const h = setup();
    const { jobId } = await create(h);
    h.clock.advance(DAY + 1);
    await h.service.sweep();
    const placed = h.stripe.placeHold(jobId, { amountCents: 2_600, captureBefore: T0 + 8 * DAY, fingerprint: "fp" });
    if (placed.type !== "hold_placed") throw new Error("expected hold_placed");
    await h.service.onCardEvent(placed);
    await h.service.idle();
    expect(h.stripe.holds.get(placed.paymentIntentId)!.status).toBe("canceled");
    expect(job(h, jobId)).toMatchObject({ state: "cancelled", failure: "ABANDONED", paymentIntentId: placed.paymentIntentId });
    expect(events(h, jobId)).toEqual(["created", "holdFailed", "late_hold_cancelled"]);
    expect(h.store.seenEvent(placed.id)).toBe(true);
    expect(h.credit.calls).toEqual([]);
  });
});

describe("the customer's tip, the public audit view and the admin operations", () => {
  it("the customer's view shows the tip charged once captured, and its split once settled", async () => {
    const h = setup();
    vi.spyOn(h.credit, "repay").mockRejectedValueOnce(new Error("relay 502"));
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    await h.service.accept(jobId, 4);
    expect(h.service.view(jobId)).toMatchObject({ state: "captured", capturedCents: 2_300, tipCents: 300 });
    expect(h.service.view(jobId).tipSplit).toBeUndefined();
    await h.service.sweep();
    expect(h.service.view(jobId)).toMatchObject({ state: "settled", tipCents: 300, tipSplit: { operator: 240, lenders: 30, reserve: 30 } });
    expect(h.service.view((await hire(h, { fingerprint: "fp_2" })).jobId).tipCents).toBeUndefined();
  });

  it("auditView publishes only the safe facts of a settled job", async () => {
    const h = setup();
    const { jobId, token, pi } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    await h.service.accept(jobId, 5);
    const j = job(h, jobId);
    const a = h.service.auditView(jobId);
    expect(a).toEqual({
      id: jobId,
      agentId: "research-bot",
      state: "settled",
      createdAt: T0,
      history: j.history.map((e) => ({ event: e.event, at: e.at })),
      priceCents: 2_000,
      capturedCents: 2_600,
      tipSplit: { operator: 480, lenders: 60, reserve: 60 },
      holdHash: keccak256(toHex(pi)),
      receivableId: j.receivableId,
      fundedUsdc: "8000000",
      txs: { finance: j.financeTx, repay: j.repayTx, tip: j.tipTx },
      evaluation: { verdict: "pass", checks: j.evaluation!.checks.map((c) => ({ name: c.name, ok: c.ok })) },
    });
    const json = JSON.stringify(a);
    for (const secret of [token, j.tokenHash, pi, "fp_card_1", BRIEF, GOOD, TOKEN_ACME, seller]) expect(json).not.toContain(secret);
    expect(json).not.toContain("detail");
    expect(() => h.service.auditView("job_unknown")).toThrow(JobError);
  });

  it("auditView shows the cover split and every transaction of a vault-covered job, and the failure", async () => {
    const h = setup({ vault: {} });
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const j = job(h, jobId);
    const a = h.service.auditView(jobId);
    expect(a).toMatchObject({
      state: "covered",
      failure: "EVALUATION_FAILED",
      cover: { owedUsdc: "8000000", fromStake: "8000000", fromReserve: "0", lenderLoss: "0" },
      txs: { finance: j.financeTx, lock: j.stakeLock!.tx, cover: j.cover!.repayTx },
      evaluation: { verdict: "fail" },
    });
    expect(a.capturedCents).toBeUndefined();
  });

  it("adminJobs lists full records without the token hash, optionally by state", async () => {
    const h = setup();
    const a = await hire(h);
    await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    const all = h.service.adminJobs();
    expect(all).toHaveLength(2);
    for (const j of all) expect(j).not.toHaveProperty("tokenHash");
    expect(h.service.adminJobs("financed").map((j) => j.id)).toEqual([a.jobId]);
    expect(h.service.adminJobs("financed")[0]).toMatchObject({ paymentIntentId: a.pi, cardFingerprint: "fp_card_1", brief: BRIEF });
  });

  it("summary counts jobs per state and reports the ledger; in vault mode also each operator's vault position", async () => {
    const h = setup();
    await hire(h);
    await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    expect(await h.service.summary()).toEqual({
      jobs: { financed: 1, requested: 1 },
      ledger: { reserveUsdc: "50000000", stakes: { [seller]: "3000000" }, lenderBonus: {} },
    });

    const v = setup({ vault: {} });
    await hire(v);
    const s = await v.service.summary();
    expect(s.vault).toEqual({
      minLockUsdc: "1000000",
      operators: [
        { operatorId: "acme", operator: seller, agents: ["research-bot"], stakeUsdc: "10000000", freeUsdc: "2000000", debtUsdc: "0", locks: 1 },
        { operatorId: "big", operator: bigSeller, agents: ["big-bot"], stakeUsdc: "0", freeUsdc: "0", debtUsdc: "0", locks: 0 },
      ],
    });
    v.stake.errors.position = 1;
    expect((await v.service.summary()).vault!.operators[0]).toEqual({ operatorId: "acme", operator: seller, agents: ["research-bot"], error: "position: vault unavailable" });
  });

  it("clearCoverHalt removes the halt and the revert count, keeps the earlier covers, and is recorded; the sweep then covers again", async () => {
    const h = setup({ vault: { stake: 3_000_000n } });
    h.stake.revertCover = 3;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    await h.service.sweep();
    await h.service.sweep();
    const earlier = [{ txHash: keccak256(toHex("earlier")), expiredAt: T0 - 600 }];
    h.store.put({ ...job(h, jobId), coverEarlier: earlier });
    expect(job(h, jobId)).toMatchObject({ coverHalted: "ROUTER_FAILED", coverReverts: 3 });

    const cleared = await h.service.clearCoverHalt(jobId);
    expect(cleared).not.toHaveProperty("tokenHash");
    const j = job(h, jobId);
    expect(j.coverHalted).toBeUndefined();
    expect(j.coverReverts).toBeUndefined();
    expect(j.coverEarlier).toEqual(earlier);
    expect(j.history.at(-1)).toMatchObject({ event: "cover_halt_cleared", detail: "was: ROUTER_FAILED" });
    expect(h.audits.filter((a) => a.type === "cover_halt_cleared")).toEqual([
      { type: "cover_halt_cleared", jobId, at: T0, fields: { receivableId: j.receivableId, reason: "ROUTER_FAILED" } },
    ]);

    h.clock.advance(MIRROR_FRESHNESS_MARGIN_SEC + 700); // the earlier cover is ruled out by a fresh mirror
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("covered");

    await expectJobError(h.service.clearCoverHalt(jobId), "BAD_STATE", 409);
    await expectJobError(h.service.clearCoverHalt("job_unknown"), "NOT_FOUND", 404);
  });
});

describe("vault mode (a StakePort is wired)", () => {
  const vault = (stake?: bigint, reserve?: bigint) => setup({ vault: { ...(stake !== undefined ? { stake } : {}), ...(reserve !== undefined ? { reserve } : {}) } });
  const stakeCalls = (h: H, method?: string) => h.stake.calls.filter((c) => !method || c.method === method);

  describe("refusing a job the vault would not cover", () => {
    it("refuses at job creation an operator with debt, with no free stake of at least minLock, or at the lock limit", async () => {
      const h = vault();
      const checkout = vi.spyOn(h.stripe, "createCheckout");
      const ok = { agentId: "research-bot", brief: BRIEF, maxTipCents: 600 };
      h.stake.debts.set(seller, 1n);
      await expectJobError(h.service.createJob(ok), "OPERATOR_HAS_DEBT", 409);
      h.stake.debts.set(seller, 0n);
      h.stake.stakes.set(seller, 999_999n);
      await expectJobError(h.service.createJob(ok), "OPERATOR_NO_FREE_STAKE", 409);
      h.stake.stakes.set(seller, 100_000_000n);
      for (let i = 0; i < 32; i++) h.stake.locks.set(keccak256(toHex(`other-${i}`)), { operator: seller, amount: 1_000_000n });
      await expectJobError(h.service.createJob(ok), "OPERATOR_LOCK_LIMIT", 409);
      expect(h.store.list()).toEqual([]);
      expect(checkout).not.toHaveBeenCalled();
      expect(stakeCalls(h).map((c) => [c.method, c.args[0]])).toEqual([
        ["position", seller],
        ["position", seller],
        ["position", seller],
      ]);
    });

    it("refuses at hold_placed when the operator got into debt after the job was created: the hold is cancelled, nothing financed", async () => {
      const h = vault();
      const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
      h.stake.debts.set(seller, 2_000_000n);
      const event = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
      if (event.type !== "hold_placed") throw new Error("expected hold_placed");
      await h.service.onCardEvent(event);
      expect(job(h, created.jobId)).toMatchObject({ state: "cancelled", failure: "OPERATOR_HAS_DEBT" });
      expect(events(h, created.jobId)).toEqual(["created", "holdFailed"]);
      expect(h.stripe.holds.get(event.paymentIntentId)!.status).toBe("canceled");
      expect(h.store.seenEvent(event.id)).toBe(true);
      expect(h.credit.calls).toEqual([]);
      expect(h.worker.started).toEqual([]);
    });

    it("refuses at hold_placed an operator whose free stake fell below minLock", async () => {
      const h = vault();
      const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 });
      h.stake.stakes.set(seller, 500_000n);
      const event = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
      await h.service.onCardEvent(event);
      expect(job(h, created.jobId)).toMatchObject({ state: "cancelled", failure: "OPERATOR_NO_FREE_STAKE" });
      expect(h.credit.calls).toEqual([]);
    });
  });

  describe("locking stake for a financed receivable", () => {
    it("locks min(free stake, funded) after financing, records it and only then marks the job financed and starts the worker", async () => {
      const h = vault(10_000_000n);
      const { jobId } = await hire(h);
      const j = job(h, jobId);
      expect(j.state).toBe("financed");
      expect(j.stakeLock).toEqual({ amountUsdc: "8000000", tx: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "funded", "stake_locked", "financed"]);
      expect(h.audits.filter((a) => a.type === "funded")).toEqual([
        { type: "funded", jobId, at: T0, fields: { receivableId: j.receivableId, fundedUsdc: "8000000", txHash: j.financeTx } },
      ]);
      expect(stakeCalls(h, "lock").map((c) => c.args)).toEqual([[j.receivableId, seller, 8_000_000n]]);
      expect(h.stake.locks.get(j.receivableId!.toLowerCase())).toEqual({ operator: seller, amount: 8_000_000n });
      expect(h.audits.filter((a) => a.type === "stake_locked")).toEqual([
        { type: "stake_locked", jobId, at: T0, fields: { receivableId: j.receivableId, amountUsdc: "8000000", txHash: j.stakeLock!.tx } },
      ]);
      expect(h.worker.started.map((s) => s.stakeLock)).toEqual([j.stakeLock]);
    });

    it("locks only the free stake when it is less than the advance", async () => {
      const h = vault(3_000_000n);
      const { jobId } = await hire(h);
      expect(job(h, jobId).stakeLock?.amountUsdc).toBe("3000000");
      expect(h.stake.lockedOf(seller)).toBe(3_000_000n);
    });

    it("locks for a funded receivable adopted on the sweep retry after a lost finance response", async () => {
      const h = vault();
      h.credit.financeErrors = 1;
      h.credit.financeErrorAfterFunding = true;
      const { jobId } = await hire(h);
      expect(job(h, jobId).state).toBe("held");
      expect(stakeCalls(h, "lock")).toEqual([]);
      await h.service.sweep();
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "financed", stakeLock: { amountUsdc: "8000000" } });
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "finance_recovered", "stake_locked", "financed"]);
      expect(h.stake.locks.has(j.receivableId!.toLowerCase())).toBe(true);
    });

    it("locks for a funded receivable adopted when the hold is lost, then covers it through the vault", async () => {
      const h = vault(3_000_000n);
      h.credit.financeErrors = 1;
      h.credit.financeErrorAfterFunding = true;
      const { jobId, pi } = await hire(h);
      h.stripe.holds.get(pi)!.status = "canceled";
      await h.service.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: pi, jobId });
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "covered", failure: "HOLD_LOST", stakeLock: { amountUsdc: "3000000" }, cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000", lenderLoss: "0" } });
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "error", "finance_recovered", "stake_locked", "holdLost", "released", "covered"]);
      expect(h.credit.calls.filter((c) => c.method === "repay")).toEqual([]);
    });

    it("a lock the vault refuses after funding (reverted, no lock on chain) unwinds the job: hold cancelled, the guarantor repays the advance, the worker never runs", async () => {
      const h = vault();
      const ledgerCover = vi.spyOn(h.reserve, "cover");
      vi.spyOn(h.stake, "lock").mockRejectedValueOnce(new VaultReverted("lock", keccak256(toHex("reverted-lock")), "INSUFFICIENT_FREE_STAKE(8000000, 7000000)"));
      const { jobId, pi } = await hire(h);
      const j = job(h, jobId);
      const receivableId = j.receivableId!;
      expect(j).toMatchObject({
        state: "covered",
        failure: "STAKE_LOCK_FAILED",
        fundedUsdc: "8000000",
        cover: { owedUsdc: "8000000", fromStake: "0", fromReserve: "0", lenderLoss: "0", fromGuarantor: "8000000", repayTx: expect.stringMatching(/^0x/) },
      });
      expect(j.stakeLock).toBeUndefined();
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "funded", "financingFailed", "released", "covered"]);
      expect(j.history[3]!.detail).toContain("StakeVault.lock reverted");
      expect(j.history[3]!.detail).toContain("INSUFFICIENT_FREE_STAKE(8000000, 7000000)");
      expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
      expect(h.credit.calls.filter((c) => c.method === "repay").map((c) => c.args)).toEqual([[receivableId, 8_000_000n, "unwind"]]);
      expect(h.credit.due(receivableId)).toBe(0n);
      expect(stakeCalls(h, "cover")).toEqual([]);
      expect(ledgerCover).not.toHaveBeenCalled();
      expect(h.worker.started).toEqual([]);
      expect(h.audits.filter((a) => a.type === "stake_unwound")).toEqual([
        { type: "stake_unwound", jobId, at: T0, fields: { receivableId, owedUsdc: "8000000" } },
      ]);
      await h.service.sweep();
      expect(h.credit.calls.filter((c) => c.method === "repay")).toHaveLength(1);
    });

    it("a lock error that is not a refusal leaves the job held with the hold intact; the sweep locks without financing again", async () => {
      const h = vault();
      h.stake.errors.lock = 1;
      const { jobId, pi } = await hire(h);
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "held", fundedUsdc: "8000000" });
      expect(j.history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("stake lock: lock: vault unavailable") });
      expect(h.stripe.holds.get(pi)!.status).toBe("requires_capture");
      expect(h.worker.started).toEqual([]);
      await h.service.sweep();
      expect(job(h, jobId)).toMatchObject({ state: "financed", stakeLock: { amountUsdc: "8000000" } });
      expect(h.credit.calls.filter((c) => c.method === "finance")).toHaveLength(1);
      expect(h.worker.started.map((s) => s.id)).toEqual([jobId]);
    });

    it("a lock that landed with its receipt lost is read back at once and adopted: financed, no second lock", async () => {
      const h = vault();
      const real = h.stake.lock.bind(h.stake);
      vi.spyOn(h.stake, "lock").mockImplementationOnce(async (...args) => {
        await real(...args);
        throw new Error("lock: receipt wait timed out");
      });
      const { jobId } = await hire(h);
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "financed", stakeLock: { amountUsdc: "8000000" } });
      expect(j.stakeLock!.tx).toBeUndefined();
      expect(stakeCalls(h, "lock")).toHaveLength(1);
      expect(h.stake.lockedOf(seller)).toBe(8_000_000n);
      expect(h.worker.started.map((s) => s.id)).toEqual([jobId]);
    });

    it("a lock that reverted because a lock already exists (an earlier send landed) adopts that lock: financed, not refused", async () => {
      const h = vault();
      const real = h.stake.lock.bind(h.stake);
      vi.spyOn(h.stake, "lock").mockImplementationOnce(async (...args) => {
        await real(...args); // the earlier send, its receipt never seen
        throw new VaultReverted("lock", keccak256(toHex("second-lock")), `LOCK_EXISTS(${args[0]})`);
      });
      const { jobId, pi } = await hire(h);
      expect(job(h, jobId)).toMatchObject({ state: "financed", stakeLock: { amountUsdc: "8000000" } });
      expect(job(h, jobId).failure).toBeUndefined();
      expect(h.stripe.holds.get(pi)!.status).toBe("requires_capture");
      expect(h.credit.calls.filter((c) => c.method === "repay")).toEqual([]);
    });

    it("a LOCK_EXISTS revert whose lock the read does not show yet is not a refusal: the job stays held for the sweep", async () => {
      const h = vault();
      vi.spyOn(h.stake, "lock").mockRejectedValueOnce(new VaultReverted("lock", keccak256(toHex("second-lock")), "LOCK_EXISTS(0x01)"));
      const { jobId, pi } = await hire(h);
      expect(job(h, jobId)).toMatchObject({ state: "held" });
      expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("LOCK_EXISTS") });
      expect(h.stripe.holds.get(pi)!.status).toBe("requires_capture");
      await h.service.sweep();
      expect(job(h, jobId).state).toBe("financed");
    });

    it("adopts an on-chain lock only when it is the job's operator's", async () => {
      const h = vault();
      const other: Address = "0x3333333333333333333333333333333333333333";
      vi.spyOn(h.stake, "lockOf").mockResolvedValueOnce({ operator: other, amount: 8_000_000n });
      const { jobId } = await hire(h);
      expect(job(h, jobId).state).toBe("held");
      expect(job(h, jobId).stakeLock).toBeUndefined();
      expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining(other) });
    });

    it("a funded job still held without a lock at its deadline fails with STAKE_LOCK_UNCONFIRMED and is unwound by the guarantor", async () => {
      const h = vault();
      h.stake.errors.lock = 99;
      const { jobId, pi } = await hire(h);
      expect(job(h, jobId).state).toBe("held");
      h.clock.advance(3_601);
      await h.service.sweep();
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "covered", failure: "STAKE_LOCK_UNCONFIRMED", cover: { fromGuarantor: "8000000", lenderLoss: "0" } });
      expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
      expect(h.credit.calls.filter((c) => c.method === "repay").map((c) => c.args[2])).toEqual(["unwind"]);
      expect(h.audits.filter((a) => a.type === "finance_unconfirmed")).toEqual([]);
    });

    it("a funded job still held without a lock whose hold is lost is unwound by the guarantor (HOLD_LOST)", async () => {
      const h = vault();
      h.stake.errors.lock = 99;
      const { jobId, pi } = await hire(h);
      h.stripe.holds.get(pi)!.status = "canceled";
      await h.service.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: pi, jobId });
      expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "HOLD_LOST", cover: { fromGuarantor: "8000000" } });
      expect(stakeCalls(h, "cover")).toEqual([]);
    });
  });

  describe("the failure path covers through the vault", () => {
    it("evaluator fail: stake then reserve pay the lenders through the vault; credit.repay, credit.owed and the ledger are not used", async () => {
      const h = vault(3_000_000n, 50_000_000n);
      h.credit.feeUsdc = 500_000n;
      const ledgerCover = vi.spyOn(h.reserve, "cover");
      const { jobId, pi } = await hire(h);
      const receivableId = job(h, jobId).receivableId!;
      const out = await h.service.deliver(jobId, BAD);
      expect(out.state).toBe("covered");
      const j = job(h, jobId);
      const coverTx = h.stake.covered.get(receivableId.toLowerCase())!.txHash;
      expect(j.cover).toEqual({ owedUsdc: "8500000", fromStake: "3000000", fromReserve: "5500000", lenderLoss: "0", repayTx: coverTx });
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "funded", "stake_locked", "financed", "delivered", "evaluatedFail", "released", "covered"]);
      expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
      expect(h.credit.calls.map((c) => c.method)).toEqual(["finance"]);
      expect(ledgerCover).not.toHaveBeenCalled();
      expect(h.reserve.stakeOf(seller)).toBe(3_000_000n);
      expect(h.stake.stakeOf(seller)).toBe(0n);
      expect(h.stake.reserve).toBe(44_500_000n);
      expect(h.stake.debtOf(seller)).toBe(5_500_000n);
      expect(h.credit.due(receivableId)).toBe(0n);
    });

    it("records the vault's capped split: the reserve pays at most maxReservePerCover, the rest is the lenders' loss", async () => {
      const h = vault(2_000_000n, 50_000_000n);
      h.stake.maxReservePerCover = 4_000_000n;
      const { jobId } = await hire(h);
      h.clock.advance(3_601);
      await h.service.sweep();
      expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "DEADLINE_PASSED", cover: { owedUsdc: "8000000", fromStake: "2000000", fromReserve: "4000000", lenderLoss: "2000000" } });
      expect(h.credit.due(job(h, jobId).receivableId!)).toBe(2_000_000n);
    });

    it("a cover whose response was lost is replayed after a restart from the chain: the same split, recorded once", async () => {
      const h = vault(3_000_000n);
      h.stake.coverLostResponse = 1;
      const { jobId } = await hire(h);
      await h.service.deliver(jobId, BAD);
      const receivableId = job(h, jobId).receivableId!;
      expect(job(h, jobId).state).toBe("released");
      expect(job(h, jobId).cover).toBeUndefined();
      expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("cover: response lost") });
      const onChain = h.stake.covered.get(receivableId.toLowerCase())!;

      expect(job(h, jobId).coverPending).toEqual({ txHash: onChain.txHash, signedAt: T0, broadcastEndedAt: T0 });

      await h.restart().sweep();
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "covered", cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000", lenderLoss: "0", repayTx: onChain.txHash } });
      expect(j.coverPending).toBeUndefined();
      expect(events(h, jobId).filter((e) => e === "covered")).toHaveLength(1);
      expect(stakeCalls(h, "cover")).toHaveLength(1);
      expect(stakeCalls(h, "coverOutcome").map((c) => c.args)).toEqual([[receivableId, onChain.txHash]]);
      expect(h.stake.reserve).toBe(45_000_000n);
      expect(h.stake.debtOf(seller)).toBe(5_000_000n);
      await h.service.sweep();
      expect(stakeCalls(h, "cover")).toHaveLength(1);
    });

    it("nothing to pay (stake and reserve empty): covered with the whole loss on the lenders, one cover_unfunded audit", async () => {
      const h = vault(3_000_000n, 0n);
      const { jobId } = await hire(h);
      const receivableId = job(h, jobId).receivableId!;
      // Another job's cover took this operator's whole stake and emptied this job's lock.
      h.stake.stakes.set(seller, 0n);
      h.stake.locks.get(receivableId.toLowerCase())!.amount = 0n;
      await h.service.deliver(jobId, BAD);
      const j = job(h, jobId);
      expect(j).toMatchObject({ state: "covered", cover: { owedUsdc: "8000000", fromStake: "0", fromReserve: "0", lenderLoss: "8000000" } });
      expect(j.cover!.repayTx).toBeUndefined();
      expect(h.audits.filter((a) => a.type === "cover_unfunded")).toEqual([
        { type: "cover_unfunded", jobId, at: T0, fields: { receivableId, owedUsdc: "8000000" } },
      ]);
      expect(h.credit.calls.filter((c) => c.method === "repay")).toEqual([]);
      await h.service.sweep();
      expect(h.audits.filter((a) => a.type === "cover_unfunded")).toHaveLength(1);
    });

    it("nothing owed and no Covered event: the error is recorded with one cover_unconfirmed audit, no split invented; the sweep retries", async () => {
      const h = vault();
      const { jobId } = await hire(h);
      const receivableId = job(h, jobId).receivableId!;
      h.credit.payLenders(receivableId, 8_000_000n); // the lenders were made whole some other way
      await h.service.deliver(jobId, BAD);
      expect(job(h, jobId).state).toBe("released");
      expect(job(h, jobId).cover).toBeUndefined();
      expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("no Covered event") });
      await h.service.sweep();
      await h.service.sweep();
      expect(job(h, jobId).state).toBe("released");
      expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", count: 3 });
      expect(h.audits.filter((a) => a.type === "cover_unconfirmed")).toEqual([{ type: "cover_unconfirmed", jobId, at: T0, fields: { receivableId } }]);
    });
  });

  it("a capture that finds the hold lost is covered through the vault", async () => {
    const h = setup({ vault: {} });
    const { jobId, pi } = await hire(h);
    await h.service.deliver(jobId, GOOD);
    h.stripe.holds.get(pi)!.status = "canceled";
    const j = await h.service.accept(jobId, 5);
    expect(j).toMatchObject({ state: "covered", failure: "HOLD_LOST", cover: { owedUsdc: "8000000", fromStake: "8000000", lenderLoss: "0" } });
    expect(h.stake.calls.some((c) => c.method === "cover")).toBe(true);
  });

  describe("settling releases the lock", () => {
    it("releases the stake lock after the guarantor repaid, before the job is settled", async () => {
      const h = vault();
      const { jobId, pi } = await hire(h);
      const receivableId = job(h, jobId).receivableId!;
      await h.service.deliver(jobId, GOOD);
      expect((await h.service.accept(jobId, 5)).state).toBe("settled");
      const j = job(h, jobId);
      expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "funded", "stake_locked", "financed", "delivered", "evaluatedPass", "accepted", "captured", "stake_released", "repaid"]);
      expect(j.stakeLock).toMatchObject({ amountUsdc: "8000000", releaseTx: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
      expect(stakeCalls(h, "release").map((c) => c.args)).toEqual([[receivableId]]);
      expect(h.stake.locks.has(receivableId.toLowerCase())).toBe(false);
      expect(h.stake.lockedOf(seller)).toBe(0n);
      expect(h.stripe.holds.get(pi)).toMatchObject({ status: "captured", capturedCents: 2_600 });
      expect(j.tip).toEqual({ operator: 480, lenders: 60, reserve: 60 });
      expect(h.audits.filter((a) => a.type === "stake_released").map((a) => a.fields)).toEqual([{ receivableId, txHash: j.stakeLock!.releaseTx }]);
    });

    it("a failed release is recorded without blocking the capture, and the sweep releases and settles without repaying twice", async () => {
      const h = vault();
      h.stake.errors.release = 1;
      const capture = vi.spyOn(h.stripe, "capture");
      const { jobId, pi } = await hire(h);
      await h.service.deliver(jobId, GOOD);
      expect((await h.service.accept(jobId, 5)).state).toBe("captured");
      expect(h.stripe.holds.get(pi)!.status).toBe("captured");
      const j = job(h, jobId);
      expect(j.repayTx).toMatch(/^0x/);
      expect(j.history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("stake release: release: vault unavailable") });
      await h.service.sweep();
      expect(job(h, jobId)).toMatchObject({ state: "settled", repayTx: j.repayTx, stakeLock: { releaseTx: expect.any(String) } });
      expect(capture).toHaveBeenCalledTimes(1);
      expect(h.credit.calls.filter((c) => c.method === "repay")).toHaveLength(1);
      expect(stakeCalls(h, "release")).toHaveLength(2);
    });
  });

  describe("the public view", () => {
    it("shows the stake lock and, once covered, the cover split and its transaction", async () => {
      const h = vault(3_000_000n);
      const { jobId } = await hire(h);
      const lock = job(h, jobId).stakeLock!;
      expect(h.service.view(jobId).stakeLock).toEqual({ amountUsdc: "3000000", tx: lock.tx });
      expect(h.service.view(jobId).cover).toBeUndefined();
      await h.service.deliver(jobId, BAD);
      const j = job(h, jobId);
      expect(h.service.view(jobId).cover).toEqual({ owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000", lenderLoss: "0", tx: j.cover!.repayTx });
      expect(JSON.stringify(h.service.view(jobId))).not.toContain(j.receivableId!);
    });
  });

  it("with no stake dep the ledger path is unchanged: ledger cover and guarantor repayment, no vault fields", async () => {
    const h = setup({ stake: 3_000_000n, reserve: 50_000_000n });
    const ledgerCover = vi.spyOn(h.reserve, "cover");
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const j = job(h, jobId);
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "financed", "delivered", "evaluatedFail", "released", "covered"]);
    expect(j.stakeLock).toBeUndefined();
    expect(j.cover).toEqual({ owedUsdc: "8000000", fromStake: "3000000", fromReserve: "5000000", lenderLoss: "0", repayTx: expect.stringMatching(/^0x/) });
    expect(ledgerCover).toHaveBeenCalledOnce();
    expect(h.credit.calls.map((c) => c.method)).toEqual(["finance", "owed", "repay"]);
    expect(h.stake.calls).toEqual([]);
    const view = h.service.view(jobId);
    expect(view).not.toHaveProperty("stakeLock");
    expect(view).not.toHaveProperty("cover");
  });
});

describe("vault mode: cover recovery (write-ahead hash, reverts)", () => {
  const vault = (stake = 3_000_000n, reserve = 50_000_000n) => setup({ vault: { stake, reserve } });
  const stakeCalls = (h: H, method: string) => h.stake.calls.filter((c) => c.method === method);
  const applied = (h: H) => [...h.stake.receipts.values()].filter((r) => r.status === "success").length;

  it("a partial cover whose receipt is lost while the chain view lags is recorded from its own transaction, never from a preview", async () => {
    const h = vault(3_000_000n);
    h.stake.maxReservePerCover = 4_000_000n; // the cover pays 3 + 4 of 8: a partial cover
    h.stake.coverLag = true;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const receivableId = job(h, jobId).receivableId!;
    const pending = job(h, jobId).coverPending!;
    expect(job(h, jobId).state).toBe("released");
    expect(pending.txHash).toBe(h.stake.covered.get(receivableId.toLowerCase())!.txHash);

    h.clock.advance(30);
    await h.service.sweep(); // receipt not visible yet: wait, send nothing, invent nothing
    expect(job(h, jobId)).toMatchObject({ state: "released", coverPending: pending });
    expect(job(h, jobId).cover).toBeUndefined();
    expect(stakeCalls(h, "cover")).toHaveLength(1);

    h.stake.reveal();
    h.clock.advance(30);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({
      state: "covered",
      cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "4000000", lenderLoss: "1000000", repayTx: pending.txHash },
    });
    expect(job(h, jobId).coverPending).toBeUndefined();
    expect(h.audits.filter((a) => a.type === "cover_unfunded")).toEqual([]);
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    expect(applied(h)).toBe(1);
  });

  it("a signed cover that never reached the chain is sent again only after it expired and the mirror is past its expiry", async () => {
    const h = vault();
    h.stake.coverNeverMined = 1;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const first = job(h, jobId).coverPending!;
    expect(first.signedAt).toBe(T0);
    h.clock.advance(299);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "released", coverPending: first });
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    h.clock.advance(1); // expired; the mirror's latest block is not yet past the expiry plus its margin
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("released");
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    h.clock.advance(MIRROR_FRESHNESS_MARGIN_SEC + 1);
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j.state).toBe("covered");
    expect(j.cover!.repayTx).not.toBe(first.txHash);
    expect(j.cover).toMatchObject({ fromStake: "3000000", fromReserve: "5000000" });
    expect(stakeCalls(h, "cover")).toHaveLength(2);
    expect(applied(h)).toBe(1);
  });

  it("a recorded cover that was mined reverted clears the hash, counts the revert, and the next sweep sends a new one", async () => {
    const h = vault();
    h.stake.revertCover = 1;
    h.stake.coverLag = true; // its receipt is only seen later
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    expect(job(h, jobId).coverPending).toBeDefined();
    h.stake.reveal();
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "released", coverReverts: 1 });
    expect(job(h, jobId).coverPending).toBeUndefined();
    expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("ROUTER_FAILED") });
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", coverReverts: 1, cover: { fromStake: "3000000" } });
    expect(stakeCalls(h, "cover")).toHaveLength(2);
  });

  it("after 3 cover reverts: one cover_failed audit with the reason, the job waits for an operator, no further sends", async () => {
    const h = vault();
    h.stake.revertCover = 99;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    expect(job(h, jobId).coverReverts).toBe(1);
    await h.service.sweep();
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "released", coverReverts: 3, coverHalted: "ROUTER_FAILED" });
    expect(h.audits.filter((a) => a.type === "cover_failed")).toEqual([
      { type: "cover_failed", jobId, at: T0, fields: { receivableId: j.receivableId, reverts: 3, reason: "ROUTER_FAILED", txHash: expect.stringMatching(/^0x/) } },
    ]);
    expect(h.service.view(jobId).history.map((e) => e.event)).toContain("cover_failed");
    for (let i = 0; i < 5; i++) {
      h.clock.advance(30);
      await h.service.sweep();
    }
    expect(stakeCalls(h, "cover")).toHaveLength(3);
    expect(h.audits.filter((a) => a.type === "cover_failed")).toHaveLength(1);
    expect(job(h, jobId).history.filter((e) => e.event === "cover_failed")).toHaveLength(1);
  });

  it("expires a pending cover from the end of its broadcast call, not from signing: a resubmission that landed late is waited for", async () => {
    const h = vault();
    h.stake.duringBroadcast = () => h.clock.advance(340); // the transport kept resending the signed bytes for 340 s
    h.stake.coverLag = true; // the last resubmission landed, but its receipt is not visible yet
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    h.stake.duringBroadcast = undefined;
    const pending = job(h, jobId).coverPending!;
    expect(pending).toEqual({ txHash: pending.txHash, signedAt: T0, broadcastEndedAt: T0 + 340 });
    h.clock.advance(20); // T0 + 360: past signing + 300, inside broadcast end + 300
    await h.service.sweep();
    h.clock.advance(279); // T0 + 639
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "released", coverPending: pending });
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    h.stake.reveal();
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", cover: { fromStake: "3000000", fromReserve: "5000000", repayTx: pending.txHash } });
    expect(applied(h)).toBe(1);
  });

  it("a cover recorded with no broadcast end (the process stopped mid-send) waits the transport's whole retry window plus the expiry", async () => {
    const h = vault();
    h.stake.coverCrashMidSend = 1;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const pending = job(h, jobId).coverPending!;
    expect(pending.broadcastEndedAt).toBeUndefined();
    expect(COVER_TX_EXPIRY_NO_BROADCAST_END_SEC).toBe(Math.ceil(RELAY_REQUEST_MAX_MS / 1000) + COVER_TX_EXPIRY_SEC);
    h.clock.advance(COVER_TX_EXPIRY_NO_BROADCAST_END_SEC - 1);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "released", coverPending: pending });
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    h.clock.advance(1 + MIRROR_FRESHNESS_MARGIN_SEC + 1);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("covered");
    expect(stakeCalls(h, "cover")).toHaveLength(2);
  });

  it("views out of step (a fresh block, A's log and receipt late): A is ruled out and dropped, B reverts, and the next attempt still records A's split", async () => {
    const h = vault(3_000_000n, 0n);
    h.stake.coverLag = true; // cover A lands (3 of 8 paid from stake), unseen
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const first = job(h, jobId).coverPending!.txHash;
    h.clock.advance(COVER_TX_EXPIRY_SEC);
    h.stake.bond(seller, 1_000_000n); // something to pay, so cover B is sent...
    h.stake.revertCover = 1; // ...and reverts
    vi.spyOn(h.stake, "mirrorBlockTime").mockResolvedValueOnce(T0 + COVER_TX_EXPIRY_SEC + MIRROR_FRESHNESS_MARGIN_SEC + 1);
    await h.service.sweep();
    expect(stakeCalls(h, "cover")).toHaveLength(2);
    expect(job(h, jobId).coverEarlier).toBeUndefined();
    h.stake.reveal();
    await h.service.sweep(); // B's revert is seen and counted
    await h.service.sweep(); // the next attempt finds A's Covered log (the lock is empty) instead of covering again
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "covered", coverReverts: 1, cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "0", lenderLoss: "5000000", repayTx: first } });
    expect(stakeCalls(h, "cover")).toHaveLength(3);
    expect(applied(h)).toBe(1);
  });

  it("an expired partial cover that landed unseen blocks any preview-based outcome: nothing recorded or sent until its receipt shows", async () => {
    const h = vault(3_000_000n, 50_000_000n);
    h.stake.maxReservePerCover = 4_000_000n; // A pays 3 + 4 of 8: afterwards the preview shows nothing to pay
    h.stake.coverLag = true;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const first = job(h, jobId).coverPending!.txHash;
    h.clock.advance(COVER_TX_EXPIRY_SEC);
    await h.service.sweep();
    h.clock.advance(30);
    await h.service.sweep();
    let j = job(h, jobId);
    expect(j.state).toBe("released");
    expect(j.cover).toBeUndefined();
    expect(j.coverPending).toBeUndefined();
    expect(j.coverEarlier).toEqual([{ txHash: first, expiredAt: T0 + COVER_TX_EXPIRY_SEC }]);
    expect(j.history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("earlier cover") });
    expect(h.audits.filter((a) => a.type === "cover_unfunded")).toEqual([]);
    expect(stakeCalls(h, "cover")).toHaveLength(1);

    h.stake.reveal();
    await h.service.sweep();
    j = job(h, jobId);
    expect(j).toMatchObject({ state: "covered", cover: { owedUsdc: "8000000", fromStake: "3000000", fromReserve: "4000000", lenderLoss: "1000000", repayTx: first } });
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    expect(applied(h)).toBe(1);
  });

  it("an earlier cover the mirror logs show landed resolves the job, even while its receipt is not found", async () => {
    const h = vault();
    h.stake.coverLag = true;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const first = job(h, jobId).coverPending!.txHash;
    h.clock.advance(COVER_TX_EXPIRY_SEC);
    vi.spyOn(h.stake, "coverOutcome").mockResolvedValue({ status: "pending" });
    h.stake.reveal(); // the event is in the mirror's logs; the relay still has no receipt
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", cover: { fromStake: "3000000", fromReserve: "5000000", repayTx: first } });
    expect(stakeCalls(h, "cover")).toHaveLength(1);
  });

  it("a stalled mirror for over an hour hides a landed partial cover: nothing recorded, nothing sent, one cover_waiting; then the real split", async () => {
    const h = vault(3_000_000n, 50_000_000n);
    h.stake.maxReservePerCover = 4_000_000n; // A pays 3 + 4 of 8: the preview then shows nothing to pay
    h.stake.coverLag = true; // the mirror stalls just before A: no receipt, no log, its latest block stays at T0
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const first = job(h, jobId).coverPending!.txHash;
    h.stake.locks.get(job(h, jobId).receivableId!.toLowerCase())!.amount = 0n;
    for (let t = 0; t < 2 * 3_600; t += 600) {
      h.clock.advance(600);
      await h.service.sweep();
    }
    let j = job(h, jobId);
    expect(j.state).toBe("released");
    expect(j.cover).toBeUndefined();
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    expect(h.audits.filter((a) => a.type === "cover_unfunded")).toEqual([]);
    expect(h.audits.filter((a) => a.type === "cover_waiting")).toEqual([
      { type: "cover_waiting", jobId, at: T0 + 600, fields: { receivableId: j.receivableId, earlier: [first] } },
    ]);
    h.stake.reveal(); // the mirror catches up
    await h.service.sweep();
    j = job(h, jobId);
    expect(j).toMatchObject({ state: "covered", cover: { fromStake: "3000000", fromReserve: "4000000", lenderLoss: "1000000", repayTx: first } });
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    expect(h.audits.filter((a) => a.type === "cover_waiting")).toHaveLength(1);
  });

  it("a fresh mirror with no receipt and no log for an expired cover rules it out: the entry is dropped and a new cover is sent", async () => {
    const h = vault();
    h.stake.coverNeverMined = 1;
    h.stake.revertCover = 1; // the new cover reverts, so the job stays released and its record can be read
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    h.clock.advance(COVER_TX_EXPIRY_SEC + MIRROR_FRESHNESS_MARGIN_SEC + 1);
    await h.service.sweep();
    const j = job(h, jobId);
    expect(stakeCalls(h, "cover")).toHaveLength(2);
    expect(j).toMatchObject({ state: "released", coverReverts: 1 });
    expect(j.coverEarlier).toBeUndefined();
    expect(h.audits.filter((a) => a.type === "cover_waiting")).toEqual([]);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", cover: { fromStake: "3000000" } });
  });

  it("a stalled mirror rules nothing out, even with the lock still holding stake; an unreachable one makes the job wait too", async () => {
    const h = vault();
    h.stake.coverNeverMined = 1;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    h.stake.mirrorStalledAt = T0 + 100;
    h.clock.advance(COVER_TX_EXPIRY_SEC + 3_600);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("released");
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    h.stake.mirrorStalledAt = undefined;
    h.stake.errors.mirrorBlockTime = 1;
    await h.service.sweep();
    expect(stakeCalls(h, "cover")).toHaveLength(1);
    expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("earlier cover") });
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("covered");
  });

  it("a halted job re-checks its earlier covers each sweep: one that landed resolves it with its split and clears the halt", async () => {
    const h = vault();
    h.stake.revertCover = 2;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD); // revert 1
    await h.service.sweep(); // revert 2
    h.stake.rejectBroadcast = 1;
    h.stake.rejectButLands = 1;
    h.stake.coverLag = true; // the third is rejected by the relay, but an earlier resubmission landed unseen
    await h.service.sweep();
    const third = job(h, jobId).coverPending!.txHash;
    h.clock.advance(COVER_TX_EXPIRY_SEC);
    await h.service.sweep(); // expires: counted as the third failure
    expect(job(h, jobId)).toMatchObject({ state: "released", coverReverts: 3, coverHalted: expect.stringContaining("rejected by the relay") });
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("released");
    h.stake.reveal();
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "covered", cover: { fromStake: "3000000", fromReserve: "5000000", repayTx: third } });
    expect(j.coverHalted).toBeUndefined();
    expect(events(h, jobId).slice(-3)).toEqual(["cover_failed", "cover_resolved", "covered"]);
    expect(h.audits.filter((a) => a.type === "cover_resolved").map((a) => a.fields)).toEqual([{ receivableId: j.receivableId, txHash: third }]);
    expect(stakeCalls(h, "cover")).toHaveLength(3);
  });

  it("a broadcast the relay rejects outright counts like a revert once it expired: 3 of them halt the job with cover_failed", async () => {
    const h = vault();
    h.stake.rejectBroadcast = 99;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    expect(job(h, jobId).coverPending).toMatchObject({ rejected: "INSUFFICIENT_PAYER_BALANCE", broadcastEndedAt: T0 });
    expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("rejected by the relay") });
    for (let i = 0; i < 6; i++) {
      h.clock.advance(COVER_TX_EXPIRY_SEC);
      await h.service.sweep();
    }
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "released", coverReverts: 3, coverHalted: "rejected by the relay: INSUFFICIENT_PAYER_BALANCE" });
    expect(h.audits.filter((a) => a.type === "cover_failed")).toHaveLength(1);
    expect(stakeCalls(h, "cover")).toHaveLength(3);
    h.clock.advance(COVER_TX_EXPIRY_SEC);
    await h.service.sweep();
    expect(stakeCalls(h, "cover")).toHaveLength(3);
  });

  it("a broadcast the relay rejects for its nonce is sent again once it expired and never counts towards the halt", async () => {
    const h = vault();
    h.stake.rejectBroadcast = 2;
    h.stake.rejectReason = "nonce too low";
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    for (let i = 0; i < 4; i++) {
      h.clock.advance(COVER_TX_EXPIRY_SEC + MIRROR_FRESHNESS_MARGIN_SEC + 1);
      await h.service.sweep();
    }
    const j = job(h, jobId);
    expect(j.state).toBe("covered");
    expect(j.coverReverts).toBeUndefined();
    expect(stakeCalls(h, "cover")).toHaveLength(3);
  });

  it("a rejected broadcast whose earlier resubmission did land is resolved from its receipt, not counted", async () => {
    const h = vault();
    h.stake.rejectBroadcast = 1;
    h.stake.rejectButLands = 1;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    const pending = job(h, jobId).coverPending!;
    expect(pending.rejected).toBeDefined();
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "covered", cover: { repayTx: pending.txHash, fromStake: "3000000" } });
    expect(j.coverReverts).toBeUndefined();
    expect(stakeCalls(h, "cover")).toHaveLength(1);
  });

  it("cover_unconfirmed is audited once per job, also after an earlier failure-path error", async () => {
    const h = vault();
    h.stake.errors.cover = 1;
    const { jobId } = await hire(h);
    await h.service.deliver(jobId, BAD);
    expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringContaining("failure path: cover: vault unavailable") });
    h.credit.payLenders(job(h, jobId).receivableId!, 8_000_000n); // made whole some other way
    await h.service.sweep();
    await h.service.sweep();
    expect(h.audits.filter((a) => a.type === "cover_unconfirmed")).toHaveLength(1);
    expect(job(h, jobId).state).toBe("released");
  });

  it("POST /jobs answers 503 STAKE_UNAVAILABLE when the vault position cannot be read", async () => {
    const h = vault();
    h.stake.errors.position = 1;
    await expectJobError(h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 600 }), "STAKE_UNAVAILABLE", 503);
    expect(h.store.list()).toEqual([]);
  });
});

describe("operators", () => {
  it("a job records its agent's operator, that operator's seller, the agent's worker and its duration", async () => {
    const h = setup();
    const { jobId } = await hire(h, { agentId: "big-bot", maxTipCents: 0 });
    expect(job(h, jobId)).toMatchObject({ operatorId: "big", seller: bigSeller, worker: "WORKER_RESEARCH", maxDurationSec: 3_600 });
  });

  it("after a configuration change a job keeps its recorded terms: its duration, and an agent token now held by another operator does not deliver it", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    // research-bot moves to big, with a longer duration and a legacy token big holds
    const moved = { ...agent, operatorId: "big", maxDurationSec: 7_200, operatorToken: "big-held-legacy-token-0123456789" };
    h.config.agents = [moved, bigAgent];
    const event = h.stripe.placeHold(created.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    await h.service.onCardEvent(event);
    await h.service.idle();
    expect(job(h, created.jobId)).toMatchObject({ state: "financed", deadline: T0 + 3_600, operatorId: "acme" });
    expect(h.service.checkOperatorToken(created.jobId, moved.operatorToken)).toBe(false);
    expect(h.service.checkOperatorToken(created.jobId, TOKEN_BIG)).toBe(false);
    expect(h.service.checkOperatorToken(created.jobId, TOKEN_ACME)).toBe(true);
    // the same agent back under its original operator: its legacy token delivers again
    h.config.agents = [{ ...moved, operatorId: "acme" }, bigAgent];
    expect(h.service.checkOperatorToken(created.jobId, moved.operatorToken)).toBe(true);
  });


  it("the catalogue hides the agents of a suspended or unusable operator", () => {
    const h = setup();
    expect(h.service.catalogue().map((a) => a.id)).toEqual(["research-bot", "big-bot"]);
    h.registry.setStatus("big", "suspended");
    expect(h.service.catalogue().map((a) => a.id)).toEqual(["research-bot"]);
    h.registry.setStatus("big", "active");
    h.registry.load(operators, { acme: { error: "KYA level 1 on chain, at least 2 needed" }, big: { address: bigSeller } });
    expect(h.service.catalogue().map((a) => a.id)).toEqual(["big-bot"]);
  });

  it("a suspended operator takes no new job (409 OPERATOR_SUSPENDED) and an unusable one none either (503 OPERATOR_UNAVAILABLE)", async () => {
    const h = setup();
    h.registry.setStatus("acme", "suspended");
    await expectJobError(h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 }), "OPERATOR_SUSPENDED", 409);
    h.registry.load(operators, { acme: { address: seller }, big: { error: "identity SELLER_BIG does not resolve" } });
    await expectJobError(h.service.createJob({ agentId: "big-bot", brief: BRIEF, maxTipCents: 0 }), "OPERATOR_UNAVAILABLE", 503);
    expect(h.store.list()).toEqual([]);
  });

  it("a hold placed for a suspended operator's job is cancelled (OPERATOR_SUSPENDED), and for an unusable one's (OPERATOR_UNAVAILABLE)", async () => {
    const h = setup();
    const a = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    const b = await h.service.createJob({ agentId: "big-bot", brief: BRIEF, maxTipCents: 0 });
    h.registry.setStatus("acme", "suspended");
    h.registry.load(operators, { acme: { address: seller }, big: { error: "stake position cannot be read" } });
    const ea = h.stripe.placeHold(a.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    const eb = h.stripe.placeHold(b.jobId, { amountCents: 10_000, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    await h.service.onCardEvent(ea);
    await h.service.onCardEvent(eb);
    await h.service.idle();
    expect(job(h, a.jobId)).toMatchObject({ state: "cancelled", failure: "OPERATOR_SUSPENDED" });
    expect(job(h, b.jobId)).toMatchObject({ state: "cancelled", failure: "OPERATOR_UNAVAILABLE" });
    for (const e of [ea, eb]) expect(h.stripe.holds.get(e.type === "hold_placed" ? e.paymentIntentId : "")!.status).toBe("canceled");
    expect(h.credit.calls).toEqual([]);
  });

  it("a suspended operator's job already in flight finishes normally", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    h.registry.setStatus("acme", "suspended");
    await h.service.deliver(jobId, GOOD);
    await h.service.accept(jobId, 5);
    expect(job(h, jobId).state).toBe("settled");
  });

  it("the sweep re-runs the checks of unchecked operators every pass, and one that reads fine takes jobs again", async () => {
    let passes = 0;
    let h: H;
    const recheck = async () => {
      passes++;
      h.registry.recheck(operators, passes < 2 ? { acme: { unreadable: "relay 502" } } : { acme: { address: seller } });
    };
    h = setup({ recheck });
    h.registry.load(operators, { acme: { unreadable: "KYA level cannot be read: relay 502" }, big: { address: bigSeller } });
    await expectJobError(h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 }), "OPERATOR_UNAVAILABLE", 503);
    expect(h.service.catalogue().map((a) => a.id)).toEqual(["big-bot"]);
    await h.service.sweep();
    expect(h.registry.get("acme")).toMatchObject({ unchecked: true });
    await h.service.sweep();
    expect(passes).toBe(2);
    expect(h.registry.get("acme")).toMatchObject({ usable: true });
    expect(h.service.catalogue().map((a) => a.id)).toEqual(["research-bot", "big-bot"]);
  });

  it("a failing recheck does not stop the sweep", async () => {
    const h = setup({
      recheck: async () => {
        throw new Error("relay down");
      },
    });
    const { jobId } = await hire(h);
    h.clock.advance(3_601);
    await h.service.sweep();
    expect(job(h, jobId).state).not.toBe("financed");
  });

  it("a hold for an unchecked operator's job is neither financed nor cancelled: the webhook fails so Stripe redelivers it", async () => {
    const h = setup();
    const { jobId } = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    h.registry.load(operators, { acme: { unreadable: "relay 502" }, big: { address: bigSeller } });
    const event = h.stripe.placeHold(jobId, { amountCents: 2_000, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    await expect(h.service.onCardEvent(event)).rejects.toThrow(/unchecked/);
    expect(job(h, jobId).state).toBe("requested");
    expect(h.stripe.holds.get(event.type === "hold_placed" ? event.paymentIntentId : "")!.status).toBe("requires_capture");
    h.registry.recheck(operators, { acme: { address: seller } });
    await h.service.onCardEvent(event); // the redelivery
    await h.service.idle();
    expect(job(h, jobId).state).toBe("financed");
  });

  it("an unusable operator's jobs in flight still finish: a held one is financed by the sweep, a financed one delivers and settles", async () => {
    const h = setup();
    h.credit.financeErrors = 1; // the first financing fails, so the job stays held for the sweep
    const held = await hire(h);
    expect(job(h, held.jobId).state).toBe("held");
    const financed = await hire(h, { fingerprint: "fp_card_2" });
    expect(job(h, financed.jobId).state).toBe("financed");
    h.registry.load(operators, { acme: { error: "KYA level 1 on chain, at least 2 needed" }, big: { address: bigSeller } });
    expect(h.registry.get("acme")?.usable).toBe(false);

    await h.service.sweep();
    expect(job(h, held.jobId).state).toBe("financed");
    await h.service.deliver(financed.jobId, GOOD);
    await h.service.accept(financed.jobId, 5);
    expect(job(h, financed.jobId).state).toBe("settled");
  });

  it("an unusable or removed operator's failed job is still covered", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    h.registry.load([operators[1]!], { big: { address: bigSeller } }); // acme left the configuration
    expect(h.registry.get("acme")?.usable).toBe(false);
    await h.service.deliver(jobId, BAD);
    expect(job(h, jobId)).toMatchObject({ state: "covered", failure: "EVALUATION_FAILED", cover: { owedUsdc: "8000000" } });
  });

  it("a worker that could not start because its operator was unavailable is not counted, and starts again 60 s later", async () => {
    const h = setup();
    h.worker.fail = new OperatorUnavailable("acme", "SELLER_KEY is not set");
    const { jobId } = await hire(h);
    await vi.waitFor(() => expect(job(h, jobId).workerFailedAt).toBe(T0));
    expect(job(h, jobId).workerAttempts).toBe(0);
    for (let i = 1; i <= 4; i++) {
      h.clock.advance(60);
      await h.service.sweep();
      await vi.waitFor(() => expect(job(h, jobId).workerFailedAt).toBe(T0 + 60 * i));
    }
    expect(h.worker.started).toHaveLength(5);
    expect(job(h, jobId).workerAttempts).toBe(0);
    h.worker.fail = new Error("budget refused");
    h.clock.advance(60);
    await h.service.sweep();
    await vi.waitFor(() => expect(job(h, jobId).workerAttempts).toBe(1));
  });

  it("operatorJobs lists only that operator's jobs, with brief and criteria but no customer secret or deliverable", async () => {
    const h = setup();
    const a = await hire(h);
    await h.service.deliver(a.jobId, BAD);
    const b = await hire(h, { agentId: "big-bot", maxTipCents: 0, fingerprint: "fp_card_2" });
    const list = h.service.operatorJobs("acme");
    expect(list).toEqual([
      {
        id: a.jobId,
        agentId: "research-bot",
        state: "covered",
        createdAt: T0,
        deadline: T0 + 3_600,
        acceptBy: T0 + 3_600 + DAY,
        priceCents: 2_000,
        maxTipCents: 600,
        brief: BRIEF,
        criteria: agent.criteria,
        fundedUsdc: "8000000",
        failure: "EVALUATION_FAILED",
        customer: { decided: 0, accepted: 0, rejected: 0, chargebacks: 0 },
      },
    ]);
    expect(h.service.operatorJobs("big").map((j) => j.id)).toEqual([b.jobId]);
    const j = job(h, a.jobId);
    const json = JSON.stringify(list);
    for (const secret of [j.tokenHash, "fp_card_1", a.pi, BAD]) expect(json).not.toContain(secret);
  });

  it("a held record written before operators existed is financed through the operator whose seller it names", async () => {
    const h = setup();
    h.credit.financeErrors = 1;
    const { jobId } = await hire(h, { agentId: "big-bot", maxTipCents: 0 });
    const legacy = job(h, jobId);
    expect(legacy.state).toBe("held");
    delete legacy.operatorId;
    h.store.put(legacy);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
    expect(h.credit.calls.filter((c) => c.method === "finance").map((c) => (c.args[0] as { operatorId: string }).operatorId)).toEqual(["big", "big"]);
  });

  it("a record written before operators existed belongs to the operator whose seller it names", async () => {
    const h = setup();
    const { jobId } = await hire(h);
    const legacy = job(h, jobId);
    delete legacy.operatorId;
    h.store.put(legacy);
    expect(h.service.operatorJobs("acme").map((j) => j.id)).toEqual([jobId]);
    expect(h.service.checkOperatorToken(jobId, TOKEN_ACME)).toBe(true);
  });

  it("checkOperatorToken: the operator's token for any of its agents' jobs, or the agent's legacy operatorToken; nothing else", async () => {
    const h = setup();
    const a = await h.service.createJob({ agentId: "research-bot", brief: BRIEF, maxTipCents: 0 });
    const b = await h.service.createJob({ agentId: "big-bot", brief: BRIEF, maxTipCents: 0 });
    expect(h.service.checkOperatorToken(a.jobId, TOKEN_ACME)).toBe(true);
    expect(h.service.checkOperatorToken(a.jobId, agent.operatorToken!)).toBe(true);
    expect(h.service.checkOperatorToken(b.jobId, TOKEN_BIG)).toBe(true);
    expect(h.service.checkOperatorToken(b.jobId, TOKEN_ACME)).toBe(false);
    expect(h.service.checkOperatorToken(a.jobId, TOKEN_BIG)).toBe(false);
    expect(h.service.checkOperatorToken(a.jobId, "")).toBe(false);
    expect(h.service.checkOperatorToken("job_unknown", TOKEN_ACME)).toBe(false);
    h.registry.setStatus("acme", "suspended"); // its jobs in flight still finish: delivery keeps working
    expect(h.service.checkOperatorToken(a.jobId, TOKEN_ACME)).toBe(true);
  });

  it("adminOperators lists every operator without token or hash; setOperatorStatus suspends and activates, NOT_FOUND for an unknown one", () => {
    const h = setup();
    const list = h.service.adminOperators();
    expect(list.map((o) => [o.id, o.status, o.seller, o.usable])).toEqual([
      ["acme", "active", seller, true],
      ["big", "active", bigSeller, true],
    ]);
    const json = JSON.stringify(list);
    expect(json).not.toContain(TOKEN_ACME);
    expect(json).not.toMatch(/token_hash|tokenHash/);
    expect(h.service.setOperatorStatus("big", "suspended")).toMatchObject({ id: "big", status: "suspended" });
    expect(h.registry.get("big")?.status).toBe("suspended");
    expect(h.service.setOperatorStatus("big", "active").status).toBe("active");
    expect(() => h.service.setOperatorStatus("nobody", "suspended")).toThrow(expect.objectContaining({ code: "NOT_FOUND", status: 404 }));
  });
});

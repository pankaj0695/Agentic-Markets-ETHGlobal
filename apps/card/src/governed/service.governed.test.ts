/**
 * `JobService` in governed mode (`governed` deps wired): every step goes through the card stack's fakes
 * (`test/governedFakes.ts`) and the signer quorums, and nothing in ledger or vault mode changes.
 */
import { holdRef } from "../commitment.js";
import { computeReceivableId, cardTypedData, verdictsDomain } from "@casheth/shared";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import type { AgentOffer, CardConfig, OperatorConfig } from "../config.js";
import { OperatorRegistry } from "../operators.js";
import { ReserveLedger } from "../reserve.js";
import { JobError, JobService } from "../service.js";
import { JobStore } from "../store.js";
import { FakeCredit, FakePayout, FakeStake, FakeStripe, FakeWorker } from "../test/fakes.js";
import { FakeGoverned, RELAYER, STACK, TIMEOUT, WINDOW } from "../test/governedFakes.js";

const T0 = 1_800_000_000;
const DAY = 86_400;
const SELLER_KEY: Hex = `0x${"5e".repeat(32)}`;
const sellerAccount = privateKeyToAccount(SELLER_KEY);
const seller: Address = sellerAccount.address;
const TOKEN_ACME = "acme-operator-token-0123456789";
const operators: OperatorConfig[] = [{ id: "acme", name: "Acme", seller: "SELLER", token: TOKEN_ACME }];
const agent: AgentOffer = {
  id: "research-bot",
  name: "Research Bot",
  description: "researches things",
  operatorId: "acme",
  worker: "WORKER_RESEARCH",
  priceCents: 2_000,
  maxDurationSec: 3_600,
  criteria: { minChars: 40, minSources: 1, mustInclude: ["hedera"] },
  stakeUsdc: "0",
};
const GOOD = "A report on Hedera stablecoin payments, see https://example.com/hedera-usdc for details.";
const BRIEF = "Summarise USDC payments on Hedera";

function setup(o: { allowance?: bigint; stake?: bigint; reserve?: bigint } = {}) {
  let t = T0;
  const clock = { now: () => t, advance: (s: number) => void (t += s) };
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
    agents: [agent],
    operators,
  };
  const store = new JobStore();
  const registry = new OperatorRegistry(store.db, { now: clock.now });
  registry.load(operators, { acme: { address: seller } });
  const stripe = new FakeStripe();
  const credit = new FakeCredit();
  const stake = new FakeStake(credit);
  stake.mirrorNow = clock.now;
  stake.bond(seller, o.stake ?? 10_000_000n);
  stake.reserve = o.reserve ?? 50_000_000n;
  stake.allowances.set(seller.toLowerCase(), o.allowance ?? 20_000_000n);
  const gov = new FakeGoverned({ now: clock.now, credit, stake, stripe });
  const worker = new FakeWorker();
  const payout = new FakePayout();
  let seq = 0;
  const audits: { type: string; jobId: string; at: number; fields: Record<string, unknown> }[] = [];
  const reserve = new ReserveLedger(undefined, { reserveUsdc: 0n, stakes: {} }, { now: clock.now });
  const deps: ConstructorParameters<typeof JobService>[0] = {
    config,
    store,
    operators: registry,
    stripe,
    credit,
    reserve,
    stake,
    governed: gov.deps(),
    worker,
    payout,
    now: clock.now,
    randomBytes: (n: number) => Buffer.alloc(n, ++seq),
    audit: (e) => audits.push(e),
  };
  const service = new JobService(deps);
  return { clock, store, stripe, credit, stake, gov, worker, payout, service, audits, reserve };
}
type H = ReturnType<typeof setup>;

async function hire(h: H, o: { captureBefore?: number } = {}) {
  const created = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 600 });
  const event = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: o.captureBefore ?? T0 + 7 * DAY, fingerprint: "fp_card_1" });
  if (event.type !== "hold_placed") throw new Error("expected a hold_placed event");
  await h.service.onCardEvent(event);
  await h.service.idle();
  return { ...created, pi: event.paymentIntentId };
}

const job = (h: H, id: string) => h.store.get(id)!;
const events = (h: H, id: string) => job(h, id).history.map((e) => e.event);
const audited = (h: H, type: string) => h.audits.filter((a) => a.type === type);
const rid = (h: H, pi: string) => computeReceivableId(h.credit.guarantor, holdRef(pi));

async function expectJobError(p: Promise<unknown>, code: string, status: number) {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(JobError);
  expect((err as JobError).code).toBe(code);
  expect((err as JobError).status).toBe(status);
}

describe("governed mode: create, attest and the guarded finance", () => {
  it("refuses a job when the operator's USDC allowance to the vault is below its price (OPERATOR_RECAPTURE_NOT_APPROVED)", async () => {
    const h = setup({ allowance: 19_999_999n });
    await expectJobError(h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 }), "OPERATOR_RECAPTURE_NOT_APPROVED", 409);
  });

  it("attests the hold through the attestors' quorum before financing, then locks the stake the vault sizes", async () => {
    const h = setup();
    const { jobId, pi } = await hire(h);
    const j = job(h, jobId);
    expect(j.state).toBe("financed");
    expect(events(h, jobId)).toEqual(["created", "holdConfirmed", "hold_attested", "funded", "stake_locked", "financed"]);
    expect(j.attestation).toEqual({ tx: expect.stringMatching(/^0x/), signers: expect.any(Array) });
    // The attestors were asked about this payment intent, operator and price (in USDC), with one issuedAt for all.
    expect(h.gov.asked[0]).toEqual({ role: "attestors", path: "/attest/hold", body: { paymentIntentId: pi, operator: seller, amountUsdc: "20000000", issuedAt: T0 } });
    expect(h.gov.writes).toEqual(["HoldAttestor.attest"]);
    expect(h.gov.holdRows.get(rid(h, pi).toLowerCase())).toMatchObject({ open: true, operator: seller, amount: 20_000_000n });
    // V2 locks min(free stake, funded): 8 USDC funded (40% of 20).
    expect(j.stakeLock?.amountUsdc).toBe("8000000");
    expect(audited(h, "hold_attested")[0]!.fields).toMatchObject({ receivableId: rid(h, pi) });
  });

  it("a HoldAttestor cap cancels the hold and the job (ATTESTATION_REFUSED, the cap named), and nothing is financed", async () => {
    const h = setup();
    h.gov.capRefusal = "ABOVE_CARD_CAP";
    const { jobId, pi } = await hire(h);
    const j = job(h, jobId);
    expect(j.state).toBe("cancelled");
    expect(j.failure).toBe("ATTESTATION_REFUSED");
    expect(j.history.at(-1)).toMatchObject({ event: "attestationRefused", detail: "ABOVE_CARD_CAP" });
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    expect(h.credit.calls.filter((c) => c.method === "finance")).toEqual([]);
  });

  it("no attestor quorum leaves the job held; the sweep attests and finances it", async () => {
    const h = setup();
    h.gov.quorumFails["/attest/hold"] = 1;
    const { jobId } = await hire(h);
    expect(job(h, jobId).state).toBe("held");
    expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringMatching(/^attestation: signer quorum not met/) });
    expect(h.credit.calls.filter((c) => c.method === "finance")).toEqual([]);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
  });

  it("still unattested at the deadline: the hold is cancelled and the job fails ATTESTATION_UNAVAILABLE, unfunded", async () => {
    const h = setup();
    h.gov.quorumFails["/attest/hold"] = 99;
    const { jobId, pi } = await hire(h);
    h.clock.advance(3_601);
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j.state).toBe("released");
    expect(j.failure).toBe("ATTESTATION_UNAVAILABLE");
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    expect(audited(h, "finance_unconfirmed")).toEqual([]);
  });

  it("the guarantor signs only once the hold reads attested and open on chain: otherwise the financing is retried, never declined", async () => {
    const h = setup();
    // The hold is closed on chain right after the attestation (as if voided by someone else) before the finance.
    let once = true;
    h.gov.afterAttest = (id) => {
      if (!once) return;
      once = false;
      h.gov.holdRows.get(id.toLowerCase())!.open = false;
    };
    const { jobId, pi } = await hire(h);
    const j = job(h, jobId);
    expect(j.state).toBe("held");
    expect(j.financeUnconfirmed).toBe(true);
    expect(j.history.at(-1)).toMatchObject({ event: "error", detail: expect.stringMatching(/^finance: .*not attested and open/) });
    expect(h.credit.receivables.size).toBe(0);
    h.gov.holdRows.get(rid(h, pi).toLowerCase())!.open = true;
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
  });

  it("adopts a hold already attested for this job, and refuses one attested for another operator", async () => {
    const h = setup();
    const created = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 600 });
    const event = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * DAY, fingerprint: "fp" });
    if (event.type !== "hold_placed") throw new Error("hold");
    h.gov.holdRows.set(rid(h, event.paymentIntentId).toLowerCase(), { attested: true, operator: "0x9999999999999999999999999999999999999999", cardHash: `0x${"00".repeat(32)}`, holdHash: holdRef(event.paymentIntentId), amount: 20_000_000n, holdExpiry: T0 + 7 * DAY, open: true, void: false });
    await h.service.onCardEvent(event);
    await h.service.idle();
    expect(job(h, created.jobId).state).toBe("held");
    expect(job(h, created.jobId).history.at(-1)!.detail).toMatch(/^attestation: HoldAttestor's hold .* is not this job's/);
    h.gov.holdRows.get(rid(h, event.paymentIntentId).toLowerCase())!.operator = seller;
    await h.service.sweep();
    expect(job(h, created.jobId).attestation).toEqual({ signers: [] });
    expect(job(h, created.jobId).history.find((e) => e.event === "hold_attested")?.detail).toBe("found on chain");
    expect(job(h, created.jobId).state).toBe("financed");
    expect(h.gov.writes).toEqual([]);
  });

  it("refuses a Hold the signers returned for another receivable, submitting nothing", async () => {
    const h = setup();
    h.gov.tamper = (path, s) => (path === "/attest/hold" ? { ...s, amount: 1n } : s);
    const { jobId } = await hire(h);
    expect(job(h, jobId).state).toBe("held");
    expect(job(h, jobId).history.at(-1)!.detail).toMatch(/the Hold the signers returned names amount 1, not 20000000/);
    expect(h.gov.writes).toEqual([]);
  });

  it("refreshes the attestor set after a QUORUM_NOT_MET revert", async () => {
    const h = setup();
    h.gov.refuse["HoldAttestor.attest"] = { reason: "QUORUM_NOT_MET", times: 1 };
    const { jobId } = await hire(h);
    expect(job(h, jobId).state).toBe("held");
    expect(h.gov.refreshed).toEqual(["attestors"]);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
  });
});


/** Hires, then delivers through the service's own worker path (the operator's delivery signer signs). */
async function delivered(h: H, text = GOOD) {
  const hired = await hire(h);
  await h.service.deliver(hired.jobId, text);
  return hired;
}

describe("governed mode: deliveries and the evaluators' verdict", () => {
  it("the worker path's delivery is signed by the operator's delivery signer; a Pass verdict makes the job passed at once", async () => {
    const h = setup();
    const { jobId, pi } = await delivered(h);
    const j = job(h, jobId);
    const id = rid(h, pi);
    expect(h.gov.deliveries).toEqual([{ jobId, receivableId: id, deliverableHash: keccak256(toHex(GOOD)) }]);
    expect(j.deliverySignature).toBe(`0x${"cd".repeat(65)}`);
    const ask = h.gov.asked.find((a) => a.path === "/evaluate")!;
    expect(ask.role).toBe("evaluators");
    expect(ask.body).toEqual({
      receivableId: id,
      spec: { id: jobId, agentId: agent.id, brief: BRIEF, criteria: agent.criteria, priceCents: 2_000, maxTipCents: 600 },
      deliverable: GOOD,
      deliverySignature: j.deliverySignature,
      issuedAt: T0,
    });
    expect(j.state).toBe("passed");
    expect(j.verdict).toEqual({ outcome: 1, tx: expect.stringMatching(/^0x/), signers: expect.any(Array), issuedAt: T0, submittedAt: T0, finalAt: T0 + WINDOW });
    expect(j.evaluation).toEqual({ verdict: "pass", checks: [{ name: "judge", ok: true, detail: "evaluator's own judgement" }] });
    expect(events(h, jobId).slice(-3)).toEqual(["delivered", "verdict_submitted", "evaluatedPass"]);
    expect(audited(h, "verdict_submitted")[0]!.fields).toMatchObject({ outcome: 1, finalAt: T0 + WINDOW });
  });

  it("an external operator's delivery must carry the seller's Delivery signature", async () => {
    const h = setup();
    const { jobId, pi } = await hire(h);
    await expectJobError(h.service.deliver(jobId, GOOD, { external: true }), "DELIVERY_NOT_SIGNED", 422);
    const wrong = await privateKeyToAccount(`0x${"77".repeat(32)}`).signTypedData(cardTypedData("Delivery", verdictsDomain(STACK.verdictRegistry, 296), { id: rid(h, pi), deliverableHash: keccak256(toHex(GOOD)) }) as never);
    await expectJobError(h.service.deliver(jobId, GOOD, { external: true, deliverySignature: wrong }), "DELIVERY_NOT_SIGNED", 422);
    expect(job(h, jobId).state).toBe("financed");
    const right = await sellerAccount.signTypedData(cardTypedData("Delivery", verdictsDomain(STACK.verdictRegistry, 296), { id: rid(h, pi), deliverableHash: keccak256(toHex(GOOD)) }) as never);
    await h.service.deliver(jobId, GOOD, { external: true, deliverySignature: right });
    expect(job(h, jobId)).toMatchObject({ state: "passed", deliverySignature: right });
    expect(h.gov.deliveries).toEqual([]);
  });

  it("a Fail verdict keeps the job delivered through the dispute window, then fails it: hold cancelled and voided, the vault covers", async () => {
    const h = setup();
    h.gov.evaluatorOutcome = () => 2;
    const { jobId, pi } = await delivered(h);
    expect(job(h, jobId)).toMatchObject({ state: "delivered", verdict: { outcome: 2 }, evaluation: { verdict: "fail" } });
    h.clock.advance(WINDOW);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("delivered");
    h.clock.advance(1);
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j.failure).toBe("EVALUATION_FAILED");
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    expect(j.holdVoided).toEqual({ tx: expect.stringMatching(/^0x/) });
    expect(h.gov.asked.find((a) => a.path === "/attest/void")!.body).toEqual({ paymentIntentId: pi, issuedAt: T0 + WINDOW + 1 });
    expect(j.state).toBe("covered");
    expect(j.cover).toMatchObject({ owedUsdc: "8000000", fromStake: "8000000", fromReserve: "0" });
    expect(events(h, jobId).slice(-5)).toEqual(["verdict_submitted", "evaluatedFail", "released", "hold_voided", "covered"]);
  });

  it("no evaluator quorum: the job waits delivered, and fails EVALUATION_UNAVAILABLE at acceptBy (covered on the void ground)", async () => {
    const h = setup();
    h.gov.quorumFails["/evaluate"] = 99;
    const { jobId } = await delivered(h);
    expect(job(h, jobId).state).toBe("delivered");
    expect(job(h, jobId).history.at(-1)).toMatchObject({ event: "error", detail: expect.stringMatching(/^verdict: signer quorum not met/) });
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("delivered");
    h.clock.advance(3_600 + DAY + 1);
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j.failure).toBe("EVALUATION_UNAVAILABLE");
    expect(j.holdVoided).toBeDefined();
    expect(j.state).toBe("covered");
  });

  it("a STALE_VERDICT revert is one verdict_stale audit line, retried by the sweep with a fresh issuedAt", async () => {
    const h = setup();
    h.gov.refuse["VerdictRegistry.submit"] = { reason: "STALE_VERDICT", times: 2 };
    const { jobId } = await delivered(h);
    expect(job(h, jobId).state).toBe("delivered");
    h.clock.advance(30);
    await h.service.sweep();
    expect(audited(h, "verdict_stale")).toHaveLength(1);
    h.clock.advance(30);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("passed");
    expect(h.gov.asked.filter((a) => a.path === "/evaluate").map((a) => a.body.issuedAt)).toEqual([T0, T0 + 30, T0 + 60]);
  });

  it("refuses a Verdict about another deliverable and submits nothing", async () => {
    const h = setup();
    h.gov.tamper = (path, s) => (path === "/evaluate" ? { ...s, deliverableHash: keccak256(toHex("other")) } : s);
    const { jobId } = await delivered(h);
    expect(job(h, jobId).state).toBe("delivered");
    expect(job(h, jobId).history.at(-1)!.detail).toMatch(/the Verdict the signers returned names deliverableHash/);
    expect(h.gov.writes).not.toContain("VerdictRegistry.submit");
  });

  it("adopts a verdict already on chain instead of collecting one", async () => {
    const h = setup();
    h.gov.quorumFails["/evaluate"] = 1;
    const { jobId, pi } = await delivered(h);
    h.gov.verdictRows.set(rid(h, pi).toLowerCase(), { outcome: 1, specHash: `0x${"00".repeat(32)}`, deliverableHash: keccak256(toHex(GOOD)), issuedAt: T0, submittedAt: T0, challenger: "0x0000000000000000000000000000000000000000", disputedAt: 0, resolved: false });
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "passed", verdict: { outcome: 1, signers: [] } });
    expect(job(h, jobId).history.find((e) => e.event === "verdict_submitted")!.detail).toBe("found on chain");
  });
});

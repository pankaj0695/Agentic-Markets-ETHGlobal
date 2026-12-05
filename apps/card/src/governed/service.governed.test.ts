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


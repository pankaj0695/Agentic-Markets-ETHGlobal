/**
 * `JobService` in governed mode (`governed` deps wired): every step goes through the card stack's fakes
 * (`test/governedFakes.ts`) and the signer quorums, and nothing in ledger or vault mode changes.
 */
import { cardTypedData, verdictsDomain } from "@casheth/shared";
import { keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { holdRef } from "../commitment.js";
import { RELAYER, STACK, TIMEOUT, WINDOW } from "../test/governedFakes.js";
import { BRIEF, DAY, GOOD, T0, agent, audited, events, expectJobError, hire, job, rid, seller, sellerAccount, setup, type H } from "../test/governedHarness.js";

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
      issuedAt: T0 - 30,
    });
    expect(j.state).toBe("passed");
    expect(j.verdict).toEqual({ outcome: 1, tx: expect.stringMatching(/^0x/), signers: expect.any(Array), issuedAt: T0 - 30, submittedAt: T0, finalAt: T0 + WINDOW });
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
    expect(h.gov.asked.find((a) => a.path === "/attest/void")!.body).toEqual({ paymentIntentId: pi, issuedAt: T0 + WINDOW + 1 - 30 });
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
    expect(h.gov.asked.filter((a) => a.path === "/evaluate").map((a) => a.body.issuedAt)).toEqual([T0 - 30, T0, T0 + 30]);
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

describe("governed mode: disputes", () => {
  it("the customer disputes a passed job's Pending verdict: the relayer posts the bond; accept waits, one dispute per job", async () => {
    const h = setup();
    const { jobId, pi } = await delivered(h);
    h.clock.advance(60);
    const view = await h.service.disputeAsCustomer(jobId);
    expect(view.state).toBe("passed");
    const j = job(h, jobId);
    expect(j.dispute).toEqual({ by: "customer", status: "open", disputedAt: T0 + 60, tx: expect.stringMatching(/^0x/), approveTx: expect.stringMatching(/^0x/) });
    expect(h.gov.status(rid(h, pi))).toMatchObject({ status: "disputed", challenger: RELAYER });
    expect(audited(h, "dispute_opened").at(-1)!.fields).toMatchObject({ kind: "verdict", by: "customer" });
    await expectJobError(h.service.accept(jobId, 5), "DISPUTE_OPEN", 409);
    await expectJobError(h.service.disputeAsCustomer(jobId), "ALREADY_DISPUTED", 409);
    // The automatic accept at acceptBy waits for the ruling (the arbiters cannot be reached).
    h.gov.quorumFails["/rule"] = 99;
    h.clock.advance(3_600 + DAY);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("passed");
  });

  it("a Pass overturned to Fail by the arbiters fails the job (DISPUTE_UPHELD) and the vault covers from stake; the bond is claimed", async () => {
    const h = setup();
    const { jobId, pi } = await delivered(h);
    await h.service.disputeAsCustomer(jobId);
    h.gov.rulingOutcome = 2;
    await h.service.sweep();
    const j = job(h, jobId);
    expect(h.gov.asked.find((a) => a.path === "/rule")!.body).toEqual({
      receivableId: rid(h, pi),
      spec: { id: jobId, agentId: agent.id, brief: BRIEF, criteria: agent.criteria, priceCents: 2_000, maxTipCents: 600 },
      deliverable: GOOD,
      deliverySignature: j.deliverySignature,
    });
    expect(j.dispute).toMatchObject({ status: "resolved", outcome: 2, overturned: true, resolveTx: expect.stringMatching(/^0x/) });
    expect(j.failure).toBe("DISPUTE_UPHELD");
    expect(events(h, jobId)).toEqual(expect.arrayContaining(["dispute_opened", "dispute_resolved", "verdictOverturned", "released", "hold_voided", "covered"]));
    expect(j.cover).toMatchObject({ fromStake: "8000000" });
    expect(h.stripe.holds.get(pi)!.status).toBe("canceled");
    // The overturned verdict credited the bond back to the relayer: the next sweep claims it.
    await h.service.sweep();
    expect(h.gov.writes.filter((w) => w === "VerdictRegistry.claim")).toHaveLength(1);
  });

  it("an upheld Pass changes nothing: the customer can accept and the job settles", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    await h.service.disputeAsCustomer(jobId);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "passed", dispute: { status: "resolved", outcome: 1, overturned: false } });
    await h.service.accept(jobId, 5);
    expect(job(h, jobId).state).toBe("settled");
  });

  it("a dispute the arbiters leave unruled past the ruling timeout expires: the verdict stands", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    await h.service.disputeAsCustomer(jobId);
    h.gov.quorumFails["/rule"] = 99;
    await h.service.sweep();
    expect(job(h, jobId).dispute?.status).toBe("open");
    h.clock.advance(TIMEOUT + 1);
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j.dispute).toMatchObject({ status: "expired", outcome: 1, expireTx: expect.stringMatching(/^0x/) });
    expect(events(h, jobId)).toContain("dispute_expired");
    // acceptBy has passed: the sweep accepted for the customer, with no tip.
    expect(j.state).toBe("settled");
    await h.service.sweep();
    expect(h.gov.writes).toContain("VerdictRegistry.claim");
  });

  it("refuses a dispute once the window has closed", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    h.clock.advance(WINDOW + 1);
    await expectJobError(h.service.disputeAsCustomer(jobId), "DISPUTE_WINDOW_CLOSED", 409);
  });

  it("the operator is told what to send to dispute its Fail verdict; the sweep sees its dispute and an overturn makes the job passed", async () => {
    const h = setup();
    h.gov.evaluatorOutcome = () => 2;
    const { jobId, pi } = await delivered(h);
    const call = await h.service.operatorDispute(jobId);
    expect(call).toEqual({ to: STACK.verdictRegistry, data: expect.stringMatching(/^0x/), bondUsdc: "1000000", approveSpender: STACK.verdictRegistry, usdc: expect.stringMatching(/^0x/) });
    expect(call.data.slice(-64)).toBe(rid(h, pi).slice(2));
    h.gov.operatorDisputes(rid(h, pi), seller);
    h.gov.rulingOutcome = 1;
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j.dispute).toMatchObject({ by: "operator", status: "resolved", outcome: 1, overturned: true });
    expect(j.state).toBe("passed");
    await expectJobError(h.service.operatorDispute(jobId), "BAD_STATE", 409);
  });

  it("disputes do not exist outside governed mode", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    // The governed service answers; a plain service (no governed deps) refuses NOT_GOVERNED.
    await expectJobError(h.plain().disputeAsCustomer(jobId), "NOT_GOVERNED", 404);
  });
});

describe("governed mode: capture and settlement", () => {
  it("accept captures, the attestors' Capture settles through the SettlementVault, the lock is released and the hold closed", async () => {
    const h = setup();
    const { jobId, pi } = await delivered(h);
    h.clock.advance(120);
    await h.service.accept(jobId, 5);
    const j = job(h, jobId);
    const id = rid(h, pi);
    expect(j.state).toBe("settled");
    expect(h.gov.asked.find((a) => a.path === "/attest/capture")!.body).toEqual({ paymentIntentId: pi, capturedAt: T0 + 90 });
    expect(j.settlement).toEqual({
      tx: expect.stringMatching(/^0x/),
      split: { priceUsdc: "20000000", tipUsdc: "6000000", toLenders: "8000000", feeKept: "400000", lenderTip: "600000", reserveIn: "800000" },
    });
    expect(j.repayTx).toBe(j.settlement!.tx);
    // The tip is the event's split, in cents: 10% to the lenders, 10% to the reserve, the rest to the operator.
    expect(j.tip).toEqual({ operator: 480, lenders: 60, reserve: 60 });
    expect(j.stakeLock).toMatchObject({ released: true });
    expect(j.holdClosed).toEqual({ tx: expect.stringMatching(/^0x/) });
    expect(events(h, jobId).slice(-5)).toEqual(["captured", "settled_on_chain", "stake_released", "repaid", "hold_closed"]);
    expect(h.gov.holdRows.get(id.toLowerCase())!.open).toBe(false);
    // Neither the guarantor's repayment, the off-chain tip ledger nor the payout port is used.
    expect(h.credit.calls.filter((c) => c.method === "repay")).toEqual([]);
    expect(h.reserve.balances().reserveUsdc).toBe("0");
    expect(h.payout.transfers).toEqual([]);
    expect(audited(h, "settled_on_chain")[0]!.fields).toMatchObject({ receivableId: id, toLenders: "8000000" });
  });

  it("a float or cap refusal leaves the job captured with one settle_blocked audit line; the sweep settles it later", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    h.gov.refuse["SettlementVault.settle"] = { reason: "FLOAT_TOO_LOW", times: 2 };
    await h.service.accept(jobId, null);
    expect(job(h, jobId).state).toBe("captured");
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("captured");
    expect(audited(h, "settle_blocked")).toEqual([expect.objectContaining({ fields: expect.objectContaining({ reason: "FLOAT_TOO_LOW" }) })]);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("settled");
    expect(job(h, jobId).tip).toEqual({ operator: 0, lenders: 0, reserve: 0 });
  });

  it("attestors split across a minute boundary are asked once more in the same attempt", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    h.gov.captureDisagree = 1;
    await h.service.accept(jobId, 3);
    expect(job(h, jobId).state).toBe("settled");
    expect(h.gov.asked.filter((a) => a.path === "/attest/capture")).toHaveLength(2);
  });

  it("refuses a Capture priced other than the job and settles nothing", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    h.gov.tamper = (path, s) => (path === "/attest/capture" ? { ...s, tipUsdc: 1n } : s);
    await h.service.accept(jobId, 5);
    expect(job(h, jobId).state).toBe("captured");
    expect(job(h, jobId).history.at(-1)!.detail).toMatch(/^settlement: the Capture the signers returned names tipUsdc 1/);
    expect(h.gov.writes).not.toContain("SettlementVault.settle");
  });

  it("a settlement that landed with its response lost is found by its stored hash, never sent twice", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    h.gov.loseSettleResponse = 1;
    await h.service.accept(jobId, 5);
    expect(job(h, jobId).state).toBe("captured");
    expect(job(h, jobId).settlePending).toBeDefined();
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j.state).toBe("settled");
    expect(j.settlement?.split?.toLenders).toBe("8000000");
    expect(h.gov.writes.filter((w) => w === "SettlementVault.settle")).toHaveLength(1);
    expect(j.settlePending).toBeUndefined();
  });

  it("a failing close never blocks settled; the sweep closes the hold later", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    h.gov.refuse["HoldAttestor.close"] = { reason: "NOT_CLOSABLE", times: 1 };
    await h.service.accept(jobId, 5);
    expect(job(h, jobId).state).toBe("settled");
    expect(job(h, jobId).holdClosed).toBeUndefined();
    await h.service.sweep();
    expect(job(h, jobId).holdClosed).toBeDefined();
  });

  it("a settlement refused ALREADY_COVERED (a cover paid the lenders first) is recorded as such and ends the job without a release", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    h.gov.refuse["SettlementVault.settle"] = { reason: "ALREADY_COVERED", times: 1 };
    await h.service.accept(jobId, 5);
    const j = job(h, jobId);
    expect(j.state).toBe("settled");
    expect(j.settlement).toEqual({ covered: true });
    expect(events(h, jobId)).toContain("settle_after_cover");
    expect(h.stake.calls.filter((c) => c.method === "release")).toEqual([]);
  });

  it("the sweep accepts at acceptBy (no tip) when the verdict is Pass and no dispute is open", async () => {
    const h = setup();
    const { jobId } = await delivered(h);
    h.clock.advance(3_600 + DAY + 1);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "settled", rating: null, capturedCents: 2_000 });
  });
});

describe("governed mode: the failure path (void, then cover)", () => {
  it("a job that was never funded only voids its attested hold", async () => {
    const h = setup();
    h.credit.decline = ["score 100 below 500"];
    const { jobId, pi } = await hire(h);
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "released", failure: "CREDIT_DECLINED", holdVoided: { tx: expect.stringMatching(/^0x/) } });
    expect(h.gov.holdRows.get(rid(h, pi).toLowerCase())).toMatchObject({ void: true, open: false });
    expect(h.stake.calls.filter((c) => c.method === "cover")).toEqual([]);
    await h.service.sweep();
    expect(h.gov.writes.filter((w) => w === "HoldAttestor.voidHold")).toHaveLength(1);
  });

  it("without a void the vault refuses the cover, which is not counted as a failed cover; the sweep keeps trying both until a ground opens", async () => {
    const h = setup();
    h.gov.quorumFails["/attest/void"] = 999;
    const { jobId, pi } = await hire(h, { captureBefore: T0 + 2 * DAY });
    h.clock.advance(3_601); // the deadline passes with no delivery
    await h.service.sweep();
    let j = job(h, jobId);
    expect(j.state).toBe("released");
    expect(j.coverReverts).toBeUndefined();
    // One error entry for both (the void, then the cover the vault refused), merged across sweeps.
    expect(j.history.at(-1)!.detail).toMatch(/^failure path: hold void: signer quorum not met.*; .*cannot be covered yet: NOT_COVERABLE$/);
    await h.service.sweep();
    expect(job(h, jobId).history.filter((e) => e.event === "error")).toEqual([expect.objectContaining({ count: 2 })]);
    // A day past the receivable's due date (the hold's capture_before) anyone may cover.
    h.clock.advance(3 * DAY);
    await h.service.sweep();
    j = job(h, jobId);
    expect(j.state).toBe("covered");
    expect(j.holdVoided).toBeUndefined();
    // The hold itself is closed once it is a day past its expiry (still no void to be had).
    expect(j.holdClosed).toEqual({ tx: expect.stringMatching(/^0x/) });
    expect(h.gov.holdRows.get(rid(h, pi).toLowerCase())!.open).toBe(false);
  });

  it("a lost hold on a passed job waits for the verdict to be Final, then voids and the reserve covers under the Pass shield", async () => {
    const h = setup();
    const { jobId, pi } = await delivered(h);
    h.stripe.holds.get(pi)!.status = "canceled";
    await h.service.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: pi, jobId });
    expect(job(h, jobId)).toMatchObject({ state: "failed", failure: "HOLD_LOST" });
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("failed");
    h.clock.advance(WINDOW + 1);
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j.state).toBe("covered");
    expect(j.holdVoided).toBeDefined();
    expect(j.cover).toMatchObject({ owedUsdc: "8000000", fromStake: "0", fromReserve: "8000000", lenderLoss: "0" });
    expect(h.stake.debtOf(seller)).toBe(0n);
  });

  it("under the Pass shield with nothing to pay the job waits uncovered (no lender loss recorded)", async () => {
    const h = setup({ reserve: 0n });
    const { jobId, pi } = await delivered(h);
    h.stripe.holds.get(pi)!.status = "canceled";
    await h.service.onCardEvent({ id: "evt_lost", type: "hold_canceled", paymentIntentId: pi, jobId });
    h.clock.advance(WINDOW + 1);
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j.state).toBe("released");
    expect(j.cover).toBeUndefined();
    expect(j.history.at(-1)!.detail).toMatch(/PASS_NOTHING_TO_PAY/);
    expect(h.stake.lockedOf(seller)).toBe(0n); // the operator's stake was set free
    h.stake.reserve = 50_000_000n;
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", cover: { fromReserve: "8000000" } });
  });
});

describe("governed mode: the customer and audit views", () => {
  it("both views show the attestation, the verdict, the dispute and the settlement, never a secret", async () => {
    const h = setup();
    const { jobId, pi } = await delivered(h);
    await h.service.disputeAsCustomer(jobId);
    await h.service.sweep(); // upheld
    await h.service.accept(jobId, 5);
    const j = job(h, jobId);
    const expected = {
      attestation: { tx: j.attestation!.tx, signers: j.attestation!.signers },
      verdict: { outcome: "pass", tx: j.verdict!.tx, signers: j.verdict!.signers, finalAt: T0 + WINDOW },
      dispute: { by: "customer", status: "resolved", outcome: "pass", overturned: false, txs: { dispute: j.dispute!.tx, approve: j.dispute!.approveTx, resolve: j.dispute!.resolveTx } },
      settlement: { tx: j.settlement!.tx, split: j.settlement!.split },
    };
    expect(h.service.view(jobId)).toMatchObject(expected);
    const audit = h.service.auditView(jobId);
    expect(audit).toMatchObject({ ...expected, txs: { repay: j.settlement!.tx } });
    const text = JSON.stringify(audit);
    expect(text).not.toContain(pi);
    expect(text).not.toContain(j.deliverySignature!);
    expect(text).not.toContain(GOOD);
  });

  it("a failed job shows its voided hold; GET /audit/stack's data lists the stack's addresses", async () => {
    const h = setup();
    h.credit.decline = ["declined"];
    const { jobId } = await hire(h);
    expect(h.service.view(jobId).holdVoided).toEqual({ tx: job(h, jobId).holdVoided!.tx });
    expect(h.service.auditView(jobId).holdVoided).toEqual({ tx: job(h, jobId).holdVoided!.tx });
    expect(h.service.auditStack()).toEqual(STACK);
    expect(() => h.plain().auditStack()).toThrow(/governed mode only/);
  });
});

describe("governed mode: the admin summary", () => {
  it("adds the SettlementVault's float, outstanding, revenue, fee and caps", async () => {
    const h = setup();
    expect((await h.service.summary()).settlement).toEqual({ availableUsdc: "100000000", outstandingUsdc: "0", revenueUsdc: "0", feeBps: "200", maxPerSettleUsdc: "50000000", maxOutstandingUsdc: "1000000000" });
    expect((await h.plain().summary()).settlement).toBeUndefined();
  });
});

describe("governed mode: retries resend the same signer request (review I-1)", () => {
  it("an attestor down on the first try: the retry resends the stored issuedAt, so the one that answered first agrees", async () => {
    const h = setup();
    h.gov.serveStored = true; // attestors keep serving their first Hold, whatever is requested
    h.gov.signerDown["/attest/hold#1"] = 1;
    const { jobId } = await hire(h);
    expect(job(h, jobId).state).toBe("held");
    expect(job(h, jobId).signerTimes).toEqual({ hold: T0 });
    h.clock.advance(30);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
    expect(h.gov.asked.filter((a) => a.path === "/attest/hold").map((a) => a.body.issuedAt)).toEqual([T0, T0]);
  });

  it("the same for a VoidHold: the failure path resends the stored issuedAt", async () => {
    const h = setup();
    h.gov.serveStored = true;
    h.gov.signerDown["/attest/void#0"] = 1;
    h.credit.decline = ["declined"];
    const { jobId } = await hire(h);
    expect(job(h, jobId).holdVoided).toBeUndefined();
    h.clock.advance(60);
    await h.service.sweep();
    expect(job(h, jobId).holdVoided).toBeDefined();
    const times = h.gov.asked.filter((a) => a.path === "/attest/void").map((a) => a.body.issuedAt);
    expect(new Set(times)).toEqual(new Set([T0 - 30]));
  });

  it("a stored timestamp older than the reuse window is replaced by a fresh one (the signers re-sign for it)", async () => {
    const h = setup();
    h.gov.quorumFails["/attest/hold"] = 1;
    const { jobId } = await hire(h);
    h.clock.advance(241);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
    expect(h.gov.asked.filter((a) => a.path === "/attest/hold").map((a) => a.body.issuedAt)).toEqual([T0, T0 + 241]);
  });

  it("refuses a Hold whose deadline or card is not the job's", async () => {
    const h = setup();
    h.gov.tamper = (path, s) => (path === "/attest/hold" ? { ...s, holdExpiry: 1n } : s);
    const { jobId } = await hire(h);
    expect(job(h, jobId).history.at(-1)!.detail).toMatch(/names holdExpiry 1/);
  });
});

describe("governed mode: the automatic accept waits for a final verdict (review I-2)", () => {
  it("a verdict submitted late: the sweep does not accept at acceptBy while its dispute window is open, and does once it is final", async () => {
    const h = setup();
    h.gov.quorumFails["/evaluate"] = 1;
    const { jobId } = await delivered(h);
    h.clock.advance(12 * 3_600);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "passed", verdict: { submittedAt: T0 + 12 * 3_600, finalAt: T0 + 12 * 3_600 + WINDOW } });
    h.clock.advance(job(h, jobId).acceptBy! - h.clock.now() + 1);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("passed");
    // The customer may still dispute inside the window the contract advertises.
    await h.service.disputeAsCustomer(jobId);
    expect(job(h, jobId).dispute?.status).toBe("open");
  });

  it("accepts once the window is over", async () => {
    const h = setup();
    h.gov.quorumFails["/evaluate"] = 1;
    const { jobId } = await delivered(h);
    h.clock.advance(12 * 3_600);
    await h.service.sweep();
    h.clock.advance(WINDOW + 1);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "settled", rating: null });
    expect(events(h, jobId)).not.toContain("dispute_window_cut");
  });

  it("a window that would outlast the hold is cut at the last safe moment, with one dispute_window_cut line", async () => {
    const h = setup();
    h.gov.quorumFails["/evaluate"] = 1;
    const captureBefore = T0 + 3_600 + DAY + 21_600; // the shortest hold the window check allows
    const hired = await hire(h, { captureBefore });
    await h.service.deliver(hired.jobId, GOOD);
    h.clock.advance(12 * 3_600);
    await h.service.sweep();
    h.clock.advance(captureBefore - 10_800 - 1 - h.clock.now());
    await h.service.sweep();
    expect(job(h, hired.jobId).state).toBe("passed");
    h.clock.advance(1);
    await h.service.sweep();
    expect(job(h, hired.jobId).state).toBe("settled");
    expect(audited(h, "dispute_window_cut")).toHaveLength(1);
  });
});

describe("governed mode: no advance the stake lock cannot follow (review C-1)", () => {
  it("refuses new jobs while HoldAttestor or StakeVaultV2 is paused (STACK_PAUSED)", async () => {
    const h = setup();
    h.stake.pausedNow = true;
    await expectJobError(h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 }), "STACK_PAUSED", 503);
    h.stake.pausedNow = false;
    h.gov.holdsPaused = true;
    await expectJobError(h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 }), "STACK_PAUSED", 503);
  });

  it("the guarantor does not sign while the operator's allowance is revoked or the vault is paused; the job waits held, unfunded", async () => {
    const h = setup();
    h.gov.afterAttest = () => {
      h.stake.allowances.set(seller.toLowerCase(), 0n); // revoked between the hold and the funding
    };
    const { jobId } = await hire(h);
    expect(job(h, jobId).state).toBe("held");
    expect(job(h, jobId).history.at(-1)!.detail).toMatch(/^finance: .*OPERATOR_RECAPTURE_NOT_APPROVED/);
    expect(h.credit.receivables.size).toBe(0);
    h.stake.allowances.set(seller.toLowerCase(), 20_000_000n);
    h.stake.pausedNow = true;
    await h.service.sweep();
    expect(job(h, jobId).history.at(-1)!.detail).toMatch(/StakeVaultV2 paused/);
    expect(h.credit.receivables.size).toBe(0);
    h.stake.pausedNow = false;
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
  });

  it("a lock refused after funding (allowance revoked) is retried, and locks once the allowance is back", async () => {
    const h = setup();
    h.credit.afterFund = () => h.stake.allowances.set(seller.toLowerCase(), 0n);
    const { jobId } = await hire(h);
    expect(job(h, jobId)).toMatchObject({ state: "held", lockRefusal: "OPERATOR_RECAPTURE_NOT_APPROVED" });
    expect(h.credit.calls.filter((c) => c.method === "repay")).toEqual([]);
    h.credit.afterFund = undefined;
    h.stake.allowances.set(seller.toLowerCase(), 20_000_000n);
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");
  });

  it("still refused at the deadline: the guarantor unwinds the advance and the operator who revoked its allowance is suspended", async () => {
    const h = setup();
    h.credit.afterFund = () => h.stake.allowances.set(seller.toLowerCase(), 0n);
    const { jobId } = await hire(h);
    h.clock.advance(3_601);
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "covered", failure: "STAKE_LOCK_UNCONFIRMED", cover: { fromGuarantor: "8000000" } });
    expect(audited(h, "stake_unwound")[0]!.fields).toMatchObject({ reason: "OPERATOR_RECAPTURE_NOT_APPROVED" });
    expect(audited(h, "operator_suspended")[0]!.fields).toMatchObject({ operatorId: "acme", reason: "OPERATOR_RECAPTURE_NOT_APPROVED" });
    await expectJobError(h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 }), "OPERATOR_SUSPENDED", 409);
  });

  it("a vault paused after funding: the lock waits; unpaused, it locks; still paused at the deadline, the unwind suspends nobody", async () => {
    const h = setup();
    h.credit.afterFund = () => void (h.stake.pausedNow = true);
    const { jobId } = await hire(h);
    expect(job(h, jobId)).toMatchObject({ state: "held", lockRefusal: "EnforcedPause" });
    h.stake.pausedNow = false;
    h.credit.afterFund = undefined;
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("financed");

    const k = setup();
    k.credit.afterFund = () => void (k.stake.pausedNow = true);
    const second = await hire(k);
    k.clock.advance(3_601);
    await k.service.sweep();
    expect(job(k, second.jobId).state).toBe("covered");
    expect(audited(k, "operator_suspended")).toEqual([]);
  });
});

describe("governed mode: an expiry sent by someone else is recorded as an expiry", () => {
  it("records dispute_expired, not dispute_resolved, when the ruling timeout passed with the verdict standing", async () => {
    const h = setup();
    const { jobId, pi } = await delivered(h);
    await h.service.disputeAsCustomer(jobId);
    h.clock.advance(TIMEOUT + 1);
    h.gov.verdictRows.get(rid(h, pi).toLowerCase())!.resolved = true; // someone else called expireDispute
    await h.service.sweep();
    expect(job(h, jobId).dispute).toMatchObject({ status: "expired", overturned: false });
    expect(events(h, jobId)).toContain("dispute_expired");
    expect(events(h, jobId)).not.toContain("dispute_resolved");
  });
});


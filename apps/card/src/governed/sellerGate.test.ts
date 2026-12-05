/**
 * S2 re-review N-1 (with M11, N-2, N-3): no advance an operator's own concurrent jobs, its withdrawal or a hidden
 * revocation can leave unlocked. The guarantor's check runs one job per seller at a time through that job's first lock
 * attempt and counts what the seller's other jobs already need; an unwind after any refusal the operator could cause
 * suspends it (re-read first), and the suspension survives a crash.
 */
import { describe, expect, it } from "vitest";
import { BRIEF, agent, audited, expectJobError, hire, job, seller, setup, type H } from "../test/governedHarness.js";
import type { CardEvent } from "../stripe.js";

const T0 = 1_800_000_000;

/** Two jobs of the one operator whose holds arrive at the same moment (two cards). */
async function twoAtOnce(h: H) {
  const a = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
  const b = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
  const ea = h.stripe.placeHold(a.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * 86_400, fingerprint: "fp_a" });
  const eb = h.stripe.placeHold(b.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * 86_400, fingerprint: "fp_b" });
  await Promise.all([h.service.onCardEvent(ea as CardEvent), h.service.onCardEvent(eb as CardEvent)]);
  await h.service.idle();
  return [a.jobId, b.jobId] as const;
}

describe("the guarantor's check, one job per seller at a time (S2 re-review N-1)", () => {
  it("two concurrent jobs with stake for one lock: the second is never funded, and is financed once stake is free again", async () => {
    const h = setup({ stake: 8_500_000n, allowance: 40_000_000n });
    const [a, b] = await twoAtOnce(h);
    expect(h.credit.receivables.size).toBe(1);
    const states = [job(h, a).state, job(h, b).state].sort();
    expect(states).toEqual(["financed", "held"]);
    const waiting = job(h, a).state === "held" ? a : b;
    expect(job(h, waiting).receivableId).toBeUndefined();
    expect(job(h, waiting).history.at(-1)!.detail).toMatch(/^finance: .*OPERATOR_NO_FREE_STAKE/);
    h.stake.bond(seller, 8_000_000n);
    await h.service.sweep();
    expect(job(h, waiting).state).toBe("financed");
  });

  it("a funded job still waiting for its lock is promised its stake: a later job of the seller is not funded on it", async () => {
    const h = setup({ stake: 8_500_000n, allowance: 40_000_000n });
    h.credit.afterFund = () => void (h.stake.pausedNow = true);
    const first = await hire(h);
    expect(job(h, first.jobId)).toMatchObject({ state: "held", lockRefusal: "EnforcedPause" });
    h.credit.afterFund = undefined;
    h.stake.pausedNow = false;
    // The first job's lock is not retried before the second arrives (its sweep has not run yet).
    const second = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
    const e = h.stripe.placeHold(second.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * 86_400, fingerprint: "fp_b" });
    await h.service.onCardEvent(e);
    await h.service.idle();
    expect(job(h, second.jobId)).toMatchObject({ state: "held" });
    expect(job(h, second.jobId).receivableId).toBeUndefined();
    expect(job(h, second.jobId).history.at(-1)!.detail).toMatch(/OPERATOR_NO_FREE_STAKE/);
    await h.service.sweep();
    expect(job(h, first.jobId).state).toBe("financed");
    expect(job(h, second.jobId).receivableId).toBeUndefined();
  });

  it("the allowance must cover the seller's open advances plus the new one (M11)", async () => {
    const h = setup({ allowance: 20_000_000n });
    const first = await hire(h);
    expect(job(h, first.jobId).state).toBe("financed"); // 8 advanced and open
    const second = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
    await h.service.onCardEvent(h.stripe.placeHold(second.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * 86_400, fingerprint: "fp_b" }));
    await h.service.idle();
    expect(job(h, second.jobId).state).toBe("held");
    expect(job(h, second.jobId).history.at(-1)!.detail).toMatch(/OPERATOR_RECAPTURE_NOT_APPROVED/);
    expect(h.credit.receivables.size).toBe(1);
  });

  it("a withdrawal request (pending or matured) is not stake the guarantor lends against", async () => {
    const h = setup({ stake: 10_000_000n });
    h.stake.withdrawRequests.set(seller.toLowerCase(), { amount: 9_500_000n, availableAt: BigInt(T0 + 86_400) });
    const { jobId } = await hire(h);
    expect(job(h, jobId).state).toBe("held");
    expect(job(h, jobId).history.at(-1)!.detail).toMatch(/OPERATOR_NO_FREE_STAKE/);
    expect(h.credit.receivables.size).toBe(0);
  });

  it("an allowance revoked while free stake is also short is reported as the revocation", async () => {
    const h = setup();
    h.gov.afterAttest = () => {
      h.stake.allowances.set(seller.toLowerCase(), 0n);
      h.stake.stakes.set(seller.toLowerCase(), 500_000n);
    };
    const { jobId } = await hire(h);
    expect(job(h, jobId).history.at(-1)!.detail).toMatch(/OPERATOR_RECAPTURE_NOT_APPROVED/);
  });
});

/** Makes the next background financing of the seller hang in the guarantor's check, holding the seller's turn. */
function holdTurn(h: H) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const stuck = new Promise<void>((r) => (reached = r));
  const position = h.stake.position.bind(h.stake);
  let calls = 0;
  let armed = true;
  h.stake.position = async (op) => {
    if (armed && ++calls === 2) {
      armed = false;
      reached();
      await gate;
    }
    return position(op);
  };
  return { stuck, release };
}

describe("the sweep never waits for a seller's turn (S3 re-review 2 N-3)", () => {
  it("a financed job past its deadline whose cover needs a turn held by a sibling's financing is left for a later sweep", async () => {
    const h = setup({ allowance: 60_000_000n, stake: 30_000_000n });
    const first = await hire(h);
    h.clock.advance(3_601); // the first job's deadline passes with no delivery
    const second = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
    const turn = holdTurn(h);
    await h.service.onCardEvent(h.stripe.placeHold(second.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * 86_400, fingerprint: "fp_b" }));
    await turn.stuck;
    let swept = false;
    await Promise.race([h.service.sweep().then(() => (swept = true)), new Promise((r) => setTimeout(r, 300))]);
    expect(swept).toBe(true);
    expect(job(h, first.jobId).state).toBe("released"); // failed and released, its cover waits for the turn
    expect(job(h, first.jobId).history.some((e) => e.event === "error" && /seller/.test(e.detail ?? ""))).toBe(false);
    turn.release();
    await h.service.idle();
    await h.service.sweep();
    expect(job(h, first.jobId).state).toBe("covered");
  });

  it("after 3 skips a job waits for the turn, with a time limit, and is taken first", async () => {
    const h = setup({ allowance: 60_000_000n, stake: 30_000_000n, sellerWaitMs: 30 });
    const first = await hire(h);
    h.clock.advance(3_601);
    const second = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
    const turn = holdTurn(h);
    await h.service.onCardEvent(h.stripe.placeHold(second.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * 86_400, fingerprint: "fp_b" }));
    await turn.stuck;
    for (let i = 0; i < 3; i++) await h.service.sweep();
    expect(h.logs.some((l) => l.line.startsWith("card sweep: waited for the seller's turn"))).toBe(false);
    await h.service.sweep();
    expect(h.logs.filter((l) => l.line.startsWith("card sweep: waited for the seller's turn"))).toEqual([expect.objectContaining({ fields: expect.objectContaining({ jobId: first.jobId }) })]);
    turn.release();
    await h.service.idle();
    await h.service.sweep();
    expect(job(h, first.jobId).state).toBe("covered");
  });
});

describe("only refusals the operator causes suspend it (S3 re-review 2 N-2)", () => {
  it("a lock refused NOT_CONTROLLER (a controller rotation) through the deadline unwinds the advance but suspends nobody, and says why", async () => {
    const h = setup();
    h.credit.afterFund = () => void (h.stake.lockRefusedWith = "NOT_CONTROLLER");
    const { jobId } = await hire(h);
    expect(job(h, jobId).lockRefusal).toBe("NOT_CONTROLLER");
    await h.service.sweep();
    h.clock.advance(3_601);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", cover: { fromGuarantor: "8000000" } });
    expect(job(h, jobId).lockRefusals).toBeUndefined();
    expect(audited(h, "operator_suspended")).toEqual([]);
    expect(h.logs.some((l) => l.line.startsWith("card job: stake lock refused for a reason the operator does not cause") && l.fields?.reason === "NOT_CONTROLLER")).toBe(true);
  });
});

describe("what the seller has already promised (S3 review M-1)", () => {
  it("a sibling whose finance outcome is unknown is counted as needing a lock of its price", async () => {
    const h = setup({ stake: 10_000_000n, allowance: 60_000_000n });
    h.credit.financeErrors = 1; // the first job's finance answer is lost: it may be funded
    const first = await hire(h);
    expect(job(h, first.jobId)).toMatchObject({ state: "held", financeUnconfirmed: true });
    const second = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
    await h.service.onCardEvent(h.stripe.placeHold(second.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * 86_400, fingerprint: "fp_b" }));
    await h.service.idle();
    expect(job(h, second.jobId).receivableId).toBeUndefined();
    expect(job(h, second.jobId).history.at(-1)!.detail).toMatch(/OPERATOR_NO_FREE_STAKE/);
  });

  it("a sibling's chargeback not yet frozen on chain is counted against free stake", async () => {
    const h = setup({ stake: 10_000_000n, allowance: 60_000_000n });
    const first = await hire(h);
    await h.service.deliver(first.jobId, "A report on Hedera stablecoin payments, see https://example.com/hedera-usdc for details.");
    await h.service.accept(first.jobId, 5);
    h.stripe.holds.get(first.pi)!.dispute = { id: "dp_1", status: "needs_response", amountCents: 2_600 };
    h.gov.quorumFails["/attest/chargeback"] = 99;
    await h.service.onCardEvent({ id: "evt_dp", type: "dispute_opened", paymentIntentId: first.pi });
    expect(job(h, first.jobId).chargebackDue).toBe(true);
    const second = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 });
    await h.service.onCardEvent(h.stripe.placeHold(second.jobId, { amountCents: 2_000, captureBefore: T0 + 7 * 86_400, fingerprint: "fp_b" }));
    await h.service.idle();
    expect(job(h, second.jobId).receivableId).toBeUndefined();
    expect(job(h, second.jobId).history.at(-1)!.detail).toMatch(/OPERATOR_NO_FREE_STAKE/);
  });

  it("the sweep does not wait on a seller whose turn is held by another path (S3 review M-2)", async () => {
    const h = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const position = h.stake.position.bind(h.stake);
    let calls = 0;
    let hang = false;
    let reached!: () => void;
    const stuck = new Promise<void>((r) => (reached = r));
    h.stake.position = async (op) => {
      // The webhook's own read passes; the guarantor's check in the background financing hangs.
      if (hang && ++calls === 2) {
        reached();
        await gate;
      }
      return position(op);
    };
    const created = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 600 });
    hang = true;
    await h.service.onCardEvent(h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: T0 + 7 * 86_400, fingerprint: "fp_card_1" }));
    await stuck;
    // The background financing now holds the seller's turn, stuck in the guarantor's check.
    let swept = false;
    await Promise.race([h.service.sweep().then(() => (swept = true)), new Promise((r) => setTimeout(r, 200))]);
    expect(swept).toBe(true);
    hang = false;
    release();
    await h.service.idle();
    expect(job(h, created.jobId).state).toBe("financed");
  });
});

describe("an unwind after funding suspends the operator unless nothing it did explains it (N-1 step 4, N-2, N-3)", () => {
  it("stake lost after funding (no free stake for the lock) is unwound at the deadline and suspends the operator, naming the refusal", async () => {
    const h = setup({ stake: 10_000_000n });
    h.credit.afterFund = () => h.stake.stakes.set(seller.toLowerCase(), 500_000n);
    const { jobId } = await hire(h);
    expect(job(h, jobId)).toMatchObject({ state: "held", lockRefusal: "OPERATOR_NO_FREE_STAKE" });
    h.clock.advance(3_601);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", cover: { fromGuarantor: "8000000" } });
    expect(audited(h, "stake_unwound")[0]!.fields).toMatchObject({ reason: "OPERATOR_NO_FREE_STAKE" });
    expect(audited(h, "operator_suspended")[0]!.fields).toMatchObject({ operatorId: "acme", reason: "OPERATOR_NO_FREE_STAKE", lockRefusal: "OPERATOR_NO_FREE_STAKE" });
    await expectJobError(h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 0 }), "OPERATOR_SUSPENDED", 409);
  });

  it("a refusal the operator has since fixed: the last lock attempt at the deadline locks, and the vault covers from its stake (no unwind, no suspension)", async () => {
    const h = setup();
    h.credit.afterFund = () => h.stake.allowances.set(seller.toLowerCase(), 0n);
    const { jobId } = await hire(h);
    expect(job(h, jobId).lockRefusal).toBe("OPERATOR_RECAPTURE_NOT_APPROVED");
    h.clock.advance(3_601);
    h.stake.allowances.set(seller.toLowerCase(), 20_000_000n); // restored before the deadline's attempt
    await h.service.sweep();
    const j = job(h, jobId);
    expect(j).toMatchObject({ state: "covered", failure: "DEADLINE_PASSED", stakeLock: expect.any(Object) });
    expect(j.cover?.fromGuarantor).toBeUndefined();
    expect(audited(h, "stake_unwound")).toEqual([]);
    expect(audited(h, "operator_suspended")).toEqual([]);
  });

  it("restoring the allowance after the deadline's refused attempt does not dodge the suspension (S3 review I-1)", async () => {
    const h = setup();
    h.credit.afterFund = () => h.stake.allowances.set(seller.toLowerCase(), 0n);
    const { jobId } = await hire(h);
    h.clock.advance(3_601);
    // The unwind's first pass fails after the deadline's decision (reading what is owed), so the operator can act.
    const owed = h.credit.owed.bind(h.credit);
    let failOnce = true;
    h.credit.owed = async (id) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("router read failed");
      }
      return owed(id);
    };
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("released");
    h.stake.allowances.set(seller.toLowerCase(), 20_000_000n);
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "covered", cover: { fromGuarantor: "8000000" } });
    expect(audited(h, "operator_suspended")[0]!.fields).toMatchObject({ reason: "OPERATOR_RECAPTURE_NOT_APPROVED" });
  });

  it("one stale refusal, then only transport errors to the deadline: no suspension; refusals seen repeatedly: suspended", async () => {
    const once = setup();
    once.credit.afterFund = () => once.stake.allowances.set(seller.toLowerCase(), 0n);
    const a = await hire(once);
    once.stake.errors.lockOf = 99; // every later attempt fails before it reads the position
    once.clock.advance(3_601);
    await once.service.sweep();
    expect(job(once, a.jobId).state).not.toBe("held");
    once.stake.errors.lockOf = 0;
    await once.service.sweep();
    expect(job(once, a.jobId).state).toBe("covered");
    expect(audited(once, "operator_suspended")).toEqual([]);

    const twice = setup();
    twice.credit.afterFund = () => twice.stake.allowances.set(seller.toLowerCase(), 0n);
    const b = await hire(twice);
    await twice.service.sweep(); // refused again
    twice.stake.errors.lockOf = 99;
    twice.clock.advance(3_601);
    await twice.service.sweep();
    twice.stake.errors.lockOf = 0;
    await twice.service.sweep();
    expect(job(twice, b.jobId).state).toBe("covered");
    expect(audited(twice, "operator_suspended")[0]!.fields).toMatchObject({ reason: "OPERATOR_RECAPTURE_NOT_APPROVED" });
  });

  it("an attempt that failed for a transport error clears the earlier refusal (N-2)", async () => {
    const h = setup();
    h.credit.afterFund = () => h.stake.allowances.set(seller.toLowerCase(), 0n);
    const { jobId } = await hire(h);
    h.stake.allowances.set(seller.toLowerCase(), 20_000_000n);
    h.stake.errors.lockOf = 2;
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("held");
    expect(job(h, jobId).lockRefusal).toBeUndefined();
  });

  it("a crash between saving the unwind and suspending: the sweep writes the audit line and suspends (N-3)", async () => {
    const h = setup();
    h.credit.afterFund = () => h.stake.allowances.set(seller.toLowerCase(), 0n);
    const { jobId } = await hire(h);
    h.clock.advance(3_601);
    const push = h.audits.push.bind(h.audits);
    let crashed = false;
    h.audits.push = (...items) => {
      if (!crashed && items[0]?.type === "stake_unwound") {
        crashed = true;
        throw new Error("process stopped");
      }
      return push(...items);
    };
    await h.service.sweep();
    expect(job(h, jobId)).toMatchObject({ state: "released", cover: { fromGuarantor: "8000000" } });
    expect(job(h, jobId).unwindPending).toBeDefined();
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("covered");
    expect(job(h, jobId).unwindPending).toBeUndefined();
    expect(audited(h, "stake_unwound")).toHaveLength(1);
    expect(audited(h, "operator_suspended")).toHaveLength(1);
  });
});

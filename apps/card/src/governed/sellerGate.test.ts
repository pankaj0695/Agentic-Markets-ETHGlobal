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

  it("a refusal the operator has since fixed does not suspend it: the position is read again before suspending (N-2)", async () => {
    const h = setup();
    h.credit.afterFund = () => h.stake.allowances.set(seller.toLowerCase(), 0n);
    const { jobId } = await hire(h);
    expect(job(h, jobId).lockRefusal).toBe("OPERATOR_RECAPTURE_NOT_APPROVED");
    h.clock.advance(3_601);
    h.stake.allowances.set(seller.toLowerCase(), 20_000_000n); // restored after the last attempt
    await h.service.sweep();
    expect(job(h, jobId).state).toBe("covered");
    expect(audited(h, "stake_unwound")).toHaveLength(1);
    expect(audited(h, "operator_suspended")).toEqual([]);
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

/**
 * Governed-mode chargebacks: a Stripe dispute on a job whose lock was registered on StakeVaultV2 is recorded there
 * through the attestors' `ChargebackNotice` (opened, then won or lost), idempotently, retried by the sweep, never
 * changing the job's lifecycle state. Other modes keep the flag and the audit line.
 */
import { describe, expect, it } from "vitest";
import { GOOD, audited, events, hire, job, rid, seller, setup, type H } from "../test/governedHarness.js";

async function settled(h: H) {
  const r = await hire(h);
  await h.service.deliver(r.jobId, GOOD);
  await h.service.accept(r.jobId, 5);
  expect(job(h, r.jobId).state).toBe("settled");
  return r;
}

const opened = (pi: string) => ({ id: `evt_dc_${pi}`, type: "dispute_opened" as const, paymentIntentId: pi });
const closed = (pi: string, n = 1) => ({ id: `evt_dx_${pi}_${n}`, type: "dispute_closed" as const, paymentIntentId: pi });

describe("governed chargebacks", () => {
  it("a dispute on a settled job freezes the operator's stake through the attestors' notice; the job stays settled", async () => {
    const h = setup();
    const { jobId, pi } = await settled(h);
    h.stripe.holds.get(pi)!.dispute = { id: "dp_1", status: "needs_response", amountCents: 2_600 };
    await h.service.onCardEvent(opened(pi));
    const j = job(h, jobId);
    expect(j.state).toBe("settled");
    expect(j.disputed).toBe(true);
    expect(j.chargeback).toEqual({ status: "open", claimedUsdc: "26000000", frozenUsdc: "10000000", openTx: expect.stringMatching(/^0x/) });
    expect(j.chargebackDue).toBeUndefined();
    expect(events(h, jobId).at(-1)).toBe("chargeback_opened");
    expect(audited(h, "chargeback_opened")[0]!.fields).toMatchObject({ receivableId: rid(h, pi), claimedUsdc: "26000000", frozenUsdc: "10000000" });
    expect(h.gov.asked.at(-1)).toMatchObject({ role: "attestors", path: "/attest/chargeback", body: { paymentIntentId: pi } });
    // A second delivery of the event sends nothing: the vault's record is read first.
    await h.service.onCardEvent({ ...opened(pi), id: "evt_again" });
    expect(h.stake.chargebackWrites).toEqual(["openChargeback"]);
  });

  it("lost: the frozen stake is slashed into the float and the rest becomes debt; the ledger gets a chargeback entry", async () => {
    const h = setup();
    const { jobId, pi } = await settled(h);
    const hold = h.stripe.holds.get(pi)!;
    hold.dispute = { id: "dp_1", status: "needs_response", amountCents: 2_600 };
    await h.service.onCardEvent(opened(pi));
    hold.dispute.status = "lost";
    await h.service.onCardEvent(closed(pi));
    const j = job(h, jobId);
    expect(j.state).toBe("settled");
    expect(j.chargeback).toEqual({ status: "lost", claimedUsdc: "26000000", frozenUsdc: "10000000", slashedUsdc: "10000000", shortfallUsdc: "16000000", openTx: expect.stringMatching(/^0x/), resolveTx: expect.stringMatching(/^0x/) });
    expect(events(h, jobId).at(-1)).toBe("chargeback_lost");
    expect(audited(h, "chargeback_lost")).toHaveLength(1);
    expect(h.stake.debtOf(seller)).toBe(16_000_000n);
    expect(h.service.auditView(jobId).chargeback).toEqual(j.chargeback);
    await h.service.sweep();
    const entry = h.service.agentLedger("research-bot").entries.find((e) => e.entryId === `${jobId}:chargeback`)!;
    expect(entry).toMatchObject({ kind: "chargeback", outcome: "passed", revenueUsdc: "0", costsUsdc: "26000000", netUsdc: "-26000000" });
    expect(entry.lines.map((l) => [l.kind, l.amountUsdc, l.tx])).toEqual([
      ["stake_slashed", "10000000", j.chargeback!.resolveTx],
      ["chargeback_debt", "16000000", j.chargeback!.resolveTx],
    ]);
  });

  it("won: the stake is unfrozen and the job records it", async () => {
    const h = setup();
    const { jobId, pi } = await settled(h);
    const hold = h.stripe.holds.get(pi)!;
    hold.dispute = { id: "dp_1", status: "needs_response", amountCents: 2_600 };
    await h.service.onCardEvent(opened(pi));
    hold.dispute.status = "won";
    await h.service.onCardEvent(closed(pi));
    expect(job(h, jobId).chargeback).toMatchObject({ status: "won", claimedUsdc: "26000000", frozenUsdc: "10000000", resolveTx: expect.stringMatching(/^0x/) });
    expect(events(h, jobId).at(-1)).toBe("chargeback_won");
    expect((await h.stake.position(seller)).free).toBe(10_000_000n);
  });

  it("no attestor quorum: the job keeps chargebackDue and the sweep records the chargeback later", async () => {
    const h = setup();
    const { jobId, pi } = await settled(h);
    h.stripe.holds.get(pi)!.dispute = { id: "dp_1", status: "needs_response", amountCents: 2_600 };
    h.gov.quorumFails["/attest/chargeback"] = 1;
    await h.service.onCardEvent(opened(pi));
    expect(job(h, jobId)).toMatchObject({ chargebackDue: true, disputed: true });
    expect(job(h, jobId).history.at(-1)!.detail).toMatch(/^chargeback: signer quorum not met/);
    await h.service.sweep();
    expect(job(h, jobId).chargeback?.status).toBe("open");
    expect(job(h, jobId).chargebackDue).toBeUndefined();
    expect(job(h, jobId).state).toBe("settled");
  });

  it("a dispute closed before it was opened on chain is recorded as such, with no transaction", async () => {
    const h = setup();
    const { jobId, pi } = await settled(h);
    h.stripe.holds.get(pi)!.dispute = { id: "dp_1", status: "lost", amountCents: 2_600 };
    await h.service.onCardEvent(closed(pi));
    expect(job(h, jobId).chargeback).toEqual({ status: "lost", claimedUsdc: "26000000", frozenUsdc: "0", onChain: false });
    expect(audited(h, "chargeback_lost")[0]!.fields).toMatchObject({ onChain: false });
    expect(h.stake.chargebackWrites).toEqual([]);
  });

  it("a job whose lock was never registered, and the other modes, keep the flag and the audit line only", async () => {
    const h = setup();
    h.credit.decline = ["NO_ELIGIBLE_LIQUIDITY"];
    const { jobId, pi } = await hire(h);
    h.stripe.holds.get(pi)!.dispute = { id: "dp_1", status: "needs_response", amountCents: 2_600 };
    await h.service.onCardEvent(opened(pi));
    expect(job(h, jobId).disputed).toBe(true);
    expect(job(h, jobId).chargeback).toBeUndefined();
    expect(h.gov.asked.some((a) => a.path === "/attest/chargeback")).toBe(false);

    const k = setup();
    const plain = k.plain();
    const r = await hire(k);
    await plain.onCardEvent(opened(r.pi));
    await plain.onCardEvent(closed(r.pi));
    expect(job(k, r.jobId)).toMatchObject({ disputed: true });
    expect(job(k, r.jobId).chargeback).toBeUndefined();
    expect(audited(k, "dispute_opened")).toHaveLength(1);
    expect(audited(k, "dispute_closed")).toHaveLength(1);
  });
});

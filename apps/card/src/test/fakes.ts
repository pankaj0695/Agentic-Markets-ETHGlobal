/** In-memory test doubles for the card service's ports. Later tasks add their fakes here. */
import type { Buffer } from "node:buffer";
import { computeReceivableId } from "@casheth/shared";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { CreditDeclined, type CreditPort, type ReceivableLookup } from "../credit.js";
import type { JudgePort } from "../evaluate.js";
import type { PayoutPort, WorkerPort } from "../service.js";
import type { Job } from "../store.js";
import type { CardEvent, HoldDetails, StripePort } from "../stripe.js";

export type FakeHold = {
  paymentIntentId: string;
  jobId: string;
  amountCents: number;
  captureBefore: number;
  fingerprint: string;
  status: "requires_capture" | "captured" | "canceled";
  capturedCents?: number;
};

export class FakeStripe implements StripePort {
  readonly holds = new Map<string, FakeHold>();
  private sessions = 0;
  private events = 0;
  private readonly captures = new Map<string, { capturedCents: number }>();
  private readonly cancels = new Set<string>();

  async createCheckout(i: { jobId: string; amountCents: number; description: string; successUrl: string; cancelUrl: string }) {
    const sessionId = `cs_${++this.sessions}`;
    return { sessionId, url: `https://checkout.test/${sessionId}?job=${i.jobId}` };
  }

  /** Simulates the customer completing checkout: a hold appears and its `hold_placed` event is returned. */
  placeHold(jobId: string, h: { amountCents: number; captureBefore: number; fingerprint: string }): CardEvent {
    const paymentIntentId = `pi_${this.holds.size + 1}`;
    this.holds.set(paymentIntentId, { paymentIntentId, jobId, status: "requires_capture", ...h });
    return { id: `evt_${++this.events}`, type: "hold_placed", paymentIntentId, jobId };
  }

  async getHold(paymentIntentId: string): Promise<HoldDetails> {
    const h = this.holds.get(paymentIntentId);
    if (!h) throw new Error(`no such payment intent ${paymentIntentId}`);
    if (h.status !== "requires_capture") throw new Error(`payment intent ${paymentIntentId} is ${h.status}, not requires_capture`);
    return {
      paymentIntentId,
      amountCapturableCents: h.amountCents,
      captureBefore: h.captureBefore,
      cardFingerprint: h.fingerprint,
      jobId: h.jobId,
    };
  }

  async capture(paymentIntentId: string, amountCents: number, idempotencyKey: string) {
    const prior = this.captures.get(idempotencyKey);
    if (prior) return prior;
    const h = this.holds.get(paymentIntentId);
    if (!h) throw new Error(`no such payment intent ${paymentIntentId}`);
    if (h.status !== "requires_capture") throw new Error(`payment intent ${paymentIntentId} is ${h.status}, not capturable`);
    if (amountCents > h.amountCents) throw new Error(`cannot capture ${amountCents} from a hold of ${h.amountCents}`);
    h.status = "captured";
    h.capturedCents = amountCents;
    const out = { capturedCents: amountCents };
    this.captures.set(idempotencyKey, out);
    return out;
  }

  async cancel(paymentIntentId: string, idempotencyKey: string): Promise<void> {
    if (this.cancels.has(idempotencyKey)) return;
    const h = this.holds.get(paymentIntentId);
    if (!h) throw new Error(`no such payment intent ${paymentIntentId}`);
    if (h.status === "captured") throw new Error(`payment intent ${paymentIntentId} is already captured`);
    h.status = "canceled";
    this.cancels.add(idempotencyKey);
  }

  parseWebhook(rawBody: Buffer, signatureHeader: string): CardEvent {
    if (signatureHeader !== "test-signature") throw new Error("bad signature");
    return JSON.parse(rawBody.toString("utf8")) as CardEvent;
  }
}

type FinanceInput = Parameters<CreditPort["finance"]>[0];

export type FakeReceivable = FinanceInput & { receivableId: Hex; fundedUsdc: bigint; txHash: Hex; repaidUsdc: bigint };

/**
 * The credit market in memory: funds `advanceBps` of the amount (40% by default), owes that plus `feeUsdc`, and
 * repays idempotently per (receivable, amount, attempt) like the real `repay_receivable`.
 */
export class FakeCredit implements CreditPort {
  readonly guarantor: Address = "0x00000000000000000000000000000000000000c0";
  /** When set, `finance` declines with these reasons. */
  decline: string[] | undefined;
  /** The next this many `finance` calls throw a generic error (an outage or a lost response). */
  financeErrors = 0;
  /** With `financeErrors`: the failing call funds the receivable first, then throws, like a response lost in transit. */
  financeErrorAfterFunding = false;
  /** The next this many `lookup` calls throw (a failed read). */
  lookupErrors = 0;
  advanceBps = 4000;
  feeUsdc = 0n;
  readonly receivables = new Map<Hex, FakeReceivable>();
  readonly calls: { method: "finance" | "lookup" | "owed" | "repay"; args: unknown[] }[] = [];
  private readonly repays = new Map<string, { txHash: Hex }>();
  private txs = 0;

  async finance(i: FinanceInput) {
    this.calls.push({ method: "finance", args: [i] });
    if (this.decline) throw new CreditDeclined(this.decline);
    const failing = this.financeErrors > 0;
    if (failing) this.financeErrors--;
    if (failing && !this.financeErrorAfterFunding) throw new Error("finance: upstream unavailable");
    const out = this.fund(i);
    if (failing) throw new Error("finance: response lost");
    return out;
  }

  /** The receivable's id is deterministic from (guarantor, buyerRef): a funded one is returned, like `mcpCredit`. */
  private fund(i: FinanceInput) {
    const receivableId = computeReceivableId(this.guarantor, i.buyerRef);
    const replay = this.receivables.get(receivableId);
    if (replay) return { receivableId, fundedUsdc: replay.fundedUsdc, txHash: replay.txHash };
    const fundedUsdc = (i.amountUsdc * BigInt(this.advanceBps)) / 10_000n;
    if (fundedUsdc === 0n) throw new CreditDeclined(["NO_LENDER_FUNDS"]);
    const txHash = this.tx();
    this.receivables.set(receivableId, { ...i, receivableId, fundedUsdc, txHash, repaidUsdc: 0n });
    return { receivableId, fundedUsdc, txHash };
  }

  async lookup(buyerRef: Hex): Promise<ReceivableLookup> {
    this.calls.push({ method: "lookup", args: [buyerRef] });
    if (this.lookupErrors > 0) {
      this.lookupErrors--;
      throw new Error("lookup: read failed");
    }
    const r = this.receivables.get(computeReceivableId(this.guarantor, buyerRef));
    return r ? { state: "funded", receivableId: r.receivableId, fundedUsdc: r.fundedUsdc, txHash: r.txHash } : { state: "none" };
  }

  async owed(receivableId: Hex) {
    this.calls.push({ method: "owed", args: [receivableId] });
    const r = this.receivable(receivableId);
    const owed = r.fundedUsdc + this.feeUsdc - r.repaidUsdc;
    return owed > 0n ? owed : 0n;
  }

  async repay(receivableId: Hex, amountUsdc: bigint, attempt: string) {
    this.calls.push({ method: "repay", args: [receivableId, amountUsdc, attempt] });
    const key = `${receivableId.toLowerCase()}:${amountUsdc}:${attempt}`;
    const prior = this.repays.get(key);
    if (prior) return prior;
    this.receivable(receivableId).repaidUsdc += amountUsdc;
    const out = { txHash: this.tx() };
    this.repays.set(key, out);
    return out;
  }

  private receivable(id: Hex): FakeReceivable {
    const r = this.receivables.get(id);
    if (!r) throw new Error(`unknown receivable ${id}`);
    return r;
  }

  private tx(): Hex {
    return keccak256(toHex(`fake-credit-tx-${++this.txs}`));
  }
}

type JudgeResult = { pass: boolean; score: number; reason: string };

/** A judge with a configured result; counts calls and keeps the inputs it saw. */
export class FakeJudge implements JudgePort {
  calls = 0;
  readonly inputs: Parameters<JudgePort["judge"]>[0][] = [];
  constructor(public result: JudgeResult = { pass: true, score: 90, reason: "ok" }) {}

  async judge(i: Parameters<JudgePort["judge"]>[0]): Promise<JudgeResult> {
    this.calls++;
    this.inputs.push(i);
    return this.result;
  }
}

/** Records the jobs it was asked to start; rejects with `fail` when set. Delivery is left to the test. */
export class FakeWorker implements WorkerPort {
  readonly started: Job[] = [];
  fail: Error | undefined;

  async start(job: Job): Promise<void> {
    this.started.push(structuredClone(job));
    if (this.fail) throw this.fail;
  }
}

/** Records every transfer; rejects with `fail` when set. */
export class FakePayout implements PayoutPort {
  readonly transfers: { to: Address; usdc: bigint; memo: string; txId: string }[] = [];
  fail: Error | undefined;

  async transfer(to: Address, usdc: bigint, memo: string): Promise<{ txId: string }> {
    if (this.fail) throw this.fail;
    const txId = `0.0.9999@${1_800_000_000 + this.transfers.length}.000000000`;
    this.transfers.push({ to, usdc, memo, txId });
    return { txId };
  }
}

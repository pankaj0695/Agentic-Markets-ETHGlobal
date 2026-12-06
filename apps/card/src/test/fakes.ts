/** In-memory test doubles for the card service's ports. Later tasks add their fakes here. */
import type { Buffer } from "node:buffer";
import { computeReceivableId } from "@credeth/shared";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { CreditDeclined, type CreditPort, type FinanceOptions, type ReceivableLookup } from "../credit.js";
import type { JudgePort } from "../evaluate.js";
import type { PayoutPort, WorkerPort } from "../service.js";
import type { ChargebackNotice } from "@credeth/shared";
import {
  BroadcastRejected,
  CoverEventMissing,
  CoverNotYet,
  VaultRefused,
  MAX_LOCKS_PER_OPERATOR,
  NothingToPay,
  VaultReverted,
  type CoverOptions,
  type CoverOutcome,
  type CoverSplit,
  type ChargebackRecord,
  type StakePort,
} from "../stake.js";
import type { Job } from "../store.js";
import { HoldNotCapturable, type CardEvent, type HoldDetails, type StripePort } from "../stripe.js";
import type { HoldReader, OnChainHold, OnChainReceivable, OnChainVerdict, ReceivableReader, VerdictReader } from "../signers/chain.js";
import type { PaymentIntentFacts, StripeReader } from "../signers/stripeReader.js";

export type FakeHold = {
  paymentIntentId: string;
  jobId: string;
  amountCents: number;
  captureBefore: number;
  fingerprint: string;
  status: "requires_capture" | "captured" | "canceled";
  capturedCents?: number;
  /** The charge's dispute (Stripe's status: `needs_response`, `won`, `lost`, ...). */
  dispute?: { id: string; status: string; amountCents: number };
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
    if (h.status !== "requires_capture") throw new HoldNotCapturable(paymentIntentId, h.status);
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
    if (h.status === "canceled") throw new HoldNotCapturable(paymentIntentId, h.status);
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

  async dispute(paymentIntentId: string) {
    const d = this.holds.get(paymentIntentId)?.dispute;
    return d && { ...d, amountRefundedCents: 0, chargeRefunded: false };
  }

  async received(paymentIntentId: string): Promise<{ status: string; amountReceivedCents: number }> {
    const h = this.holds.get(paymentIntentId);
    if (!h) throw new Error(`no such payment intent ${paymentIntentId}`);
    return h.status === "captured" ? { status: "succeeded", amountReceivedCents: h.capturedCents! } : { status: h.status, amountReceivedCents: 0 };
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
  /** Runs right after a receivable is funded (a test can change the world between funding and the stake lock). */
  afterFund: (() => void) | undefined;
  feeUsdc = 0n;
  readonly receivables = new Map<Hex, FakeReceivable>();
  readonly calls: { method: "finance" | "lookup" | "owed" | "repay"; args: unknown[] }[] = [];
  private readonly repays = new Map<string, { txHash: Hex }>();
  private txs = 0;

  async finance(i: FinanceInput, o: FinanceOptions = {}) {
    this.calls.push({ method: "finance", args: [i] });
    if (this.decline) throw new CreditDeclined(this.decline);
    // The guarantor confirms only a receivable that does not exist yet: the precondition runs before that signature.
    if (!this.receivables.has(computeReceivableId(this.guarantor, i.buyerRef))) await o.beforeConfirm?.();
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
    this.afterFund?.();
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
    return this.due(receivableId);
  }

  /** What the lenders are due now, without recording a call (the vault fake reads `lenderDue` through this). */
  due(receivableId: Hex): bigint {
    const r = this.receivable(receivableId);
    const owed = r.fundedUsdc + this.feeUsdc - r.repaidUsdc;
    return owed > 0n ? owed : 0n;
  }

  /** A payment to the lenders that did not come from the guarantor (the vault's cover through the router). */
  payLenders(receivableId: Hex, amountUsdc: bigint): void {
    this.receivable(receivableId).repaidUsdc += amountUsdc;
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

  receivable(id: Hex): FakeReceivable {
    const r = this.receivables.get(id);
    if (!r) throw new Error(`unknown receivable ${id}`);
    return r;
  }

  private tx(): Hex {
    return keccak256(toHex(`fake-credit-tx-${++this.txs}`));
  }
}

type StakeMethod = "position" | "lockOf" | "lock" | "release" | "cover" | "coverEvent" | "coverOutcome" | "mirrorBlockTime" | "preview";
type StakeLock = { operator: Address; amount: bigint };

/**
 * `StakeVault` in memory, behind the same port rules as `vaultStake`. Contract rules the service depends on: a lock
 * needs a funded receivable whose seller is the operator, at least `minLock`, no debt, fewer than 32 open locks and
 * enough free stake (else it reverts); a cover needs a lock and takes the operator's whole stake first, then the
 * reserve up to `maxReservePerCover` per receivable and `maxDebtPerOperator` of debt, pays the lenders (in
 * `FakeCredit`, not through `credit.repay`) and records the reserve's part as debt; a bond repays debt first. Port
 * rules: an existing lock is success, no lock is a successful release, a cover hands its hash to `onSigned` before it
 * is broadcast, and a cover with no hash on record returns the last visible `Covered` split when nothing is owed or the
 * lock was emptied. Switches model a lagging chain view, lost responses, broadcasts that never land and reverts.
 */
export class FakeStake implements StakePort {
  minLock = 1_000_000n;
  /** 2 models StakeVaultV2 (governed mode): locks sized by the vault, the recapture allowance, releases only once repaid. */
  version: 1 | 2 = 1;
  /** V2: each operator's USDC allowance to the vault. */
  readonly allowances = new Map<string, bigint>();
  /** V2: why a cover is not allowed yet (`NOT_COVERABLE`, `VERDICT_NOT_FINAL`), or undefined when it is. */
  coverGround: ((receivableId: Hex) => string | undefined) | undefined;
  /** V2: a final Pass shields the operator's stake (the reserve pays, or nothing is paid and the lock is emptied). */
  passed: ((receivableId: Hex) => boolean) | undefined;
  /** V2: the guardian paused new locks. */
  pausedNow = false;
  /** V2: every lock is refused with this custom error (for example NOT_CONTROLLER after a controller rotation). */
  lockRefusedWith: string | undefined;
  /** V2: the chargeback recorded per receivable, and the stake each operator has frozen. */
  readonly chargebacks = new Map<string, ChargebackRecord>();
  readonly frozen = new Map<string, bigint>();
  /** V2: every chargeback write sent (`openChargeback` / `resolveChargeback`). */
  readonly chargebackWrites: string[] = [];

  async chargebackOf(receivableId: Hex): Promise<ChargebackRecord | undefined> {
    const c = this.chargebacks.get(receivableId.toLowerCase());
    return c && { ...c };
  }

  async openChargeback(n: ChargebackNotice): Promise<{ txHash?: Hex }> {
    const id = n.id.toLowerCase();
    if (this.chargebacks.has(id)) return {};
    this.chargebackWrites.push("openChargeback");
    const lock = this.locks.get(id);
    const operator = lock?.operator ?? this.jobOperators.get(id);
    if (!operator) throw new VaultRefused("openChargeback", "UNKNOWN_JOB");
    const k = operator.toLowerCase();
    const free = this.stakeOf(operator) - this.lockedOf(operator) - (this.frozen.get(k) ?? 0n);
    const frozen = n.amount < free ? n.amount : free > 0n ? free : 0n;
    this.frozen.set(k, (this.frozen.get(k) ?? 0n) + frozen);
    this.chargebacks.set(id, { operator, open: true, claimed: n.amount, frozen });
    return { txHash: this.tx() };
  }

  async resolveChargeback(n: ChargebackNotice): Promise<{ txHash?: Hex }> {
    const c = this.chargebacks.get(n.id.toLowerCase());
    if (c && !c.open) return {};
    this.chargebackWrites.push("resolveChargeback");
    if (!c) throw new VaultRefused("resolveChargeback", "NO_OPEN_CHARGEBACK");
    const k = c.operator.toLowerCase();
    c.open = false;
    this.frozen.set(k, (this.frozen.get(k) ?? 0n) - c.frozen);
    const lost = n.status === 3;
    if (lost) {
      this.stakes.set(k, this.stakeOf(c.operator) - c.frozen);
      this.debts.set(k, this.debtOf(c.operator) + c.claimed - c.frozen);
    }
    const txHash = this.tx();
    this.resolutions.set(n.id.toLowerCase(), { lost, slashed: lost ? c.frozen : 0n, shortfall: lost ? c.claimed - c.frozen : 0n, txHash });
    return { txHash };
  }

  /** V2: each `ChargebackResolved` event, by receivable. */
  readonly resolutions = new Map<string, { lost: boolean; slashed: bigint; shortfall: bigint; txHash: Hex }>();

  async chargebackResolved(receivableId: Hex) {
    const r = this.resolutions.get(receivableId.toLowerCase());
    return r && { ...r };
  }

  /** V2 `jobOperator`: the operator each id was ever locked for (kept after release). */
  readonly jobOperators = new Map<string, Address>();

  /** V2: each operator's withdrawal request (`withdrawRequestOf`). */
  readonly withdrawRequests = new Map<string, { amount: bigint; availableAt: bigint }>();

  /** V2 `withdraw()`: the operator takes its requested free stake out at once (the request matured). */
  withdraw(operator: Address): void {
    const k = operator.toLowerCase();
    const r = this.withdrawRequests.get(k);
    if (!r) throw new Error("no withdrawal request");
    const free = this.stakeOf(operator) - this.lockedOf(operator);
    this.stakes.set(k, this.stakeOf(operator) - (r.amount < free ? r.amount : free));
    this.withdrawRequests.delete(k);
  }

  async paused(): Promise<boolean> {
    return this.pausedNow;
  }
  maxReservePerCover = 20_000_000n;
  maxDebtPerOperator = 20_000_000n;
  reserve = 0n;
  readonly stakes = new Map<string, bigint>();
  readonly debts = new Map<string, bigint>();
  readonly locks = new Map<string, StakeLock>();
  readonly reserveUsed = new Map<string, bigint>();
  /** The last `Covered` event per receivable (`visible` once the chain view and the mirror show it). */
  readonly covered = new Map<string, CoverSplit & { txHash: Hex; visible: boolean }>();
  /** Every mined cover transaction by hash. */
  readonly receipts = new Map<string, { status: "success" | "reverted"; split?: CoverSplit & { txHash: Hex }; reason?: string; visible: boolean }>();
  readonly calls: { method: StakeMethod; args: unknown[] }[] = [];
  /** The next this many calls of a method throw a generic error before doing anything (an outage). */
  readonly errors: Partial<Record<StakeMethod, number>> = {};
  /** The next this many `cover` calls run on chain, then throw: the response was lost or the process stopped. */
  coverLostResponse = 0;
  /** While set, mined covers (receipts and `Covered` events) are not visible yet and the receipt wait times out. */
  coverLag = false;
  /** The next this many `cover` calls are signed (`onSigned` runs) but the broadcast fails: nothing is mined. */
  coverNeverMined = 0;
  /** The next this many `cover` calls are mined reverted with `revertReason`. */
  revertCover = 0;
  revertReason = "ROUTER_FAILED";
  /** The next this many `cover` calls are refused by the relay's precheck (`BroadcastRejected`): nothing is mined... */
  rejectBroadcast = 0;
  rejectReason = "INSUFFICIENT_PAYER_BALANCE";
  /** ...unless this many of those rejections came after an earlier resubmission of the same bytes that did land. */
  rejectButLands = 0;
  /** The next this many `cover` calls stop after `onSigned`, mid-broadcast (the process died): no end is reported. */
  coverCrashMidSend = 0;
  /** The mirror's latest block time when it keeps up (a test sets it to its clock). */
  mirrorNow: () => number = () => Math.floor(Date.now() / 1000);
  /** When set, the mirror has stalled: its latest block stays at this time. */
  mirrorStalledAt: number | undefined;
  /** While covers are hidden (`coverLag`), the mirror's view stops where the first hidden one was mined. */
  private lagSince: number | undefined;
  /** Runs during each cover broadcast, after `onSigned` (a test can move its clock: a broadcast that keeps resending). */
  duringBroadcast: (() => void | Promise<void>) | undefined;
  private txs = 0;

  constructor(private readonly credit: FakeCredit) {}

  /** `bond`: repays the operator's debt into the reserve first, the rest is stake. */
  bond(operator: Address, amount: bigint): void {
    const k = operator.toLowerCase();
    const debt = this.debts.get(k) ?? 0n;
    const repaid = amount < debt ? amount : debt;
    this.debts.set(k, debt - repaid);
    this.reserve += repaid;
    this.stakes.set(k, (this.stakes.get(k) ?? 0n) + amount - repaid);
  }

  stakeOf(operator: Address): bigint {
    return this.stakes.get(operator.toLowerCase()) ?? 0n;
  }

  debtOf(operator: Address): bigint {
    return this.debts.get(operator.toLowerCase()) ?? 0n;
  }

  /** Sum of the operator's lock amounts. */
  lockedOf(operator: Address): bigint {
    return this.openLocks(operator).reduce((sum, [, l]) => sum + l.amount, 0n);
  }

  async position(operator: Address) {
    this.enter("position", [operator]);
    const stake = this.stakeOf(operator);
    const out = { stake, free: stake - this.lockedOf(operator), debt: this.debtOf(operator), locks: this.openLocks(operator).length };
    if (this.version !== 2) return out;
    const withdrawRequest = this.withdrawRequests.get(operator.toLowerCase());
    const frozen = this.frozen.get(operator.toLowerCase()) ?? 0n;
    return { ...out, free: out.free - frozen, frozen, allowance: this.allowances.get(operator.toLowerCase()) ?? 0n, ...(withdrawRequest ? { withdrawRequest: { ...withdrawRequest } } : {}) };
  }

  async lockOf(receivableId: Hex) {
    this.enter("lockOf", [receivableId]);
    const l = this.locks.get(receivableId.toLowerCase());
    return l && { ...l };
  }

  async lock(receivableId: Hex, operator: Address, amountUsdc: bigint) {
    this.enter("lock", [receivableId, operator, amountUsdc]);
    const id = receivableId.toLowerCase();
    if (this.locks.has(id)) return this.version === 2 ? { amount: this.locks.get(id)!.amount } : {};
    const r = this.credit.receivables.get(receivableId);
    const free = this.stakeOf(operator) - this.lockedOf(operator);
    if (this.version === 2) {
      if (this.pausedNow) throw new VaultRefused("lock", "EnforcedPause");
      if (this.lockRefusedWith) throw new VaultRefused("lock", this.lockRefusedWith);
      // The vault sizes the lock: min(free stake, funded); what was sent is only the minimum.
      const funded = r?.fundedUsdc ?? 0n;
      const sized = free < funded ? free : funded;
      if (sized < amountUsdc || sized < this.minLock) throw new VaultRefused("lock", `LOCK_TOO_SMALL(${sized}, ${amountUsdc})`);
      if ((this.allowances.get(operator.toLowerCase()) ?? 0n) < funded) throw new VaultRefused("lock", "RECAPTURE_NOT_APPROVED");
      amountUsdc = sized;
    }
    const refused =
      amountUsdc < this.minLock
        ? `LOCK_TOO_SMALL(${amountUsdc}, ${this.minLock})`
        : !r || this.credit.due(receivableId) === 0n
          ? "NOT_FINANCED()"
          : r.seller.toLowerCase() !== operator.toLowerCase()
            ? "NOT_SELLER()"
            : this.debtOf(operator) > 0n
              ? `HAS_DEBT(${this.debtOf(operator)})`
              : this.openLocks(operator).length >= MAX_LOCKS_PER_OPERATOR
                ? "TOO_MANY_LOCKS()"
                : amountUsdc > free
                  ? `INSUFFICIENT_FREE_STAKE(${amountUsdc}, ${free})`
                  : undefined;
    const txHash = this.tx();
    if (refused) throw new VaultReverted("lock", txHash, refused);
    this.locks.set(id, { operator, amount: amountUsdc });
    this.jobOperators.set(id, operator);
    return this.version === 2 ? { txHash, amount: amountUsdc } : { txHash };
  }

  async release(receivableId: Hex) {
    this.enter("release", [receivableId]);
    if (this.version === 2 && this.locks.has(receivableId.toLowerCase()) && this.credit.due(receivableId) > 0n) throw new VaultRefused("release", "NOT_RELEASABLE");
    if (!this.locks.delete(receivableId.toLowerCase())) return {};
    return { txHash: this.tx() };
  }

  async preview(receivableId: Hex): Promise<CoverSplit> {
    this.enter("preview", [receivableId]);
    return this.waterfall(receivableId);
  }

  async cover(receivableId: Hex, o: CoverOptions = {}) {
    this.enter("cover", [receivableId]);
    const id = receivableId.toLowerCase();
    const l = this.locks.get(id);
    if (!l) throw new Error(`no stake lock for ${receivableId}: the vault covers only registered jobs`);
    const notYet = this.coverGround?.(receivableId);
    if (notYet) throw new CoverNotYet(receivableId, notYet);
    const now = this.waterfall(receivableId);
    const prior = this.covered.get(id);
    if (now.owed === 0n || l.amount === 0n) {
      if (prior?.visible) return { owed: prior.owed, fromStake: prior.fromStake, fromReserve: prior.fromReserve, lenderLoss: prior.lenderLoss, txHash: prior.txHash };
      if (now.owed === 0n) throw new CoverEventMissing(receivableId);
    }
    if (now.fromStake + now.fromReserve === 0n) {
      if (this.passed?.(receivableId)) {
        // A final Pass with nothing to pay: the cover only frees the operator's stake; the id stays uncovered.
        l.amount = 0n;
        throw new CoverNotYet(receivableId, "PASS_NOTHING_TO_PAY");
      }
      throw new NothingToPay(receivableId, now.owed);
    }
    const txHash = this.tx();
    await o.onSigned?.(txHash);
    if (this.coverCrashMidSend > 0) {
      this.coverCrashMidSend--;
      throw new Error("cover: the process stopped during the broadcast");
    }
    await this.duringBroadcast?.();
    if (this.coverNeverMined > 0) {
      this.coverNeverMined--;
      await o.onBroadcastEnded?.();
      throw new Error("cover: relay 502, the transaction was not broadcast");
    }
    if (this.rejectBroadcast > 0) {
      this.rejectBroadcast--;
      if (this.rejectButLands > 0) {
        this.rejectButLands--;
        this.applyCover(receivableId, l, now, txHash);
      }
      await o.onBroadcastEnded?.();
      throw new BroadcastRejected("cover", txHash, this.rejectReason);
    }
    if (this.revertCover > 0) {
      this.revertCover--;
      this.receipts.set(txHash, { status: "reverted", reason: this.revertReason, visible: !this.coverLag });
      if (this.coverLag) this.lagSince ??= this.mirrorNow();
      await o.onBroadcastEnded?.();
      if (this.coverLag) throw new Error("cover: receipt wait timed out");
      throw new VaultReverted("cover", txHash, this.revertReason);
    }
    const out = this.applyCover(receivableId, l, now, txHash);
    await o.onBroadcastEnded?.();
    if (this.coverLag) throw new Error("cover: receipt wait timed out");
    if (this.coverLostResponse > 0) {
      this.coverLostResponse--;
      throw new Error("cover: response lost");
    }
    return { ...out };
  }

  /** The vault's cover on chain: stake, reserve, debt and locks change and the lenders are paid; visible unless lagging. */
  private applyCover(receivableId: Hex, l: StakeLock, now: CoverSplit, txHash: Hex): CoverSplit & { txHash: Hex } {
    const id = receivableId.toLowerCase();
    const op = l.operator.toLowerCase();
    this.stakes.set(op, this.stakeOf(l.operator) - now.fromStake);
    this.reserve -= now.fromReserve;
    this.reserveUsed.set(id, (this.reserveUsed.get(id) ?? 0n) + now.fromReserve);
    if (!this.passed?.(receivableId)) this.debts.set(op, this.debtOf(l.operator) + now.fromReserve);
    l.amount = 0n;
    this.fitToStake(l.operator);
    this.credit.payLenders(receivableId, now.fromStake + now.fromReserve);
    const out = { ...now, txHash };
    const visible = !this.coverLag;
    if (!visible) this.lagSince ??= this.mirrorNow();
    this.covered.set(id, { ...out, visible });
    this.receipts.set(txHash, { status: "success", split: out, visible });
    return out;
  }

  async coverEvent(receivableId: Hex, _since?: number) {
    this.enter("coverEvent", [receivableId]);
    const c = this.covered.get(receivableId.toLowerCase());
    return c?.visible ? { owed: c.owed, fromStake: c.fromStake, fromReserve: c.fromReserve, lenderLoss: c.lenderLoss, txHash: c.txHash } : undefined;
  }

  async coverOutcome(receivableId: Hex, txHash: Hex): Promise<CoverOutcome> {
    this.enter("coverOutcome", [receivableId, txHash]);
    const r = this.receipts.get(txHash);
    if (!r || !r.visible) return { status: "pending" };
    if (r.status === "reverted") return r.reason ? { status: "reverted", reason: r.reason } : { status: "reverted" };
    return { status: "success", split: { ...r.split! } };
  }

  async mirrorBlockTime(): Promise<number> {
    this.enter("mirrorBlockTime", []);
    return this.mirrorStalledAt ?? this.lagSince ?? this.mirrorNow();
  }

  /** The chain view catches up: every mined cover becomes visible. */
  reveal(): void {
    this.coverLag = false;
    this.lagSince = undefined;
    for (const r of this.receipts.values()) r.visible = true;
    for (const c of this.covered.values()) c.visible = true;
  }

  private waterfall(receivableId: Hex): CoverSplit {
    const owed = this.credit.receivables.has(receivableId) ? this.credit.due(receivableId) : 0n;
    const l = this.locks.get(receivableId.toLowerCase());
    if (!l) return { owed, fromStake: 0n, fromReserve: 0n, lenderLoss: owed };
    const min = (a: bigint, b: bigint) => (a < b ? a : b);
    const headroom = (cap: bigint, used: bigint) => (cap > used ? cap - used : 0n);
    const fromStake = this.passed?.(receivableId) ? 0n : min(owed, this.stakeOf(l.operator));
    const rest = owed - fromStake;
    const capLeft = headroom(this.maxReservePerCover, this.reserveUsed.get(receivableId.toLowerCase()) ?? 0n);
    const debtLeft = this.passed?.(receivableId) ? rest : headroom(this.maxDebtPerOperator, this.debtOf(l.operator));
    const fromReserve = min(min(rest, this.reserve), min(capLeft, debtLeft));
    return { owed, fromStake, fromReserve, lenderLoss: rest - fromReserve };
  }

  /** After a cover took stake, the operator's other locks shrink (newest first) until they fit what is left. */
  private fitToStake(operator: Address): void {
    let excess = this.lockedOf(operator) - this.stakeOf(operator);
    for (const [, l] of this.openLocks(operator).reverse()) {
      if (excess <= 0n) return;
      const cut = l.amount < excess ? l.amount : excess;
      l.amount -= cut;
      excess -= cut;
    }
  }

  private openLocks(operator: Address): [string, StakeLock][] {
    return [...this.locks.entries()].filter(([, l]) => l.operator.toLowerCase() === operator.toLowerCase() && l.amount > 0n);
  }

  private enter(method: StakeMethod, args: unknown[]): void {
    this.calls.push({ method, args });
    const n = this.errors[method] ?? 0;
    if (n > 0) {
      this.errors[method] = n - 1;
      throw new Error(`${method}: vault unavailable`);
    }
  }

  private tx(): Hex {
    return keccak256(toHex(`fake-stake-tx-${++this.txs}`));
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

/** The signer services' Stripe reader: payment intents by id; `fail` makes every read throw (Stripe unreachable). */
export class FakeStripeReader implements StripeReader {
  readonly intents = new Map<string, PaymentIntentFacts>();
  fail: Error | undefined;
  reads = 0;

  async paymentIntent(id: string): Promise<PaymentIntentFacts | undefined> {
    this.reads++;
    if (this.fail) throw this.fail;
    const pi = this.intents.get(id);
    return pi && structuredClone(pi);
  }
}

/** The signer services' chain: receivables and verdicts by id (absent: all zero); `fail` makes every read throw. */
export class FakeSignerChain implements ReceivableReader, VerdictReader, HoldReader {
  readonly receivables = new Map<Hex, OnChainReceivable>();
  readonly holds = new Map<Hex, OnChainHold>();
  readonly verdicts = new Map<Hex, OnChainVerdict>();
  fail: Error | undefined;

  async receivable(id: Hex): Promise<OnChainReceivable> {
    if (this.fail) throw this.fail;
    return this.receivables.get(id.toLowerCase() as Hex) ?? { seller: ZERO, buyer: ZERO, amount: 0n, state: 0, detailsCommitment: ZERO32 };
  }

  async hold(id: Hex): Promise<OnChainHold> {
    if (this.fail) throw this.fail;
    return this.holds.get(id.toLowerCase() as Hex) ?? { operator: ZERO, cardHash: ZERO32, holdHash: ZERO32, amount: 0n, holdExpiry: 0n, open: false, void_: false };
  }

  async verdict(id: Hex): Promise<OnChainVerdict> {
    if (this.fail) throw this.fail;
    return (
      this.verdicts.get(id.toLowerCase() as Hex) ?? {
        specHash: ZERO32,
        deliverableHash: ZERO32,
        outcome: 0,
        submittedAt: 0n,
        challenger: ZERO,
        disputedAt: 0n,
        resolved: false,
        disputed: false,
      }
    );
  }
}

const ZERO: Address = "0x0000000000000000000000000000000000000000";
const ZERO32: Hex = `0x${"00".repeat(32)}`;

/** The HCS audit topic: records every message published; `fail` makes the next publishes throw. */
export class FakeHcs {
  readonly messages: Record<string, unknown>[] = [];
  /** The next this many publishes fail before reaching the topic. */
  fail = 0;
  /** The next this many publishes reach the topic, then the answer is lost (the receipt, or the process). */
  loseReceipt = 0;
  /** While set, `find` sees nothing (a lagging mirror). */
  mirrorLag = false;

  private receipt(i: number) {
    return { sequenceNumber: i + 1, txId: `0.0.2@1800000000.${String(i + 1).padStart(9, "0")}` };
  }

  async publish(message: Record<string, unknown>): Promise<{ sequenceNumber: number; txId: string }> {
    if (this.fail > 0) {
      this.fail--;
      throw new Error("hcs: topic unreachable");
    }
    this.messages.push(structuredClone(message));
    if (this.loseReceipt > 0) {
      this.loseReceipt--;
      throw new Error("hcs: receipt lost");
    }
    return this.receipt(this.messages.length - 1);
  }

  async find(m: { type: string; key: string; value: string }): Promise<{ sequenceNumber: number; txId: string } | undefined> {
    if (this.mirrorLag) return undefined;
    const i = this.messages.findIndex((x) => x.type === m.type && x[m.key] === m.value);
    return i < 0 ? undefined : this.receipt(i);
  }
}

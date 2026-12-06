/**
 * Governed mode's orchestration (`CARD_STACK_FILE`): the steps `JobService` runs through the card stack instead of
 * trusting itself. Each step collects a quorum of independent signers, checks the struct it got back against the job
 * (the receivable id and the amounts it knows), then submits it through a chain port that reads before it writes:
 * - the hold attestors' `Hold` before financing, and a check that it is on chain before the guarantor signs;
 * - the evaluators' `Verdict` on a delivery (the service's own evaluator is not consulted), and its dispute window;
 * - disputes: the customer's (the relayer posts the bond), the operator's (seen on chain), the arbiters' `Ruling`,
 *   expiry after the ruling timeout, and the relayer's bond claims;
 * - the attestors' `Capture` after the card capture, settled by the SettlementVault (which repays the lenders), then
 *   the hold's close;
 * - the attestors' `VoidHold` of a cancelled card hold on the failure path, so the vault may cover at once.
 * Every state change goes through the host (`JobService`), which persists and audits it.
 */
import { MAX_ADVANCE_BPS, centsToUsdc, type JobEvent } from "@casheth/engine";
import {
  cardTypedData,
  computeReceivableId,
  holdAttestorDomain,
  settlementDomain,
  stakeVaultDomain,
  verdictsDomain,
  type Capture,
  type ChargebackNotice,
  type Hold,
  type Ruling,
  type Verdict,
  type VoidHold,
  VerdictRegistryAbi,
} from "@casheth/shared";
import { encodeFunctionData, keccak256, recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { z } from "zod";
import { holdRef, jobCommitment } from "../commitment.js";
import { JobError } from "../errors.js";
import { promisedRefusal, requiredStake, type ChargebackRecord, type StakePort, type StakePosition, type StakeRefusal } from "../stake.js";
import { chargebackStatus } from "../signers/attestor.js";
import type { Job } from "../store.js";
import { QuorumError } from "../signers/client.js";
import { ContractReverted, refusalName } from "./chain.js";
import type { HoldPort, HoldRecord } from "./holds.js";
import type { SettledSplit, SettlementPort } from "./settlement.js";
import type { QuorumPort } from "./signers.js";
import { FAIL, PASS, type VerdictPort, type VerdictState } from "./verdicts.js";

/** HoldAttestor caps: a quorum refused by one of these cancels the job (`ATTESTATION_REFUSED`). */
export const CAP_REFUSALS: ReadonlySet<string> = new Set(["ABOVE_JOB_CAP", "ABOVE_CARD_CAP", "ABOVE_DAY_CAP", "ABOVE_TOTAL_CAP"]);
/** SettlementVault refusals that leave the job `captured` for the sweep (one `settle_blocked` audit line). */
export const SETTLE_BLOCKED: ReadonlySet<string> = new Set(["FLOAT_TOO_LOW", "ABOVE_SETTLE_CAP", "ABOVE_OUTSTANDING_CAP"]);
/** `HoldAttestor.CLOSE_GRACE`: an open hold may be closed by anyone this long after its expiry. */
export const CLOSE_GRACE_SEC = 86_400;
/** A settle transaction with no receipt this long after it was signed can no longer be mined (Hedera's valid window plus margin). */
export const SETTLE_TX_EXPIRY_SEC = 300;
/** SettlementVault tip shares (`TIP_LENDER_BPS`, `TIP_RESERVE_BPS`). */
const TIP_LENDER_BPS = 1_000n;
const TIP_RESERVE_BPS = 1_000n;
const CENT_USDC = 10_000n;
/**
 * Timestamps the contracts refuse in the future (`Verdict.issuedAt`, `VoidHold.issuedAt`, `Capture.capturedAt`, the
 * last also by the attestors) are sent this far behind the service's clock, so a clock a little ahead of the chain's
 * or a signer's does not get them refused.
 */
export const CLOCK_MARGIN_SEC = 30;
/**
 * A step's request timestamp is stored on the job (write-ahead) and resent unchanged on every retry while it is at
 * most this old, so signers that already answered (and keep their answer) and signers asked again all sign one value;
 * the signers accept a timestamp up to 300 s from their clock.
 */
export const SIGNER_TIME_REUSE_SEC = 240;
/** An open chargeback (its close may be missed) or an inquiry (it may escalate) is looked at again this often. */
export const CHARGEBACK_RECHECK_SEC = 12 * 3_600;
/** Financing-only mode: `noteCapture` is tried at most this many times per job. */
export const CAPTURE_NOTE_ATTEMPTS = 5;
/** An inquiry is no longer looked at this long after its job was created (card networks allow disputes for about 120 days). */
export const CHARGEBACK_HORIZON_SEC = 120 * 86_400;
/** The attestors disagreeing with the service's stable read of a dispute this long stops the per-sweep retries. */
export const CHARGEBACK_DISAGREEMENT_SEC = 3_600;
/**
 * The automatic accept waits for the verdict to be Final, but no later than this long before the hold's
 * `capture_before` (half the engine's `HOLD_BUFFER_SEC`): the capture and the settlement must still fit.
 */
export const AUTO_ACCEPT_HOLD_MARGIN_SEC = 10_800;
/** `HoldAttestor` deadline the attestors give a `Hold`: its `issuedAt` plus this. */
const HOLD_DEADLINE_SEC = 600;

/** The seller's signature over what it delivered (CardVerdicts domain), which evaluators and arbiters require. */
export interface DeliverySigner {
  /** Signs `Delivery(receivableId, deliverableHash)` with the job's operator seller key. */
  sign(job: Job, receivableId: Hex, deliverableHash: Hex): Promise<Hex>;
}

export type GovernedDeps = {
  holds: HoldPort;
  verdicts: VerdictPort;
  settlement: SettlementPort;
  quorums: QuorumPort;
  /** The service's own worker path: the operator seller signs the delivery. External operators send their own. */
  delivery?: DeliverySigner;
  /**
   * Financing-only mode (`SettlementVault.VERDICTS()` is zero): nobody judges the work; the customer accepts or
   * rejects. The vault's lock buffer (`LOCK_BUFFER_BPS`) and withdrawal hold (`WITHDRAW_HOLD`, seconds).
   */
  financingOnly?: { lockBufferBps: bigint; withdrawHoldSec: number };
  /** The stack's addresses (the first four are used; all are published by `GET /audit/stack`). */
  stack: {
    chainId: number;
    holdAttestor: Address;
    verdictRegistry: Address;
    settlementVault: Address;
    stakeVaultV2?: Address;
    attestors?: Address;
    evaluators?: Address;
    arbiters?: Address;
    council?: Address;
    timelock?: Address;
  };
};

/** What the flow needs from `JobService`: persistence, history, audit and the engine transitions. */
export type FlowHost = {
  now(): number;
  guarantor: Address;
  put(job: Job): void;
  audit(type: string, job: Job, fields: Record<string, unknown>): void;
  log(line: string, fields?: Record<string, unknown>): void;
  advance(job: Job, events: JobEvent | JobEvent[], patch?: Partial<Job>): void;
  recordError(job: Job, stage: string, err: unknown): void;
  fail(job: Job, event: JobEvent, failure: string, detail?: string): Promise<void>;
  /** The stack's StakeVaultV2. */
  stake: StakePort;
  /**
   * What the job's seller's other jobs already need: the advances of its funded jobs still waiting for their first
   * lock (`pendingLocks`) and the sum of its open advances (funded, not yet settled or covered).
   */
  promised(job: Job): { pendingLocks: bigint[]; openAdvances: bigint; pendingFreezes: bigint[] };
  /** The charge's newest dispute as the service reads it from Stripe (`StripePort.dispute`). */
  dispute(paymentIntentId: string): ReturnType<import("../stripe.js").StripePort["dispute"]>;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const outcomeName = (o: number) => (o === PASS ? "pass" : o === FAIL ? "fail" : `outcome ${o}`);

/** The first evaluator's checks, as the job's `evaluation` (bounded: a signer's words are untrusted). */
const ChecksSchema = z
  .array(z.object({ name: z.string().max(200), ok: z.boolean(), detail: z.string().max(2_000).optional() }))
  .max(50);

export class GovernedFlow {
  constructor(
    private readonly g: GovernedDeps,
    private readonly h: FlowHost,
  ) {}

  /** The receivable id of the job's hold: the one financing will register (`computeReceivableId(guarantor, buyerRef)`). */
  idOf(job: Job): Hex {
    return job.receivableId ?? computeReceivableId(this.h.guarantor, holdRef(job.paymentIntentId!));
  }

  private note(job: Job, event: string, fields: Record<string, unknown>, detail?: string): void {
    const at = this.h.now();
    job.history.push({ at, event, ...(detail ? { detail } : {}) });
    this.h.put(job);
    this.h.audit(event, job, fields);
  }

  /** Throws unless the struct a quorum signed is about this job (`want` fields compared case-insensitively). */
  private expectStruct(what: string, got: Record<string, unknown>, want: Record<string, unknown>): void {
    for (const [k, v] of Object.entries(want)) {
      const g = got[k];
      const ok = typeof v === "string" && typeof g === "string" ? same(g, v) : g === v;
      if (!ok) throw new Error(`the ${what} the signers returned names ${k} ${String(g)}, not ${String(v)}`);
    }
  }

  /**
   * The timestamp a step sends its signers: the one stored on the job while it is at most `SIGNER_TIME_REUSE_SEC`
   * old, else a new one (`now - behind`), stored before it is sent.
   */
  private requestTime(job: Job, step: keyof NonNullable<Job["signerTimes"]>, behind: number): number {
    const stored = job.signerTimes?.[step];
    const now = this.h.now();
    if (stored !== undefined && now - stored <= SIGNER_TIME_REUSE_SEC) return stored;
    const t = now - behind;
    job.signerTimes = { ...job.signerTimes, [step]: t };
    this.h.put(job);
    return t;
  }

  /** `collect`, asked once more at once when the signers split on a timestamp (they re-sign for the one requested). */
  private async collectAgreeing<T>(...args: Parameters<QuorumPort["collect"]>): Promise<Awaited<ReturnType<QuorumPort["collect"]>> & { struct: T }> {
    try {
      return (await this.g.quorums.collect<T>(...args)) as never;
    } catch (err) {
      if (!(err instanceof QuorumError) || !err.refusals.some((r) => r.code === "DISAGREE")) throw err;
      return (await this.g.quorums.collect<T>(...args)) as never;
    }
  }

  /** A contract refused the timestamp itself (`stale`): the next attempt asks the signers for a new one. */
  private forgetTimeOn(err: unknown, job: Job, step: keyof NonNullable<Job["signerTimes"]>, stale: string): void {
    if (refusalName(err) !== stale || !job.signerTimes) return;
    delete job.signerTimes[step];
    this.h.put(job);
  }

  private async refreshOn(err: unknown, role: "attestors" | "evaluators" | "arbiters"): Promise<void> {
    if (refusalName(err) === "QUORUM_NOT_MET") await this.g.quorums.refresh(role).catch(() => {});
  }

  // --- 1. the hold attestation ---

  /**
   * A held job's hold attested on HoldAttestor (adopted when already there). `refused` names the cap a quorum's
   * attestation hit; any other failure (no quorum, transport, a revert) throws and the sweep retries.
   */
  async attest(job: Job): Promise<{ refused?: string }> {
    if (job.attestation) return {};
    const id = this.idOf(job);
    const holdHash = holdRef(job.paymentIntentId!);
    const amount = centsToUsdc(BigInt(job.priceCents));
    const on = await this.g.holds.holdOf(id);
    if (on.attested) {
      this.requireHold(on, job, holdHash, amount);
      this.recordAttestation(job, { signers: [] });
      return {};
    }
    const issuedAt = this.requestTime(job, "hold", 0);
    const q = await this.collectAgreeing<Hold>(
      "attestors",
      "/attest/hold",
      { paymentIntentId: job.paymentIntentId, operator: job.seller, amountUsdc: amount.toString(), issuedAt },
      { primaryType: "Hold", domain: holdAttestorDomain(this.g.stack.holdAttestor, this.g.stack.chainId) },
    );
    this.expectStruct("Hold", q.struct, {
      id,
      holdHash,
      operator: job.seller,
      amount,
      deadline: BigInt(issuedAt + HOLD_DEADLINE_SEC),
      ...(job.captureBefore !== undefined ? { holdExpiry: BigInt(job.captureBefore) } : {}),
      ...(job.cardFingerprint ? { cardHash: keccak256(toHex(job.cardFingerprint)) } : {}),
    });
    let txHash: Hex | undefined;
    try {
      txHash = (await this.g.holds.attest(q.struct, q.signatures)).txHash;
    } catch (err) {
      const name = refusalName(err);
      if (name && CAP_REFUSALS.has(name)) return { refused: name };
      this.forgetTimeOn(err, job, "hold", "EXPIRED");
      await this.refreshOn(err, "attestors");
      throw err;
    }
    this.recordAttestation(job, { ...(txHash ? { tx: txHash } : {}), signers: q.signers });
    return {};
  }

  private requireHold(on: HoldRecord, job: Job, holdHash: Hex, amount: bigint): void {
    if (!on.attested || !on.open || on.void) throw new Error(`the hold of receivable ${this.idOf(job)} is not attested and open on HoldAttestor`);
    if (!same(on.holdHash, holdHash) || !same(on.operator, job.seller) || on.amount < amount) {
      throw new Error(`HoldAttestor's hold for ${this.idOf(job)} is not this job's (hold hash, operator ${job.seller}, amount ${amount})`);
    }
  }

  private recordAttestation(job: Job, a: NonNullable<Job["attestation"]>): void {
    job.attestation = a;
    this.note(job, "hold_attested", { receivableId: this.idOf(job), ...(a.tx ? { txHash: a.tx } : {}), signers: a.signers }, a.tx ? undefined : "found on chain");
  }

  /**
   * `CreditPort.finance`'s precondition: the guarantor signs only once the hold is attested, open, for this operator
   * and amount, and once the stake lock that must follow the funding would be taken: the vault and HoldAttestor are
   * not paused, and the operator has no debt, a USDC allowance to the vault covering its open advances plus the price
   * (the most that can be funded), free stake of at least `MIN_LOCK` after its withdrawal request and the locks its
   * funded-but-unlocked jobs will take, and room for one more lock (`promisedRefusal`). The service runs this, the
   * funding and the first lock one job per seller at a time. A failure is retried, never a decline.
   */
  async requireAttested(job: Job): Promise<void> {
    const price = centsToUsdc(BigInt(job.priceCents));
    this.requireHold(await this.g.holds.holdOf(this.idOf(job)), job, holdRef(job.paymentIntentId!), price);
    await this.requireOpen();
    const refusal = promisedRefusal(await this.h.stake.position(job.seller), this.h.stake.minLock, { ...this.h.promised(job), advance: price, ...this.stakeNeed(price) });
    if (refusal) throw new Error(`the operator's stake could not be locked after funding (${refusal}): not financing now`);
  }

  /** Financing-only mode: the free stake a job of this price needs (the largest advance plus the lock buffer). */
  private stakeNeed(priceUsdc: bigint): { requiredFree?: bigint; lockBufferBps?: bigint } {
    const f = this.g.financingOnly;
    return f ? { requiredFree: requiredStake(priceUsdc, BigInt(MAX_ADVANCE_BPS), f.lockBufferBps), lockBufferBps: f.lockBufferBps } : {};
  }

  /**
   * Financing-only mode, at creation: `OPERATOR_UNDER_STAKED` when the seller's free stake, after what its other jobs
   * need, cannot back this price. `position` is the seller's vault position when the caller has just read it.
   */
  async underStaked(seller: Address, priceUsdc: bigint, position?: StakePosition): Promise<StakeRefusal | undefined> {
    if (!this.g.financingOnly) return undefined;
    const refusal = promisedRefusal(position ?? (await this.h.stake.position(seller)), this.h.stake.minLock, { ...this.h.promised({ id: "", seller } as Job), advance: priceUsdc, ...this.stakeNeed(priceUsdc) });
    return refusal === "OPERATOR_UNDER_STAKED" ? refusal : undefined;
  }

  get financingOnly(): boolean {
    return this.g.financingOnly !== undefined;
  }

  private verdictsOff(): never {
    throw new JobError("VERDICTS_OFF", 404, "financing-only mode: there are no verdicts to dispute; accept or reject the job");
  }

  /** Throws `STACK_PAUSED` (503) while HoldAttestor or StakeVaultV2 is paused: no new business is taken. */
  async requireOpen(): Promise<void> {
    const [holds, vault] = await Promise.all([this.g.holds.paused(), this.h.stake.paused?.() ?? Promise.resolve(false)]);
    if (holds || vault) throw new JobError("STACK_PAUSED", 503, `${[holds ? "HoldAttestor" : "", vault ? "StakeVaultV2" : ""].filter(Boolean).join(" and ")} paused by the guardian: no new jobs now`);
  }

  // --- 2. deliveries ---

  private deliveryTypedData(job: Job, deliverableHash: Hex) {
    return cardTypedData("Delivery", verdictsDomain(this.g.stack.verdictRegistry, this.g.stack.chainId), { id: this.idOf(job), deliverableHash });
  }

  /** The seller's `Delivery` signature: checked when the operator sent one, else made by the service's own signer. */
  async deliverySignature(job: Job, text: string, given: Hex | undefined, external: boolean): Promise<Hex | undefined> {
    const hash = keccak256(toHex(text));
    // Financing-only mode: nobody judges the work, so no seller signature is required (one sent is still checked).
    if (given === undefined && external && this.g.financingOnly) return undefined;
    if (given === undefined) {
      if (external) throw new JobError("DELIVERY_NOT_SIGNED", 422, "governed mode: a delivery needs deliverySignature, the seller's Delivery(id, deliverableHash) signature");
      if (!this.g.delivery) throw new JobError("DELIVERY_NOT_SIGNED", 422, "this service has no delivery signer for the job's operator");
      return this.g.delivery.sign(job, this.idOf(job), hash);
    }
    let signer: Address | undefined;
    try {
      signer = await recoverTypedDataAddress({ ...this.deliveryTypedData(job, hash), signature: given } as Parameters<typeof recoverTypedDataAddress>[0]);
    } catch {
      signer = undefined;
    }
    if (!signer || !same(signer, job.seller)) throw new JobError("DELIVERY_NOT_SIGNED", 422, "deliverySignature does not recover to the job's operator seller");
    return given;
  }

  // --- 3. the verdict ---

  /**
   * A delivered job's verdict: adopted from the chain, or collected from the evaluators (one fresh `issuedAt` for all)
   * and submitted. A Pass makes the job `passed` at once; a Fail waits for the dispute window and then fails it (an
   * operator's dispute that overturned it makes it `passed`). With no verdict by `acceptBy` the job fails
   * `EVALUATION_UNAVAILABLE`. Errors are recorded, never thrown (the sweep retries).
   */
  async evaluate(job: Job): Promise<void> {
    // Financing-only mode: the delivery makes the job passed at once; the customer accepts or rejects it.
    if (this.g.financingOnly) return this.h.advance(job, "evaluatedPass");
    const id = job.receivableId!;
    try {
      if (!job.verdict) {
        const s = await this.g.verdicts.status(id);
        if (s.status === "none") {
          if (this.h.now() > job.acceptBy!) {
            await this.h.fail(job, "evaluatedFail", "EVALUATION_UNAVAILABLE", "no evaluator quorum before acceptBy");
            return;
          }
          await this.submitVerdict(job, id);
        } else {
          job.evaluation ??= { verdict: s.outcome === PASS ? "pass" : "fail", checks: [] };
          this.recordVerdict(job, { outcome: s.outcome, signers: [], issuedAt: s.issuedAt, submittedAt: s.submittedAt, finalAt: s.submittedAt + s.window }, "found on chain");
        }
      }
      await this.decideDelivered(job);
    } catch (err) {
      this.h.recordError(job, "verdict", err);
    }
  }

  private async submitVerdict(job: Job, id: Hex): Promise<void> {
    const spec = { id: job.id, agentId: job.agentId, brief: job.brief, criteria: job.criteria, priceCents: job.priceCents, maxTipCents: job.maxTipCents };
    const issuedAt = this.requestTime(job, "verdict", CLOCK_MARGIN_SEC);
    const q = await this.collectAgreeing<Verdict>(
      "evaluators",
      "/evaluate",
      { receivableId: id, spec, deliverable: job.deliverable!.text, deliverySignature: job.deliverySignature, issuedAt },
      { primaryType: "Verdict", domain: verdictsDomain(this.g.stack.verdictRegistry, this.g.stack.chainId) },
    );
    this.expectStruct("Verdict", q.struct, { id, specHash: jobCommitment(job), deliverableHash: job.deliverable!.hash, issuedAt: BigInt(issuedAt) });
    let txHash: Hex | undefined;
    try {
      txHash = (await this.g.verdicts.submit(q.struct, q.signatures)).txHash;
    } catch (err) {
      if (refusalName(err) === "STALE_VERDICT" && !job.verdictStaleAudited) {
        job.verdictStaleAudited = true;
        this.h.put(job);
        this.h.audit("verdict_stale", job, { receivableId: id, issuedAt: Number(q.struct.issuedAt) });
      }
      this.forgetTimeOn(err, job, "verdict", "STALE_VERDICT");
      await this.refreshOn(err, "evaluators");
      throw err;
    }
    // A failed read now must not lose the signers and the checks: the window is the registry's immutable.
    const s = await this.g.verdicts.status(id).catch(() => undefined);
    const window = s?.window ?? (await this.g.verdicts.params().catch(() => ({ window: 0 }))).window;
    const checks = ChecksSchema.safeParse(q.bodies[0]?.checks);
    job.evaluation = {
      verdict: q.struct.outcome === PASS ? "pass" : "fail",
      checks: checks.success ? checks.data.map((c) => ({ name: c.name, ok: c.ok, detail: c.detail ?? "" })) : [],
    };
    const submittedAt = s?.submittedAt || this.h.now();
    this.recordVerdict(job, { outcome: q.struct.outcome, ...(txHash ? { tx: txHash } : {}), signers: q.signers, issuedAt: Number(q.struct.issuedAt), submittedAt, finalAt: submittedAt + window });
  }

  private recordVerdict(job: Job, v: NonNullable<Job["verdict"]>, detail?: string): void {
    job.verdict = v;
    this.note(job, "verdict_submitted", { receivableId: job.receivableId, outcome: v.outcome, ...(v.tx ? { txHash: v.tx } : {}), signers: v.signers, finalAt: v.finalAt }, detail ?? outcomeName(v.outcome));
  }

  /** A delivered job with a verdict: Pass → passed; Fail → wait until Final (driving a dispute), then failed or passed. */
  private async decideDelivered(job: Job): Promise<void> {
    if (job.state !== "delivered" || !job.verdict) return;
    if (job.verdict.outcome === PASS && !job.dispute) {
      this.h.advance(job, "evaluatedPass", { evaluation: job.evaluation ?? { verdict: "pass", checks: [] } });
      return;
    }
    const s = await this.disputes(job);
    if (s.status !== "final") return;
    if (s.outcome === PASS) {
      job.verdict.outcome = PASS;
      this.h.advance(job, "evaluatedPass", { evaluation: { ...(job.evaluation ?? { checks: [] }), verdict: "pass" } });
    } else {
      await this.h.fail(job, "evaluatedFail", "EVALUATION_FAILED");
    }
  }

  // --- 4. disputes ---

  /**
   * Drives the job's dispute: records one first seen on chain (the operator's), collects the arbiters' ruling and
   * resolves it, or after the ruling timeout expires it (the verdict stands; the bond is credited back). Returns the
   * verdict's state after that. With `drive: false` it only records what the chain shows (a request path such as
   * `accept` never waits on the arbiters).
   */
  async disputes(job: Job, o: { drive: boolean } = { drive: true }): Promise<VerdictState> {
    const id = job.receivableId!;
    let s = await this.g.verdicts.status(id);
    if (!job.dispute && s.disputedAt !== 0) {
      job.dispute = { by: same(s.challenger, job.seller) ? "operator" : "customer", status: "open", disputedAt: s.disputedAt };
      this.note(job, "dispute_opened", { kind: "verdict", by: job.dispute.by, receivableId: id }, `by the ${job.dispute.by}`);
    }
    const d = job.dispute;
    if (d?.status !== "open" || !o.drive) return s;
    const original = s.outcome;
    if (s.status === "disputed") {
      const body = { receivableId: id, spec: { id: job.id, agentId: job.agentId, brief: job.brief, criteria: job.criteria, priceCents: job.priceCents, maxTipCents: job.maxTipCents }, deliverable: job.deliverable!.text, deliverySignature: job.deliverySignature };
      const q = await this.g.quorums.collect<Ruling>("arbiters", "/rule", body, { primaryType: "Ruling", domain: verdictsDomain(this.g.stack.verdictRegistry, this.g.stack.chainId) });
      this.expectStruct("Ruling", q.struct, { id, disputedAt: BigInt(s.disputedAt) });
      let txHash: Hex | undefined;
      try {
        txHash = (await this.g.verdicts.resolve(id, q.struct.outcome, q.signatures)).txHash;
      } catch (err) {
        await this.refreshOn(err, "arbiters");
        throw err;
      }
      s = await this.g.verdicts.status(id);
      Object.assign(d, { status: "resolved", outcome: s.outcome, overturned: s.outcome !== original, ...(txHash ? { resolveTx: txHash } : {}) });
      this.note(job, "dispute_resolved", { receivableId: id, outcome: s.outcome, overturned: d.overturned, ...(txHash ? { txHash } : {}) }, `${outcomeName(s.outcome)}${d.overturned ? ", verdict overturned" : ", verdict upheld"}`);
      return s;
    }
    if (s.status === "final" && s.resolved) {
      // Closed by someone else's transaction: an expiry when the ruling timeout has passed with the verdict standing.
      const overturned = job.verdict ? s.outcome !== job.verdict.outcome : false;
      const expired = !overturned && this.h.now() > s.disputedAt + s.timeout;
      Object.assign(d, { status: expired ? "expired" : "resolved", outcome: s.outcome, overturned });
      this.note(job, expired ? "dispute_expired" : "dispute_resolved", { receivableId: id, outcome: s.outcome, overturned }, "found on chain");
      return s;
    }
    if (s.status === "final") {
      // Unruled past the ruling timeout: the verdict stands; the expiry credits the bond back to the challenger.
      const { txHash } = await this.g.verdicts.expire(id);
      Object.assign(d, { status: "expired", outcome: s.outcome, overturned: false, ...(txHash ? { expireTx: txHash } : {}) });
      this.note(job, "dispute_expired", { receivableId: id, ...(txHash ? { txHash } : {}) });
    }
    return s;
  }

  /** A passed job's sweep step: drives its dispute; an overturned Pass fails the job (`DISPUTE_UPHELD`). True while a dispute is open. */
  async passedDispute(job: Job): Promise<boolean> {
    if (this.g.financingOnly) return false;
    const s = await this.disputes(job);
    if (job.dispute?.status === "open") return true;
    if (job.dispute && s.outcome === FAIL && job.state === "passed") {
      if (job.verdict) job.verdict.outcome = FAIL;
      await this.h.fail(job, "verdictOverturned", "DISPUTE_UPHELD");
    }
    return false;
  }

  /** The customer disputes a passed job's Pending verdict: the relayer posts the bond. One dispute per job. */
  async disputeAsCustomer(job: Job): Promise<void> {
    if (this.g.financingOnly) this.verdictsOff();
    if (job.state !== "passed" || !job.receivableId) throw new JobError("BAD_STATE", 409, `job is ${job.state}, not passed`);
    if (job.dispute) throw new JobError("ALREADY_DISPUTED", 409, "this job's verdict was already disputed");
    const id = job.receivableId;
    const s = await this.g.verdicts.status(id);
    if (s.disputedAt !== 0) {
      await this.disputes(job);
      throw new JobError("ALREADY_DISPUTED", 409, "this job's verdict was already disputed");
    }
    if (s.status !== "pending") throw new JobError("DISPUTE_WINDOW_CLOSED", 409, "the verdict's dispute window has closed");
    let out: { txHash?: Hex; approveTx?: Hex };
    try {
      out = await this.g.verdicts.dispute(id);
    } catch (err) {
      const name = refusalName(err);
      if (name === "WINDOW_CLOSED" || name === "ALREADY_SETTLED") throw new JobError("DISPUTE_WINDOW_CLOSED", 409, `the verdict can no longer be disputed (${name})`);
      if (name === "ALREADY_DISPUTED") throw new JobError("ALREADY_DISPUTED", 409, "this job's verdict was already disputed");
      this.h.log("card job: customer dispute failed", { jobId: job.id, error: err instanceof Error ? err.message : String(err) });
      throw new JobError("DISPUTE_UNAVAILABLE", 503, "the dispute could not be sent now; try again shortly");
    }
    const after = await this.g.verdicts.status(id).catch(() => undefined);
    job.dispute = { by: "customer", status: "open", disputedAt: after?.disputedAt || this.h.now(), ...(out.txHash ? { tx: out.txHash } : {}), ...(out.approveTx ? { approveTx: out.approveTx } : {}) };
    this.note(job, "dispute_opened", { kind: "verdict", by: "customer", receivableId: id, ...(out.txHash ? { txHash: out.txHash } : {}) }, "by the customer");
  }

  /** What an operator must send itself to dispute its job's Pending Fail verdict (the service does not pay its bond). */
  async operatorDisputeCall(job: Job): Promise<{ to: Address; data: Hex; bondUsdc: string; approveSpender: Address; usdc: Address }> {
    if (this.g.financingOnly) this.verdictsOff();
    if (job.state !== "delivered" || job.verdict?.outcome !== FAIL || !job.receivableId) throw new JobError("BAD_STATE", 409, "only a delivered job with a Fail verdict can be disputed by its operator");
    const s = await this.g.verdicts.status(job.receivableId);
    if (s.disputedAt !== 0) throw new JobError("ALREADY_DISPUTED", 409, "this job's verdict was already disputed");
    if (s.status !== "pending") throw new JobError("DISPUTE_WINDOW_CLOSED", 409, "the verdict's dispute window has closed");
    const { bond, usdc } = await this.g.verdicts.params();
    const to = this.g.stack.verdictRegistry;
    return { to, data: encodeFunctionData({ abi: VerdictRegistryAbi, functionName: "dispute", args: [job.receivableId] }), bondUsdc: bond.toString(), approveSpender: to, usdc };
  }

  /** `accept` (and the automatic accept) needs the on-chain outcome Pass and no open dispute. */
  async requireAcceptable(job: Job): Promise<void> {
    if (this.g.financingOnly) return;
    const s = await this.disputes(job, { drive: false });
    if (s.status === "disputed" || job.dispute?.status === "open") throw new JobError("DISPUTE_OPEN", 409, "a dispute on this job's verdict is open");
    if (s.outcome !== PASS) throw new JobError("NOT_PASSED", 409, "the job's verdict on chain is not Pass");
  }

  /**
   * Whether the automatic accept at `acceptBy` may run: the on-chain outcome is Pass, no dispute is open, and the
   * verdict is Final, so the customer's dispute window was never cut short. A Pending verdict whose window would
   * outlast the hold is accepted at the last safe moment (`AUTO_ACCEPT_HOLD_MARGIN_SEC` before `capture_before`),
   * reported as `cut`.
   */
  async autoAcceptable(job: Job): Promise<{ ok: boolean; cut?: boolean }> {
    if (this.g.financingOnly) return { ok: true };
    const s = await this.disputes(job, { drive: false });
    if (s.status === "disputed" || job.dispute?.status === "open" || s.outcome !== PASS) return { ok: false };
    if (s.status === "final") return { ok: true };
    if (job.captureBefore !== undefined && this.h.now() >= job.captureBefore - AUTO_ACCEPT_HOLD_MARGIN_SEC) return { ok: true, cut: true };
    return { ok: false };
  }

  /** Claims the relayer's credited dispute bonds (sweep). */
  async claimBonds(): Promise<void> {
    const { txHash, amount } = await this.g.verdicts.claim();
    if (txHash) this.h.log("card: claimed the relayer's dispute bonds", { amountUsdc: amount.toString(), txHash });
  }

  // --- 5. settlement ---

  /**
   * A captured job's settlement through the SettlementVault (true once recorded): adopted when already settled,
   * otherwise the attestors' `Capture` (one `capturedAt` for all; a split across signers is collected once more) is
   * checked against the job and settled, its hash stored before the broadcast. A float or cap refusal writes one
   * `settle_blocked` audit line and throws (the job stays `captured`); `ALREADY_COVERED` (a cover paid the lenders
   * first) is recorded as such.
   */
  async settle(job: Job): Promise<boolean> {
    if (job.settlement) return true;
    const id = job.receivableId!;
    const pending = job.settlePending;
    if (pending) {
      const split = await this.g.settlement.settledIn(pending.txHash, id);
      if (split) return this.recordSettlement(job, pending.txHash, split);
      if (await this.g.settlement.isSettled(id)) return this.recordSettlement(job, pending.txHash, undefined);
      if (this.h.now() < pending.signedAt + SETTLE_TX_EXPIRY_SEC) throw new Error(`settle transaction ${pending.txHash} has no receipt yet; waiting before sending another`);
      delete job.settlePending;
      this.h.put(job);
    }
    if (await this.g.settlement.isSettled(id)) return this.recordSettlement(job, undefined, undefined);
    const priceUsdc = centsToUsdc(BigInt(job.priceCents));
    const tipUsdc = centsToUsdc(BigInt(Math.max(0, job.capturedCents! - job.priceCents)));
    const capturedAt = this.requestTime(job, "capture", CLOCK_MARGIN_SEC);
    const q = await this.collectAgreeing<Capture>(
      "attestors",
      "/attest/capture",
      { paymentIntentId: job.paymentIntentId, capturedAt },
      { primaryType: "Capture", domain: settlementDomain(this.g.stack.settlementVault, this.g.stack.chainId) },
    );
    this.expectStruct("Capture", q.struct, { id, chargeHash: holdRef(job.paymentIntentId!), priceUsdc, tipUsdc, capturedAt: BigInt(capturedAt), vault: this.g.stack.settlementVault });
    let out: { txHash?: Hex; split?: SettledSplit };
    try {
      out = await this.g.settlement.settle(q.struct, q.signatures, {
        onSigned: (txHash) => {
          job.settlePending = { txHash, signedAt: this.h.now() };
          this.h.put(job);
        },
      });
    } catch (err) {
      const name = refusalName(err);
      if (name === "ALREADY_COVERED") {
        job.settlement = { covered: true };
        delete job.settlePending;
        this.note(job, "settle_after_cover", { receivableId: id }, "a cover had already paid the lenders");
        return true;
      }
      if (name && SETTLE_BLOCKED.has(name)) await this.noteCapture(job, q.struct, q.signatures);
      if (name && SETTLE_BLOCKED.has(name) && !job.settleBlockedAudited) {
        job.settleBlockedAudited = true;
        this.h.put(job);
        this.h.audit("settle_blocked", job, { receivableId: id, reason: name });
      }
      this.forgetTimeOn(err, job, "capture", "STALE_CAPTURE");
      if (err instanceof ContractReverted && job.settlePending) {
        delete job.settlePending; // mined reverted: it will never settle, so the next attempt sends a new one
        this.h.put(job);
      }
      await this.refreshOn(err, "attestors");
      throw err;
    }
    return this.recordSettlement(job, out.txHash ?? job.settlePending?.txHash, out.split);
  }

  /**
   * Financing-only mode, a settlement the float cannot pay yet: the same attested Capture is noted on the vault once
   * (`noteCapture`, read first), so a cover leaves the operator's stake alone (the customer paid). A failure is logged;
   * the settlement is retried as before.
   */
  private async noteCapture(job: Job, capture: Capture, sigs: readonly Hex[]): Promise<void> {
    const port = this.g.settlement;
    if (!this.g.financingOnly || job.captureNoted || !port.noteCapture || (job.captureNoteFailures ?? 0) >= CAPTURE_NOTE_ATTEMPTS) return;
    try {
      const { txHash } = await port.noteCapture(capture, sigs);
      job.captureNoted = txHash ? { tx: txHash } : {};
      this.note(job, "capture_noted", { receivableId: job.receivableId, ...(txHash ? { txHash } : {}) }, txHash ? undefined : "found on chain");
    } catch (err) {
      job.captureNoteFailures = (job.captureNoteFailures ?? 0) + 1;
      this.h.put(job);
      this.h.log("card job: noting the capture on the SettlementVault failed", { jobId: job.id, attempt: job.captureNoteFailures, error: err instanceof Error ? err.message : String(err) });
      // After the last attempt: one audit line, and the settlement alone is retried from then on.
      if (job.captureNoteFailures === CAPTURE_NOTE_ATTEMPTS) this.h.audit("capture_note_failed", job, { receivableId: job.receivableId, attempts: CAPTURE_NOTE_ATTEMPTS, reason: refusalName(err) ?? "unknown" });
    }
  }

  private recordSettlement(job: Job, txHash: Hex | undefined, split: SettledSplit | undefined): boolean {
    const tipUsdc = split?.tipUsdc ?? centsToUsdc(BigInt(Math.max(0, job.capturedCents! - job.priceCents)));
    const lenderTip = split?.lenderTip ?? (tipUsdc * TIP_LENDER_BPS) / 10_000n;
    const reserveTip = (tipUsdc * TIP_RESERVE_BPS) / 10_000n;
    const tipCents = Number(tipUsdc / CENT_USDC);
    const lenders = Number(lenderTip / CENT_USDC);
    const reserve = Number(reserveTip / CENT_USDC);
    job.settlement = {
      ...(txHash ? { tx: txHash } : {}),
      ...(split ? { split: Object.fromEntries(Object.entries(split).map(([k, v]) => [k, (v as bigint).toString()])) as NonNullable<Job["settlement"]>["split"] } : {}),
    };
    if (txHash) job.repayTx = txHash;
    job.tip = { operator: tipCents - lenders - reserve, lenders, reserve };
    delete job.settlePending;
    this.note(job, "settled_on_chain", { receivableId: job.receivableId, ...(txHash ? { txHash } : {}), ...(job.settlement.split ?? {}) }, txHash ? undefined : "found on chain");
    return true;
  }

  // --- 6. chargebacks ---

  /**
   * A Stripe dispute on a job whose lock was registered on StakeVaultV2: the attestors' `ChargebackNotice` (they read
   * Stripe: 1 opened, 2 won, 3 lost) is checked and sent as `openChargeback` or `resolveChargeback`, the vault's record
   * read first so nothing is sent twice. The job records `chargeback` (history and audit `chargeback_opened`,
   * `chargeback_won`, `chargeback_lost`) and `chargebackDue` is cleared once the vault matches what the attestors
   * signed. Never changes the job's state. A dispute that closed before it was opened on chain cannot be (the vault
   * resolves only an open chargeback, the attestors sign only the dispute's current status): it is recorded with
   * `onChain: false`. Errors throw (the sweep retries while `chargebackDue` is set).
   */
  async chargeback(job: Job): Promise<void> {
    const stake = this.h.stake;
    const vault = this.g.stack.stakeVaultV2;
    if (!stake.chargebackOf || !stake.openChargeback || !stake.resolveChargeback || !vault) throw new Error("the stake vault records no chargebacks (StakeVaultV2 only)");
    if (job.chargeback && job.chargeback.status !== "open") return this.chargebackDone(job, false);
    const id = this.idOf(job);
    // The service reads the dispute itself: the attestors' notice must agree with it (status and amount).
    const dispute = await this.h.dispute(job.paymentIntentId!);
    if (!dispute || dispute.status.startsWith("warning_")) {
      // No chargeback (yet): an inquiry withdraws no money, and a dispute Stripe does not show is looked at later.
      if (dispute && !job.chargebackInquiryAudited) {
        job.chargebackInquiryAudited = true;
        this.h.audit("chargeback_inquiry", job, { receivableId: id, status: dispute.status });
      }
      // Looked at again only while it may still escalate: not once the inquiry closed, nor past the dispute horizon.
      const over = dispute?.status === "warning_closed" || this.h.now() > job.createdAt + CHARGEBACK_HORIZON_SEC;
      return this.chargebackDone(job, !over);
    }
    let on = await stake.chargebackOf(id);
    if (on && !on.open) return this.chargebackFoundResolved(job, id, on);
    const expected = { status: chargebackStatus(dispute.status, dispute), amount: BigInt(dispute.amountCents) * CENT_USDC };
    const issuedAt = this.requestTime(job, "chargeback", CLOCK_MARGIN_SEC);
    const q = await this.collectAgreeing<ChargebackNotice>(
      "attestors",
      "/attest/chargeback",
      { paymentIntentId: job.paymentIntentId, issuedAt },
      { primaryType: "ChargebackNotice", domain: stakeVaultDomain(vault, this.g.stack.chainId) },
    );
    if (q.struct.status !== expected.status) return this.chargebackDisagrees(job, id, expected.status, q.struct.status);
    this.expectStruct("ChargebackNotice", q.struct, { id, vault, issuedAt: BigInt(issuedAt), ...expected });
    if (job.chargebackDisagreement) delete job.chargebackDisagreement;
    const n = q.struct;
    let txHash: Hex | undefined;
    try {
      if (n.status === 1) {
        if (!on) {
          txHash = (await stake.openChargeback(n, q.signatures)).txHash;
          on = await stake.chargebackOf(id);
        }
        if (!job.chargeback) {
          job.chargeback = { status: "open", claimedUsdc: (on?.claimed ?? n.amount).toString(), frozenUsdc: (on?.frozen ?? 0n).toString(), ...(txHash ? { openTx: txHash } : {}) };
          this.note(job, "chargeback_opened", { receivableId: id, claimedUsdc: job.chargeback.claimedUsdc, frozenUsdc: job.chargeback.frozenUsdc, ...(txHash ? { txHash } : {}) });
        }
        return this.chargebackDone(job, true);
      }
      const lost = n.status === 3;
      if (!on) {
        job.chargeback = { status: lost ? "lost" : "won", claimedUsdc: n.amount.toString(), frozenUsdc: "0", onChain: false };
        this.note(job, lost ? "chargeback_lost" : "chargeback_won", { receivableId: id, claimedUsdc: job.chargeback.claimedUsdc, onChain: false }, "closed before it was opened on chain: nothing frozen or slashed");
        return this.chargebackDone(job, false);
      }
      txHash = (await stake.resolveChargeback(n, q.signatures)).txHash;
      on = (await stake.chargebackOf(id)) ?? on;
      // Not sent by this call (resolved meanwhile): the outcome is the vault's event, not this notice.
      if (!txHash) return this.chargebackFoundResolved(job, id, on);
      // The vault's rule: a lost chargeback slashes the frozen stake and leaves the rest of the claim as debt.
      this.recordResolution(job, id, on, { lost, slashed: lost ? on.frozen : 0n, shortfall: lost ? on.claimed - on.frozen : 0n, txHash }, false);
      return this.chargebackDone(job, false);
    } catch (err) {
      this.forgetTimeOn(err, job, "chargeback", "STALE_NOTICE");
      await this.refreshOn(err, "attestors");
      throw err;
    }
  }

  /**
   * The attestors signed another status than the service reads from Stripe: an attestor keeps its first final
   * decision, so a dispute whose facts changed after it decided (a refund after a `prevented` close) can disagree for
   * good. Retried on every sweep while the service's own read is less than an hour old; once it has held that long, one
   * `chargeback_disagreement` audit line is written and the attestors are asked afresh only on the 12-hourly re-check.
   */
  private chargebackDisagrees(job: Job, id: Hex, serviceStatus: number, attestorStatus: number): void {
    const now = this.h.now();
    const d = job.chargebackDisagreement;
    if (!d || d.serviceStatus !== serviceStatus) job.chargebackDisagreement = { serviceStatus, attestorStatus, since: now };
    const since = job.chargebackDisagreement!.since;
    if (now - since >= CHARGEBACK_DISAGREEMENT_SEC) {
      if (!job.chargebackDisagreement!.audited) {
        job.chargebackDisagreement!.audited = true;
        this.h.audit("chargeback_disagreement", job, { receivableId: id, serviceStatus, attestorStatus, since });
      }
      return this.chargebackDone(job, true);
    }
    this.h.put(job);
    throw new Error(`the ChargebackNotice the signers returned names status ${attestorStatus}, not ${serviceStatus} (the service's read of the dispute)`);
  }

  /** A chargeback the vault shows resolved by another transaction: won or lost, slash and shortfall from its event. */
  private async chargebackFoundResolved(job: Job, id: Hex, on: ChargebackRecord): Promise<void> {
    const r = await this.h.stake.chargebackResolved?.(id);
    if (!r) throw new Error(`the chargeback on ${id} is resolved on chain, but its ChargebackResolved event is not visible yet`);
    this.recordResolution(job, id, on, r, true);
    this.chargebackDone(job, false);
  }

  private recordResolution(job: Job, id: Hex, on: ChargebackRecord, r: { lost: boolean; slashed: bigint; shortfall: bigint; txHash: Hex }, found: boolean): void {
    job.chargeback = {
      ...(job.chargeback ?? {}),
      status: r.lost ? "lost" : "won",
      claimedUsdc: on.claimed.toString(),
      frozenUsdc: on.frozen.toString(),
      ...(r.lost ? { slashedUsdc: r.slashed.toString(), shortfallUsdc: r.shortfall.toString() } : {}),
      resolveTx: r.txHash,
    };
    const amounts = r.lost ? { slashedUsdc: r.slashed.toString(), shortfallUsdc: r.shortfall.toString() } : {};
    this.note(job, r.lost ? "chargeback_lost" : "chargeback_won", { receivableId: id, claimedUsdc: job.chargeback.claimedUsdc, frozenUsdc: job.chargeback.frozenUsdc, ...amounts, txHash: r.txHash }, found ? "found on chain" : undefined);
  }

  /** Clears `chargebackDue`; `recheck` keeps the dispute looked at again in `CHARGEBACK_RECHECK_SEC` (open or inquiry), else stops. */
  private chargebackDone(job: Job, recheck: boolean): void {
    delete job.chargebackDue;
    if (recheck) job.chargebackCheckAt = this.h.now() + CHARGEBACK_RECHECK_SEC;
    else delete job.chargebackCheckAt;
    this.h.put(job);
  }

  /** Whether the job's chargeback needs a step now: an event arrived, or a slow re-check is due. */
  chargebackWanted(job: Job): boolean {
    return job.chargebackDue === true || (job.chargebackCheckAt !== undefined && this.h.now() >= job.chargebackCheckAt);
  }

  // --- 7. the hold after the job ---

  /**
   * The failure path's notice that the card hold was cancelled: the attestors' `VoidHold`, submitted (history
   * `hold_voided`), which also closes the hold. A hold that was never attested needs none. When no void can be had
   * and the hold is a day past its expiry, it is closed instead.
   */
  async voidHold(job: Job): Promise<void> {
    if (job.holdVoided || job.holdClosed || !job.paymentIntentId) return;
    const id = this.idOf(job);
    const on = await this.g.holds.holdOf(id);
    if (!on.attested) return;
    if (on.void) {
      job.holdVoided = {};
      this.note(job, "hold_voided", { receivableId: id }, "found on chain");
      return;
    }
    if (!on.open) {
      job.holdClosed = {};
      this.h.put(job);
      return;
    }
    try {
      const issuedAt = this.requestTime(job, "void", CLOCK_MARGIN_SEC);
      const q = await this.collectAgreeing<VoidHold>(
        "attestors",
        "/attest/void",
        { paymentIntentId: job.paymentIntentId, issuedAt },
        { primaryType: "VoidHold", domain: holdAttestorDomain(this.g.stack.holdAttestor, this.g.stack.chainId) },
      );
      this.expectStruct("VoidHold", q.struct, { id, holdHash: on.holdHash, issuedAt: BigInt(issuedAt) });
      let txHash: Hex | undefined;
      try {
        txHash = (await this.g.holds.voidHold(id, q.struct.issuedAt, q.signatures)).txHash;
      } catch (err) {
        this.forgetTimeOn(err, job, "void", "STALE_NOTICE");
        await this.refreshOn(err, "attestors");
        throw err;
      }
      job.holdVoided = txHash ? { tx: txHash } : {};
      this.note(job, "hold_voided", { receivableId: id, ...(txHash ? { txHash } : {}), signers: q.signers });
    } catch (err) {
      if (this.h.now() <= on.holdExpiry + CLOSE_GRACE_SEC) throw err;
      await this.closeHold(job);
    }
  }

  /** Closes the job's attested hold on HoldAttestor (after settlement, or a day past its expiry); never blocks the job. */
  async closeHold(job: Job): Promise<void> {
    if (!job.attestation || job.holdClosed || job.holdVoided) return;
    const id = this.idOf(job);
    const { txHash } = await this.g.holds.close(id);
    job.holdClosed = txHash ? { tx: txHash } : {};
    this.note(job, "hold_closed", { receivableId: id, ...(txHash ? { txHash } : {}) });
  }

  /** The verdict blocks the failure path while it is Pending or Disputed (a dispute may still make the job pass); a dispute is driven meanwhile. */
  async verdictPending(job: Job): Promise<boolean> {
    if (this.g.financingOnly) return false;
    if (!job.receivableId) return false;
    const s = await this.g.verdicts.status(job.receivableId);
    if (s.status === "disputed" || (job.dispute?.status === "open" && s.status !== "none")) {
      const after = await this.disputes(job);
      return after.status === "pending" || after.status === "disputed";
    }
    return s.status === "pending";
  }

  /** Whether the sweep still has governed work on a job its state calls final: a chargeback to record, its hold to void or close. */
  pending(job: Job): boolean {
    if (this.chargebackWanted(job)) return true;
    if (!job.attestation || job.holdVoided || job.holdClosed) return false;
    return job.state === "released" || job.state === "covered" || job.state === "settled" || job.state === "cancelled";
  }
}

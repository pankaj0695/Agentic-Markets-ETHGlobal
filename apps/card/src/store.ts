/** The card service's jobs and the webhook event ids already handled, persisted in the card database (`db.ts`). */
import { isJobOpen, type JobState } from "@credeth/engine";
import type { Address, Hex } from "viem";
import type { AgentOffer } from "./config.js";
import { CardDb } from "./db.js";

export type Job = {
  id: string;
  agentId: string;
  /** The operator that runs the job's agent (absent on records written before operators existed: see `seller`). */
  operatorId?: string;
  /** The operator's seller address: the receivable's seller and the stake that covers a loss. */
  seller: Address;
  /** The worker identity prefix that buys for the job, fixed at creation (absent on records written before it was kept). */
  worker?: string;
  /** The agent's duration at creation, in seconds: the job's deadline is set from it when the hold is confirmed. */
  maxDurationSec?: number;
  brief: string;
  criteria: AgentOffer["criteria"];
  priceCents: number;
  maxTipCents: number;
  state: JobState;
  tokenHash: string;
  createdAt: number;
  checkoutSessionId?: string;
  paymentIntentId?: string;
  cardFingerprint?: string;
  captureBefore?: number;
  deadline?: number;
  acceptBy?: number;
  receivableId?: Hex;
  fundedUsdc?: string;
  financeTx?: Hex;
  /**
   * Written before every finance call and cleared once the outcome is known (financed, declined, or a lookup that found
   * a funded receivable or none): while set, the receivable may exist on chain.
   */
  financeUnconfirmed?: boolean;
  /** When the worker was last started. */
  workerStartedAt?: number;
  /** How many times the worker was started for this job (a record without it but with `workerStartedAt` counts as 1). */
  workerAttempts?: number;
  /** When the last worker run failed; the attempt failed if this is not before `workerStartedAt`. */
  workerFailedAt?: number;
  /** `preview`: what the customer sees before the card is charged (the operator's, or `previewOf(text)`); absent on older records. */
  deliverable?: { text: string; hash: Hex; deliveredAt: number; preview?: string };
  evaluation?: {
    verdict: "pass" | "fail";
    checks: { name: string; ok: boolean; detail: string }[];
    judge?: { pass: boolean; score: number; reason: string };
  };
  /**
   * The worker's x402 purchases for the job, as the worker reported them: the spend id, the merchant payment's Hedera
   * transaction id and, once committed, the merchant and the amount (USDC base units).
   */
  purchases?: { spendId: Hex; txId: string; merchant?: string; amountUsdc?: string; at: number }[];
  rating?: number | null;
  capturedCents?: number;
  tip?: { operator: number; lenders: number; reserve: number };
  repayTx?: Hex;
  tipTx?: string;
  /**
   * Vault mode only: the operator stake locked in the `StakeVault` for this job's receivable (`tx` is absent when the
   * lock was found on chain rather than sent by this record), and its release once the lenders were repaid.
   */
  stakeLock?: { amountUsdc: string; tx?: Hex; released?: boolean; releaseTx?: Hex };
  /**
   * How the lenders were covered. Ledger mode: stake and reserve from the ledger, paid by the guarantor (`repayTx`).
   * Vault mode: the vault's `Covered` split (`repayTx` is the cover transaction), or, for a job that never got a lock,
   * the guarantor's repayment of everything owed (`fromGuarantor`).
   */
  cover?: { owedUsdc: string; fromStake: string; fromReserve: string; lenderLoss: string; fromGuarantor?: string; repayTx?: Hex };
  /**
   * Vault mode, write-ahead: the signed cover transaction, stored before it is broadcast and cleared once its outcome
   * is known; `broadcastEndedAt` when the broadcast call returned or threw, `rejected` when the relay refused it. While
   * set, a retry reads that transaction's receipt instead of covering again.
   */
  coverPending?: { txHash: Hex; signedAt: number; broadcastEndedAt?: number; rejected?: string };
  /**
   * Vault mode: covers of this job that expired unseen or were rejected by the relay (with their expiry); one may still
   * prove it landed, so no new cover and no preview-based outcome is recorded while one is unresolved.
   */
  coverEarlier?: { txHash: Hex; expiredAt: number }[];
  /** Vault mode: cover transactions of this job that were mined reverted, or rejected by the relay and expired. */
  coverReverts?: number;
  /**
   * Vault mode: set after the third failed cover (the last reason): no cover is sent again until an operator clears it,
   * or an earlier cover is found to have landed (the sweep keeps reading their receipts).
   */
  coverHalted?: string;
  /** Vault mode: the one `cover_waiting` audit line (the job first waited on an unresolved earlier cover) was written. */
  coverWaitingAudited?: boolean;
  /** Vault mode: the one `cover_unconfirmed` audit line was written. */
  coverUnconfirmedAudited?: boolean;
  disputed?: boolean;
  /**
   * Governed mode: the Stripe chargeback as recorded on StakeVaultV2 (USDC base units): `claimedUsdc` the dispute's
   * amount, `frozenUsdc` the operator stake frozen for it, and once lost the stake `slashedUsdc` into the float and the
   * `shortfallUsdc` left as debt. `onChain: false` when the dispute closed before it could be opened on chain.
   */
  chargeback?: {
    status: "open" | "won" | "lost";
    claimedUsdc: string;
    frozenUsdc: string;
    slashedUsdc?: string;
    shortfallUsdc?: string;
    openTx?: Hex;
    resolveTx?: Hex;
    onChain?: false;
  };
  /** Governed mode: a dispute event arrived whose notice is not yet on StakeVaultV2; the sweep retries. */
  chargebackDue?: boolean;
  /**
   * Governed mode: when the dispute is looked at again without a Stripe event: an open chargeback whose close may have
   * been missed, or an inquiry that may escalate.
   */
  chargebackCheckAt?: number;
  /** Governed mode: the attestors' notice names another status than the service reads, since when (and whether audited). */
  chargebackDisagreement?: { serviceStatus: number; attestorStatus: number; since: number; audited?: boolean };
  /** Governed mode: the one `chargeback_inquiry` audit line was written. */
  chargebackInquiryAudited?: boolean;
  // --- governed mode (CARD_STACK_FILE) ---
  /** The hold attestors' quorum attestation on HoldAttestor (`tx` absent when it was found on chain). */
  attestation?: { tx?: Hex; signers: Address[] };
  /** The seller's `Delivery(id, deliverableHash)` signature over the deliverable (the evaluators and arbiters need it). */
  deliverySignature?: Hex;
  /**
   * The timestamp each signer step last requested (`issuedAt`, `capturedAt`), stored before it is sent and resent on
   * retries while recent, so every signer of a set signs one value.
   */
  signerTimes?: { hold?: number; verdict?: number; capture?: number; void?: number; chargeback?: number };
  /** Governed mode: why the last stake lock after funding was refused (the vault's error name or the read refusal); cleared by an attempt that failed otherwise. */
  lockRefusal?: string;
  /**
   * Write-ahead with an unwind's cover: its `stake_unwound` audit line and, when the operator caused it, the suspension
   * (`suspendFor`, the refusal a fresh read confirmed) still to be written; cleared once both are.
   */
  unwindPending?: { lockRefusal?: string; suspendFor?: string };
  /** Governed mode: how many times each non-exempt lock refusal was seen in the retry window. */
  lockRefusals?: Record<string, number>;
  /** Governed mode: the suspension the unwind applies, decided at the deadline's last lock attempt. */
  unwindSuspendFor?: string;
  /** The evaluators' verdict on VerdictRegistry; `finalAt` is when its dispute window ends (absent while unknown). */
  verdict?: { outcome: number; tx?: Hex; signers: Address[]; issuedAt: number; submittedAt: number; finalAt: number };
  /** The one `verdict_stale` audit line was written. */
  verdictStaleAudited?: boolean;
  /** A dispute on the verdict: the customer's (posted by the relayer) or the operator's (seen on chain). */
  dispute?: {
    by: "customer" | "operator";
    status: "open" | "resolved" | "expired";
    disputedAt: number;
    tx?: Hex;
    approveTx?: Hex;
    outcome?: number;
    overturned?: boolean;
    resolveTx?: Hex;
    expireTx?: Hex;
  };
  /** Financing-only mode: the customer rejected the delivered work (the job then failed `CUSTOMER_REJECTED`). */
  rejected?: { at: number };
  /** Financing-only mode: the attested capture noted on the SettlementVault while the float could not settle it (shields the stake). */
  captureNoted?: { tx?: Hex };
  /** Financing-only mode: failed `noteCapture` attempts (it stops after `CAPTURE_NOTE_ATTEMPTS`). */
  captureNoteFailures?: number;
  /** The SettlementVault settlement of the captured charge and its `Settled` split (USDC base units), or `covered` when a cover had paid the lenders first. */
  settlement?: { tx?: Hex; split?: Record<"priceUsdc" | "tipUsdc" | "toLenders" | "feeKept" | "lenderTip" | "reserveIn", string>; covered?: boolean };
  /** Write-ahead: the signed settle transaction, stored before it is broadcast. */
  settlePending?: { txHash: Hex; signedAt: number };
  /** The one `settle_blocked` audit line (a float or cap refusal) was written. */
  settleBlockedAudited?: boolean;
  /** The attestors' `voidHold` of the cancelled card hold (`tx` absent when it was found on chain). */
  holdVoided?: { tx?: Hex };
  /** The attested hold was closed on HoldAttestor (`tx` absent when it was found closed). */
  holdClosed?: { tx?: Hex };
  failure?: string;
  /** `sha256` of the client address that created the job (the address itself is not stored), for the unpaid-jobs limit. */
  clientRef?: string;
  /** `count` is set on an `error` entry that repeated: consecutive errors of one stage are kept as one entry (latest message). */
  history: { at: number; event: string; detail?: string; count?: number }[];
};

const OPEN_STATES = ["held", "financed", "delivered", "passed", "accepted", "captured"] as const satisfies readonly JobState[];

const parse = (row: { data: string } | undefined): Job | undefined => (row ? (JSON.parse(row.data) as Job) : undefined);

/** Jobs and handled webhook event ids, in the card database (`db.ts`). Every read returns a fresh copy. */
export class JobStore {
  readonly db: CardDb;
  private readonly now: () => number;

  /** No `db` means a private in-memory database; `now` (unix seconds) stamps `updated_at` and event rows. */
  constructor(db?: CardDb, o: { now?: () => number } = {}) {
    this.db = db ?? CardDb.open();
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  get(id: string): Job | undefined {
    return parse(this.db.sql.prepare("SELECT data FROM jobs WHERE id = ?").get(id) as { data: string } | undefined);
  }

  put(job: Job): void {
    const row = { id: job.id, state: job.state, paymentIntentId: job.paymentIntentId, cardFingerprint: job.cardFingerprint, createdAt: job.createdAt };
    this.db.writeJob(row, JSON.stringify(job), this.now());
  }

  /** Every job, or only those in `state`, oldest first. */
  list(o: { state?: JobState } = {}): Job[] {
    const rows = o.state
      ? this.db.sql.prepare("SELECT data FROM jobs WHERE state = ? ORDER BY created_at, id").all(o.state)
      : this.db.sql.prepare("SELECT data FROM jobs ORDER BY created_at, id").all();
    return (rows as { data: string }[]).map((r) => parse(r)!);
  }

  /** The number of jobs in each state that has any. */
  countByState(): Partial<Record<JobState, number>> {
    const rows = this.db.sql.prepare("SELECT state, COUNT(*) AS n FROM jobs GROUP BY state ORDER BY state").all() as { state: JobState; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.state, Number(r.n)]));
  }

  /** Jobs of one client (by `clientRef`) still `requested`: created, not paid. */
  countRequestedByClient(clientRef: string): number {
    const row = this.db.sql.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state = 'requested' AND json_extract(data, '$.clientRef') = ?").get(clientRef) as { n: number };
    return Number(row.n);
  }

  byPaymentIntent(id: string): Job | undefined {
    return parse(this.db.sql.prepare("SELECT data FROM jobs WHERE payment_intent = ?").get(id) as { data: string } | undefined);
  }

  openByFingerprint(fingerprint: string): Job[] {
    const marks = OPEN_STATES.map(() => "?").join(", ");
    const rows = this.db.sql
      .prepare(`SELECT data FROM jobs WHERE card_fingerprint = ? AND state IN (${marks}) ORDER BY created_at, id`)
      .all(fingerprint, ...OPEN_STATES) as { data: string }[];
    return rows.map((r) => parse(r)!).filter((j) => isJobOpen(j.state));
  }

  /** Every job paid with the card `fingerprint`, oldest first: the facts behind the card's record. */
  byFingerprint(fingerprint: string): Job[] {
    const rows = this.db.sql.prepare("SELECT data FROM jobs WHERE card_fingerprint = ? ORDER BY created_at, id").all(fingerprint) as { data: string }[];
    return rows.map((r) => parse(r)!);
  }

  seenEvent(eventId: string): boolean {
    return this.db.sql.prepare("SELECT 1 FROM events WHERE id = ?").get(eventId) !== undefined;
  }

  markEvent(eventId: string): void {
    this.db.sql.prepare("INSERT OR IGNORE INTO events (id, at) VALUES (?, ?)").run(eventId, this.now());
  }
}

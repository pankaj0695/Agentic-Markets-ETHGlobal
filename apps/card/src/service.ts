/**
 * `JobService`: the card job orchestration. Every state change goes through the engine's `nextJobState`, is appended
 * to `job.history` and is persisted before the next external call, so a crash leaves a record `sweep` can resume.
 * All work on one job runs through an in-process per-job queue.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  captureAmount,
  centsToUsdc,
  checkCustomerLimits,
  checkCustomerRules,
  checkHoldWindow,
  checkJobTerms,
  customerRecordOf,
  isDeliverableUnlocked,
  isJobTerminal,
  nextJobState,
  previewOf,
  splitTip,
  MAX_ADVANCE_BPS,
  type CustomerRecord,
  type CustomerRules,
  type JobEvent,
  type JobState,
} from "@credeth/engine";
import { RELAY_REQUEST_MAX_MS } from "@credeth/hedera";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { CardEventLog, cardEventMessage } from "./hcsEvents.js";
import { AgentLedger, agentLedgerEntry, chargebackLedgerEntry, entryDigest, ledgerHcsMessage, ledgerTotals, publishOnce, type AgentLedgerEntry, type HcsReceipt, type HcsTopic, type LedgerTotals } from "./agentLedger.js";
import type { AgentOffer, CardConfig } from "./config.js";
import { CreditDeclined, holdRef, jobCommitment, type CreditPort, type ReceivableLookup } from "./credit.js";
import { JobError } from "./errors.js";
import { evaluate, type Evaluation, type JudgePort } from "./evaluate.js";
import { OperatorUnavailable, type OperatorRegistry, type OperatorStatus, type OperatorView } from "./operators.js";
import type { LedgerBalances, ReserveLedger } from "./reserve.js";
import { GovernedFlow, type GovernedDeps } from "./governed/flow.js";
import { keyedTurns } from "./relayerLock.js";
import { ReportStore, publishReports, reconcileDue, redact, runReconciliation, type ReconReport, type ReconcileReads } from "./reconcile.js";
import { BroadcastRejected, CoverEventMissing, NothingToPay, StakeRefused, VaultRefused, VaultReverted, requiredStake, stakeRefusal, type StakePort, type StakePosition, type StakeRefusal } from "./stake.js";
import type { Job, JobStore } from "./store.js";
import { HoldNotCapturable, type CardEvent, type StripePort } from "./stripe.js";

export interface WorkerPort {
  start(job: Job): Promise<void>;
}

export interface PayoutPort {
  transfer(to: Address, usdc: bigint, memo: string): Promise<{ txId: string }>;
}

/** The HCS audit topic: one JSON message (at most 1024 bytes) per call, and a lookup of one already sent; absent, nothing is published. */
export type HcsPort = HcsTopic;

/** A worker's x402 purchase for a job: the merchant payment's Hedera transaction and, once committed, merchant and amount. */
export type PurchaseRecord = { spendId: Hex; txId: string; merchant?: string; amountUsdc?: string };

/** `GET /audit/agents/:id/ledger`: an agent's ledger entries (with their digest and HCS message once published) and totals. */
export type AgentLedgerView = {
  agentId: string;
  entries: (AgentLedgerEntry & { digest: Hex; hcs?: HcsReceipt })[];
  totals: LedgerTotals;
};

export { JobError } from "./errors.js";

export type JobServiceDeps = {
  config: CardConfig;
  store: JobStore;
  /** The operators (status, seller, token) and which of them this process can run (`operators.ts`). */
  operators: OperatorRegistry;
  stripe: StripePort;
  credit: CreditPort;
  reserve: ReserveLedger;
  /**
   * Vault mode: operator stake is locked in the on-chain `StakeVault` for every financed job and the vault covers a
   * failed one. Absent: the off-chain ledger (`reserve`) and the guarantor cover it, as before.
   */
  stake?: StakePort;
  /**
   * Governed mode (`CARD_STACK_FILE`): the card stack's ports and signer quorums (`governed/flow.ts`); `stake` is then
   * the stack's StakeVaultV2. Absent: ledger or vault mode, as before.
   */
  governed?: GovernedDeps;
  worker: WorkerPort;
  payout?: PayoutPort;
  /** The HCS audit topic for the agent ledger's entries and the reconciliation reports; absent, they are only stored and audited. */
  hcs?: HcsPort;
  /** The reads a reconciliation report needs (`reconcile.ts`); absent, the service writes no reports. */
  reconcile?: ReconcileReads;
  judge?: JudgePort;
  /** How long the sweep waits for a seller's turn once a job was skipped `SELLER_SKIPS_BEFORE_WAIT` times (default 60 s). */
  sellerWaitMs?: number;
  /** Runs the checks of operators whose checks could not be read yet (`OperatorRegistry.recheck`); every sweep calls it first. */
  recheckOperators?(): Promise<void>;
  now(): number;
  randomBytes(n: number): Buffer;
  audit?(event: { type: string; jobId: string; at: number; fields: Record<string, unknown> }): void;
  log?(line: string, fields?: Record<string, unknown>): void;
};

/** Governed mode's on-chain record of a job, the same in the customer and the audit view. */
export type GovernedView = {
  /** The hold attestors' attestation on HoldAttestor (`tx` absent when it was found on chain). */
  attestation?: { tx?: Hex; signers: Address[] };
  /** The evaluators' verdict on VerdictRegistry; `finalAt` is when its dispute window ends. */
  verdict?: { outcome: "pass" | "fail"; tx?: Hex; signers: Address[]; finalAt: number };
  /** A dispute on the verdict and its transactions. */
  dispute?: { by: "customer" | "operator"; status: "open" | "resolved" | "expired"; outcome?: "pass" | "fail"; overturned?: boolean; txs: { dispute?: Hex; approve?: Hex; resolve?: Hex; expire?: Hex } };
  /** The SettlementVault settlement and its split (USDC base units), or `covered` when a cover had paid the lenders first. */
  settlement?: { tx?: Hex; split?: Record<string, string>; covered?: boolean };
  /** The attestors' void of the cancelled card hold. */
  holdVoided?: { tx?: Hex };
  /** Financing-only mode: the customer rejected the delivered work. */
  rejected?: { at: number };
  /** A card chargeback as recorded on StakeVaultV2 (USDC base units). */
  chargeback?: NonNullable<Job["chargeback"]>;
};

/** What the customer may see: no token hash, card fingerprint, payment intent or seller secrets. */
export type PublicJob = GovernedView & {
  id: string;
  agentId: string;
  state: Job["state"];
  priceCents: number;
  maxTipCents: number;
  createdAt: number;
  deadline?: number;
  acceptBy?: number;
  evaluation?: { verdict: "pass" | "fail"; checks: { name: string; ok: boolean; detail: string }[] };
  rating?: number | null;
  capturedCents?: number;
  failure?: string;
  disputed?: boolean;
  /** The tip charged, in cents: set once the hold is captured. */
  tipCents?: number;
  /** How the tip was split (cents), once the job is settled. */
  tipSplit?: { operator: number; lenders: number; reserve: number };
  history: { event: string; at: number }[];
  /**
   * Pay to unlock: from `passed` (and after a reject) the preview, the keccak256 of the full text and its length;
   * `text` only once the card is charged (`unlocked`).
   */
  deliverable?: DeliverableView;
  /** The record of the card that paid for this job (`CardRecord`): what operators see of this customer. */
  customerRecord?: CardRecord;
  /** Vault mode: the operator stake locked for the job. */
  stakeLock?: { amountUsdc: string; tx?: Hex };
  /** Vault mode, once covered: how the lenders were paid, and the transaction that paid them. */
  cover?: { owedUsdc: string; fromStake: string; fromReserve: string; lenderLoss: string; fromGuarantor?: string; tx?: Hex };
};

/** What the customer sees of the delivered work: a preview and the hash before the card is charged, the full text after. */
export type DeliverableView = { preview: string; hash: Hex; chars: number; unlocked: boolean; text?: string };

/** A card's record as served (`CustomerRecord` without the per-job list): never the card itself. */
export type CardRecord = Omit<CustomerRecord, "recent">;

/** An agent's own record in the catalogue: the jobs its customers decided, and how. */
export type AgentRecord = { decided: number; accepted: number; rejected: number };

/** The public audit view (`GET /audit/jobs/:id`): only facts that are safe to publish, never the brief, the deliverable or a customer secret. */
export type AuditJob = GovernedView & {
  id: string;
  agentId: string;
  state: Job["state"];
  createdAt: number;
  history: { event: string; at: number }[];
  priceCents: number;
  capturedCents?: number;
  tipSplit?: { operator: number; lenders: number; reserve: number };
  /** keccak256 of the payment intent id (the receivable's `buyerRef`), never the id itself. */
  holdHash?: Hex;
  receivableId?: Hex;
  fundedUsdc?: string;
  /** Every transaction the job holds: financing, stake lock and release, loss cover, repayment and tip payout. */
  txs: { finance?: Hex; lock?: Hex; release?: Hex; cover?: Hex; repay?: Hex; tip?: string };
  /** The job's money events kept for the HCS audit trail, with their sequence and time once published. */
  hcs?: { type: string; sequence?: number; publishedAt?: number }[];
  evaluation?: { verdict: "pass" | "fail"; checks: { name: string; ok: boolean }[] };
  cover?: { owedUsdc: string; fromStake: string; fromReserve: string; lenderLoss: string; fromGuarantor?: string };
  failure?: string;
};

/**
 * An operator's view of one of its jobs (`GET /operator/jobs`): what it must deliver (brief and criteria), never a
 * customer secret (token hash, card fingerprint, payment intent id) or the deliverable.
 */
export type OperatorJob = {
  id: string;
  agentId: string;
  state: Job["state"];
  createdAt: number;
  deadline?: number;
  acceptBy?: number;
  priceCents: number;
  maxTipCents: number;
  brief: string;
  criteria: Job["criteria"];
  capturedCents?: number;
  fundedUsdc?: string;
  failure?: string;
  /** The record of the card that paid for the job, once its hold was confirmed; never the card itself. */
  customer?: CardRecord;
};

/**
 * An operator's own stake (`GET /operator/stake`): its vault position read now, in USDC base units, and whether each
 * of its agents can take a new job, by the same stake checks a hire runs.
 */
export type OperatorStake = {
  operatorId: string;
  /** The seller address the stake is keyed by. */
  operator: Address;
  /** The vault's smallest lock. */
  minLockUsdc: string;
  stakeUsdc: string;
  /** Stake not locked for open jobs nor frozen by chargebacks: what backs new jobs. */
  freeUsdc: string;
  debtUsdc: string;
  /** Open locks (jobs the stake currently backs). */
  locks: number;
  /** StakeVaultV2: stake frozen by open chargebacks. */
  frozenUsdc?: string;
  /** StakeVaultV2: the operator's USDC allowance to the vault (the recapture allowance). */
  allowanceUsdc?: string;
  /** StakeVaultV2: the operator's withdrawal request, when there is one (`availableAt` in unix seconds). */
  withdrawRequest?: { amountUsdc: string; availableAt: number };
  /** Financing-only mode: the vault's lock buffer, and how long stake stays after the operator's last released job. */
  lockBufferBps?: string;
  withdrawHoldSec?: number;
  /** Each of the operator's agents: the free stake one job needs (financing-only mode) and why it cannot take one now. */
  agents: { agentId: string; priceCents: number; requiredFreeUsdc?: string; refusal?: StakeRefusal }[];
};

/** A full job record for the admin API: everything but the customer token's hash. */
export type AdminJob = Omit<Job, "tokenHash">;

export type AdminSummary = {
  jobs: Partial<Record<JobState, number>>;
  /** The off-chain ledger: stakes and reserve (ledger mode) and the tip shares (both modes). */
  ledger: LedgerBalances;
  /** Vault mode: each recorded operator's `StakeVault` position, read now (or the read error). */
  vault?: {
    minLockUsdc: string;
    operators: ({ operatorId: string; operator: Address; agents: string[] } & ({ stakeUsdc: string; freeUsdc: string; debtUsdc: string; locks: number } | { error: string }))[];
  };
  /** Governed mode: the SettlementVault's float (USDC base units), outstanding, revenue, fee and caps, read now (or the read error). */
  settlement?: Record<"availableUsdc" | "outstandingUsdc" | "revenueUsdc" | "feeBps" | "maxPerSettleUsdc" | "maxOutstandingUsdc", string> | { error: string };
};

const outcomeName = (o: number | undefined): "pass" | "fail" | undefined => (o === 1 ? "pass" : o === 2 ? "fail" : undefined);

/** A job's governed-mode record as published (`GovernedView`); empty outside governed mode. */
function governedView(j: Job): GovernedView {
  const out: GovernedView = {};
  if (j.attestation) out.attestation = { ...(j.attestation.tx ? { tx: j.attestation.tx } : {}), signers: [...j.attestation.signers] };
  const verdict = j.verdict && outcomeName(j.verdict.outcome);
  if (j.verdict && verdict) out.verdict = { outcome: verdict, ...(j.verdict.tx ? { tx: j.verdict.tx } : {}), signers: [...j.verdict.signers], finalAt: j.verdict.finalAt };
  if (j.dispute) {
    const d = j.dispute;
    const outcome = outcomeName(d.outcome);
    const txs = { ...(d.tx ? { dispute: d.tx } : {}), ...(d.approveTx ? { approve: d.approveTx } : {}), ...(d.resolveTx ? { resolve: d.resolveTx } : {}), ...(d.expireTx ? { expire: d.expireTx } : {}) };
    out.dispute = { by: d.by, status: d.status, ...(outcome ? { outcome } : {}), ...(d.overturned !== undefined ? { overturned: d.overturned } : {}), txs };
  }
  if (j.settlement) out.settlement = { ...(j.settlement.tx ? { tx: j.settlement.tx } : {}), ...(j.settlement.split ? { split: { ...j.settlement.split } } : {}), ...(j.settlement.covered ? { covered: true } : {}) };
  if (j.holdVoided) out.holdVoided = { ...(j.holdVoided.tx ? { tx: j.holdVoided.tx } : {}) };
  if (j.chargeback) out.chargeback = { ...j.chargeback };
  if (j.rejected) out.rejected = { ...j.rejected };
  return out;
}

/** States in which the customer sees the delivered work's preview (the full text only once `isDeliverableUnlocked`). */
const SHOWS_DELIVERABLE: ReadonlySet<JobState> = new Set(["passed", "accepted", "captured", "settled"]);
const HOLD_LOSABLE: ReadonlySet<JobState> = new Set(["held", "financed", "delivered", "passed", "accepted"]);
const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
/** When a pending cover can no longer be mined (see `COVER_TX_EXPIRY_SEC`). */
const coverExpiresAt = (p: NonNullable<Job["coverPending"]>): number =>
  p.broadcastEndedAt !== undefined ? p.broadcastEndedAt + COVER_TX_EXPIRY_SEC : p.signedAt + COVER_TX_EXPIRY_NO_BROADCAST_END_SEC;
/** What a lookup after an unconfirmed finance attempt established. */
type Reconciled = "funded" | "absent" | "unknown";
const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();
/** How the customer decided a job, if they did: a reject, or an acceptance (silence until `acceptBy` included). */
const outcomeOf = (j: Job): "accepted" | "rejected" | undefined =>
  j.failure === "CUSTOMER_REJECTED" ? "rejected" : j.history.some((e) => e.event === "accepted") ? "accepted" : undefined;
const cardRecord = ({ recent: _recent, ...rest }: CustomerRecord): CardRecord => rest;
/** Pay to unlock: the preview (an older record without one gets the default) and the hash; the text only when unlocked. */
const deliverableView = (d: NonNullable<Job["deliverable"]>, unlocked: boolean): DeliverableView => ({
  preview: d.preview ?? previewOf(d.text),
  hash: d.hash,
  chars: d.text.length,
  unlocked,
  ...(unlocked ? { text: d.text } : {}),
});
const withoutTokenHash = (job: Job): AdminJob => {
  const { tokenHash: _tokenHash, ...rest } = job;
  return rest;
};

/** Hedera refuses a transaction more than its valid duration (at most 180 s) after its transaction id's valid start. */
const HEDERA_MAX_VALID_DURATION_SEC = 180;
/** Clock skew, and the relay's and mirror's lag in showing a receipt. */
const COVER_EXPIRY_MARGIN_SEC = 120;
/**
 * Vault mode: when a recorded cover transaction has no receipt this long after its broadcast call ended, it can no
 * longer be mined, so a new one may be sent. Until the call ends the transport may resubmit the signed bytes, and the
 * relay submits each one to Hedera at once as an `EthereumTransaction` whose valid window starts then.
 */
export const COVER_TX_EXPIRY_SEC = HEDERA_MAX_VALID_DURATION_SEC + COVER_EXPIRY_MARGIN_SEC;
/**
 * The same for a cover whose broadcast end was never recorded (the process stopped mid-send): the broadcast may have
 * kept resubmitting for the relay transport's whole retry window (`RELAY_REQUEST_MAX_MS`) after signing.
 */
export const COVER_TX_EXPIRY_NO_BROADCAST_END_SEC = Math.ceil(RELAY_REQUEST_MAX_MS / 1000) + COVER_TX_EXPIRY_SEC;
/**
 * An earlier (expired or rejected) cover with no receipt and no `Covered` log is ruled out as never mined only when the
 * mirror's latest block is this much later than the cover's expiry: its view then covers every moment the cover could
 * have reached consensus. A stalled or unreachable mirror rules nothing out.
 */
export const MIRROR_FRESHNESS_MARGIN_SEC = 30;
/** A job still `requested` (checkout open, no hold) this long after creation is closed by the sweep as `ABANDONED`. */
export const ABANDON_AFTER_SEC = 86_400;
/** A failed worker is started again by the sweep, up to this many attempts in all... */
export const WORKER_MAX_ATTEMPTS = 3;
/** ...and no sooner than this many seconds after its last failure (and never after the job's deadline). */
export const WORKER_RETRY_AFTER_SEC = 60;
/**
 * Governed mode: the lock refusals the operator itself causes (its allowance, its debt, its free stake, its locks). An
 * advance unwound after one of these suspends the operator when the last lock attempt at the deadline was refused for
 * it, or it was seen at least twice in the retry window: with the guarantor's check run one job per seller and counting
 * what its other jobs need, an honest operator no longer reaches them by concurrency alone, and a single stale refusal
 * alone suspends nobody. Any other refusal (a pause, a lagging read, `NOT_CONTROLLER` after a controller rotation, an
 * unknown error) never suspends; it is logged.
 */
const OPERATOR_REFUSALS: ReadonlySet<string> = new Set([
  // its allowance
  "OPERATOR_RECAPTURE_NOT_APPROVED",
  "RECAPTURE_NOT_APPROVED",
  // its debt
  "OPERATOR_HAS_DEBT",
  "HAS_DEBT",
  // its free stake (a withdrawal included) and its locks
  "OPERATOR_NO_FREE_STAKE",
  "INSUFFICIENT_FREE_STAKE",
  "LOCK_TOO_SMALL",
  "OPERATOR_LOCK_LIMIT",
  "TOO_MANY_LOCKS",
]);
/** A non-exempt lock refusal seen this many times in the retry window suspends the operator at the unwind. */
const REPEATED_REFUSALS = 2;
/** The sweep publishes at most this many ledger entries to HCS per run, so a backfill never holds it for long. */
export const LEDGER_PUBLISH_PER_SWEEP = 10;
/** The sweep publishes at most this many card money events to HCS per run (a job has about ten). */
export const CARD_EVENTS_PER_SWEEP = 100;
/** A job the sweep left because its seller's turn was busy is skipped this many times before the sweep waits for it. */
export const SELLER_SKIPS_BEFORE_WAIT = 3;
const SELLER_WAIT_MS = 60_000;

/** The sweep found the job's seller's turn busy: the job is left for a later sweep (never recorded as an error). */
class SellerBusy extends Error {
  constructor(readonly jobId: string) {
    super(`job ${jobId}: its seller's turn is busy; left for the next sweep`);
    this.name = "SellerBusy";
  }
}

/** The refusal reason a failed lock carries (the service's read, or the vault's custom error), or undefined (transport). */
function lockRefusalOf(err: unknown): string | undefined {
  const reason = err instanceof StakeRefused ? err.code : err instanceof VaultRefused || err instanceof VaultReverted ? err.reason : undefined;
  return reason?.replace(/\(.*$/, "");
}

/** Vault mode: after this many reverted cover transactions a job stops sending covers until an operator acts. */
export const MAX_COVER_REVERTS = 3;

export class JobService {
  /** The tail of each key's queue: a job id, or `event:<id>` for a webhook event. */
  private readonly queues = new Map<string, Promise<void>>();
  /** When this process built the service: a worker started before then was lost with the earlier process. */
  private readonly bootedAt: number;
  /** Jobs whose worker this process started: at most once per process. */
  private readonly startedHere = new Set<string>();
  /** Work started outside a request, such as financing a job after its webhook answered: `idle` waits for it. */
  private readonly background = new Set<Promise<void>>();
  /** Governed mode's steps (`governed/flow.ts`); undefined in ledger and vault mode. */
  private readonly gov: GovernedFlow | undefined;
  /** The per-agent revenue and cost ledger (`agent_ledger` table). */
  private readonly ledger: AgentLedger;
  /** The reconciliation reports (`reports` table). */
  private readonly reports: ReportStore;
  /** The card job's money events kept for the HCS audit trail (`card_events` table). */
  private readonly cardEvents: CardEventLog;
  /**
   * Governed mode: one job per seller from the guarantor's check through that job's first lock attempt, so the next
   * job's check reads the position after the previous lock (in-process: nothing is held across a restart).
   */
  private readonly sellerTurn = keyedTurns();
  /** Which job holds each seller's turn now, so that job's own nested steps (a failure path after a decline) run inside it. */
  private readonly sellerHeldBy = new Map<string, string>();
  /** The job the sweep is running now: its steps never wait for a seller's turn (see `withSeller`). */
  private sweeping: string | undefined;
  /** Counts job creations, so each creation's seller turn has its own holder id (`withSeller` re-entry is by id). */
  private creations = 0;
  /** How many sweeps in a row left each job for its seller's busy turn (in memory). */
  private readonly sellerSkips = new Map<string, number>();

  constructor(private readonly d: JobServiceDeps) {
    this.bootedAt = d.now();
    this.ledger = new AgentLedger(d.store.db);
    this.reports = new ReportStore(d.store.db);
    this.cardEvents = new CardEventLog(d.store.db);
    if (d.governed) {
      if (!d.stake) throw new Error("governed mode needs the stack's StakeVaultV2 as the stake port");
      this.gov = new GovernedFlow(d.governed, {
        now: () => d.now(),
        guarantor: d.credit.guarantor,
        put: (job) => d.store.put(job),
        audit: (type, job, fields) => this.audit({ type, jobId: job.id, at: d.now(), fields }),
        log: (line, fields) => d.log?.(line, fields),
        advance: (job, events, patch) => this.advance(job, events, patch),
        recordError: (job, stage, err) => this.recordError(job, stage, err),
        fail: (job, event, failure, detail) => this.fail(job, event, failure, detail),
        stake: d.stake,
        promised: (job) => this.promised(job),
        dispute: (pi) => d.stripe.dispute(pi),
      });
    }
  }

  /**
   * `client` is the caller's address (the HTTP layer passes `req.ip`): at most `maxUnpaidPerClient` of its jobs may be
   * `requested` at once. Only its SHA-256 is stored.
   */
  async createJob(i: { agentId: string; brief: string; maxTipCents: number; client?: string }): Promise<{ jobId: string; token: string; checkoutUrl: string }> {
    const agent = this.d.config.agents.find((a) => a.id === i.agentId);
    if (!agent) throw new JobError("UNKNOWN_AGENT", 404, `unknown agent ${i.agentId}`);
    const operator = this.d.operators.get(agent.operatorId);
    const refused = this.operatorRefusal(operator);
    if (refused === "OPERATOR_SUSPENDED") throw new JobError(refused, 409, `the agent's operator is suspended`);
    if (refused) throw new JobError(refused, 503, `the agent's operator cannot take jobs now`);
    const seller = operator!.seller!;
    const brief = typeof i.brief === "string" ? i.brief.trim() : "";
    if (brief.length < 10 || brief.length > 2_000) throw new JobError("BAD_BRIEF", 400, "brief must be 10..2000 characters");
    // An agent that reads web pages cannot do a job without a link: refuse it before any card hold.
    if (agent.needsLink && !/https?:\/\/[^\s<>]+\.[^\s<>]+/i.test(brief)) throw new JobError("BAD_BRIEF", 400, `${agent.name} needs a link (https://…) in the brief`);
    if (!Number.isSafeInteger(i.maxTipCents)) throw new JobError("BAD_TIP", 400, "maxTipCents must be an integer");
    const terms = checkJobTerms({ priceCents: BigInt(agent.priceCents), maxTipCents: BigInt(i.maxTipCents) });
    if (!terms.ok) throw new JobError(terms.code, 400, `job terms refused: ${terms.code}`);
    if (this.d.stake) {
      let refusal: StakeRefusal | undefined;
      try {
        refusal = await this.stakeRefusalFor(seller, centsToUsdc(BigInt(agent.priceCents)));
      } catch (err) {
        this.d.log?.("card job: stake position read failed", { agentId: agent.id, error: errorMessage(err) });
        throw new JobError("STAKE_UNAVAILABLE", 503, "the stake vault cannot be read now; try again shortly");
      }
      if (refusal) throw new JobError(refusal, 409, `the agent's operator cannot take a job now: ${refusal}`);
    }
    if (this.gov) {
      try {
        await this.gov.requireOpen();
      } catch (err) {
        if (err instanceof JobError) throw err;
        this.d.log?.("card job: card stack pause read failed", { agentId: agent.id, error: errorMessage(err) });
        throw new JobError("STAKE_UNAVAILABLE", 503, "the card stack cannot be read now; try again shortly");
      }
    }

    const gov = this.gov;
    // Financing-only mode: the stake check and the job's first write run in the seller's turn, so a job created at the
    // same moment counts this one's coming lock.
    const job = gov?.financingOnly
      ? await this.withSeller({ id: `create:${++this.creations}`, seller } as Job, async () => {
          let under: StakeRefusal | undefined;
          try {
            under = await gov.underStaked(seller, centsToUsdc(BigInt(agent.priceCents)));
          } catch (err) {
            this.d.log?.("card job: stake position read failed", { agentId: agent.id, error: errorMessage(err) });
            throw new JobError("STAKE_UNAVAILABLE", 503, "the stake vault cannot be read now; try again shortly");
          }
          if (under) throw new JobError(under, 409, "the agent's operator has too little free stake to back this job's advance");
          return this.storeNewJob(agent, seller, brief, i);
        })
      : this.storeNewJob(agent, seller, brief, i);
    const base = this.d.config.publicUrl.replace(/\/+$/, "");
    const checkout = await this.d.stripe.createCheckout({
      jobId: job.id,
      amountCents: agent.priceCents + i.maxTipCents,
      description: `${agent.name} job ${job.id}`,
      successUrl: `${base}/hire/${job.id}?token=${job.token}`,
      cancelUrl: `${base}/hire?cancelled=${job.id}`,
    });
    const stored = this.d.store.get(job.id)!;
    stored.checkoutSessionId = checkout.sessionId;
    this.d.store.put(stored);
    return { jobId: job.id, token: job.token, checkoutUrl: checkout.url };
  }

  /** A new job's first write (no await, so the unpaid count sees every other creation); returns its id and the customer token. */
  private storeNewJob(agent: AgentOffer, seller: Address, brief: string, i: { maxTipCents: number; client?: string }): { id: string; token: string } {
    const clientRef = i.client ? sha256(i.client).toString("hex") : undefined;
    if (clientRef && this.d.store.countRequestedByClient(clientRef) >= this.d.config.maxUnpaidPerClient) {
      throw new JobError("TOO_MANY_UNPAID", 429, `at most ${this.d.config.maxUnpaidPerClient} unpaid jobs per client; pay or wait for one to expire`);
    }
    const id = `job_${this.d.randomBytes(8).toString("hex")}`;
    const token = this.d.randomBytes(32).toString("hex");
    const now = this.d.now();
    const job: Job = {
      id,
      agentId: agent.id,
      operatorId: agent.operatorId,
      seller,
      worker: agent.worker,
      maxDurationSec: agent.maxDurationSec,
      brief,
      criteria: agent.criteria,
      priceCents: agent.priceCents,
      maxTipCents: i.maxTipCents,
      state: "requested",
      tokenHash: sha256(token).toString("hex"),
      createdAt: now,
      ...(clientRef ? { clientRef } : {}),
      history: [{ at: now, event: "created" }],
    };
    this.d.store.put(job);
    return { id, token };
  }

  /**
   * Handles a verified webhook event once: the event is marked seen only after its handling succeeded. A confirmed hold
   * is stored as `held` and financed afterwards on the job's queue (`financeLater`), so the webhook answers without
   * waiting for the chain.
   */
  async onCardEvent(event: CardEvent): Promise<void> {
    if (event.type === "ignored") return;
    await this.serial(`event:${event.id}`, async () => {
      if (this.d.store.seenEvent(event.id)) return;
      await this.handle(event);
      this.d.store.markEvent(event.id);
    });
  }

  /** Resolves once no background work (financing after a webhook, and the worker start that follows) is pending. */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  /**
   * The agent's delivery: stored, evaluated, then passed or failed (an evaluator error propagates; sweep retries).
   * Governed mode: the delivery carries the seller's `Delivery` signature: an external operator's (`external`) must
   * send `deliverySignature`, the service's own worker path is signed by the operator's seller key; the evaluators'
   * quorum then judges it.
   */
  async deliver(jobId: string, text: string, o: { deliverySignature?: Hex; external?: boolean; preview?: string } = {}): Promise<Job> {
    return this.serial(jobId, async () => {
      const job = this.load(jobId);
      if (job.state !== "financed") throw new JobError("BAD_STATE", 409, `job is ${job.state}, not financed`);
      const now = this.d.now();
      if (now > job.deadline!) {
        await this.fail(job, "deadlinePassed", "DEADLINE_PASSED");
        throw new JobError("DEADLINE_PASSED", 409, "the job's deadline has passed");
      }
      const signature = this.gov ? await this.gov.deliverySignature(job, text, o.deliverySignature, o.external === true) : undefined;
      const preview = o.preview?.trim() || previewOf(text);
      this.advance(job, "delivered", { deliverable: { text, hash: keccak256(toHex(text)), deliveredAt: now, preview }, ...(signature ? { deliverySignature: signature } : {}) });
      await this.evaluateDelivery(job);
      return job;
    });
  }

  /** The customer accepts a passed job (rating 1..5, or null for no tip); the hold is then captured. */
  async accept(jobId: string, rating: number | null): Promise<Job> {
    if (rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) {
      throw new JobError("BAD_RATING", 400, "rating must be null or an integer 1..5");
    }
    return this.serial(jobId, async () => {
      const job = this.load(jobId);
      if (job.state !== "passed") throw new JobError("BAD_STATE", 409, `job is ${job.state}, not passed`);
      if (this.gov) await this.gov.requireAcceptable(job);
      if (job.state !== "passed") throw new JobError("BAD_STATE", 409, `job is ${job.state}, not passed`);
      this.advance(job, "accepted", { rating });
      await this.capturePath(job);
      return job;
    });
  }

  /** Resumes every job a crash, an outage or the clock left mid-way. One job's error does not stop the sweep. */
  async sweep(): Promise<void> {
    if (this.d.recheckOperators) {
      try {
        await this.d.recheckOperators();
      } catch (err) {
        this.d.log?.("card sweep: operator recheck failed", { error: errorMessage(err) });
      }
    }
    if (this.gov) {
      try {
        await this.gov.claimBonds();
      } catch (err) {
        this.d.log?.("card sweep: claiming the relayer's dispute bonds failed", { error: errorMessage(err) });
      }
    }
    // Jobs a busy seller turn made the sweep leave go first.
    const listedJobs = this.d.store.list().sort((a, b) => (this.sellerSkips.get(b.id) ?? 0) - (this.sellerSkips.get(a.id) ?? 0));
    for (const listed of listedJobs) {
      const tipPending = !this.gov && listed.state === "settled" && !listed.tip;
      const governedPending = this.gov?.pending(listed) ?? false;
      if (!tipPending && !governedPending && !this.lookupPending(listed) && isJobTerminal(listed.state, BigInt(listed.fundedUsdc ?? "0"))) continue;
      // A job being worked on by another path (a webhook, a request) is left to it; a step needing a seller turn held
      // elsewhere throws `SellerBusy` (see `withSeller`): the sweep never waits on either.
      if (this.queues.has(listed.id)) continue;
      try {
        await this.serial(listed.id, async () => {
          this.sweeping = listed.id;
          try {
            await this.resume(listed.id);
          } finally {
            this.sweeping = undefined;
          }
        });
        this.sellerSkips.delete(listed.id);
        await this.startWorker(listed.id);
      } catch (err) {
        if (err instanceof SellerBusy) this.sellerSkips.set(listed.id, (this.sellerSkips.get(listed.id) ?? 0) + 1);
        else this.d.log?.("card sweep: job failed", { jobId: listed.id, error: errorMessage(err) });
      }
    }
    try {
      await this.ledgerStep();
    } catch (err) {
      this.d.log?.("card sweep: agent ledger step failed", { error: errorMessage(err) });
    }
    try {
      await this.publishCardEvents();
    } catch (err) {
      this.d.log?.("card sweep: publishing card events failed", { error: redact(errorMessage(err)) });
    }
    try {
      await this.reconcileStep();
    } catch (err) {
      this.d.log?.("card sweep: reconciliation failed", { error: errorMessage(err) });
    }
  }

  /**
   * The sweep's reconciliation: a report once every `RECONCILE_EVERY_SEC` (the first sweep after a start writes one
   * when the last is older), and every stored report not yet on HCS is published.
   */
  private async reconcileStep(): Promise<void> {
    const deps = { reports: this.reports, now: () => this.d.now(), ...(this.d.hcs ? { hcs: this.d.hcs } : {}), ...(this.d.log ? { log: this.d.log } : {}) };
    if (!this.d.reconcile || !reconcileDue(this.reports, this.d.now())) return publishReports(deps);
    await runReconciliation({ ...deps, reads: this.d.reconcile, jobs: () => this.d.store.list(), now: () => this.d.now(), ...(this.d.audit ? { audit: this.d.audit } : {}) });
  }

  /** The latest reconciliation report with its digest and HCS message (`GET /audit/reserves`); `NOT_FOUND` before the first. */
  latestReport(): ReconReport & { digest: Hex; hcs?: { sequenceNumber: number; txId: string } } {
    const latest = this.reports.latest();
    if (!latest) throw new JobError("NOT_FOUND", 404, "no reconciliation report yet");
    return { ...latest.report, digest: latest.digest, ...(latest.hcs ? { hcs: latest.hcs } : {}) };
  }

  /**
   * Every audit line goes to the audit port; with `CARD_HCS_TOPIC_ID`, a money event is also kept once per job and
   * event for the HCS audit trail (`hcsEvents.ts`). Keeping it never fails the step that audited.
   */
  private audit(e: { type: string; jobId: string; at: number; fields: Record<string, unknown> }): void {
    this.d.audit?.(e);
    if (!this.d.hcs) return;
    try {
      const m = cardEventMessage(e, this.d.store.get(e.jobId));
      if (m) this.cardEvents.put(m);
    } catch (err) {
      this.d.log?.("card: keeping a money event for HCS failed", { jobId: e.jobId, type: e.type, error: redact(errorMessage(err)) });
    }
  }

  /** Publishes the kept money events not yet on HCS, oldest first, each at most once; stops at the first failure. */
  private async publishCardEvents(): Promise<void> {
    const hcs = this.d.hcs;
    if (!hcs) return;
    for (const { key, message, pendingAt } of this.cardEvents.unpublished(CARD_EVENTS_PER_SWEEP)) {
      try {
        await publishOnce({
          hcs,
          pendingAt,
          now: this.d.now(),
          message,
          match: { type: message.type, key: "key", value: key },
          markPending: (at) => this.cardEvents.markPending(key, at),
          markPublished: (r) => this.cardEvents.markPublished(key, r, this.d.now()),
        });
      } catch (err) {
        this.d.log?.("card: HCS publish of a money event failed; the next sweep tries again", { key, error: redact(errorMessage(err)) });
        return;
      }
    }
  }

  /**
   * A worker reports an x402 purchase for a job (`researchWorker`'s `onPurchase`): kept once per spend id; a later
   * report of the same spend (the commit after a paid, uncommitted purchase) adds its merchant and amount.
   */
  async recordPurchase(jobId: string, p: PurchaseRecord): Promise<void> {
    await this.serial(jobId, async () => {
      const job = this.load(jobId);
      const purchases = job.purchases ?? [];
      const known = purchases.find((q) => q.spendId.toLowerCase() === p.spendId.toLowerCase());
      if (known) {
        if (known.merchant !== undefined && known.amountUsdc !== undefined) return;
        if (p.merchant !== undefined) known.merchant = p.merchant;
        if (p.amountUsdc !== undefined) known.amountUsdc = p.amountUsdc;
      } else {
        purchases.push({ spendId: p.spendId, txId: p.txId, ...(p.merchant !== undefined ? { merchant: p.merchant } : {}), ...(p.amountUsdc !== undefined ? { amountUsdc: p.amountUsdc } : {}), at: this.d.now() });
      }
      job.purchases = purchases;
      this.d.store.put(job);
    });
  }

  /** The agent's ledger (`AgentLedgerView`); `NOT_FOUND` for an agent neither in the catalogue nor in the ledger. */
  agentLedger(agentId: string): AgentLedgerView {
    const entries = this.ledger.entries(agentId);
    if (entries.length === 0 && !this.d.config.agents.some((a) => a.id === agentId)) throw new JobError("NOT_FOUND", 404, `no agent ${agentId}`);
    return {
      agentId,
      entries: entries.map((e) => {
        const hcs = this.ledger.hcsOf(e.entryId);
        return { ...e, digest: entryDigest(e), ...(hcs ? { hcs } : {}) };
      }),
      totals: ledgerTotals(entries),
    };
  }

  /**
   * The sweep's ledger step: every finished job without an entry gets one (stored once, with an `agent_ledger_entry`
   * audit line), then every entry not yet on HCS is published; a failed publish is tried again by the next sweep.
   */
  private async ledgerStep(): Promise<void> {
    for (const job of this.d.store.list()) {
      const operatorId = this.operatorIdOf(job) ?? "unknown";
      if (!this.ledger.has(job.id)) {
        const entry = agentLedgerEntry(job, { governed: this.gov !== undefined, operatorId });
        if (entry) this.storeLedgerEntry(entry);
      }
      if (job.chargeback?.status === "lost" && !this.ledger.has(`${job.id}:chargeback`)) {
        const entry = chargebackLedgerEntry(job, { operatorId });
        if (entry) this.storeLedgerEntry(entry);
      }
    }
    const hcs = this.d.hcs;
    if (!hcs) return;
    for (const { entry, digest, pendingAt } of this.ledger.unpublished().slice(0, LEDGER_PUBLISH_PER_SWEEP)) {
      try {
        await publishOnce({
          hcs,
          pendingAt,
          now: this.d.now(),
          message: ledgerHcsMessage(entry, digest, new Date(this.d.now() * 1000).toISOString()),
          match: { type: "agent_ledger_entry", key: "entryId", value: entry.entryId },
          markPending: (at) => this.ledger.markPending(entry.entryId, at),
          markPublished: (r) => this.ledger.markPublished(entry.entryId, r),
        });
      } catch (err) {
        this.d.log?.("card ledger: HCS publish failed; the next sweep tries again", { entryId: entry.entryId, error: redact(errorMessage(err)) });
        return;
      }
    }
  }

  private storeLedgerEntry(entry: AgentLedgerEntry): void {
    if (!this.ledger.put(entry)) return;
    const { agentId, operatorId, outcome, revenueUsdc, costsUsdc, netUsdc } = entry;
    this.audit({ type: "agent_ledger_entry", jobId: entry.jobId, at: this.d.now(), fields: { entryId: entry.entryId, agentId, operatorId, outcome, revenueUsdc, costsUsdc, netUsdc, digest: entryDigest(entry) } });
  }

  view(jobId: string): PublicJob {
    const j = this.d.store.get(jobId);
    if (!j) throw new JobError("NOT_FOUND", 404, `no job ${jobId}`);
    const out: PublicJob = {
      id: j.id,
      agentId: j.agentId,
      state: j.state,
      priceCents: j.priceCents,
      maxTipCents: j.maxTipCents,
      createdAt: j.createdAt,
      history: j.history.map((e) => ({ event: e.event, at: e.at })),
    };
    if (j.deadline !== undefined) out.deadline = j.deadline;
    if (j.acceptBy !== undefined) out.acceptBy = j.acceptBy;
    if (j.evaluation) out.evaluation = { verdict: j.evaluation.verdict, checks: j.evaluation.checks };
    if (j.rating !== undefined) out.rating = j.rating;
    if (j.capturedCents !== undefined) out.capturedCents = j.capturedCents;
    if (j.failure !== undefined) out.failure = j.failure;
    if (j.disputed !== undefined) out.disputed = j.disputed;
    if (j.capturedCents !== undefined) out.tipCents = Math.max(0, j.capturedCents - j.priceCents);
    if (j.tip) out.tipSplit = { ...j.tip };
    if (j.deliverable && (SHOWS_DELIVERABLE.has(j.state) || j.rejected)) out.deliverable = deliverableView(j.deliverable, isDeliverableUnlocked(j.state));
    if (j.cardFingerprint) out.customerRecord = cardRecord(this.customerRecord(j.cardFingerprint));
    if (j.stakeLock) out.stakeLock = { amountUsdc: j.stakeLock.amountUsdc, ...(j.stakeLock.tx ? { tx: j.stakeLock.tx } : {}) };
    if (this.d.stake && j.state === "covered" && j.cover) {
      const { owedUsdc, fromStake, fromReserve, lenderLoss, fromGuarantor, repayTx } = j.cover;
      out.cover = { owedUsdc, fromStake, fromReserve, lenderLoss, ...(fromGuarantor ? { fromGuarantor } : {}), ...(repayTx ? { tx: repayTx } : {}) };
    }
    return Object.assign(out, governedView(j));
  }

  /** The public audit view of a job (`AuditJob`). */
  auditView(jobId: string): AuditJob {
    const j = this.load(jobId);
    const txs: AuditJob["txs"] = {};
    if (j.financeTx) txs.finance = j.financeTx;
    if (j.stakeLock?.tx) txs.lock = j.stakeLock.tx;
    if (j.stakeLock?.releaseTx) txs.release = j.stakeLock.releaseTx;
    if (j.cover?.repayTx) txs.cover = j.cover.repayTx;
    if (j.repayTx) txs.repay = j.repayTx;
    if (j.tipTx) txs.tip = j.tipTx;
    const out: AuditJob = {
      id: j.id,
      agentId: j.agentId,
      state: j.state,
      createdAt: j.createdAt,
      history: j.history.map((e) => ({ event: e.event, at: e.at })),
      priceCents: j.priceCents,
      txs,
    };
    if (j.capturedCents !== undefined) out.capturedCents = j.capturedCents;
    if (j.tip) out.tipSplit = { ...j.tip };
    if (j.paymentIntentId) out.holdHash = holdRef(j.paymentIntentId);
    if (j.receivableId) out.receivableId = j.receivableId;
    if (j.fundedUsdc !== undefined) out.fundedUsdc = j.fundedUsdc;
    if (j.evaluation) out.evaluation = { verdict: j.evaluation.verdict, checks: j.evaluation.checks.map((c) => ({ name: c.name, ok: c.ok })) };
    if (j.cover) {
      const { owedUsdc, fromStake, fromReserve, lenderLoss, fromGuarantor } = j.cover;
      out.cover = { owedUsdc, fromStake, fromReserve, lenderLoss, ...(fromGuarantor ? { fromGuarantor } : {}) };
    }
    if (j.failure !== undefined) out.failure = j.failure;
    const hcs = this.cardEvents.forJob(j.id);
    if (hcs.length > 0) out.hcs = hcs;
    return Object.assign(out, governedView(j));
  }

  /** Governed mode: the card stack's contract addresses (`GET /audit/stack`); `NOT_GOVERNED` otherwise. */
  auditStack(): NonNullable<GovernedDeps["stack"]> & { verdictsRequired?: false; lockBufferBps?: string; withdrawHoldSec?: number } {
    if (!this.d.governed) throw new JobError("NOT_GOVERNED", 404, "the card stack exists in governed mode only");
    const f = this.d.governed.financingOnly;
    return { ...this.d.governed.stack, ...(f ? { verdictsRequired: false as const, lockBufferBps: f.lockBufferBps.toString(), withdrawHoldSec: f.withdrawHoldSec } : {}) };
  }

  /**
   * Financing-only mode, `POST /jobs/:id/reject`: the customer rejects a `passed` job instead of accepting it. It fails
   * `CUSTOMER_REJECTED` (engine event `customerRejected`) and takes the failure path: the hold is cancelled and voided,
   * and the vault covers the lenders from the operator's stake. `VERDICTS_ON` in the other modes.
   */
  async reject(jobId: string): Promise<PublicJob> {
    if (!this.gov?.financingOnly) throw new JobError("VERDICTS_ON", 404, "rejection exists in financing-only mode only; this stack judges deliveries");
    await this.serial(jobId, async () => {
      const job = this.load(jobId);
      if (job.failure === "CUSTOMER_REJECTED") return; // a repeated reject: the job's view, as for the first
      if (job.state !== "passed") throw new JobError("BAD_STATE", 409, `job is ${job.state}, not passed`);
      if (job.acceptBy !== undefined && this.d.now() > job.acceptBy) throw new JobError("ACCEPT_WINDOW_CLOSED", 409, "the accept window has closed: the job counts as accepted");
      this.advance(job, "customerRejected", { failure: "CUSTOMER_REJECTED", rejected: { at: this.d.now() } });
      await this.failurePath(job);
    });
    return this.view(jobId);
  }

  // --- admin operations (the HTTP layer gates them behind CARD_ADMIN_TOKEN) ---

  /** Every job, or those in `state`, as full records without the token hash. */
  adminJobs(state?: JobState): AdminJob[] {
    return this.d.store.list(state ? { state } : {}).map(withoutTokenHash);
  }

  /** Job counts per state, the off-chain ledger and, in vault mode, each catalogue operator's vault position. */
  async summary(): Promise<AdminSummary> {
    const out: AdminSummary = { jobs: this.d.store.countByState(), ledger: this.d.reserve.balances() };
    const stake = this.d.stake;
    if (!stake) return out;
    const known = this.d.operators.list().filter((o): o is OperatorView & { seller: Address } => o.seller !== undefined);
    const operators = await Promise.all(
      known.map(async ({ id, seller }) => {
        const o = { operatorId: id, operator: seller, agents: this.d.config.agents.filter((a) => a.operatorId === id).map((a) => a.id) };
        try {
          const p = await stake.position(o.operator);
          return { ...o, stakeUsdc: p.stake.toString(), freeUsdc: p.free.toString(), debtUsdc: p.debt.toString(), locks: p.locks };
        } catch (err) {
          return { ...o, error: errorMessage(err) };
        }
      }),
    );
    out.vault = { minLockUsdc: stake.minLock.toString(), operators };
    if (this.d.governed) {
      try {
        const v = await this.d.governed.settlement.summary();
        out.settlement = {
          availableUsdc: v.available.toString(),
          outstandingUsdc: v.outstanding.toString(),
          revenueUsdc: v.revenue.toString(),
          feeBps: v.feeBps.toString(),
          maxPerSettleUsdc: v.maxPerSettle.toString(),
          maxOutstandingUsdc: v.maxOutstanding.toString(),
        };
      } catch (err) {
        out.settlement = { error: errorMessage(err) };
      }
    }
    return out;
  }

  /**
   * Vault mode: an operator fixed the cause of a halted cover (`coverHalted`). Removes the halt and the revert count so
   * the sweep covers again; `coverEarlier` stays, so a cover that landed late still resolves the job. Recorded as a
   * `cover_halt_cleared` history entry and audit line. `BAD_STATE` when the job is not halted.
   */
  async clearCoverHalt(jobId: string): Promise<AdminJob> {
    return this.serial(jobId, async () => {
      const job = this.load(jobId);
      const reason = job.coverHalted;
      if (reason === undefined) throw new JobError("BAD_STATE", 409, `job ${jobId} has no halted cover`);
      const at = this.d.now();
      delete job.coverHalted;
      delete job.coverReverts;
      job.history.push({ at, event: "cover_halt_cleared", detail: `was: ${reason}` });
      this.d.store.put(job);
      this.audit({ type: "cover_halt_cleared", jobId, at, fields: { receivableId: job.receivableId, reason } });
      return withoutTokenHash(job);
    });
  }

  // --- operators ---

  /** The hireable agents: those whose operator is active and usable in this process (`GET /agents`). */
  catalogue(): AgentOffer[] {
    return this.d.config.agents.filter((a) => this.operatorRefusal(this.d.operators.get(a.operatorId)) === undefined);
  }

  /** Every operator, without its token (admin). */
  adminOperators(): OperatorView[] {
    return this.d.operators.list();
  }

  /** Suspends or activates an operator (admin). A suspended operator's jobs in flight finish normally. */
  setOperatorStatus(id: string, status: OperatorStatus): OperatorView {
    const out = this.d.operators.setStatus(id, status);
    if (!out) throw new JobError("NOT_FOUND", 404, `no operator ${id}`);
    this.d.log?.(`card operator ${status === "suspended" ? "suspended" : "activated"}`, { operatorId: id });
    return out;
  }

  /** The operator holding this token (`GET /operator/jobs`), compared in constant time; also while it is suspended. */
  operatorByToken(token: string): OperatorView | undefined {
    return this.d.operators.byToken(token);
  }

  /** The operator's jobs, oldest first (`OperatorJob`). */
  operatorJobs(operatorId: string): OperatorJob[] {
    return this.d.store
      .list()
      .filter((j) => this.operatorIdOf(j) === operatorId)
      .map((j) => {
        const out: OperatorJob = {
          id: j.id,
          agentId: j.agentId,
          state: j.state,
          createdAt: j.createdAt,
          priceCents: j.priceCents,
          maxTipCents: j.maxTipCents,
          brief: j.brief,
          criteria: j.criteria,
        };
        if (j.deadline !== undefined) out.deadline = j.deadline;
        if (j.acceptBy !== undefined) out.acceptBy = j.acceptBy;
        if (j.capturedCents !== undefined) out.capturedCents = j.capturedCents;
        if (j.fundedUsdc !== undefined) out.fundedUsdc = j.fundedUsdc;
        if (j.failure !== undefined) out.failure = j.failure;
        if (j.cardFingerprint) out.customer = cardRecord(this.customerRecord(j.cardFingerprint));
        return out;
      });
  }

  /** A card's record from every job it paid for (`customerRecordOf`). */
  customerRecord(fingerprint: string): CustomerRecord {
    return customerRecordOf(this.d.store.byFingerprint(fingerprint).map((j) => {
      const outcome = outcomeOf(j);
      return { at: j.createdAt, chargeback: j.chargeback !== undefined, ...(outcome ? { outcome } : {}) };
    }));
  }

  /** An agent's own record: how its customers decided its jobs. */
  agentRecord(agentId: string): AgentRecord {
    const outcomes = this.d.store.list().filter((j) => j.agentId === agentId).map(outcomeOf);
    const accepted = outcomes.filter((o) => o === "accepted").length;
    const rejected = outcomes.filter((o) => o === "rejected").length;
    return { decided: accepted + rejected, accepted, rejected };
  }

  /** The rules that apply to `agentId`'s next hold: the operator's own (`setAgentRules`), else the configuration's, else none. */
  agentRules(agentId: string): CustomerRules {
    const stored = this.d.store.db.agentRules(agentId) as CustomerRules | undefined;
    return stored ?? this.d.config.agents.find((a) => a.id === agentId)?.customerRules ?? {};
  }

  /** The operator sets the rules for one of its own agents (`NOT_FOUND` for any other); `{}` welcomes everyone. */
  setAgentRules(operatorId: string, agentId: string, rules: CustomerRules): CustomerRules {
    const agent = this.d.config.agents.find((a) => a.id === agentId);
    if (!agent || agent.operatorId !== operatorId) throw new JobError("NOT_FOUND", 404, `operator ${operatorId} has no agent ${agentId}`);
    this.d.store.db.setAgentRules(agentId, rules, this.d.now());
    this.audit({ type: "agent_rules_set", jobId: "", at: this.d.now(), fields: { operatorId, agentId, rules } });
    return this.agentRules(agentId);
  }

  /** `GET /operator/agents`: the operator's own agents, each with its rules and its record. */
  operatorAgents(operatorId: string): { agentId: string; name: string; priceCents: number; rules: CustomerRules; record: AgentRecord }[] {
    return this.d.config.agents
      .filter((a) => a.operatorId === operatorId)
      .map((a) => ({ agentId: a.id, name: a.name, priceCents: a.priceCents, rules: this.agentRules(a.id), record: this.agentRecord(a.id) }));
  }

  /** `GET /operator/agents/:id/rules`: the rules that apply to one of the operator's own agents. */
  operatorAgentRules(operatorId: string, agentId: string): CustomerRules {
    const agent = this.d.config.agents.find((a) => a.id === agentId);
    if (!agent || agent.operatorId !== operatorId) throw new JobError("NOT_FOUND", 404, `operator ${operatorId} has no agent ${agentId}`);
    return this.agentRules(agentId);
  }

  /**
   * The operator's own stake (`GET /operator/stake`): its vault position, read once, and for each of its agents the
   * refusal a hire would meet now (`stakeRefusal`, then in financing-only mode `underStaked`, which counts the coming
   * locks of its funded jobs). `NO_VAULT` (404) without a stake vault, `NO_SELLER` (404) when the operator's seller
   * address is not recorded yet, `STAKE_UNAVAILABLE` (503) when the vault cannot be read.
   */
  async operatorStake(operatorId: string): Promise<OperatorStake> {
    const stake = this.d.stake;
    if (!stake) throw new JobError("NO_VAULT", 404, "this service runs without a stake vault");
    const seller = this.d.operators.get(operatorId)?.seller;
    if (!seller) throw new JobError("NO_SELLER", 404, "the operator's seller address is not recorded yet, so it has no stake position");
    const f = this.d.governed?.financingOnly;
    let p: StakePosition;
    const agents: OperatorStake["agents"] = [];
    try {
      p = await stake.position(seller);
      for (const a of this.d.config.agents.filter((x) => x.operatorId === operatorId)) {
        const price = centsToUsdc(BigInt(a.priceCents));
        const refusal = stakeRefusal(p, stake.minLock, this.gov ? price : undefined) ?? (await this.gov?.underStaked(seller, price, p));
        agents.push({
          agentId: a.id,
          priceCents: a.priceCents,
          ...(f ? { requiredFreeUsdc: requiredStake(price, BigInt(MAX_ADVANCE_BPS), f.lockBufferBps).toString() } : {}),
          ...(refusal ? { refusal } : {}),
        });
      }
    } catch (err) {
      this.d.log?.("card operator: stake position read failed", { operatorId, error: errorMessage(err) });
      throw new JobError("STAKE_UNAVAILABLE", 503, "the stake vault cannot be read now; try again shortly");
    }
    const out: OperatorStake = {
      operatorId,
      operator: seller,
      minLockUsdc: stake.minLock.toString(),
      stakeUsdc: p.stake.toString(),
      freeUsdc: p.free.toString(),
      debtUsdc: p.debt.toString(),
      locks: p.locks,
      agents,
    };
    if (p.frozen !== undefined) out.frozenUsdc = p.frozen.toString();
    if (p.allowance !== undefined) out.allowanceUsdc = p.allowance.toString();
    if (p.withdrawRequest) out.withdrawRequest = { amountUsdc: p.withdrawRequest.amount.toString(), availableAt: Number(p.withdrawRequest.availableAt) };
    if (f) Object.assign(out, { lockBufferBps: f.lockBufferBps.toString(), withdrawHoldSec: f.withdrawHoldSec });
    return out;
  }

  /**
   * Whether `token` may deliver for the job: its operator's token (for any of the operator's agents, also while it is
   * suspended), or the legacy `operatorToken` of the job's agent. Both are compared in constant time, also for an
   * unknown job, so the failures cost the same.
   */
  checkOperatorToken(jobId: string, token: string): boolean {
    if (typeof token !== "string") return false;
    const job = this.d.store.get(jobId);
    // A legacy agent token only while that agent still belongs to the job's operator (agent ids can move between operators).
    const agent = job ? this.d.config.agents.find((a) => a.id === job.agentId) : undefined;
    const legacy = job && agent && agent.operatorId === this.operatorIdOf(job) ? agent.operatorToken : undefined;
    const legacyOk = timingSafeEqual(sha256(token), sha256(legacy ?? ""));
    const byToken = this.d.operators.byToken(token);
    const operatorOk = job !== undefined && byToken !== undefined && byToken.id === this.operatorIdOf(job);
    return token.length > 0 && job !== undefined && ((legacy !== undefined && legacyOk) || operatorOk);
  }

  /** Why an operator takes no new job now; undefined when it can. */
  private operatorRefusal(op: OperatorView | undefined): "OPERATOR_SUSPENDED" | "OPERATOR_UNAVAILABLE" | undefined {
    if (op?.status === "suspended") return "OPERATOR_SUSPENDED";
    if (!op || !op.usable || !op.seller) return "OPERATOR_UNAVAILABLE";
    return undefined;
  }

  /** The job's operator: recorded on the job, or for a record from before operators, the one whose seller it names. */
  private operatorIdOf(job: Job): string | undefined {
    return job.operatorId ?? this.d.operators.bySeller(job.seller)?.id;
  }

  /** Constant-time comparison of `sha256(token)` with the stored hash. */
  checkToken(jobId: string, token: string): boolean {
    const stored = this.d.store.get(jobId)?.tokenHash;
    if (typeof token !== "string" || !stored || !/^[0-9a-f]{64}$/.test(stored)) return false;
    return timingSafeEqual(sha256(token), Buffer.from(stored, "hex"));
  }

  // --- webhook handling (each runs inside the job's queue) ---

  private async handle(event: Exclude<CardEvent, { type: "ignored" }>): Promise<void> {
    if (event.type === "hold_placed") {
      const jobId = event.jobId;
      if (jobId) await this.serial(jobId, () => this.onHoldPlaced(jobId, event.paymentIntentId));
      return;
    }
    // By job id when the event has one: inside the job's queue an in-flight hold_placed has stored the payment intent.
    const jobId = (event.type === "hold_canceled" ? event.jobId : undefined) ?? this.d.store.byPaymentIntent(event.paymentIntentId)?.id;
    if (!jobId) return;
    await this.serial(jobId, async () => {
      const job = this.d.store.get(jobId);
      if (!job || job.paymentIntentId !== event.paymentIntentId) return;
      if (event.type === "hold_canceled") {
        if (!HOLD_LOSABLE.has(job.state)) return;
        await this.reconcileFinance(job);
        await this.fail(job, "holdLost", "HOLD_LOST");
        return;
      }
      if (event.type === "dispute_opened") job.disputed = true;
      // Governed mode, a job whose lock was registered: the chargeback goes to StakeVaultV2 (retried by the sweep).
      const onVault = this.gov !== undefined && job.stakeLock !== undefined;
      if (onVault) job.chargebackDue = true;
      this.d.store.put(job);
      this.audit({ type: event.type, jobId: job.id, at: this.d.now(), fields: { paymentIntentId: event.paymentIntentId } });
      if (onVault) await this.governedChargeback(job);
    });
  }

  /** Governed mode: records the job's chargeback on StakeVaultV2; a failure is recorded and retried by the sweep. */
  private async governedChargeback(job: Job): Promise<void> {
    try {
      // In the seller's turn: a frozen stake must never land between another job's guarantor check and its lock.
      await this.withSeller(job, () => this.gov!.chargeback(job));
    } catch (err) {
      if (err instanceof SellerBusy) throw err;
      this.recordError(job, "chargeback", err);
    }
  }

  private async onHoldPlaced(jobId: string, paymentIntentId: string): Promise<void> {
    const job = this.d.store.get(jobId);
    if (job?.state === "cancelled" && job.failure === "ABANDONED" && !job.paymentIntentId) return this.cancelLateHold(job, paymentIntentId);
    if (!job || job.state !== "requested") return;
    // An agent withdrawn from the catalogue takes no more holds; otherwise the job's own record decides its terms
    // (only a record written before the duration was kept reads the agent's).
    const agent = this.d.config.agents.find((a) => a.id === job.agentId);
    if (!agent) return this.refuse(job, paymentIntentId, ["holdFailed"], "UNKNOWN_AGENT");
    const maxDurationSec = job.maxDurationSec ?? agent.maxDurationSec;
    const operatorId = this.operatorIdOf(job);
    const operator = operatorId === undefined ? undefined : this.d.operators.get(operatorId);
    // Unchecked is not refused: the webhook fails, Stripe redelivers it, and by then the sweep has read the checks.
    if (operator?.unchecked && operator.status !== "suspended") throw new Error(`operator ${operator.id} is unchecked (${operator.unusableReason}); the hold waits for its checks`);
    const refused = this.operatorRefusal(operator);
    if (refused) return this.refuse(job, paymentIntentId, ["holdFailed"], refused);
    let hold: Awaited<ReturnType<StripePort["getHold"]>>;
    try {
      hold = await this.d.stripe.getHold(paymentIntentId);
    } catch (err) {
      if (!(err instanceof HoldNotCapturable)) throw err;
      // Lost before it was processed: nothing to finance. A cancelled hold needs no cancel; anything else is freed.
      if (err.status === "canceled") return this.advance(job, "holdFailed", { paymentIntentId, failure: "HOLD_LOST" });
      return this.refuse(job, paymentIntentId, ["holdFailed"], "HOLD_LOST");
    }
    const total = job.priceCents + job.maxTipCents;
    if (hold.amountCapturableCents !== total) return this.refuse(job, paymentIntentId, ["holdFailed"], "HOLD_AMOUNT_MISMATCH");
    if (this.d.stake) {
      const refusal = await this.stakeRefusalFor(job.seller, centsToUsdc(BigInt(job.priceCents)));
      if (refusal) return this.refuse(job, paymentIntentId, ["holdFailed"], refusal);
    }

    // No await from here until the job is stored as held: the limits see every other job's committed state.
    const open = this.d.store.openByFingerprint(hold.cardFingerprint);
    const limits = checkCustomerLimits({
      openJobs: open.length,
      openExposureCents: open.reduce((sum, j) => sum + BigInt(j.priceCents + j.maxTipCents), 0n),
      newExposureCents: BigInt(total),
    });
    if (!limits.ok) return this.refuse(job, paymentIntentId, ["holdConfirmed", "limitsExceeded"], limits.code);
    // The operator's rules for its agent, against the card's record: refused before anything is financed.
    const rules = checkCustomerRules({ record: this.customerRecord(hold.cardFingerprint), rules: this.agentRules(job.agentId), newExposureCents: BigInt(total) });
    if (!rules.ok) {
      this.d.log?.("card job: refused by the agent's customer rules", { jobId: job.id, agentId: job.agentId, code: rules.code, detail: rules.detail });
      return this.refuse(job, paymentIntentId, ["holdConfirmed", "limitsExceeded"], rules.code);
    }
    const now = this.d.now();
    const deadline = now + maxDurationSec;
    const window = checkHoldWindow({ now: BigInt(now), deadline: BigInt(deadline), captureBefore: BigInt(hold.captureBefore) });
    if (!window.ok) return this.refuse(job, paymentIntentId, ["holdConfirmed", "limitsExceeded"], window.code);

    this.advance(job, "holdConfirmed", {
      paymentIntentId,
      cardFingerprint: hold.cardFingerprint,
      captureBefore: hold.captureBefore,
      deadline,
      acceptBy: Number(window.acceptBy),
    });
    this.financeLater(job.id);
  }

  /**
   * Queues the financing of a `held` job behind the work already on its queue (the webhook handling that stored it),
   * then starts its worker. Not awaited by the webhook. A crash before it runs leaves the job `held`, and the sweep
   * finances it.
   */
  private financeLater(jobId: string): void {
    const work = this.serial(jobId, async () => {
      const job = this.d.store.get(jobId);
      if (job?.state === "held" && this.d.now() <= job.deadline!) await this.retryFinance(job);
    }).then(() => this.startWorker(jobId));
    const tracked: Promise<void> = work
      .catch((err: unknown) => this.d.log?.("card job: financing after the webhook failed; the sweep retries", { jobId, error: errorMessage(err) }))
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  /** A checkout completed after the sweep abandoned its job: the hold is cancelled so the card is not left held. */
  private async cancelLateHold(job: Job, paymentIntentId: string): Promise<void> {
    await this.d.stripe.cancel(paymentIntentId, `cancel:${job.id}`);
    const at = this.d.now();
    job.paymentIntentId = paymentIntentId;
    job.history.push({ at, event: "late_hold_cancelled" });
    this.d.store.put(job);
    this.audit({ type: "late_hold_cancelled", jobId: job.id, at, fields: { paymentIntentId } });
  }

  /** Frees the customer's funds first: if the cancel fails the job stays requested and the redelivered event retries. */
  private async refuse(job: Job, paymentIntentId: string, events: JobEvent[], failure: string): Promise<void> {
    await this.d.stripe.cancel(paymentIntentId, `cancel:${job.id}`);
    this.advance(job, events, { paymentIntentId, failure });
  }

  private financeInput(job: Job): Parameters<CreditPort["finance"]>[0] {
    const operatorId = this.operatorIdOf(job);
    if (operatorId === undefined) throw new Error(`job ${job.id}: no operator has its seller ${job.seller}`);
    return {
      jobId: job.id,
      agentId: job.agentId,
      operatorId,
      seller: job.seller,
      amountUsdc: centsToUsdc(BigInt(job.priceCents)),
      dueDate: BigInt(job.captureBefore!),
      buyerRef: holdRef(job.paymentIntentId!),
      detailsCommitment: jobCommitment(job),
    };
  }

  /**
   * The marker is persisted before the call (write-ahead), so a crash mid-call leaves a record that the receivable may
   * exist: every later path that ends the job then looks it up.
   */
  private async finance(job: Job): Promise<void> {
    const earlierUnconfirmed = job.financeUnconfirmed === true;
    job.financeUnconfirmed = true;
    this.d.store.put(job);
    let funded: Awaited<ReturnType<CreditPort["finance"]>>;
    try {
      const gov = this.gov;
      const input = this.financeInput(job);
      funded = await (gov ? this.d.credit.finance(input, { beforeConfirm: () => gov.requireAttested(job) }) : this.d.credit.finance(input));
    } catch (err) {
      if (!(err instanceof CreditDeclined)) {
        // The receivable may have been funded with only the response lost: stay held; sweep looks it up before retrying.
        this.recordError(job, "finance", err);
        return;
      }
      this.d.log?.("card job financing declined", { jobId: job.id, error: errorMessage(err) });
      // This call's decline is a definite answer; an earlier attempt's outcome is checked by a lookup first.
      if (earlierUnconfirmed) await this.reconcileFinance(job);
      else delete job.financeUnconfirmed;
      await this.fail(job, "financingFailed", "CREDIT_DECLINED", errorMessage(err));
      return;
    }
    delete job.financeUnconfirmed;
    const funding = {
      receivableId: funded.receivableId,
      fundedUsdc: funded.fundedUsdc.toString(),
      ...(funded.txHash ? { financeTx: funded.txHash } : {}),
    };
    if (!this.d.stake) {
      this.advance(job, "financed", funding);
      return;
    }
    // Vault mode: the job stays held until its stake is locked; the funding gets its own history entry meanwhile.
    const at = this.d.now();
    Object.assign(job, funding);
    job.history.push({ at, event: "funded" });
    this.d.store.put(job);
    this.audit({ type: "funded", jobId: job.id, at, fields: { receivableId: funding.receivableId, fundedUsdc: funding.fundedUsdc, ...(funded.txHash ? { txHash: funded.txHash } : {}) } });
    await this.lockAndFinance(job);
  }

  /**
   * A held job's retry: after an unconfirmed attempt, a receivable already funded is adopted instead of financing again.
   * In vault mode a job that is funded but still held only lacks its stake lock.
   */
  private async retryFinance(job: Job): Promise<void> {
    if (this.gov && !job.attestation) {
      let refused: string | undefined;
      try {
        refused = (await this.gov.attest(job)).refused;
      } catch (err) {
        this.recordError(job, "attestation", err);
        return;
      }
      if (refused) {
        // A HoldAttestor cap: no loan may stand on this hold. The customer's funds are freed first.
        await this.d.stripe.cancel(job.paymentIntentId!, `cancel:${job.id}`);
        this.advance(job, "attestationRefused", { failure: "ATTESTATION_REFUSED" }, refused);
        return;
      }
    }
    if (this.gov) return this.withSeller(job, () => this.financeAndLock(job));
    return this.financeAndLock(job);
  }

  /** `retryFinance` after the attestation: the funding (or the adoption of a funded receivable) and the first lock. */
  private async financeAndLock(job: Job): Promise<void> {
    if (this.d.stake && job.receivableId) return this.lockAndFinance(job);
    if (job.financeUnconfirmed) {
      const found = await this.lookupFinance(job);
      if (!found) return; // recorded; the next sweep tries again
      if (found.state === "funded") {
        this.adopt(job, found);
        if (this.d.stake) return this.lockAndFinance(job);
        this.advance(job, "financed");
        return;
      }
    }
    return this.finance(job);
  }

  // --- vault mode: stake locks ---

  /**
   * Vault mode: why the operator cannot take a job now (`stakeRefusal` on its vault position); undefined otherwise.
   * Governed mode also needs the operator's recapture allowance to the vault to cover the job's price.
   */
  private async stakeRefusalFor(operator: Address, priceUsdc: bigint): Promise<StakeRefusal | undefined> {
    if (!this.d.stake) return undefined;
    return stakeRefusal(await this.d.stake.position(operator), this.d.stake.minLock, this.gov ? priceUsdc : undefined);
  }

  /**
   * Vault mode: a funded job becomes `financed` (and its worker may start) only once its stake is locked, so it never
   * runs uncovered. After any failed lock (a revert or a lost receipt) the lock is read back: one for the job's
   * operator is adopted as success. A refusal fails the job like a financing failure after funding (the hold is
   * cancelled and, with no lock to cover from, the guarantor repays the advance in `vaultCover`): the vault's rules
   * read before sending, or a revert with no lock on chain, other than `LOCK_EXISTS` (a lock the read does not show
   * yet). Anything else leaves the job held for the sweep, which locks again (reading first).
   */
  private async lockAndFinance(job: Job): Promise<void> {
    try {
      await this.lockStake(job);
    } catch (err) {
      // Governed mode: a refusal after funding is retried until the deadline (a pause ends, an allowance comes back);
      // only then is the advance unwound, and an operator who caused it is suspended (`vaultCover`).
      if (this.gov && !(await this.lockFoundAfter(job, err))) return;
      if (this.gov) return this.advance(job, "financed");
      if (err instanceof StakeRefused) {
        await this.fail(job, "financingFailed", "STAKE_LOCK_FAILED", errorMessage(err));
        return;
      }
      let found: Awaited<ReturnType<StakePort["lockOf"]>>;
      try {
        found = await this.d.stake!.lockOf(job.receivableId!);
      } catch (readErr) {
        this.recordError(job, "stake lock", new Error(`${errorMessage(err)}; reading the lock back failed: ${errorMessage(readErr)}`));
        return;
      }
      if (found && sameAddress(found.operator, job.seller)) {
        this.recordLock(job, { amountUsdc: found.amount.toString() });
      } else if ((err instanceof VaultReverted || err instanceof VaultRefused) && !err.reason?.startsWith("LOCK_EXISTS")) {
        await this.fail(job, "financingFailed", "STAKE_LOCK_FAILED", errorMessage(err));
        return;
      } else {
        this.recordError(job, "stake lock", err);
        return;
      }
    }
    this.advance(job, "financed");
  }

  /**
   * Governed mode, after a failed lock: true when the lock is on chain after all (adopted); otherwise the refusal is
   * kept on the job (`lockRefusal`) and recorded as an error for the sweep to lock again, and false.
   */
  private async lockFoundAfter(job: Job, err: unknown): Promise<boolean> {
    try {
      const found = await this.d.stake!.lockOf(job.receivableId!);
      if (found && sameAddress(found.operator, job.seller)) {
        this.recordLock(job, { amountUsdc: found.amount.toString() });
        return true;
      }
    } catch {
      // read below as not found: the sweep tries again
    }
    const reason = lockRefusalOf(err);
    // An attempt that failed for any other reason (a transport error) clears the last refusal: it may be stale.
    if (reason) {
      job.lockRefusal = reason;
      if (OPERATOR_REFUSALS.has(reason)) job.lockRefusals = { ...job.lockRefusals, [reason]: (job.lockRefusals?.[reason] ?? 0) + 1 };
      else this.d.log?.("card job: stake lock refused for a reason the operator does not cause; it will not be suspended for it", { jobId: job.id, reason });
    } else delete job.lockRefusal;
    this.recordError(job, "stake lock", err);
    return false;
  }

  /**
   * Governed mode, a funded job still `held` at its deadline: one last lock attempt while the hold is still open.
   * Locked: true (the job becomes `financed`, then fails as financed and the vault covers from the stake). Refused:
   * false, and the suspension the unwind will apply is decided now, on this attempt's refusal or a refusal seen
   * repeatedly in the window, not on a read taken after the hold is gone (which the operator could time).
   */
  private async finalLock(job: Job): Promise<boolean> {
    try {
      await this.lockStake(job);
    } catch (err) {
      if (await this.lockFoundAfter(job, err)) {
        this.advance(job, "financed");
        return true;
      }
      const last = lockRefusalOf(err);
      const suspendFor = last && OPERATOR_REFUSALS.has(last) ? last : this.repeatedRefusal(job);
      if (suspendFor) {
        job.unwindSuspendFor = suspendFor;
        this.d.store.put(job);
      }
      return false;
    }
    this.advance(job, "financed");
    return true;
  }

  /** A non-exempt lock refusal seen at least `REPEATED_REFUSALS` times in the job's retry window, if any. */
  private repeatedRefusal(job: Job): string | undefined {
    return Object.entries(job.lockRefusals ?? {}).find(([, n]) => n >= REPEATED_REFUSALS)?.[0];
  }

  /**
   * Runs `fn` in the job's seller's turn (governed mode): the guarantor's check, the funding and the first lock, the
   * failure path's cover and the chargeback writes, one job per seller at a time. The job holding the turn runs its
   * own nested steps inside it.
   */
  private withSeller<T>(job: Job, fn: () => Promise<T>): Promise<T> {
    const key = job.seller.toLowerCase();
    if (this.sellerHeldBy.get(key) === job.id) return fn();
    const held = async () => {
      this.sellerHeldBy.set(key, job.id);
      try {
        return await fn();
      } finally {
        this.sellerHeldBy.delete(key);
      }
    };
    if (this.sweeping !== job.id) return this.sellerTurn(key, held);
    // The sweep never waits for a busy turn; a job left `SELLER_SKIPS_BEFORE_WAIT` times waits, within a limit.
    const skips = this.sellerSkips.get(job.id) ?? 0;
    const waitMs = skips < SELLER_SKIPS_BEFORE_WAIT ? 0 : (this.d.sellerWaitMs ?? SELLER_WAIT_MS);
    return new Promise<T>((resolve, reject) => {
      let started = false;
      let abandoned = false;
      const timer = setTimeout(() => {
        if (started) return;
        abandoned = true;
        if (waitMs > 0) this.d.log?.("card sweep: waited for the seller's turn; the job is left for the next sweep", { jobId: job.id, waitedMs: waitMs });
        reject(new SellerBusy(job.id));
      }, waitMs);
      this.sellerTurn(key, async () => {
        if (abandoned) return undefined as T;
        started = true;
        clearTimeout(timer);
        return held();
      }).then((v) => {
        if (!abandoned) resolve(v);
      }, (err: unknown) => {
        if (!abandoned) reject(err);
      });
    });
  }

  /** Locks `min(free stake, funded)` (at least the vault's `minLock`) for the job's receivable; a lock already on chain is adopted. */
  private async lockStake(job: Job): Promise<void> {
    const stake = this.d.stake!;
    const receivableId = job.receivableId!;
    const found = await stake.lockOf(receivableId);
    if (found && !sameAddress(found.operator, job.seller)) throw new Error(`the vault's lock for ${receivableId} is ${found.operator}'s, not the job's operator ${job.seller}`);
    if (found) return this.recordLock(job, { amountUsdc: found.amount.toString() });
    const position = await stake.position(job.seller);
    const funded = BigInt(job.fundedUsdc!);
    // StakeVaultV2 refuses a lock unless the operator's allowance covers the advance (the cover's recapture).
    const refusal = stakeRefusal(position, stake.minLock, this.gov ? funded : undefined);
    if (refusal) throw new StakeRefused(refusal);
    const fit = position.free < funded ? position.free : funded;
    const amount = fit < stake.minLock ? stake.minLock : fit;
    // V2 sizes the lock itself and reports what it locked.
    const { txHash, amount: locked } = await stake.lock(receivableId, job.seller, amount);
    this.recordLock(job, { amountUsdc: (locked ?? amount).toString(), ...(txHash ? { tx: txHash } : {}) });
  }

  private recordLock(job: Job, lock: NonNullable<Job["stakeLock"]>): void {
    const at = this.d.now();
    job.stakeLock = lock;
    job.history.push({ at, event: "stake_locked", detail: `${lock.amountUsdc} USDC base units` });
    this.d.store.put(job);
    const fields = { receivableId: job.receivableId, amountUsdc: lock.amountUsdc, ...(lock.tx ? { txHash: lock.tx } : {}) };
    this.audit({ type: "stake_locked", jobId: job.id, at, fields });
  }

  /** Vault mode: a receivable adopted on a path that ends the job is locked so the vault can cover it; failing that, the guarantor will. */
  private async lockAdopted(job: Job): Promise<void> {
    if (!this.d.stake || job.stakeLock) return;
    try {
      await this.lockStake(job);
    } catch (err) {
      this.recordError(job, "stake lock", err);
    }
  }

  /** Vault mode, after the guarantor repaid the lenders: frees the job's lock. A no-op without one or once released. */
  private async releaseStake(job: Job): Promise<void> {
    if (!job.stakeLock || job.stakeLock.released) return;
    const { txHash } = await this.d.stake!.release(job.receivableId!);
    const at = this.d.now();
    job.stakeLock.released = true;
    if (txHash) job.stakeLock.releaseTx = txHash;
    job.history.push({ at, event: "stake_released" });
    this.d.store.put(job);
    this.audit({ type: "stake_released", jobId: job.id, at, fields: { receivableId: job.receivableId, ...(txHash ? { txHash } : {}) } });
  }

  /** What exists on chain for the job's hold; a read error is recorded and returned as undefined. */
  private async lookupFinance(job: Job): Promise<ReceivableLookup | undefined> {
    try {
      return await this.d.credit.lookup(holdRef(job.paymentIntentId!));
    } catch (err) {
      this.recordError(job, "finance lookup", err);
      return undefined;
    }
  }

  /** Records a funded receivable that was found, not opened, now: its own history entry and `finance_recovered` audit. */
  private adopt(job: Job, found: Extract<ReceivableLookup, { state: "funded" }>): void {
    const at = this.d.now();
    delete job.financeUnconfirmed;
    job.receivableId = found.receivableId;
    job.fundedUsdc = found.fundedUsdc.toString();
    if (found.txHash) job.financeTx = found.txHash;
    job.history.push({ at, event: "finance_recovered", detail: `receivable ${found.receivableId}` });
    this.d.store.put(job);
    const fields = { receivableId: job.receivableId, fundedUsdc: job.fundedUsdc, ...(found.txHash ? { txHash: found.txHash } : {}) };
    this.audit({ type: "finance_recovered", jobId: job.id, at, fields });
  }

  /**
   * A job ending after an unconfirmed finance attempt may still own a funded receivable. It is looked up, never
   * financed again (the hold is dead or the job failing, so a new loan would have nothing behind it): a funded one is
   * adopted so the failure path covers the lenders; none or an unfunded one means there is no loan, and the marker is
   * cleared with a `finance_absent` audit. A failed read keeps the marker (a `released` job is then looked up again by
   * every sweep) and, with `auditUnknown`, leaves one `finance_unconfirmed` audit for reconciling on chain.
   */
  private async reconcileFinance(job: Job, o: { auditUnknown: boolean } = { auditUnknown: true }): Promise<Reconciled> {
    if (job.receivableId) return "funded";
    if (!job.financeUnconfirmed) return "unknown";
    const found = await this.lookupFinance(job);
    if (!found) {
      if (o.auditUnknown) this.audit({ type: "finance_unconfirmed", jobId: job.id, at: this.d.now(), fields: { paymentIntentId: job.paymentIntentId } });
      return "unknown";
    }
    if (found.state === "funded") {
      this.adopt(job, found);
      await this.lockAdopted(job);
      return "funded";
    }
    delete job.financeUnconfirmed;
    this.d.store.put(job);
    this.audit({ type: "finance_absent", jobId: job.id, at: this.d.now(), fields: { paymentIntentId: job.paymentIntentId, state: found.state } });
    return "absent";
  }

  /** A `released` job whose finance outcome is still unknown: the sweep keeps looking its receivable up. */
  private lookupPending(job: Job): boolean {
    return job.state === "released" && job.financeUnconfirmed === true && !job.receivableId;
  }

  /**
   * Starts the worker only while the job is `financed`:
   * - once per process: a job started by an earlier process (before `bootedAt`) lost its worker with that process and
   *   is started again, which is safe because the purchase replays by job id and the budget call has a fixed
   *   idempotency key;
   * - again after a failed run (`workerFailedAt`), at most `WORKER_MAX_ATTEMPTS` starts in all, no sooner than
   *   `WORKER_RETRY_AFTER_SEC` after the failure and never after the deadline; a start that failed with
   *   `OperatorUnavailable` (the operator's seller agent could not be had, so nothing was tried) is not counted.
   * The start is persisted in the job's queue, then the worker runs outside it (it delivers through `deliver`). A
   * rejection is recorded with `workerFailedAt`, not thrown.
   */
  private async startWorker(jobId: string): Promise<void> {
    const job = await this.serial(jobId, async () => {
      const current = this.d.store.get(jobId);
      if (!current || current.state !== "financed" || !this.workerDue(current)) return undefined;
      const now = this.d.now();
      const attempts = current.workerAttempts ?? (current.workerStartedAt !== undefined ? 1 : 0);
      this.startedHere.add(jobId);
      current.workerStartedAt = now;
      current.workerAttempts = attempts + 1;
      this.d.store.put(current);
      return current;
    });
    if (!job) return;
    let started: Promise<void>;
    try {
      started = this.d.worker.start(structuredClone(job));
    } catch (err) {
      started = Promise.reject(err);
    }
    started
      .catch((err: unknown) =>
        this.serial(job.id, async () => {
          const current = this.d.store.get(job.id);
          if (!current) return;
          current.workerFailedAt = this.d.now();
          // Nothing was attempted when the operator's seller agent could not be had: that start does not count.
          if (err instanceof OperatorUnavailable) current.workerAttempts = Math.max(0, (current.workerAttempts ?? 1) - 1);
          this.recordError(current, "worker start", err);
        }),
      )
      .catch((err: unknown) => this.d.log?.("card job: worker error not recorded", { jobId: job.id, error: errorMessage(err) }));
  }

  /** Whether a financed job's worker should be started now (see `startWorker`). */
  private workerDue(job: Job): boolean {
    const lastFailed = job.workerFailedAt !== undefined && job.workerStartedAt !== undefined && job.workerFailedAt >= job.workerStartedAt;
    if (lastFailed) {
      const now = this.d.now();
      const attempts = job.workerAttempts ?? 1;
      return attempts < WORKER_MAX_ATTEMPTS && now >= job.workerFailedAt! + WORKER_RETRY_AFTER_SEC && now <= job.deadline!;
    }
    if (this.startedHere.has(job.id)) return false;
    return job.workerStartedAt === undefined || job.workerStartedAt <= this.bootedAt;
  }

  private async evaluateDelivery(job: Job): Promise<void> {
    if (this.gov) return this.gov.evaluate(job);
    let evaluation: Evaluation;
    try {
      evaluation = await evaluate({ brief: job.brief, criteria: job.criteria, deliverable: job.deliverable!.text, judge: this.d.judge });
    } catch (err) {
      this.recordError(job, "evaluation", err);
      throw err;
    }
    if (evaluation.verdict === "pass") {
      this.advance(job, "evaluatedPass", { evaluation });
      return;
    }
    job.evaluation = evaluation;
    await this.fail(job, "evaluatedFail", "EVALUATION_FAILED");
  }

  // --- money paths (resumable; a failure is recorded in history and left for sweep) ---

  /**
   * accepted -> capture (idempotency key) -> captured -> repay the price, once -> settled -> tip. A capture that finds
   * the hold cancelled or expired fails the job as a lost hold, so the lenders are covered instead of retrying forever.
   */
  private async capturePath(job: Job): Promise<void> {
    try {
      if (job.state === "accepted") {
        const amount = captureAmount({
          priceCents: BigInt(job.priceCents),
          maxTipCents: BigInt(job.maxTipCents),
          // Financing-only mode records no evaluation: the customer's accept is the acceptance.
          verdict: job.evaluation?.verdict ?? "pass",
          rating: job.rating ?? null,
        });
        let captured: { capturedCents: number };
        try {
          captured = await this.d.stripe.capture(job.paymentIntentId!, Number(amount), `capture:${job.id}`);
        } catch (err) {
          if (!(err instanceof HoldNotCapturable)) throw err;
          await this.fail(job, "holdLost", "HOLD_LOST", errorMessage(err));
          return;
        }
        this.advance(job, "captured", { capturedCents: captured.capturedCents });
      }
      if (job.state === "captured" && this.gov) {
        // Governed mode: the SettlementVault repays the lenders from the captured card dollars (and splits the tip).
        try {
          await this.gov.settle(job);
        } catch (err) {
          this.recordError(job, "settlement", err);
          return;
        }
        if (!job.settlement?.covered) {
          try {
            await this.releaseStake(job);
          } catch (err) {
            this.recordError(job, "stake release", err);
            return;
          }
        }
        this.advance(job, "repaid");
        await this.closeGovernedHold(job);
        return;
      }
      if (job.state === "captured" && !this.d.stake) {
        const { txHash } = await this.d.credit.repay(job.receivableId!, centsToUsdc(BigInt(job.priceCents)), "1");
        this.advance(job, "repaid", { repayTx: txHash });
      } else if (job.state === "captured") {
        // Vault mode: the repayment is stored first, so a release that fails is retried by the sweep without repaying again.
        if (!job.repayTx) {
          job.repayTx = (await this.d.credit.repay(job.receivableId!, centsToUsdc(BigInt(job.priceCents)), "1")).txHash;
          this.d.store.put(job);
        }
        try {
          await this.releaseStake(job);
        } catch (err) {
          this.recordError(job, "stake release", err);
          return;
        }
        this.advance(job, "repaid");
      }
    } catch (err) {
      this.recordError(job, "capture path", err);
      return;
    }
    await this.tipStep(job);
  }

  /**
   * Reserve and lender shares first (once per memo, so a retry is harmless), then `tip` is stored, which marks the
   * step done. The operator payout is not idempotent, so it is attempted only in the run that stored `tip`: at most once.
   */
  private async tipStep(job: Job): Promise<void> {
    if (this.gov || job.state !== "settled" || job.tip) return;
    let split: ReturnType<typeof splitTip>;
    try {
      split = splitTip(BigInt(Math.max(0, job.capturedCents! - job.priceCents)));
      if (split.reserve > 0n) this.d.reserve.creditReserve(centsToUsdc(split.reserve), `tip:${job.id}`);
      if (split.lenders > 0n) this.d.reserve.accrueLenderBonus(job.receivableId!, centsToUsdc(split.lenders), `tip:${job.id}`);
      job.tip = { operator: Number(split.operator), lenders: Number(split.lenders), reserve: Number(split.reserve) };
      this.d.store.put(job);
    } catch (err) {
      this.recordError(job, "tip", err);
      return;
    }
    if (split.operator === 0n || !this.d.payout) return;
    try {
      job.tipTx = (await this.d.payout.transfer(job.seller, centsToUsdc(split.operator), `c2e-tip:${job.id}`)).txId;
      this.d.store.put(job);
    } catch (err) {
      this.recordError(job, "tip payout", err);
    }
  }

  private async fail(job: Job, event: JobEvent, failure: string, detail?: string): Promise<void> {
    this.advance(job, event, { failure }, detail);
    await this.failurePath(job);
  }

  /**
   * failed -> cancel the hold -> released -> (if financed) cover the lenders from stake then reserve -> covered. In
   * vault mode the vault covers (`vaultCover`) instead of the ledger and the guarantor.
   */
  private async failurePath(job: Job): Promise<void> {
    let voidError: unknown;
    try {
      if (job.state === "failed") {
        // Governed mode: while the verdict is Pending or Disputed the job may still pass, so the hold stays.
        if (this.gov && (await this.gov.verdictPending(job))) return;
        if (job.paymentIntentId) await this.d.stripe.cancel(job.paymentIntentId, `cancel:${job.id}`);
        this.advance(job, "released");
      }
      if (this.gov && job.state === "released") {
        // The attestors' notice that the hold is void makes the job coverable at once; failing it, the sweep retries both.
        try {
          await this.gov.voidHold(job);
        } catch (err) {
          if (!job.receivableId) throw new Error(`hold void: ${errorMessage(err)}`);
          voidError = err;
        }
      }
      if (job.state !== "released" || !job.receivableId) return;
      if (this.d.stake) {
        // Governed mode: in the seller's turn, so a cover's effect on its stake never lands inside another job's check.
        if (await (this.gov ? this.withSeller(job, () => this.vaultCover(job)) : this.vaultCover(job))) this.advance(job, "covered");
        if (voidError !== undefined) this.recordError(job, "hold void", voidError);
        return;
      }
      if (!job.cover) {
        const owed = await this.d.credit.owed(job.receivableId);
        const split = this.d.reserve.cover(job.seller, owed, `cover:${job.id}`);
        job.cover = {
          owedUsdc: owed.toString(),
          fromStake: split.fromStake.toString(),
          fromReserve: split.fromReserve.toString(),
          lenderLoss: split.lenderLoss.toString(),
        };
        this.d.store.put(job);
      }
      const pay = BigInt(job.cover.fromStake) + BigInt(job.cover.fromReserve);
      if (pay > 0n && !job.cover.repayTx) {
        job.cover.repayTx = (await this.d.credit.repay(job.receivableId, pay, "cover")).txHash;
      }
      this.advance(job, "covered");
    } catch (caught) {
      if (caught instanceof SellerBusy) throw caught;
      // Governed mode: a failed void and a refused cover are one error entry, so repeated sweeps merge into it.
      const err = voidError === undefined ? caught : new Error(`hold void: ${errorMessage(voidError)}; ${errorMessage(caught)}`);
      // A cover that cannot be told apart from none leaves one audit line per job for reconciling on chain.
      if (err instanceof CoverEventMissing && !job.coverUnconfirmedAudited) {
        job.coverUnconfirmedAudited = true;
        this.audit({ type: "cover_unconfirmed", jobId: job.id, at: this.d.now(), fields: { receivableId: job.receivableId } });
      }
      this.recordError(job, "failure path", err);
    }
  }

  /**
   * Vault mode cover of a released, funded job, recorded once in `job.cover` (resumable); true once it is recorded and
   * paid. With a stake lock (recorded, or found on chain) the vault pays, and the split always comes from the cover
   * transaction's own `Covered` log:
   * - the signed transaction's hash is stored (`coverPending`) before it is broadcast, and the end of the broadcast
   *   call when it returns or throws; a retry reads that receipt (`coverOutcome`): mined → its split; reverted →
   *   counted (`coverFailed`); not found → wait, and send a new one only once it expired (`coverExpiresAt`). A
   *   broadcast the relay rejected outright is waited for the same way (an earlier resubmission may have landed) and
   *   counted when it expires;
   * - with no hash on record, `StakePort.cover` falls back to the vault's mirror logs when nothing is owed or the lock
   *   was emptied, and reports `NothingToPay` when neither stake nor reserve can pay (the whole amount owed is the
   *   lenders' loss, `cover_unfunded`).
   * A job that never got a lock cannot be covered by the vault: the guarantor repays everything owed, as for a
   * refused lock. A job halted by repeated reverts sends nothing.
   */
  private async vaultCover(job: Job): Promise<boolean> {
    const stake = this.d.stake!;
    const receivableId = job.receivableId!;
    if (!job.cover) {
      if (job.coverHalted) return this.recheckHalted(job);
      if (!job.stakeLock) {
        const found = await stake.lockOf(receivableId);
        if (found) this.recordLock(job, { amountUsdc: found.amount.toString() });
      }
      if (job.stakeLock) {
        if (!(await this.coverThroughVault(job))) return false;
      } else {
        const owedUsdc = (await this.d.credit.owed(receivableId)).toString();
        const lockRefusal = job.lockRefusal;
        // Decided at the deadline's last lock attempt (`finalLock`); on other paths (a lost hold), a refusal seen repeatedly.
        const suspendFor = this.gov ? (job.unwindSuspendFor ?? this.repeatedRefusal(job)) : undefined;
        // Write-ahead: the unwind's audit line and suspension are kept with the cover, so a crash cannot lose them.
        job.cover = { owedUsdc, fromStake: "0", fromReserve: "0", lenderLoss: "0", fromGuarantor: owedUsdc };
        job.unwindPending = { ...(lockRefusal ? { lockRefusal } : {}), ...(suspendFor ? { suspendFor } : {}) };
        this.d.store.put(job);
      }
    }
    if (job.unwindPending) this.finishUnwind(job);
    const cover = job.cover!;
    const fromGuarantor = BigInt(cover.fromGuarantor ?? "0");
    if (fromGuarantor > 0n && !cover.repayTx) {
      cover.repayTx = (await this.d.credit.repay(receivableId, fromGuarantor, "unwind")).txHash;
    }
    return true;
  }

  /** The vault's cover of a locked job (see `vaultCover`): true once `job.cover` is recorded. */
  private async coverThroughVault(job: Job): Promise<boolean> {
    const stake = this.d.stake!;
    const receivableId = job.receivableId!;
    const pending = job.coverPending;
    if (pending) {
      const outcome = await stake.coverOutcome(receivableId, pending.txHash);
      if (outcome.status === "success") return this.recordVaultCover(job, outcome.split);
      if (outcome.status === "reverted") return this.coverFailed(job, pending.txHash, outcome.reason, new VaultReverted("cover", pending.txHash, outcome.reason));
      if (this.d.now() < coverExpiresAt(pending)) {
        throw new Error(`cover transaction ${pending.txHash} has no receipt yet; waiting before sending another`);
      }
      // Expired: it can no longer be mined, but it may have landed unseen. Kept as an earlier cover (see below).
      delete job.coverPending;
      job.coverEarlier = [...(job.coverEarlier ?? []), { txHash: pending.txHash, expiredAt: coverExpiresAt(pending) }];
      this.d.store.put(job);
      if (pending.rejected && /nonce/i.test(pending.rejected)) {
        // A nonce race (another transaction from the same key took it): nothing about the cover failed.
        throw new Error(`cover transaction ${pending.txHash} was rejected by the relay for its nonce (${pending.rejected}); a new one follows`);
      }
      if (pending.rejected) {
        const reason = `rejected by the relay: ${pending.rejected}`;
        return this.coverFailed(job, pending.txHash, reason, new Error(`cover transaction ${pending.txHash} was ${reason}`));
      }
    }
    // Neither a new cover nor a preview-based outcome (`NothingToPay`) while an earlier cover may have landed.
    if (job.coverEarlier?.length) {
      const earlier = await this.resolveEarlierCovers(job, { ruleOut: true });
      if (earlier.status === "landed") return true;
      if (earlier.status === "unknown") {
        const hashes = (job.coverEarlier ?? []).map((e) => e.txHash);
        if (!job.coverWaitingAudited) {
          job.coverWaitingAudited = true;
          this.d.store.put(job);
          this.audit({ type: "cover_waiting", jobId: job.id, at: this.d.now(), fields: { receivableId, earlier: hashes } });
        }
        throw new Error(`an earlier cover of this job (${hashes.join(", ")}) may have landed unseen; waiting for its receipt (${earlier.view})`);
      }
    }
    let split: Awaited<ReturnType<StakePort["cover"]>>;
    try {
      split = await stake.cover(receivableId, {
        since: job.createdAt,
        onSigned: (txHash) => {
          job.coverPending = { txHash, signedAt: this.d.now() };
          this.d.store.put(job);
        },
        onBroadcastEnded: () => {
          if (!job.coverPending) return;
          job.coverPending.broadcastEndedAt = this.d.now();
          this.d.store.put(job);
        },
      });
    } catch (err) {
      if (err instanceof VaultReverted) return this.coverFailed(job, err.txHash, err.reason, err);
      if (err instanceof BroadcastRejected && job.coverPending?.txHash === err.txHash) {
        job.coverPending.rejected = err.reason;
        this.d.store.put(job);
      }
      if (!(err instanceof NothingToPay)) throw err;
      const owedUsdc = err.owed.toString();
      job.cover = { owedUsdc, fromStake: "0", fromReserve: "0", lenderLoss: owedUsdc };
      this.d.store.put(job);
      this.audit({ type: "cover_unfunded", jobId: job.id, at: this.d.now(), fields: { receivableId, owedUsdc } });
      return true;
    }
    return this.recordVaultCover(job, split);
  }

  /**
   * Resolves the job's earlier covers before anything new is sent or concluded from a preview. The mirror's latest
   * block time is read first, so the receipts and logs read after it are at least that fresh.
   * - `landed`: a receipt, or the vault's mirror logs, show a cover for this receivable; its split is recorded;
   * - `ruled_out`: none can still have landed. Each is resolved by a reverted receipt, or (with `ruleOut`) ruled out by
   *   a fresh mirror: its latest block is more than `MIRROR_FRESHNESS_MARGIN_SEC` past the cover's expiry with still no
   *   receipt and no log. Ruled-out entries are dropped from the job;
   * - `unknown`: otherwise (a stalled or unreachable mirror included). The caller waits for the next sweep.
   */
  private async resolveEarlierCovers(job: Job, o: { ruleOut: boolean }): Promise<{ status: "landed" | "ruled_out" | "unknown"; view: string }> {
    const stake = this.d.stake!;
    const receivableId = job.receivableId!;
    let viewAt: number | undefined;
    let view = "mirror freshness not read";
    if (o.ruleOut) {
      try {
        viewAt = await stake.mirrorBlockTime();
        view = `mirror's latest block at ${viewAt}`;
      } catch (err) {
        view = `mirror unreachable: ${errorMessage(err)}`;
      }
    }
    const open: NonNullable<Job["coverEarlier"]> = [];
    for (const earlier of job.coverEarlier ?? []) {
      const outcome = await stake.coverOutcome(receivableId, earlier.txHash);
      if (outcome.status === "success") {
        this.recordVaultCover(job, outcome.split);
        return { status: "landed", view };
      }
      if (outcome.status === "pending") open.push(earlier);
    }
    if (open.length > 0) {
      const event = await stake.coverEvent(receivableId, job.createdAt);
      if (event) {
        this.recordVaultCover(job, event);
        return { status: "landed", view };
      }
    }
    const remaining = open.filter((e) => viewAt === undefined || viewAt <= e.expiredAt + MIRROR_FRESHNESS_MARGIN_SEC);
    if (remaining.length > 0) job.coverEarlier = remaining;
    else delete job.coverEarlier;
    this.d.store.put(job);
    return { status: remaining.length > 0 ? "unknown" : "ruled_out", view };
  }

  /**
   * A halted job (`coverHalted`) sends nothing, but each sweep reads its earlier covers' receipts and the vault's logs:
   * one that landed resolves the job with its split, clears the halt and writes a `cover_resolved` history entry and
   * audit line.
   */
  private async recheckHalted(job: Job): Promise<boolean> {
    if (!job.coverEarlier?.length) return false;
    const { status } = await this.resolveEarlierCovers(job, { ruleOut: false });
    if (status !== "landed") return false;
    const at = this.d.now();
    const txHash = job.cover!.repayTx;
    delete job.coverHalted;
    job.history.push({ at, event: "cover_resolved", detail: `an earlier cover landed: ${txHash}` });
    this.d.store.put(job);
    this.audit({ type: "cover_resolved", jobId: job.id, at, fields: { receivableId: job.receivableId, txHash } });
    return true;
  }

  private recordVaultCover(job: Job, s: Awaited<ReturnType<StakePort["cover"]>>): boolean {
    job.cover = { owedUsdc: s.owed.toString(), fromStake: s.fromStake.toString(), fromReserve: s.fromReserve.toString(), lenderLoss: s.lenderLoss.toString(), repayTx: s.txHash };
    delete job.coverPending;
    delete job.coverEarlier;
    this.d.store.put(job);
    return true;
  }

  /**
   * A cover transaction failed: mined reverted, or rejected by the relay and expired. First, an earlier cover of this
   * job (expired or rejected) whose receipt now shows it landed resolves the job: the failure was only the second cover
   * finding the lenders paid, and is not counted. Otherwise the hash is cleared and the failure counted. Below
   * `MAX_COVER_REVERTS` `err` is thrown (recorded; the next sweep sends a new cover). At the limit the job is halted for
   * an operator: one `cover_failed` history entry (public) and audit line with the reason, and no further sends.
   */
  private async coverFailed(job: Job, txHash: Hex, revertReason: string | undefined, err: Error): Promise<boolean> {
    delete job.coverPending;
    for (const earlier of job.coverEarlier ?? []) {
      if (earlier.txHash === txHash) continue;
      const outcome = await this.d.stake!.coverOutcome(job.receivableId!, earlier.txHash);
      if (outcome.status === "success") return this.recordVaultCover(job, outcome.split);
    }
    const reverts = (job.coverReverts ?? 0) + 1;
    job.coverReverts = reverts;
    if (reverts < MAX_COVER_REVERTS) {
      this.d.store.put(job);
      throw err;
    }
    const reason = revertReason ?? "unknown (no revert data)";
    const at = this.d.now();
    job.coverHalted = reason;
    job.history.push({ at, event: "cover_failed", detail: `${reverts} failed covers, last ${txHash}: ${reason}` });
    this.d.store.put(job);
    this.audit({ type: "cover_failed", jobId: job.id, at, fields: { receivableId: job.receivableId, reverts, reason, txHash } });
    this.d.log?.("card job: cover halted after repeated failures; an operator must act", { jobId: job.id, reason });
    return false;
  }

  // --- sweep ---

  private async resume(jobId: string): Promise<void> {
    const job = this.d.store.get(jobId);
    if (!job) return;
    if (this.gov?.chargebackWanted(job)) await this.governedChargeback(job);
    switch (job.state) {
      case "requested":
        // Nobody paid within a day: the checkout is closed as abandoned (no hold exists, so nothing is cancelled).
        if (this.d.now() > job.createdAt + ABANDON_AFTER_SEC) this.advance(job, "holdFailed", { failure: "ABANDONED" });
        return;
      case "held": {
        if (this.d.now() <= job.deadline!) return this.retryFinance(job);
        // Still not financed at the deadline: give up. After an attempt the receivable is looked up (a funded one is
        // covered); with no attempt on record, leave a trail for reconciling it on chain. Only a lookup that found no
        // loan makes this an ordinary financing failure.
        // Vault mode: funded, but the stake lock never confirmed. Unwound like a refused lock (or covered through a
        // lock found on chain after all).
        if (this.d.stake && job.receivableId) {
          if (this.gov && !job.stakeLock && (await this.withSeller(job, () => this.finalLock(job)))) {
            await this.fail(job, "deadlinePassed", "DEADLINE_PASSED");
            return;
          }
          await this.fail(job, "financingFailed", "STAKE_LOCK_UNCONFIRMED");
          return;
        }
        // Governed mode: no attestation by the deadline and no finance attempt, so no loan: the hold is released.
        if (this.gov && !job.attestation && !job.financeUnconfirmed) {
          await this.fail(job, "financingFailed", "ATTESTATION_UNAVAILABLE");
          return;
        }
        let outcome: Reconciled = "unknown";
        if (job.financeUnconfirmed) outcome = await this.reconcileFinance(job);
        else this.audit({ type: "finance_unconfirmed", jobId: job.id, at: this.d.now(), fields: { paymentIntentId: job.paymentIntentId } });
        await this.fail(job, "financingFailed", outcome === "absent" ? "CREDIT_DECLINED" : "FINANCE_UNCONFIRMED");
        return;
      }
      case "financed":
        if (this.d.now() > job.deadline!) await this.fail(job, "deadlinePassed", "DEADLINE_PASSED");
        return;
      case "delivered":
        await this.evaluateDelivery(job);
        return;
      case "passed":
        if (this.gov) return this.resumeGovernedPassed(job);
        if (this.d.now() > job.acceptBy!) {
          this.advance(job, "accepted", { rating: null });
          await this.capturePath(job);
        }
        return;
      case "accepted":
      case "captured":
        await this.capturePath(job);
        return;
      case "settled":
        if (this.gov) return this.closeGovernedHold(job);
        await this.tipStep(job);
        return;
      case "covered":
      case "cancelled":
        if (this.gov?.pending(job)) await this.voidGovernedHold(job);
        return;
      case "failed":
        await this.failurePath(job);
        return;
      case "released":
        // A failed lookup left the outcome unknown: look again (no new audit); a funded receivable is then covered.
        if (this.lookupPending(job) && (await this.reconcileFinance(job, { auditUnknown: false })) !== "funded") return;
        await this.failurePath(job);
        return;
      default:
        return;
    }
  }

  // --- governed mode ---

  /** The unwind's `stake_unwound` audit line and, when due, the suspension (`unwindPending`, written with the cover). */
  private finishUnwind(job: Job): void {
    const pending = job.unwindPending!;
    const at = this.d.now();
    const fields = { receivableId: job.receivableId, owedUsdc: job.cover?.owedUsdc, ...(pending.lockRefusal ? { reason: pending.lockRefusal } : {}) };
    this.audit({ type: "stake_unwound", jobId: job.id, at, fields });
    if (pending.suspendFor) this.suspendForUnwind(job, pending.suspendFor, pending.lockRefusal);
    delete job.unwindPending;
    this.d.store.put(job);
  }

  /**
   * An unwind the operator caused (its allowance, its debt, its stake or its locks refused the lock after funding)
   * cost the guarantor the advance: the operator is suspended so it cannot repeat it; an admin activates it again.
   */
  private suspendForUnwind(job: Job, reason: string, lockRefusal: string | undefined): void {
    const operatorId = this.operatorIdOf(job);
    if (operatorId === undefined) return;
    this.d.operators.setStatus(operatorId, "suspended");
    const at = this.d.now();
    this.audit({ type: "operator_suspended", jobId: job.id, at, fields: { operatorId, reason, ...(lockRefusal ? { lockRefusal } : {}), receivableId: job.receivableId } });
    this.d.log?.("card operator suspended: its job's advance was unwound by the guarantor", { operatorId, jobId: job.id, reason });
  }

  /**
   * What the seller's other jobs already need (`FlowHost.promised`): the advances of its funded jobs still `held`
   * without a lock (and the price of a job whose finance outcome is unknown: it may be funded), the sum of its open
   * advances (funded, not settled, covered or cancelled), and the claims of its chargebacks not yet frozen on chain.
   */
  private promised(job: Job): { pendingLocks: bigint[]; openAdvances: bigint; pendingFreezes: bigint[] } {
    const pendingLocks: bigint[] = [];
    const pendingFreezes: bigint[] = [];
    let openAdvances = 0n;
    for (const j of this.d.store.list()) {
      if (j.id === job.id || !sameAddress(j.seller, job.seller)) continue;
      if (j.chargebackDue && !j.chargeback) pendingFreezes.push(BigInt(j.capturedCents ?? j.priceCents + j.maxTipCents) * 10_000n);
      if (j.state === "settled" || j.state === "covered" || j.state === "cancelled") continue;
      if (!j.receivableId) {
        // Financing-only mode: a job not financed yet will take up to the largest advance.
        if (!j.financeUnconfirmed && this.gov?.financingOnly && (j.state === "requested" || j.state === "held")) {
          pendingLocks.push((centsToUsdc(BigInt(j.priceCents)) * BigInt(MAX_ADVANCE_BPS)) / 10_000n);
          continue;
        }
        if (!j.financeUnconfirmed) continue;
        const price = centsToUsdc(BigInt(j.priceCents));
        openAdvances += price;
        pendingLocks.push(price);
        continue;
      }
      const funded = BigInt(j.fundedUsdc ?? "0");
      openAdvances += funded;
      if (j.state === "held" && !j.stakeLock) pendingLocks.push(funded);
    }
    return { pendingLocks, openAdvances, pendingFreezes };
  }

  /**
   * A passed job: its dispute is driven (an overturned Pass fails it); after `acceptBy` it is accepted once the verdict
   * is Final with Pass on chain and no open dispute, so the customer's dispute window is never cut short, except at
   * the last safe moment before the hold expires (one `dispute_window_cut` history entry and audit line).
   */
  private async resumeGovernedPassed(job: Job): Promise<void> {
    const gov = this.gov!;
    let cut = false;
    try {
      if (await gov.passedDispute(job)) return;
      if (job.state !== "passed" || this.d.now() <= job.acceptBy!) return;
      const can = await gov.autoAcceptable(job);
      if (!can.ok) return;
      cut = can.cut === true;
    } catch (err) {
      this.recordError(job, "dispute", err);
      return;
    }
    if (cut) {
      const at = this.d.now();
      job.history.push({ at, event: "dispute_window_cut", detail: "accepted before the verdict was final: the hold expires soon" });
      this.d.store.put(job);
      this.audit({ type: "dispute_window_cut", jobId: job.id, at, fields: { receivableId: job.receivableId, finalAt: job.verdict?.finalAt, captureBefore: job.captureBefore } });
    }
    this.advance(job, "accepted", { rating: null });
    await this.capturePath(job);
  }

  /** Closes a settled job's attested hold; a failure is recorded and retried by the sweep, never blocking the job. */
  private async closeGovernedHold(job: Job): Promise<void> {
    try {
      await this.gov!.closeHold(job);
    } catch (err) {
      this.recordError(job, "hold close", err);
    }
  }

  private async voidGovernedHold(job: Job): Promise<void> {
    try {
      await this.gov!.voidHold(job);
    } catch (err) {
      this.recordError(job, "hold void", err);
    }
  }

  /**
   * `POST /jobs/:id/dispute` by the customer: disputes a passed job's Pending verdict, the relayer posting the bond.
   * While it is open, `accept` answers `409 DISPUTE_OPEN` and the automatic accept waits.
   */
  async disputeAsCustomer(jobId: string): Promise<PublicJob> {
    const gov = this.requireGoverned();
    await this.serial(jobId, () => gov.disputeAsCustomer(this.load(jobId)));
    return this.view(jobId);
  }

  /** `POST /jobs/:id/dispute` by the operator: what it must send itself to dispute its job's Pending Fail verdict. */
  async operatorDispute(jobId: string): Promise<Awaited<ReturnType<GovernedFlow["operatorDisputeCall"]>>> {
    const gov = this.requireGoverned();
    return gov.operatorDisputeCall(this.load(jobId));
  }

  private requireGoverned(): GovernedFlow {
    if (!this.gov) throw new JobError("NOT_GOVERNED", 404, "disputes exist in governed mode only");
    return this.gov;
  }

  // --- plumbing ---

  /** Runs `fn` after everything already queued under `key`; a failure does not block the queue. */
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return run;
  }

  /** Applies `events` through the engine, appends them to history, persists, then audits. */
  private advance(job: Job, events: JobEvent | JobEvent[], patch: Partial<Job> = {}, detail?: string): void {
    const at = this.d.now();
    const hops: { event: JobEvent; from: JobState; to: JobState }[] = [];
    let state = job.state;
    for (const event of Array.isArray(events) ? events : [events]) {
      const from = state;
      state = nextJobState(from, event);
      hops.push({ event, from, to: state });
    }
    Object.assign(job, patch);
    job.state = state;
    hops.forEach((h, i) => job.history.push({ at, event: h.event, ...(detail && i === hops.length - 1 ? { detail } : {}) }));
    this.d.store.put(job);
    for (const h of hops) this.audit({ type: h.event, jobId: job.id, at, fields: { from: h.from, to: h.to } });
  }

  /**
   * Appends an `error` entry. An error of the same stage as the last entry (messages often differ per attempt, such as
   * request ids) only updates that entry: its time, its message to the latest, and its count.
   */
  private recordError(job: Job, stage: string, err: unknown): void {
    const message = errorMessage(err);
    const detail = `${stage}: ${message}`;
    const at = this.d.now();
    const last = job.history.at(-1);
    if (last?.event === "error" && last.detail?.startsWith(`${stage}: `)) {
      last.at = at;
      last.detail = detail;
      last.count = (last.count ?? 1) + 1;
    } else {
      job.history.push({ at, event: "error", detail });
    }
    this.d.store.put(job);
    this.d.log?.(`card job ${stage} failed`, { jobId: job.id, error: message });
  }

  private load(jobId: string): Job {
    const job = this.d.store.get(jobId);
    if (!job) throw new JobError("NOT_FOUND", 404, `no job ${jobId}`);
    return job;
  }
}

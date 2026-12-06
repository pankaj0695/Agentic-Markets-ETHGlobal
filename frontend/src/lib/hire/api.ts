/**
 * Card service client (`apps/card`; the hosted service by default, see `@/lib/endpoints`). Types mirror `PublicJob` and the `/agents` payload there; the
 * frontend cannot import from the pnpm workspace. Amounts are integer cents. The customer's per-job token travels as
 * a bearer token.
 */
import type { JobState } from "./format";

import { CARD_URL } from "@/lib/endpoints";

export { CARD_URL };
/**
 * The HCS topic the card service publishes its events, ledger entries and reserve digests to, for HashScan links:
 * the project's audit topic by default (as `scripts/card-demo/card.sh` uses); set it empty to show sequence numbers
 * without links (for example against the in-memory `dev:fake` service, whose numbers are not on any topic).
 */
export const CARD_HCS_TOPIC = process.env.NEXT_PUBLIC_CARD_HCS_TOPIC_ID ?? "0.0.11338927";

/** An operator's rules for which cards its agent works for (`CustomerRules` in the engine). `{}` welcomes everyone. */
export type CustomerRules = {
  /** Refuse a card that rejected at least `rejects` of its last `ofLast` decided jobs. */
  maxRejects?: { rejects: number; ofLast: number };
  /** The largest first job (price plus the most tip, in cents) for a card with no decided job yet. */
  newCustomerMaxCents?: number;
  /** Refuse a card with at least this many chargebacks. */
  maxChargebacks?: number;
};

/** A card's record: the jobs it decided (silence until the deadline counts as accepted) and its chargebacks. */
export type CardRecord = { decided: number; accepted: number; rejected: number; chargebacks: number };

/** An agent's own record: how its customers decided its jobs. */
export type AgentRecord = { decided: number; accepted: number; rejected: number };

export type Agent = {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  maxDurationSec: number;
  maxTipCentsLimit: number;
  record?: AgentRecord;
  customerRules?: CustomerRules;
  /** What to write in the brief. */
  briefHint?: string;
  /** The agent reads web pages: the brief must hold an http(s) link. */
  needsLink?: boolean;
};

/**
 * Pay to unlock: the preview, the keccak256 of the full text and its length; `text` only once the card is charged
 * (`unlocked`).
 */
export type Deliverable = { preview: string; hash: string; chars: number; unlocked: boolean; text?: string };

export type EvaluationCheck = { name: string; ok: boolean; detail: string };

export type PublicJob = {
  id: string;
  agentId: string;
  state: JobState;
  priceCents: number;
  maxTipCents: number;
  createdAt: number;
  deadline?: number;
  acceptBy?: number;
  evaluation?: { verdict: "pass" | "fail"; checks: EvaluationCheck[] };
  rating?: number | null;
  capturedCents?: number;
  failure?: string;
  disputed?: boolean;
  /** The tip charged, in cents: present once the hold is captured. */
  tipCents?: number;
  /** How the tip was split, in cents: present once the job is settled. */
  tipSplit?: { operator: number; lenders: number; reserve: number };
  history: { event: string; at: number }[];
  /** Present from `passed` onwards (and after a reject): the preview and hash, with the full text once the card is charged. */
  deliverable?: Deliverable;
  /** The record of the card that paid for this job, as operators see it. */
  customerRecord?: CardRecord;
  /** StakeVault mode: the operator stake locked for the job (USDC base units as a string) and its transaction hash. */
  stakeLock?: { amountUsdc: string; tx?: string };
  /** StakeVault mode, once `covered`: how the lenders were paid (USDC base units as strings) and the paying transaction. */
  cover?: { owedUsdc: string; fromStake: string; fromReserve: string; lenderLoss: string; fromGuarantor?: string; tx?: string };
  /** Governed mode: the hold attestors' attestation on HoldAttestor (`tx` absent when it was found on chain). */
  attestation?: { tx?: string; signers: string[] };
  /** Governed mode: the evaluators' verdict on VerdictRegistry; `finalAt` (unix seconds) ends its dispute window. */
  verdict?: { outcome: "pass" | "fail"; tx?: string; signers: string[]; finalAt: number };
  /** Governed mode: a dispute on the verdict (`POST /jobs/:id/dispute`) and its transactions. */
  dispute?: { by: "customer" | "operator"; status: "open" | "resolved" | "expired"; outcome?: "pass" | "fail"; overturned?: boolean; txs: { dispute?: string; approve?: string; resolve?: string; expire?: string } };
  /** Governed mode: the SettlementVault settlement and its split (USDC base units as strings). */
  settlement?: { tx?: string; split?: Record<string, string>; covered?: boolean };
  /** Financing-only mode: the customer rejected the delivered work (unix seconds). The failure code is then `CUSTOMER_REJECTED`. */
  rejected?: { at: number };
  /** Governed mode: the attestors' void of the cancelled card hold. */
  holdVoided?: { tx?: string };
};

/** `GET /audit/jobs/:id`: the public view, with no brief, deliverable or token. Governed fields are as in `PublicJob`. */
export type AuditJob = Pick<PublicJob, "id" | "agentId" | "state" | "priceCents" | "createdAt" | "history" | "capturedCents" | "tipSplit" | "failure" | "attestation" | "verdict" | "dispute" | "settlement" | "holdVoided" | "cover" | "rejected"> & {
  /** Every transaction the job holds: `finance`, `lock`, `release`, `cover`, `repay` (EVM hashes) and `tip` (a Hedera id). */
  txs?: Record<string, string>;
  /** keccak256 of the Stripe payment intent id, never the id itself. */
  holdHash?: string;
  receivableId?: string;
  /** USDC base units the lenders advanced. */
  fundedUsdc?: string;
  /** The job's money events on the HCS audit trail, with their sequence number once published. */
  hcs?: { type: string; sequence?: number; publishedAt?: number }[];
  /** The audit view publishes each check's name and result only. */
  evaluation?: { verdict: "pass" | "fail"; checks: { name: string; ok: boolean; detail?: string }[] };
};

/** `GET /audit/stack`: the governed card stack's contract addresses. */
export type CardStack = { chainId: number; /** `false` in financing-only mode: no verdicts, evaluators or arbiters. */ verdictsRequired?: boolean } & Record<string, string | number | boolean | undefined>;

export type CreatedJob = { jobId: string; token: string; checkoutUrl: string };

/** A non-2xx answer: `code` is the server's `error`, `message` its `message`. */
export class CardApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "CardApiError";
  }
}

export type DisputeErrorKind = "already_disputed" | "window_closed" | "unavailable" | "not_governed" | "other";

/** A failed `POST /jobs/:id/dispute`: `kind` says why, `message` is worded for the customer. */
export class DisputeError extends CardApiError {
  constructor(
    readonly kind: DisputeErrorKind,
    code: string,
    message: string,
    status: number,
  ) {
    super(code, message, status);
    this.name = "DisputeError";
  }
}

const DISPUTE_WORDS: Record<string, [DisputeErrorKind, string]> = {
  ALREADY_DISPUTED: ["already_disputed", "This result has already been disputed. The arbiters are looking at it, so there is nothing more to do."],
  DISPUTE_WINDOW_CLOSED: ["window_closed", "The dispute window has closed, so the result can no longer be disputed."],
  DISPUTE_UNAVAILABLE: ["unavailable", "Disputes cannot be filed right now. Please try again in a minute."],
  NOT_GOVERNED: ["not_governed", "Disputes are not available for this job."],
};

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${CARD_URL}${path}`, { cache: "no-store", ...init });
  if (!res.ok) {
    let body: { error?: unknown; message?: unknown } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {
      /* not JSON */
    }
    throw new CardApiError(
      typeof body.error === "string" ? body.error : `HTTP_${res.status}`,
      typeof body.message === "string" ? body.message : `Request failed (${res.status})`,
      res.status,
    );
  }
  return (await res.json()) as T;
}

const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
const jsonHeaders = { "content-type": "application/json" };

export const listAgents = (): Promise<Agent[]> => call<Agent[]>("/agents");

export const createJob = (i: { agentId: string; brief: string; maxTipCents: number }): Promise<CreatedJob> =>
  call<CreatedJob>("/jobs", { method: "POST", headers: jsonHeaders, body: JSON.stringify(i) });

export const getJob = (id: string, token: string): Promise<PublicJob> =>
  call<PublicJob>(`/jobs/${encodeURIComponent(id)}`, { headers: auth(token) });

export const acceptJob = (id: string, token: string, rating: number | null): Promise<PublicJob> =>
  call<PublicJob>(`/jobs/${encodeURIComponent(id)}/accept`, { method: "POST", headers: { ...jsonHeaders, ...auth(token) }, body: JSON.stringify({ rating }) });

/** Disputes a passed job's verdict while its dispute window is open. */
export async function disputeJob(id: string, token: string): Promise<PublicJob> {
  try {
    return await call<PublicJob>(`/jobs/${encodeURIComponent(id)}/dispute`, { method: "POST", headers: auth(token) });
  } catch (e) {
    if (!(e instanceof CardApiError) || e instanceof DisputeError) throw e;
    const words = DISPUTE_WORDS[e.code];
    throw new DisputeError(words?.[0] ?? "other", e.code, words?.[1] ?? e.message, e.status);
  }
}

export type RejectErrorKind = "bad_state" | "not_found" | "other";

/** A failed `POST /jobs/:id/reject`: `kind` says why, `message` is worded for the customer. */
export class RejectError extends CardApiError {
  constructor(
    readonly kind: RejectErrorKind,
    code: string,
    message: string,
    status: number,
  ) {
    super(code, message, status);
    this.name = "RejectError";
  }
}

const REJECT_WORDS: Record<string, [RejectErrorKind, string]> = {
  BAD_STATE: ["bad_state", "This job is no longer waiting for your decision, so it cannot be rejected now."],
  NOT_FOUND: ["not_found", "This job could not be found."],
};

/** Rejects a delivered job (financing-only mode): the hold is released and the customer pays nothing. */
export async function rejectJob(id: string, token: string): Promise<PublicJob> {
  try {
    return await call<PublicJob>(`/jobs/${encodeURIComponent(id)}/reject`, { method: "POST", headers: { ...jsonHeaders, ...auth(token) }, body: "{}" });
  } catch (e) {
    if (!(e instanceof CardApiError) || e instanceof RejectError) throw e;
    const words = REJECT_WORDS[e.code];
    throw new RejectError(words?.[0] ?? "other", e.code, words?.[1] ?? e.message, e.status);
  }
}

/** The public record of a job; needs no token. */
export const getAudit = (id: string): Promise<AuditJob> => call<AuditJob>(`/audit/jobs/${encodeURIComponent(id)}`);

/** The card stack's contract addresses, or null when the service is not in governed mode (404). */
export async function getStack(): Promise<CardStack | null> {
  try {
    return await call<CardStack>("/audit/stack");
  } catch (e) {
    if (e instanceof CardApiError && e.status === 404) return null;
    throw e;
  }
}

/** USDC amounts in the reports below are base units (6 decimals) as decimal strings; `netUsdc` may be negative. */
export type Mismatch = { jobId: string; kind: "missing_settlement" | "amount_difference" | "settlement_without_capture" | string; detail: string };

/** `GET /audit/reserves`: the latest reconciliation of card money against chain money, written every 24 hours. */
export type ReservesReport = {
  version: number;
  at: number;
  mode: string;
  ok: boolean;
  obligations: { openJobs: number; lendersOwedUsdc: string };
  jobs: { jobId: string; receivableId?: string; capturedAt: number; stripeReceivedUsdc?: string; settledUsdc?: string; settleTx?: string }[];
  mismatches: Mismatch[];
  coveredThenCaptured: { jobId: string; receivableId?: string; capturedUsdc: string }[];
  capturedThenFailed: { jobId: string; receivableId?: string; capturedUsdc: string; reason: string }[];
  absent: string[];
  settlementSource: "chain" | "job_record";
  errors: { part: string; jobId?: string; code: "UNREADABLE" | "NOT_FOUND" | string }[];
  errorCount: number;
  float?: { availableUsdc: string; outstandingUsdc: string; revenueUsdc: string; maxOutstandingUsdc: string };
  stake?: { vaultBalanceUsdc: string; reserveUsdc: string };
  holds?: { openTotalUsdc: string };
  /** A hash of the report anyone can recompute. */
  digest: string;
  /** The HCS message carrying the digest, once published. */
  hcs?: { sequenceNumber: number; txId: string };
};

export type LedgerLine = {
  side: "revenue" | "cost";
  kind: "price" | "tip" | "purchase" | "lenders_fee" | "platform_fee" | "stake_slashed" | "chargeback_debt" | string;
  amountUsdc: string;
  merchant?: string;
  tx: string;
  url: string;
};

export type LedgerEntry = {
  entryId: string;
  kind: "job" | "chargeback";
  agentId: string;
  operatorId: string;
  jobId: string;
  at: number;
  outcome: "passed" | "failed";
  state: JobState;
  lines: LedgerLine[];
  revenueUsdc: string;
  costsUsdc: string;
  netUsdc: string;
  unproven: string[];
  digest: string;
  hcs?: { sequenceNumber: number; txId: string };
};

export type LedgerTotals = { revenueUsdc: string; costsUsdc: string; netUsdc: string; jobsPassed: number; jobsFailed: number; entriesWithUnproven: number };

/** `GET /audit/agents/:id/ledger`: one agent's revenue and costs per job, each line with the transaction that proves it. */
export type AgentLedger = { agentId: string; entries: LedgerEntry[]; totals: LedgerTotals };

/** `GET /operator/jobs`: one of the operator's jobs, with the brief and criteria it must deliver against. */
export type OperatorJob = {
  id: string;
  agentId: string;
  state: JobState;
  createdAt: number;
  priceCents: number;
  maxTipCents: number;
  brief: string;
  criteria?: unknown;
  deadline?: number;
  acceptBy?: number;
  capturedCents?: number;
  fundedUsdc?: string;
  failure?: string;
  /** The record of the card that paid for the job, once its hold was confirmed. */
  customer?: CardRecord;
};

/** `GET /operator/agents`: one of the operator's own agents, with its rules and its record. */
export type OperatorAgent = { agentId: string; name: string; priceCents: number; rules: CustomerRules; record: AgentRecord };

/** Why the stake vault would refuse one of the operator's agents a new job now. */
export type StakeRefusal = "OPERATOR_HAS_DEBT" | "OPERATOR_NO_FREE_STAKE" | "OPERATOR_LOCK_LIMIT" | "OPERATOR_RECAPTURE_NOT_APPROVED" | "OPERATOR_UNDER_STAKED";

/** `GET /operator/stake`: the operator's vault position read now (USDC base units) and whether each agent can take a job. */
export type OperatorStake = {
  operatorId: string;
  operator: string;
  minLockUsdc: string;
  stakeUsdc: string;
  freeUsdc: string;
  debtUsdc: string;
  locks: number;
  frozenUsdc?: string;
  allowanceUsdc?: string;
  withdrawRequest?: { amountUsdc: string; availableAt: number };
  lockBufferBps?: string;
  withdrawHoldSec?: number;
  agents: { agentId: string; priceCents: number; requiredFreeUsdc?: string; refusal?: StakeRefusal }[];
};

/** The latest proof-of-reserves report, or null before the first one is written (404). */
export async function getReserves(): Promise<ReservesReport | null> {
  try {
    return await call<ReservesReport>("/audit/reserves");
  } catch (e) {
    if (e instanceof CardApiError && e.status === 404) return null;
    throw e;
  }
}

export const getLedger = (agentId: string): Promise<AgentLedger> => call<AgentLedger>(`/audit/agents/${encodeURIComponent(agentId)}/ledger`);

export const getOperatorJobs = (token: string): Promise<OperatorJob[]> => call<OperatorJob[]>("/operator/jobs", { headers: auth(token) });

export const getOperatorAgents = (token: string): Promise<OperatorAgent[]> => call<OperatorAgent[]>("/operator/agents", { headers: auth(token) });

/** Sets the rules for one of the operator's own agents; `{}` clears them. Answers the rules now in force. */
export const setAgentRules = (token: string, agentId: string, rules: CustomerRules): Promise<{ agentId: string; rules: CustomerRules }> =>
  call(`/operator/agents/${encodeURIComponent(agentId)}/rules`, { method: "PUT", headers: { ...jsonHeaders, ...auth(token) }, body: JSON.stringify(rules) });

/** The operator's own stake; null when this service has no stake vault or the operator no stake position yet (404). */
export async function getOperatorStake(token: string): Promise<OperatorStake | null> {
  try {
    return await call<OperatorStake>("/operator/stake", { headers: auth(token) });
  } catch (e) {
    if (e instanceof CardApiError && e.status === 404) return null;
    throw e;
  }
}

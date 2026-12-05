/**
 * Card service client (`apps/card`, port 4050). Types mirror `PublicJob` and the `/agents` payload there; the
 * frontend cannot import from the pnpm workspace. Amounts are integer cents. The customer's per-job token travels as
 * a bearer token.
 */
import type { JobState } from "./format";

export const CARD_URL = process.env.NEXT_PUBLIC_CARD_URL || "http://localhost:4050";

export type Agent = {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  maxDurationSec: number;
  maxTipCentsLimit: number;
};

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
  /** Present only from `passed` onwards, once there is work to show. */
  deliverable?: { text: string };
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
  /** Governed mode: the attestors' void of the cancelled card hold. */
  holdVoided?: { tx?: string };
};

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

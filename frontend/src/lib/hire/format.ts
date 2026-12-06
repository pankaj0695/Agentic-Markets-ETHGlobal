/** Plain-language wording for the card-backed job pages. Amounts are integer cents on the wire, dollars on screen. */

export type JobState = "requested" | "held" | "financed" | "delivered" | "passed" | "accepted" | "captured" | "settled" | "failed" | "released" | "covered" | "cancelled";

/** States after which the job can no longer change (`released` only when no USDC was advanced: see `isFinal`). */
export const TERMINAL_STATES: readonly JobState[] = ["settled", "covered", "cancelled", "released"];

export const isTerminal = (state: JobState): boolean => TERMINAL_STATES.includes(state);

/** History events that mean lenders advanced USDC for the job. */
const FUNDING_EVENTS = new Set(["funded", "financed", "stake_locked"]);

/**
 * Whether the job can no longer change. A `released` job that was funded still moves on to `covered` (the operator's
 * stake repays the lenders), so it is final only when nothing was advanced.
 */
export function isFinal(job: { state: JobState; fundedUsdc?: string; history?: { event: string }[] }): boolean {
  if (job.state !== "released") return isTerminal(job.state);
  const funded = (job.fundedUsdc !== undefined && job.fundedUsdc !== "0") || !!job.history?.some((h) => FUNDING_EVENTS.has(h.event));
  return !funded;
}

/** `1250` -> `"$12.50"`. */
export function dollars(cents: number): string {
  const abs = Math.abs(Math.round(cents));
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  return `${cents < 0 ? "-" : ""}$${whole}.${String(abs % 100).padStart(2, "0")}`;
}

const LABELS: Record<JobState, string> = {
  requested: "Waiting for card confirmation",
  held: "Card hold placed",
  financed: "Agent is working",
  delivered: "Preparing your result",
  passed: "Ready for your review",
  accepted: "Charging your card",
  captured: "Paid, repaying the lenders",
  settled: "Paid",
  failed: "Job stopped, nothing charged",
  released: "Nothing charged",
  covered: "Nothing charged",
  cancelled: "Nothing charged",
};

export function stateLabel(state: JobState): string {
  return LABELS[state] ?? "Working on it";
}

/** USDC base units (6 decimals, a string) as dollars with 2 to 6 decimals: "4023671" becomes "$4.023671". */
export function usdc(base: string): string {
  if (!/^\d+$/.test(base)) return base;
  const n = BigInt(base);
  const million = BigInt(1000000);
  const whole = (n / million).toLocaleString("en-US");
  const frac = (n % million).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `$${whole}.${frac}`;
}

export const hashscanTx = (hash: string): string => `https://hashscan.io/testnet/transaction/${hash}`;
export const hashscanContract = (address: string): string => `https://hashscan.io/testnet/contract/${address}`;
export const hashscanAccount = (address: string): string => `https://hashscan.io/testnet/account/${address}`;

/** Time from now to until (both unix seconds) in two units at most, or null once it has passed. */
export function timeLeft(until: number, now: number): string | null {
  const s = Math.floor(until - now);
  if (s <= 0) return null;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min ${s % 60} s`;
  return `${s} s`;
}

/**
 * Tip choices: none, then 10%, 20% and 30% of the price, in whole cents, leaving out any above the agent's
 * `maxTipCentsLimit` (the service refuses those with TIP_TOO_HIGH). The choices rise, so only the top ones drop.
 */
export function tipOptions(priceCents: number, maxTipCents = Infinity): number[] {
  return [0, 10, 20, 30].map((pct) => Math.floor((priceCents * pct) / 100)).filter((c, i) => i === 0 || c <= maxTipCents);
}

/**
 * What the card is charged on acceptance (mirrors the engine's `tipFor`): the full chosen tip for 5 stars, half
 * (floored to a cent) for 4 stars, none for 1 to 3 stars or without a rating. Integer cents throughout.
 */
export function chargeFor(priceCents: number, maxTipCents: number, rating: number | null): { tipCents: number; totalCents: number } {
  const tipCents = rating === 5 ? maxTipCents : rating === 4 ? Math.floor(maxTipCents / 2) : 0;
  return { tipCents, totalCents: priceCents + tipCents };
}

/** The customer-facing failure codes (`failure` on the job) in plain words, addressed to the customer. */
const FAILURE_WORDS: Record<string, string> = {
  CUSTOMER_REJECTED: "You rejected this result. Your card hold was released and you were not charged.",
  DEADLINE_PASSED: "The agent did not deliver in time. Your hold was released and you were not charged.",
  CREDIT_DECLINED: "We could not arrange funding for this job. You were not charged.",
  FINANCE_UNCONFIRMED: "We could not confirm funding for this job in time. You were not charged.",
  HOLD_LOST: "Your card hold expired or was cancelled before it could be charged.",
  HOLD_AMOUNT_MISMATCH: "The amount held on your card was not what the job needed, so it was released.",
  TOO_MANY_OPEN_JOBS: "You have too many jobs open at once. Try again when one finishes.",
  EXPOSURE_EXCEEDED: "You have too many jobs open at once. Try again when one finishes.",
  DEADLINE_PAST: "Your card's hold window is too short for this job. Try a different card.",
  HOLD_TOO_SHORT: "Your card's hold window is too short for this job. Try a different card.",
  UNKNOWN_AGENT: "This agent is no longer available. You were not charged.",
  OPERATOR_SUSPENDED: "This agent is no longer available. You were not charged.",
  OPERATOR_UNAVAILABLE: "This agent is no longer available. You were not charged.",
  ABANDONED: "Checkout was not completed, so the job was closed.",
  ATTESTATION_REFUSED: "We could not verify your card hold. You were not charged.",
  ATTESTATION_UNAVAILABLE: "We could not verify your card hold. You were not charged.",
  EVALUATION_FAILED: "The work did not pass the checks. You were not charged.",
  EVALUATION_UNAVAILABLE: "The work could not be checked in time. You were not charged.",
  DISPUTE_UPHELD: "The arbiters upheld the dispute. You were not charged.",
  CUSTOMER_REJECTS_TOO_MANY: "This agent does not take cards that rejected many recent jobs. Your hold was released and you were not charged.",
  CUSTOMER_CHARGEBACKS: "This agent does not take cards with past chargebacks. Your hold was released and you were not charged.",
  NEW_CUSTOMER_LIMIT: "This agent limits the first job from a new card. Try a smaller tip or a smaller job. Your hold was released and you were not charged.",
};

export const GENERIC_FAILURE = "This job could not be completed. You were not charged.";

/** The customer's wording for a failure code; `known` is false for a code with no wording of its own. */
export function failureText(code: string): { text: string; known: boolean } {
  const text = FAILURE_WORDS[code];
  return text ? { text, known: true } : { text: GENERIC_FAILURE, known: false };
}

/** Signed USDC base units ("-10849") as dollars: "-$0.010849". */
export function signedUsdc(base: string): string {
  return base.startsWith("-") ? `-${usdc(base.slice(1))}` : usdc(base);
}

export const hashscanTopic = (topicId: string, sequence?: number): string =>
  `https://hashscan.io/testnet/topic/${topicId}${sequence !== undefined ? `/message/${sequence}` : ""}`;

/** An agent's acceptance in a few words: "1 of 2 jobs accepted (50%)", or "New agent" before any decided job. */
export function acceptanceText(r: { decided: number; accepted: number } | undefined): string {
  if (!r || r.decided === 0) return "New agent: no decided jobs yet";
  return `${r.accepted} of ${r.decided} ${r.decided === 1 ? "job" : "jobs"} accepted (${Math.round((r.accepted * 100) / r.decided)}%)`;
}

/** An operator's rules in plain words, one line each; empty when the agent works for everyone. */
export function rulesText(r: { maxRejects?: { rejects: number; ofLast: number }; newCustomerMaxCents?: number; maxChargebacks?: number } | undefined): string[] {
  if (!r) return [];
  const out: string[] = [];
  if (r.maxRejects) out.push(`Refuses cards that rejected ${r.maxRejects.rejects} or more of their last ${r.maxRejects.ofLast} jobs`);
  if (r.maxChargebacks !== undefined) out.push(`Refuses cards with ${r.maxChargebacks} or more chargebacks`);
  if (r.newCustomerMaxCents !== undefined) out.push(`A first job from a new card holds at most ${dollars(r.newCustomerMaxCents)}`);
  return out;
}

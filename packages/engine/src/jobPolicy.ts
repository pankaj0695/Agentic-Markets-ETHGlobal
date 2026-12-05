/**
 * Money and eligibility rules for card-backed jobs. Pure and bigint-only: card amounts are integer cents, USDC is
 * base units (6 decimals), and 1 cent is 10,000 base units.
 */

export const MIN_JOB_PRICE_CENTS = 500n;
export const MAX_TIP_BPS = 3000n;
/** The job's deadline plus the acceptance window must end this long before the hold's `capture_before`. */
export const HOLD_BUFFER_SEC = 21_600n;
/** How long the customer has after the deadline to accept; silence is acceptance, with no tip. */
export const ACCEPT_WINDOW_SEC = 86_400n;
export const MAX_OPEN_JOBS_PER_CARD = 3;
export const MAX_OPEN_EXPOSURE_CENTS = 20_000n;
export const TIP_OPERATOR_BPS = 8000n;
export const TIP_LENDER_BPS = 1000n;
export const TIP_RESERVE_BPS = 1000n;
export const USDC_PER_CENT = 10_000n;

const BPS = 10_000n;

export function centsToUsdc(cents: bigint): bigint {
  return cents * USDC_PER_CENT;
}

/** Tip by the customer's rating: 5 pays the full max tip, 4 half (floored), anything else nothing. */
export function tipFor(maxTipCents: bigint, rating: number | null): bigint {
  if (rating === null) return 0n;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new RangeError(`rating must be an integer 1..5, got ${rating}`);
  if (rating === 5) return maxTipCents;
  if (rating === 4) return maxTipCents / 2n;
  return 0n;
}

/** Cents to capture from the hold: nothing when the evaluator failed the job, else price plus the rated tip. */
export function captureAmount(i: {
  priceCents: bigint;
  maxTipCents: bigint;
  verdict: "pass" | "fail";
  rating: number | null;
}): bigint {
  if (i.verdict === "fail") return 0n;
  return i.priceCents + tipFor(i.maxTipCents, i.rating);
}

/** Operator 80%, lenders 10%, reserve 10%; rounding dust goes to the operator. */
export function splitTip(tipCents: bigint): { operator: bigint; lenders: bigint; reserve: bigint } {
  const lenders = (tipCents * TIP_LENDER_BPS) / BPS;
  const reserve = (tipCents * TIP_RESERVE_BPS) / BPS;
  return { operator: tipCents - lenders - reserve, lenders, reserve };
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** Who absorbs a loss on a failed, financed job: the operator's stake, then the reserve, then the lenders. */
export function lossWaterfall(i: { owed: bigint; stake: bigint; reserve: bigint }): {
  fromStake: bigint;
  fromReserve: bigint;
  lenderLoss: bigint;
} {
  if (i.owed < 0n || i.stake < 0n || i.reserve < 0n) throw new RangeError("owed, stake and reserve must not be negative");
  const fromStake = min(i.owed, i.stake);
  const fromReserve = min(i.owed - fromStake, i.reserve);
  return { fromStake, fromReserve, lenderLoss: i.owed - fromStake - fromReserve };
}

export type TermsResult = { ok: true } | { ok: false; code: "PRICE_TOO_LOW" | "TIP_TOO_HIGH" | "NEGATIVE_TIP" };

export function checkJobTerms(i: { priceCents: bigint; maxTipCents: bigint }): TermsResult {
  if (i.priceCents < MIN_JOB_PRICE_CENTS) return { ok: false, code: "PRICE_TOO_LOW" };
  if (i.maxTipCents < 0n) return { ok: false, code: "NEGATIVE_TIP" };
  if (i.maxTipCents * BPS > i.priceCents * MAX_TIP_BPS) return { ok: false, code: "TIP_TOO_HIGH" };
  return { ok: true };
}

export type WindowResult = { ok: true; acceptBy: bigint } | { ok: false; code: "DEADLINE_PAST" | "HOLD_TOO_SHORT" };

/** All times are unix seconds. The hold must outlast the deadline, the acceptance window and the buffer. */
export function checkHoldWindow(i: { now: bigint; deadline: bigint; captureBefore: bigint }): WindowResult {
  if (i.deadline <= i.now) return { ok: false, code: "DEADLINE_PAST" };
  const acceptBy = i.deadline + ACCEPT_WINDOW_SEC;
  if (acceptBy + HOLD_BUFFER_SEC > i.captureBefore) return { ok: false, code: "HOLD_TOO_SHORT" };
  return { ok: true, acceptBy };
}

export type LimitsResult = { ok: true } | { ok: false; code: "TOO_MANY_OPEN_JOBS" | "EXPOSURE_EXCEEDED" };

export function checkCustomerLimits(i: { openJobs: number; openExposureCents: bigint; newExposureCents: bigint }): LimitsResult {
  if (i.openJobs >= MAX_OPEN_JOBS_PER_CARD) return { ok: false, code: "TOO_MANY_OPEN_JOBS" };
  if (i.openExposureCents + i.newExposureCents > MAX_OPEN_EXPOSURE_CENTS) return { ok: false, code: "EXPOSURE_EXCEEDED" };
  return { ok: true };
}

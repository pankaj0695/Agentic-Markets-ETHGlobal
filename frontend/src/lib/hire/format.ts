/** Plain-language wording for the card-backed job pages. Amounts are integer cents on the wire, dollars on screen. */

export type JobState = "requested" | "held" | "financed" | "delivered" | "passed" | "accepted" | "captured" | "settled" | "failed" | "released" | "covered" | "cancelled";

/** States after which the job can no longer change. */
export const TERMINAL_STATES: readonly JobState[] = ["settled", "covered", "cancelled", "released"];

export const isTerminal = (state: JobState): boolean => TERMINAL_STATES.includes(state);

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
  delivered: "Checking the work",
  passed: "Ready for your review",
  accepted: "Finalising payment",
  captured: "Finalising payment",
  settled: "Paid",
  failed: "Work was not delivered",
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

/** Tip choices: none, then 10%, 20% and 30% of the price, in whole cents. */
export function tipOptions(priceCents: number): number[] {
  return [0, 10, 20, 30].map((pct) => Math.floor((priceCents * pct) / 100));
}

/**
 * What the card is charged on acceptance (mirrors the engine's `tipFor`): the full chosen tip for 5 stars, half
 * (floored to a cent) for 4 stars, none for 1 to 3 stars or without a rating. Integer cents throughout.
 */
export function chargeFor(priceCents: number, maxTipCents: number, rating: number | null): { tipCents: number; totalCents: number } {
  const tipCents = rating === 5 ? maxTipCents : rating === 4 ? Math.floor(maxTipCents / 2) : 0;
  return { tipCents, totalCents: priceCents + tipCents };
}

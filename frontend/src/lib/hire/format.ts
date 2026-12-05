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

/** Tip choices: none, then 10%, 20% and 30% of the price, in whole cents. */
export function tipOptions(priceCents: number): number[] {
  return [0, 10, 20, 30].map((pct) => Math.floor((priceCents * pct) / 100));
}

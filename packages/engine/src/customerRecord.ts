/**
 * Reputation on both sides: a customer's record (keyed by their card, kept by the card service) and the rules an
 * operator sets for its agent. The platform publishes the facts and applies the operator's rules mechanically; it never
 * judges the work. Pure.
 */

export type CustomerOutcome = "accepted" | "rejected";

export type CustomerRecord = {
  /** Jobs the customer decided: accepted (silence until the deadline counts) or rejected. */
  decided: number;
  accepted: number;
  rejected: number;
  /** Card chargebacks opened after a capture. */
  chargebacks: number;
  /** Each decided job's outcome, newest first. */
  recent: CustomerOutcome[];
};

/** An operator's rules for who its agent works for. Every rule is optional; none set means everyone is welcome. */
export type CustomerRules = {
  /** Refuse a card that rejected at least `rejects` of its last `ofLast` decided jobs. */
  maxRejects?: { rejects: number; ofLast: number };
  /** The largest job (price plus the most tip, in cents) for a card with no decided job yet. */
  newCustomerMaxCents?: number;
  /** Refuse a card with at least this many chargebacks. */
  maxChargebacks?: number;
};

export type CustomerRuleCode = "CUSTOMER_REJECTS_TOO_MANY" | "NEW_CUSTOMER_LIMIT" | "CUSTOMER_CHARGEBACKS";

export type CustomerRulesResult = { ok: true } | { ok: false; code: CustomerRuleCode; detail: string };

/** One past job of the card: when it was created, how the customer decided (absent: undecided), any chargeback. */
export type CustomerJobFact = { at: number; outcome?: CustomerOutcome; chargeback: boolean };

export function customerRecordOf(jobs: CustomerJobFact[]): CustomerRecord {
  const recent = jobs
    .filter((j): j is CustomerJobFact & { outcome: CustomerOutcome } => j.outcome !== undefined)
    .sort((a, b) => b.at - a.at)
    .map((j) => j.outcome);
  return {
    decided: recent.length,
    accepted: recent.filter((o) => o === "accepted").length,
    rejected: recent.filter((o) => o === "rejected").length,
    chargebacks: jobs.filter((j) => j.chargeback).length,
    recent,
  };
}

const cents = (c: bigint | number): string => `$${(Number(c) / 100).toFixed(2)}`;

export function checkCustomerRules(i: { record: CustomerRecord; rules: CustomerRules; newExposureCents: bigint }): CustomerRulesResult {
  const { record, rules } = i;
  if (rules.maxRejects) {
    const { rejects, ofLast } = rules.maxRejects;
    const last = record.recent.slice(0, ofLast);
    const rejected = last.filter((o) => o === "rejected").length;
    if (rejected >= rejects) {
      return { ok: false, code: "CUSTOMER_REJECTS_TOO_MANY", detail: `this card rejected ${rejected} of its last ${last.length} decided jobs; this agent refuses ${rejects} or more of the last ${ofLast}` };
    }
  }
  if (rules.maxChargebacks !== undefined && record.chargebacks >= rules.maxChargebacks) {
    return { ok: false, code: "CUSTOMER_CHARGEBACKS", detail: `this card has ${record.chargebacks} chargebacks; this agent refuses ${rules.maxChargebacks} or more` };
  }
  if (rules.newCustomerMaxCents !== undefined && record.decided === 0 && i.newExposureCents > BigInt(rules.newCustomerMaxCents)) {
    return { ok: false, code: "NEW_CUSTOMER_LIMIT", detail: `a first job with this agent is limited to ${cents(rules.newCustomerMaxCents)}; this one holds ${cents(i.newExposureCents)}` };
  }
  return { ok: true };
}

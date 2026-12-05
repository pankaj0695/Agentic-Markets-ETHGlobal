/**
 * The card-backed job state machine. Pure: it only says which state follows which event; the service that owns
 * persistence and side effects lives in `apps/card`.
 *
 * requested -holdConfirmed-> held -financed-> financed -delivered-> delivered -evaluatedPass-> passed
 * -accepted-> accepted -captured-> captured -repaid-> settled. Failure paths end in `failed`, then `released`
 * and `covered`; a hold that never confirms, or a customer over their limits, ends in `cancelled`.
 */

export type JobState =
  | "requested"
  | "held"
  | "financed"
  | "delivered"
  | "passed"
  | "accepted"
  | "captured"
  | "settled"
  | "failed"
  | "released"
  | "covered"
  | "cancelled";

export type JobEvent =
  | "holdConfirmed"
  | "holdFailed"
  | "limitsExceeded"
  | "financed"
  | "financingFailed"
  | "holdLost"
  | "attestationRefused"
  | "delivered"
  | "deadlinePassed"
  | "evaluatedPass"
  | "evaluatedFail"
  | "verdictOverturned"
  /** Financing-only mode: the customer rejects the delivered work instead of accepting it. */
  | "customerRejected"
  | "accepted"
  | "captured"
  | "repaid"
  | "released"
  | "covered";

export class JobTransitionError extends Error {
  readonly state: JobState;
  readonly event: JobEvent;
  constructor(state: JobState, event: JobEvent) {
    super(`illegal job transition: state "${state}" does not accept event "${event}"`);
    this.name = "JobTransitionError";
    this.state = state;
    this.event = event;
  }
}

const TRANSITIONS: Readonly<Partial<Record<JobState, Partial<Record<JobEvent, JobState>>>>> = {
  requested: { holdConfirmed: "held", holdFailed: "cancelled" },
  // Governed mode: the hold attestors' quorum was refused by a HoldAttestor cap, so the job is cancelled unfunded.
  held: { financed: "financed", financingFailed: "failed", limitsExceeded: "cancelled", holdLost: "failed", attestationRefused: "cancelled" },
  financed: { delivered: "delivered", deadlinePassed: "failed", holdLost: "failed" },
  delivered: { evaluatedPass: "passed", evaluatedFail: "failed", holdLost: "failed" },
  // Governed mode: a customer's dispute overturned the Pass verdict to Fail.
  passed: { accepted: "accepted", holdLost: "failed", verdictOverturned: "failed", customerRejected: "failed" },
  // A capture that finds the hold cancelled or expired: the lenders are covered like any other lost hold.
  accepted: { captured: "captured", holdLost: "failed" },
  captured: { repaid: "settled" },
  failed: { released: "released" },
  released: { covered: "covered" },
};

/** The state after `event`, or a `JobTransitionError` when the lifecycle does not allow it. */
export function nextJobState(state: JobState, event: JobEvent): JobState {
  const next = TRANSITIONS[state]?.[event];
  if (next === undefined) throw new JobTransitionError(state, event);
  return next;
}

/** `released` is final only when no USDC was ever advanced; otherwise the lenders still have to be covered. */
export function isJobTerminal(state: JobState, fundedUsdc: bigint): boolean {
  if (state === "settled" || state === "covered" || state === "cancelled") return true;
  return state === "released" && fundedUsdc === 0n;
}

const OPEN: ReadonlySet<JobState> = new Set(["held", "financed", "delivered", "passed", "accepted", "captured"]);

/** Whether the job counts toward the customer's open-job and exposure limits. */
export function isJobOpen(state: JobState): boolean {
  return OPEN.has(state);
}

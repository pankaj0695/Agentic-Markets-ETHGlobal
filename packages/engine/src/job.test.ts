import { describe, expect, it } from "vitest";
import { isJobOpen, isJobTerminal, JobTransitionError, nextJobState, type JobEvent, type JobState } from "./job.js";

const LEGAL: [JobState, JobEvent, JobState][] = [
  ["requested", "holdConfirmed", "held"],
  ["held", "financed", "financed"],
  ["financed", "delivered", "delivered"],
  ["delivered", "evaluatedPass", "passed"],
  ["passed", "accepted", "accepted"],
  ["accepted", "captured", "captured"],
  ["captured", "repaid", "settled"],
  ["delivered", "evaluatedFail", "failed"],
  ["financed", "deadlinePassed", "failed"],
  ["held", "financingFailed", "failed"],
  ["requested", "holdFailed", "cancelled"],
  ["held", "limitsExceeded", "cancelled"],
  ["held", "holdLost", "failed"],
  ["financed", "holdLost", "failed"],
  ["delivered", "holdLost", "failed"],
  ["passed", "holdLost", "failed"],
  ["accepted", "holdLost", "failed"],
  ["failed", "released", "released"],
  ["released", "covered", "covered"],
  ["held", "attestationRefused", "cancelled"],
  ["passed", "verdictOverturned", "failed"],
  ["passed", "customerRejected", "failed"],
];

describe("nextJobState", () => {
  it.each(LEGAL)("%s --%s--> %s", (from, event, to) => {
    expect(nextJobState(from, event)).toBe(to);
  });

  it.each<[JobState, JobEvent]>([
    ["requested", "financed"],
    ["held", "delivered"],
    ["settled", "released"],
    ["captured", "holdLost"],
    ["cancelled", "holdConfirmed"],
    ["financed", "attestationRefused"],
    ["delivered", "verdictOverturned"],
    ["accepted", "verdictOverturned"],
    ["delivered", "customerRejected"],
    ["accepted", "customerRejected"],
  ])("rejects %s --%s-->", (from, event) => {
    expect(() => nextJobState(from, event)).toThrow(JobTransitionError);
    expect(() => nextJobState(from, event)).toThrow(new RegExp(`${from}.*${event}`));
  });

  it("carries the state and event on the error", () => {
    try {
      nextJobState("held", "repaid");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(JobTransitionError);
      expect((e as JobTransitionError).state).toBe("held");
      expect((e as JobTransitionError).event).toBe("repaid");
    }
  });
});

describe("isJobTerminal", () => {
  it("settled, covered and cancelled are terminal", () => {
    for (const s of ["settled", "covered", "cancelled"] as const) expect(isJobTerminal(s, 5n)).toBe(true);
  });
  it("released is terminal only when nothing was funded", () => {
    expect(isJobTerminal("released", 0n)).toBe(true);
    expect(isJobTerminal("released", 1n)).toBe(false);
  });
  it("other states are not terminal", () => {
    for (const s of ["requested", "held", "financed", "delivered", "passed", "accepted", "captured", "failed"] as const)
      expect(isJobTerminal(s, 0n)).toBe(false);
  });
});

describe("isJobOpen", () => {
  it("counts held through captured", () => {
    for (const s of ["held", "financed", "delivered", "passed", "accepted", "captured"] as const)
      expect(isJobOpen(s)).toBe(true);
  });
  it("does not count the rest", () => {
    for (const s of ["requested", "settled", "failed", "released", "covered", "cancelled"] as const)
      expect(isJobOpen(s)).toBe(false);
  });
});

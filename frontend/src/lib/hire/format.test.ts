import { describe, expect, it } from "vitest";
import { dollars, stateLabel, tipOptions, type JobState } from "./format";

const ALL: JobState[] = ["requested", "held", "financed", "delivered", "passed", "accepted", "captured", "settled", "failed", "released", "covered", "cancelled"];

describe("dollars", () => {
  it("formats cents as dollars", () => {
    expect(dollars(1250)).toBe("$12.50");
    expect(dollars(0)).toBe("$0.00");
    expect(dollars(5)).toBe("$0.05");
    expect(dollars(100000)).toBe("$1,000.00");
  });
});

describe("stateLabel", () => {
  it("has a plain-language label for every state", () => {
    for (const s of ALL) expect(stateLabel(s).length).toBeGreaterThan(3);
    expect(new Set(ALL.map(stateLabel)).size).toBeGreaterThan(6);
  });
  it("uses the agreed wording", () => {
    expect(stateLabel("requested")).toBe("Waiting for card confirmation");
    expect(stateLabel("held")).toBe("Card hold placed");
    expect(stateLabel("financed")).toBe("Agent is working");
    expect(stateLabel("delivered")).toBe("Checking the work");
    expect(stateLabel("passed")).toBe("Ready for your review");
    expect(stateLabel("accepted")).toBe("Finalising payment");
    expect(stateLabel("captured")).toBe("Finalising payment");
    expect(stateLabel("settled")).toBe("Paid");
    expect(stateLabel("failed")).toBe("Work was not delivered");
    for (const s of ["covered", "released", "cancelled"] as const) expect(stateLabel(s)).toBe("Nothing charged");
  });
  it("does not throw for an unknown state", () => {
    expect(stateLabel("weird" as JobState)).toBe("Working on it");
  });
});

describe("tipOptions", () => {
  it("offers none, 10%, 20% and 30% of the price in cents", () => {
    expect(tipOptions(1000)).toEqual([0, 100, 200, 300]);
    expect(tipOptions(1250)).toEqual([0, 125, 250, 375]);
  });
  it("rounds down to whole cents", () => {
    expect(tipOptions(999)).toEqual([0, 99, 199, 299]);
  });
});

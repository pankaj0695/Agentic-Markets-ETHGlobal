import { describe, expect, it } from "vitest";
import { acceptanceText, chargeFor, dollars, failureText, GENERIC_FAILURE, hashscanContract, hashscanTopic, hashscanTx, isFinal, signedUsdc, timeLeft, usdc, stateLabel, rulesText, tipOptions, type JobState } from "./format";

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
    expect(stateLabel("delivered")).toBe("Preparing your result");
    expect(stateLabel("passed")).toBe("Ready for your review");
    expect(stateLabel("accepted")).toBe("Charging your card");
    expect(stateLabel("captured")).toBe("Paid, repaying the lenders");
    expect(stateLabel("settled")).toBe("Paid");
    expect(stateLabel("failed")).toBe("Job stopped, nothing charged");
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
  it("leaves out choices above the agent's tip limit", () => {
    expect(tipOptions(1000, 250)).toEqual([0, 100, 200]);
    expect(tipOptions(1000, 0)).toEqual([0]);
  });
});

describe("chargeFor", () => {
  it("charges the price only when there is no rating", () => {
    expect(chargeFor(1250, 375, null)).toEqual({ tipCents: 0, totalCents: 1250 });
  });
  it("gives no tip for 1 to 3 stars", () => {
    for (const r of [1, 2, 3]) expect(chargeFor(1250, 375, r)).toEqual({ tipCents: 0, totalCents: 1250 });
  });
  it("gives half the tip, floored to a cent, for 4 stars (odd max tip)", () => {
    expect(chargeFor(1250, 375, 4)).toEqual({ tipCents: 187, totalCents: 1437 });
    expect(chargeFor(1000, 200, 4)).toEqual({ tipCents: 100, totalCents: 1100 });
  });
  it("gives the full tip for 5 stars", () => {
    expect(chargeFor(1250, 375, 5)).toEqual({ tipCents: 375, totalCents: 1625 });
  });
  it("with no tip chosen the total is always the price", () => {
    expect(chargeFor(1000, 0, 5)).toEqual({ tipCents: 0, totalCents: 1000 });
  });
});

describe("usdc", () => {
  it("shows base units as dollars with 2 to 6 decimals", () => {
    expect(usdc("5000000")).toBe("$5.00");
    expect(usdc("4023671")).toBe("$4.023671");
    expect(usdc("100000")).toBe("$0.10");
    expect(usdc("150000")).toBe("$0.15");
    expect(usdc("2010849")).toBe("$2.010849");
    expect(usdc("0")).toBe("$0.00");
    expect(usdc("1234567890")).toBe("$1,234.56789");
  });
  it("falls back to the raw value when it is not an integer", () => {
    expect(usdc("abc")).toBe("abc");
  });
});

describe("hashscan links", () => {
  it("points at the testnet", () => {
    expect(hashscanTx("0xabc")).toBe("https://hashscan.io/testnet/transaction/0xabc");
    expect(hashscanContract("0xdef")).toBe("https://hashscan.io/testnet/contract/0xdef");
  });
});

describe("timeLeft", () => {
  it("counts down in plain words", () => {
    expect(timeLeft(1000, 1000)).toBeNull();
    expect(timeLeft(1000, 1001)).toBeNull();
    expect(timeLeft(1045, 1000)).toBe("45 s");
    expect(timeLeft(1000 + 125, 1000)).toBe("2 min 5 s");
    expect(timeLeft(1000 + 3 * 3600 + 120, 1000)).toBe("3 h 2 min");
  });
});

describe("isFinal", () => {
  it("treats settled, covered and cancelled as final", () => {
    for (const state of ["settled", "covered", "cancelled"] as const) expect(isFinal({ state, history: [] })).toBe(true);
  });
  it("treats released as final only when nothing was advanced", () => {
    expect(isFinal({ state: "released", history: [{ event: "created" }] })).toBe(true);
    expect(isFinal({ state: "released", fundedUsdc: "4000000", history: [] })).toBe(false);
    expect(isFinal({ state: "released", history: [{ event: "financed" }] })).toBe(false);
  });
  it("treats moving states as not final", () => {
    for (const state of ["failed", "accepted", "captured", "passed"] as const) expect(isFinal({ state, history: [] })).toBe(false);
  });
});

describe("failureText", () => {
  it("words the known codes for the customer", () => {
    expect(failureText("CUSTOMER_REJECTED")).toEqual({ text: "You rejected this result. Your card hold was released and you were not charged.", known: true });
    expect(failureText("ABANDONED").text).toMatch(/checkout was not completed/i);
  });
  it("falls back to a generic sentence for an unknown code", () => {
    expect(failureText("SOMETHING_NEW")).toEqual({ text: GENERIC_FAILURE, known: false });
  });
});

describe("signedUsdc and hashscanTopic", () => {
  it("formats negative base units", () => {
    expect(signedUsdc("-10849")).toBe("-$0.010849");
    expect(signedUsdc("6076329")).toBe("$6.076329");
  });
  it("links a topic and one message", () => {
    expect(hashscanTopic("0.0.5")).toBe("https://hashscan.io/testnet/topic/0.0.5");
    expect(hashscanTopic("0.0.5", 7)).toBe("https://hashscan.io/testnet/topic/0.0.5/message/7");
  });

  it("words an agent's acceptance and its operator's rules", () => {
    expect(acceptanceText(undefined)).toMatch(/new agent/i);
    expect(acceptanceText({ decided: 1, accepted: 1 })).toBe("1 of 1 job accepted (100%)");
    expect(rulesText({})).toEqual([]);
    expect(rulesText({ maxChargebacks: 1, newCustomerMaxCents: 2000 })).toEqual(["Refuses cards with 1 or more chargebacks", "A first job from a new card holds at most $20.00"]);
    expect(failureText("CUSTOMER_REJECTS_TOO_MANY").known).toBe(true);
    expect(failureText("NEW_CUSTOMER_LIMIT").text).toMatch(/not charged/);
  });
});

import { describe, expect, it } from "vitest";
import { checkCustomerRules, customerRecordOf, type CustomerRecord } from "./customerRecord.js";

const record = (recent: ("accepted" | "rejected")[], chargebacks = 0): CustomerRecord => ({
  decided: recent.length,
  accepted: recent.filter((o) => o === "accepted").length,
  rejected: recent.filter((o) => o === "rejected").length,
  chargebacks,
  recent,
});

describe("customerRecordOf", () => {
  it("counts decided jobs newest first and ignores undecided ones", () => {
    const r = customerRecordOf([
      { at: 10, outcome: "accepted", chargeback: false },
      { at: 30, outcome: "rejected", chargeback: false },
      { at: 20, chargeback: false }, // still open, or never delivered
      { at: 40, outcome: "accepted", chargeback: true },
    ]);
    expect(r).toEqual({ decided: 3, accepted: 2, rejected: 1, chargebacks: 1, recent: ["accepted", "rejected", "accepted"] });
  });

  it("a new card has an empty record", () => {
    expect(customerRecordOf([])).toEqual({ decided: 0, accepted: 0, rejected: 0, chargebacks: 0, recent: [] });
  });
});

describe("checkCustomerRules", () => {
  const exposure = 2_600n;

  it("no rules: everyone is welcome", () => {
    expect(checkCustomerRules({ record: record(["rejected", "rejected", "rejected"], 3), rules: {}, newExposureCents: exposure })).toEqual({ ok: true });
  });

  it("refuses a customer who rejected at least N of their last M decided jobs", () => {
    const rules = { maxRejects: { rejects: 2, ofLast: 5 } };
    expect(checkCustomerRules({ record: record(["rejected", "accepted", "rejected"]), rules, newExposureCents: exposure })).toMatchObject({ ok: false, code: "CUSTOMER_REJECTS_TOO_MANY" });
    expect(checkCustomerRules({ record: record(["rejected", "accepted", "accepted"]), rules, newExposureCents: exposure })).toEqual({ ok: true });
    // Only the last M count: two old rejects behind five accepts no longer matter.
    expect(checkCustomerRules({ record: record(["accepted", "accepted", "accepted", "accepted", "accepted", "rejected", "rejected"]), rules, newExposureCents: exposure })).toEqual({ ok: true });
  });

  it("caps a first-time customer's job, and only theirs", () => {
    const rules = { newCustomerMaxCents: 2_000 };
    expect(checkCustomerRules({ record: record([]), rules, newExposureCents: 2_600n })).toMatchObject({ ok: false, code: "NEW_CUSTOMER_LIMIT" });
    expect(checkCustomerRules({ record: record([]), rules, newExposureCents: 2_000n })).toEqual({ ok: true });
    expect(checkCustomerRules({ record: record(["accepted"]), rules, newExposureCents: 2_600n })).toEqual({ ok: true });
  });

  it("refuses a customer with too many chargebacks", () => {
    const rules = { maxChargebacks: 1 };
    expect(checkCustomerRules({ record: record(["accepted"], 1), rules, newExposureCents: exposure })).toMatchObject({ ok: false, code: "CUSTOMER_CHARGEBACKS" });
    expect(checkCustomerRules({ record: record(["accepted"], 0), rules, newExposureCents: exposure })).toEqual({ ok: true });
  });

  it("says which rule refused, in words an operator and a customer can read", () => {
    const r = checkCustomerRules({ record: record(["rejected", "rejected"]), rules: { maxRejects: { rejects: 2, ofLast: 5 } }, newExposureCents: exposure });
    expect(r.ok === false && r.detail).toBe("this card rejected 2 of its last 2 decided jobs; this agent refuses 2 or more of the last 5");
  });
});

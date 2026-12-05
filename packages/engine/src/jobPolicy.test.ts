import { describe, expect, it } from "vitest";
import {
  ACCEPT_WINDOW_SEC,
  captureAmount,
  centsToUsdc,
  checkCustomerLimits,
  checkHoldWindow,
  checkJobTerms,
  HOLD_BUFFER_SEC,
  lossWaterfall,
  splitTip,
  tipFor,
} from "./jobPolicy.js";

describe("centsToUsdc", () => {
  it("is 10,000 base units per cent", () => {
    expect(centsToUsdc(0n)).toBe(0n);
    expect(centsToUsdc(500n)).toBe(5_000_000n);
  });
});

describe("tipFor", () => {
  it("pays by rating", () => {
    expect(tipFor(101n, 5)).toBe(101n);
    expect(tipFor(101n, 4)).toBe(50n);
    expect(tipFor(101n, 3)).toBe(0n);
    expect(tipFor(101n, 2)).toBe(0n);
    expect(tipFor(101n, 1)).toBe(0n);
    expect(tipFor(101n, null)).toBe(0n);
  });
  it("rejects ratings outside the integers 1..5", () => {
    for (const r of [0, 6, 4.5, -1, NaN]) expect(() => tipFor(100n, r)).toThrow(RangeError);
  });
});

describe("captureAmount", () => {
  it("captures nothing on a failed verdict", () => {
    expect(captureAmount({ priceCents: 1000n, maxTipCents: 300n, verdict: "fail", rating: 5 })).toBe(0n);
  });
  it("captures the price plus the rated tip on a pass", () => {
    const base = { priceCents: 1000n, maxTipCents: 300n, verdict: "pass" as const };
    expect(captureAmount({ ...base, rating: 5 })).toBe(1300n);
    expect(captureAmount({ ...base, rating: 4 })).toBe(1150n);
    expect(captureAmount({ ...base, rating: 2 })).toBe(1000n);
    expect(captureAmount({ ...base, rating: null })).toBe(1000n);
  });
});

describe("splitTip", () => {
  it("splits 80/10/10", () => {
    expect(splitTip(1000n)).toEqual({ operator: 800n, lenders: 100n, reserve: 100n });
  });
  it.each([0n, 1n, 7n, 999n])("parts of %s sum to the tip, dust to the operator", (tip) => {
    const s = splitTip(tip);
    expect(s.operator + s.lenders + s.reserve).toBe(tip);
    expect(s.lenders).toBe((tip * 1000n) / 10000n);
    expect(s.reserve).toBe(s.lenders);
  });
  it("gives the whole of a 1 cent tip to the operator", () => {
    expect(splitTip(1n)).toEqual({ operator: 1n, lenders: 0n, reserve: 0n });
  });
});

describe("lossWaterfall", () => {
  it("stake covers all", () => {
    expect(lossWaterfall({ owed: 50n, stake: 100n, reserve: 10n })).toEqual({ fromStake: 50n, fromReserve: 0n, lenderLoss: 0n });
  });
  it("stake plus reserve", () => {
    expect(lossWaterfall({ owed: 120n, stake: 100n, reserve: 30n })).toEqual({ fromStake: 100n, fromReserve: 20n, lenderLoss: 0n });
  });
  it("lenders lose the remainder", () => {
    expect(lossWaterfall({ owed: 200n, stake: 100n, reserve: 30n })).toEqual({ fromStake: 100n, fromReserve: 30n, lenderLoss: 70n });
  });
  it("rejects negative inputs", () => {
    expect(() => lossWaterfall({ owed: -1n, stake: 0n, reserve: 0n })).toThrow(RangeError);
    expect(() => lossWaterfall({ owed: 0n, stake: -1n, reserve: 0n })).toThrow(RangeError);
    expect(() => lossWaterfall({ owed: 0n, stake: 0n, reserve: -1n })).toThrow(RangeError);
  });
});

describe("checkJobTerms", () => {
  it("price floor is 500 cents", () => {
    expect(checkJobTerms({ priceCents: 499n, maxTipCents: 0n })).toEqual({ ok: false, code: "PRICE_TOO_LOW" });
    expect(checkJobTerms({ priceCents: 500n, maxTipCents: 0n })).toEqual({ ok: true });
  });
  it("rejects a negative tip", () => {
    expect(checkJobTerms({ priceCents: 1000n, maxTipCents: -1n })).toEqual({ ok: false, code: "NEGATIVE_TIP" });
  });
  it("tip is capped at exactly 30% of price", () => {
    expect(checkJobTerms({ priceCents: 1000n, maxTipCents: 300n })).toEqual({ ok: true });
    expect(checkJobTerms({ priceCents: 1000n, maxTipCents: 301n })).toEqual({ ok: false, code: "TIP_TOO_HIGH" });
  });
});

describe("checkHoldWindow", () => {
  const now = 1_000n;
  it("rejects a deadline that is not in the future", () => {
    expect(checkHoldWindow({ now, deadline: now, captureBefore: 10n ** 9n })).toEqual({ ok: false, code: "DEADLINE_PAST" });
    expect(checkHoldWindow({ now, deadline: now - 1n, captureBefore: 10n ** 9n })).toEqual({ ok: false, code: "DEADLINE_PAST" });
  });
  it("needs the accept window plus buffer before capture_before, exactly", () => {
    const deadline = now + 100n;
    const acceptBy = deadline + ACCEPT_WINDOW_SEC;
    const edge = acceptBy + HOLD_BUFFER_SEC;
    expect(checkHoldWindow({ now, deadline, captureBefore: edge })).toEqual({ ok: true, acceptBy });
    expect(checkHoldWindow({ now, deadline, captureBefore: edge - 1n })).toEqual({ ok: false, code: "HOLD_TOO_SHORT" });
  });
});

describe("checkCustomerLimits", () => {
  it("allows at most 3 open jobs", () => {
    expect(checkCustomerLimits({ openJobs: 2, openExposureCents: 0n, newExposureCents: 100n })).toEqual({ ok: true });
    expect(checkCustomerLimits({ openJobs: 3, openExposureCents: 0n, newExposureCents: 100n })).toEqual({ ok: false, code: "TOO_MANY_OPEN_JOBS" });
  });
  it("allows at most 20,000 cents of exposure", () => {
    expect(checkCustomerLimits({ openJobs: 0, openExposureCents: 19_000n, newExposureCents: 1_000n })).toEqual({ ok: true });
    expect(checkCustomerLimits({ openJobs: 0, openExposureCents: 19_000n, newExposureCents: 1_001n })).toEqual({ ok: false, code: "EXPOSURE_EXCEEDED" });
  });
});

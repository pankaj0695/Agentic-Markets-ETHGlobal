import { describe, expect, it } from "vitest";
import { TokenBucket } from "./ratelimit.js";

describe("TokenBucket", () => {
  it("allows a burst of the per-minute rate, then asks to retry when the next token is due", () => {
    let t = 1_000_000;
    const b = new TokenBucket(6, () => t);
    for (let i = 0; i < 6; i++) expect(b.take("1.2.3.4")).toBe(0);
    expect(b.take("1.2.3.4")).toBe(10); // one token every 10 s
    t += 4_000;
    expect(b.take("1.2.3.4")).toBe(6);
    t += 6_000;
    expect(b.take("1.2.3.4")).toBe(0);
    expect(b.take("1.2.3.4")).toBe(10);
  });

  it("keeps one bucket per client", () => {
    const b = new TokenBucket(1, () => 0);
    expect(b.take("a")).toBe(0);
    expect(b.take("a")).toBe(60);
    expect(b.take("b")).toBe(0);
  });

  it("refills to the rate and no further", () => {
    let t = 0;
    const b = new TokenBucket(2, () => t);
    b.take("a");
    t += 3_600_000;
    expect(b.take("a")).toBe(0);
    expect(b.take("a")).toBe(0);
    expect(b.take("a")).toBe(30);
  });

  it("forgets full buckets once it tracks many clients", () => {
    let t = 0;
    const b = new TokenBucket(60, () => t, { maxTracked: 3 });
    for (const k of ["a", "b", "c", "d"]) b.take(k);
    t += 60_000;
    b.take("e");
    expect(b.size).toBeLessThanOrEqual(3);
  });
});

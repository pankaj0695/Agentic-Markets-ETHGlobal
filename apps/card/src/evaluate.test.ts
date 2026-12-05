import { describe, expect, it } from "vitest";
import { deterministicChecks, evaluate, MAX_DELIVERABLE_CHARS } from "./evaluate.js";
import { FakeJudge } from "./test/fakes.js";

const criteria = { minChars: 20, minSources: 2, mustInclude: ["Alpha", "beta"] };
const good = "alpha and BETA findings https://a.example/x and https://b.example/y.";
const byName = (checks: ReturnType<typeof deterministicChecks>) => Object.fromEntries(checks.map((c) => [c.name, c]));

describe("deterministicChecks", () => {
  it("runs the five checks in order and passes good text", () => {
    const checks = deterministicChecks(criteria, good);
    expect(checks.map((c) => c.name)).toEqual(["not_empty", "max_size", "min_length", "sources", "must_include"]);
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  it("fails empty and whitespace text", () => {
    expect(byName(deterministicChecks(criteria, "  \n "))["not_empty"]!.ok).toBe(false);
  });

  it("fails oversize text", () => {
    const c = byName(deterministicChecks({ minChars: 0, minSources: 0, mustInclude: [] }, "x".repeat(MAX_DELIVERABLE_CHARS + 1)));
    expect(c["max_size"]!.ok).toBe(false);
    expect(byName(deterministicChecks({ minChars: 0, minSources: 0, mustInclude: [] }, "x".repeat(MAX_DELIVERABLE_CHARS)))["max_size"]!.ok).toBe(true);
  });

  it("measures min_length on trimmed text", () => {
    const c = { minChars: 5, minSources: 0, mustInclude: [] };
    expect(byName(deterministicChecks(c, "  abcd  "))["min_length"]!.ok).toBe(false);
    expect(byName(deterministicChecks(c, "  abcde  "))["min_length"]!.ok).toBe(true);
  });

  it("counts distinct normalised URLs, stripping trailing punctuation", () => {
    const c = { minChars: 0, minSources: 2, mustInclude: [] };
    const dup = "see https://a.example/x, (https://a.example/x). and https://A.EXAMPLE/x";
    const r = byName(deterministicChecks(c, dup))["sources"]!;
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("1");
    expect(r.detail).toContain("2");
    expect(byName(deterministicChecks(c, "https://a.example/x; http://a.example/y]"))["sources"]!.ok).toBe(true);
  });

  it("ignores non-http and invalid URLs", () => {
    const c = { minChars: 0, minSources: 1, mustInclude: [] };
    expect(byName(deterministicChecks(c, "ftp://a.example/x https:// http://:80 mailto:a@b.c"))["sources"]!.ok).toBe(false);
  });

  it("matches mustInclude case-insensitively and lists missing terms", () => {
    const c = byName(deterministicChecks({ minChars: 0, minSources: 0, mustInclude: ["Alpha", "gamma", "delta"] }, "ALPHA only"))["must_include"]!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("gamma");
    expect(c.detail).toContain("delta");
    expect(c.detail).not.toContain("Alpha");
  });
});

describe("evaluate", () => {
  it("fails without calling the judge when a deterministic check fails", async () => {
    const judge = new FakeJudge();
    const r = await evaluate({ brief: "b", criteria, deliverable: "short", judge });
    expect(r.verdict).toBe("fail");
    expect(r.judge).toBeUndefined();
    expect(judge.calls).toBe(0);
  });

  it("passes on deterministic checks alone with no judge", async () => {
    const r = await evaluate({ brief: "b", criteria, deliverable: good });
    expect(r.verdict).toBe("pass");
    expect(r.judge).toBeUndefined();
  });

  it("follows the judge verdict and includes its result", async () => {
    const pass = new FakeJudge({ pass: true, score: 80, reason: "good" });
    const a = await evaluate({ brief: "b", criteria, deliverable: good, judge: pass });
    expect(a.verdict).toBe("pass");
    expect(a.judge).toEqual({ pass: true, score: 80, reason: "good" });
    expect(pass.inputs[0]).toEqual({ brief: "b", mustInclude: criteria.mustInclude, deliverable: good });
    const b = await evaluate({ brief: "b", criteria, deliverable: good, judge: new FakeJudge({ pass: false, score: 10, reason: "bad" }) });
    expect(b.verdict).toBe("fail");
    expect(b.judge?.reason).toBe("bad");
  });

  it("rejects when the judge throws", async () => {
    const judge = { judge: async () => { throw new Error("boom"); } };
    await expect(evaluate({ brief: "b", criteria, deliverable: good, judge })).rejects.toThrow("boom");
  });
});

describe("adversarial input", () => {
  const loose = { minChars: 0, minSources: 1, mustInclude: [] };
  const timed = (fn: () => unknown) => {
    const t = performance.now();
    fn();
    return performance.now() - t;
  };

  it("scans a 60k run of trailing punctuation in linear time", () => {
    const text = "https://a" + ".".repeat(60_000) + "x";
    expect(timed(() => deterministicChecks(loose, text))).toBeLessThan(200);
  });

  it("scans an under-limit run of trailing punctuation in well under 100 ms", () => {
    const text = "https://a" + ".".repeat(59_000) + "x";
    expect(text.length).toBeLessThanOrEqual(MAX_DELIVERABLE_CHARS);
    let checks: ReturnType<typeof deterministicChecks> = [];
    expect(timed(() => { checks = deterministicChecks(loose, text); })).toBeLessThan(100);
    expect(byName(checks)["sources"]!.detail).not.toMatch(/too large/i);
  });

  it("does not scan oversize text for URLs", () => {
    const text = "https://a.example/x ".repeat(100_000);
    let checks: ReturnType<typeof deterministicChecks> = [];
    expect(timed(() => { checks = deterministicChecks(loose, text); })).toBeLessThan(200);
    const sources = byName(checks)["sources"]!;
    expect(sources.ok).toBe(false);
    expect(sources.detail).toMatch(/too large/i);
    expect(byName(checks)["max_size"]!.ok).toBe(false);
  });

  it("evaluates a 2,000,000-char dotted text quickly", () => {
    const text = "https://a" + ".".repeat(2_000_000) + "x";
    expect(timed(() => deterministicChecks(loose, text))).toBeLessThan(200);
  });
});

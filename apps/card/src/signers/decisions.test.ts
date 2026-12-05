import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DecisionStore } from "./decisions.js";

describe("DecisionStore", () => {
  it("keeps the first decision per key: a later put with other terms gets the stored one back", () => {
    const s = DecisionStore.open(":memory:");
    expect(s.get("verdict:1")).toBeUndefined();
    expect(s.putIfAbsent("verdict:1", "terms-a", { outcome: 1 }, 10)).toEqual({ terms: "terms-a", response: { outcome: 1 }, at: 10 });
    expect(s.putIfAbsent("verdict:1", "terms-b", { outcome: 2 }, 20)).toEqual({ terms: "terms-a", response: { outcome: 1 }, at: 10 });
    expect(s.get("verdict:1")?.response).toEqual({ outcome: 1 });
  });

  it("refreshes the answer of a record only for the same terms", () => {
    const s = DecisionStore.open(":memory:");
    s.putIfAbsent("hold:1", "t", { deadline: 600 }, 0);
    expect(s.refresh("hold:1", "other", { deadline: 1_200 }, 600)).toBe(false);
    expect(s.refresh("hold:1", "t", { deadline: 1_200 }, 600)).toBe(true);
    expect(s.get("hold:1")).toEqual({ terms: "t", response: { deadline: 1_200 }, at: 600 });
  });

  it("replaces a decision only while it still has the expected terms, and counts its rows", () => {
    const s = DecisionStore.open(":memory:");
    s.putIfAbsent("hold:1", "wrong", { amount: 1 }, 0);
    expect(s.replace("hold:1", "other", "right", { amount: 2 }, 700)).toBe(false);
    expect(s.replace("hold:1", "wrong", "right", { amount: 2 }, 700)).toBe(true);
    expect(s.get("hold:1")).toEqual({ terms: "right", response: { amount: 2 }, at: 700 });
    s.putIfAbsent("hold:2", "t", {}, 0);
    expect(s.count()).toBe(2);
  });

  it("is durable: a reopened file has every decision", () => {
    const file = join(mkdtempSync(join(tmpdir(), "signer-")), "nested", "evaluator.db");
    const a = DecisionStore.open(file);
    a.putIfAbsent("verdict:1", "t", { outcome: 2 }, 5);
    a.close();
    expect(DecisionStore.open(file).get("verdict:1")).toEqual({ terms: "t", response: { outcome: 2 }, at: 5 });
  });

  it("runs requests for one key one after another, and other keys in parallel", async () => {
    const s = DecisionStore.open(":memory:");
    const trace: string[] = [];
    const step = (name: string, ms: number) => async () => {
      trace.push(`${name} start`);
      await new Promise((r) => setTimeout(r, ms));
      trace.push(`${name} end`);
      return name;
    };
    const out = await Promise.all([s.exclusive("a", step("a1", 20)), s.exclusive("a", step("a2", 1)), s.exclusive("b", step("b1", 1))]);
    expect(out).toEqual(["a1", "a2", "b1"]);
    expect(trace.indexOf("a2 start")).toBeGreaterThan(trace.indexOf("a1 end"));
    expect(trace.indexOf("b1 start")).toBeLessThan(trace.indexOf("a1 end"));
    await expect(s.exclusive("a", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await s.exclusive("a", async () => "after a failure")).toBe("after a failure");
  });
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CardDb } from "./db.js";
import { JobStore, type Job } from "./store.js";

const job = (over: Partial<Job> = {}): Job => ({
  id: "job_1",
  agentId: "research-bot",
  seller: "0x1111111111111111111111111111111111111111",
  brief: "write a brief",
  criteria: { minChars: 100, minSources: 1, mustInclude: [] },
  priceCents: 500,
  maxTipCents: 100,
  state: "requested",
  tokenHash: "h",
  createdAt: 1,
  history: [],
  ...over,
});

describe("JobStore", () => {
  it("puts, gets and lists", () => {
    const s = new JobStore();
    expect(s.get("job_1")).toBeUndefined();
    s.put(job());
    s.put(job({ id: "job_2" }));
    expect(s.get("job_1")?.brief).toBe("write a brief");
    expect(s.list().map((j) => j.id).sort()).toEqual(["job_1", "job_2"]);
  });

  it("stores and returns deep copies", () => {
    const s = new JobStore();
    const j = job();
    s.put(j);
    j.history.push({ at: 1, event: "mutated" });
    const got = s.get("job_1")!;
    expect(got.history).toEqual([]);
    got.criteria.mustInclude.push("x");
    got.history.push({ at: 2, event: "mutated" });
    expect(s.get("job_1")!.criteria.mustInclude).toEqual([]);
    expect(s.get("job_1")!.history).toEqual([]);
  });

  it("finds by payment intent", () => {
    const s = new JobStore();
    s.put(job({ paymentIntentId: "pi_1" }));
    s.put(job({ id: "job_2" }));
    expect(s.byPaymentIntent("pi_1")?.id).toBe("job_1");
    expect(s.byPaymentIntent("pi_x")).toBeUndefined();
  });

  it("lists only open jobs for a fingerprint", () => {
    const s = new JobStore();
    s.put(job({ id: "open", cardFingerprint: "fp", state: "financed" }));
    s.put(job({ id: "done", cardFingerprint: "fp", state: "settled" }));
    s.put(job({ id: "other", cardFingerprint: "fp2", state: "financed" }));
    s.put(job({ id: "nofp", state: "financed" }));
    expect(s.openByFingerprint("fp").map((j) => j.id)).toEqual(["open"]);
  });

  it("records webhook events once", () => {
    const s = new JobStore();
    expect(s.seenEvent("evt_1")).toBe(false);
    s.markEvent("evt_1");
    expect(s.seenEvent("evt_1")).toBe(true);
    expect(s.seenEvent("evt_2")).toBe(false);
  });

  it("survives a reopen of the database file", () => {
    const dir = mkdtempSync(join(tmpdir(), "card-store-"));
    const file = join(dir, "nested", "card.db");
    const db = CardDb.open({ file });
    const a = new JobStore(db);
    a.put(job({ paymentIntentId: "pi_1", capturedCents: 500 }));
    a.markEvent("evt_1");
    db.close();
    const b = new JobStore(CardDb.open({ file }));
    expect(b.get("job_1")?.capturedCents).toBe(500);
    expect(b.byPaymentIntent("pi_1")?.id).toBe("job_1");
    expect(b.seenEvent("evt_1")).toBe(true);
  });

  it("keeps the indexed columns in step with the record", () => {
    const db = CardDb.open();
    const s = new JobStore(db, { now: () => 1_800_000_123 });
    s.put(job());
    s.put(job({ state: "financed", paymentIntentId: "pi_1", cardFingerprint: "fp" }));
    expect(db.sql.prepare("SELECT id, state, payment_intent, card_fingerprint, created_at, updated_at FROM jobs").all()).toEqual([
      { id: "job_1", state: "financed", payment_intent: "pi_1", card_fingerprint: "fp", created_at: 1, updated_at: 1_800_000_123 },
    ]);
  });

  it("lists by state and counts per state", () => {
    const s = new JobStore();
    s.put(job({ id: "a", state: "financed" }));
    s.put(job({ id: "b", state: "financed" }));
    s.put(job({ id: "c", state: "settled" }));
    expect(s.list({ state: "financed" }).map((j) => j.id).sort()).toEqual(["a", "b"]);
    expect(s.countByState()).toEqual({ financed: 2, settled: 1 });
  });
});

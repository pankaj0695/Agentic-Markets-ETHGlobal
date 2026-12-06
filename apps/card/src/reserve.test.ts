import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lossWaterfall } from "@credeth/engine";
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { CardDb } from "./db.js";
import { ReserveLedger } from "./reserve.js";

const seller: Address = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const lower = seller.toLowerCase() as Address;
const other: Address = "0x2222222222222222222222222222222222222222";
const receivable: Hex = "0xAA00000000000000000000000000000000000000000000000000000000000001";
const tempFile = () => join(mkdtempSync(join(tmpdir(), "card-reserve-")), "nested", "card.db");
/** A fresh connection to the database file, as a restarted process would open it. */
const reopen = (file: string) => CardDb.open({ file });
const clock = (start = 1_800_000_000) => {
  let t = start;
  return () => t++;
};

describe("ReserveLedger", () => {
  it("starts empty, or from the seed", () => {
    const empty = new ReserveLedger();
    expect(empty.reserve()).toBe(0n);
    expect(empty.stakeOf(seller)).toBe(0n);
    expect(empty.lenderBonus(receivable)).toBe(0n);
    expect(empty.entries()).toEqual([]);

    const seeded = new ReserveLedger(undefined, { reserveUsdc: 7_000_000n, stakes: { [seller]: 3_000_000n } });
    expect(seeded.reserve()).toBe(7_000_000n);
    expect(seeded.stakeOf(lower)).toBe(3_000_000n);
    expect(seeded.stakeOf(other)).toBe(0n);
  });

  it("adds stake, reserve and lender bonuses, comparing addresses and ids case-insensitively", () => {
    const l = new ReserveLedger(undefined, undefined, { now: clock() });
    l.addStake(seller, 1_000_000n);
    l.addStake(lower, 500_000n);
    l.creditReserve(200_000n, "tip:job_1");
    l.creditReserve(300_000n, "tip:job_2");
    l.accrueLenderBonus(receivable, 100_000n, "tip:job_1");
    l.accrueLenderBonus(receivable.toLowerCase() as Hex, 50_000n, "tip:job_2");
    expect(l.stakeOf(seller)).toBe(1_500_000n);
    expect(l.stakeOf(lower)).toBe(1_500_000n);
    expect(l.reserve()).toBe(500_000n);
    expect(l.lenderBonus(receivable)).toBe(150_000n);
    expect(l.entries()).toEqual([
      { at: 1_800_000_000, kind: "stake", memo: lower, amounts: { usdc: "1000000" } },
      { at: 1_800_000_001, kind: "stake", memo: lower, amounts: { usdc: "500000" } },
      { at: 1_800_000_002, kind: "reserve", memo: "tip:job_1", amounts: { usdc: "200000" } },
      { at: 1_800_000_003, kind: "reserve", memo: "tip:job_2", amounts: { usdc: "300000" } },
      { at: 1_800_000_004, kind: "lenderBonus", memo: "tip:job_1", amounts: { receivableId: receivable.toLowerCase(), usdc: "100000" } },
      { at: 1_800_000_005, kind: "lenderBonus", memo: "tip:job_2", amounts: { receivableId: receivable.toLowerCase(), usdc: "50000" } },
    ]);
  });

  it("cover follows the engine's loss waterfall: stake, then reserve, then lenders", () => {
    const l = new ReserveLedger(undefined, { reserveUsdc: 5_000_000n, stakes: { [seller]: 3_000_000n } }, { now: clock() });
    const split = l.cover(lower, 10_000_000n, "cover:job_1");
    expect(split).toEqual(lossWaterfall({ owed: 10_000_000n, stake: 3_000_000n, reserve: 5_000_000n }));
    expect(split).toEqual({ fromStake: 3_000_000n, fromReserve: 5_000_000n, lenderLoss: 2_000_000n });
    expect(l.stakeOf(seller)).toBe(0n);
    expect(l.reserve()).toBe(0n);
    expect(l.entries().at(-1)).toEqual({
      at: 1_800_000_000,
      kind: "cover",
      memo: "cover:job_1",
      amounts: { owed: "10000000", fromStake: "3000000", fromReserve: "5000000", lenderLoss: "2000000" },
    });
  });

  it("cover takes only what is owed, and only from that seller's stake", () => {
    const l = new ReserveLedger(undefined, { reserveUsdc: 5_000_000n, stakes: { [seller]: 3_000_000n, [other]: 9_000_000n } });
    expect(l.cover(seller, 1_000_000n, "cover:job_1")).toEqual({ fromStake: 1_000_000n, fromReserve: 0n, lenderLoss: 0n });
    expect(l.cover(seller, 4_000_000n, "cover:job_2")).toEqual({ fromStake: 2_000_000n, fromReserve: 2_000_000n, lenderLoss: 0n });
    expect(l.stakeOf(seller)).toBe(0n);
    expect(l.stakeOf(other)).toBe(9_000_000n);
    expect(l.reserve()).toBe(3_000_000n);
  });

  it("cover with the same memo applies once and returns the first result", () => {
    const l = new ReserveLedger(undefined, { reserveUsdc: 5_000_000n, stakes: { [seller]: 3_000_000n } });
    const first = l.cover(seller, 4_000_000n, "cover:job_1");
    expect(l.cover(seller, 4_000_000n, "cover:job_1")).toEqual(first);
    expect(l.cover(seller, 9_000_000n, "cover:job_1")).toEqual(first);
    expect(l.stakeOf(seller)).toBe(0n);
    expect(l.reserve()).toBe(4_000_000n);
    expect(l.entries().filter((e) => e.kind === "cover")).toHaveLength(1);
  });

  it("creditReserve and accrueLenderBonus with the same memo apply once", () => {
    const l = new ReserveLedger();
    l.creditReserve(200_000n, "tip:job_1");
    l.creditReserve(200_000n, "tip:job_1");
    l.creditReserve(999_000n, "tip:job_1");
    l.accrueLenderBonus(receivable, 100_000n, "tip:job_1");
    l.accrueLenderBonus(receivable, 100_000n, "tip:job_1");
    l.accrueLenderBonus(receivable, 999_000n, "tip:job_1");
    expect(l.reserve()).toBe(200_000n);
    expect(l.lenderBonus(receivable)).toBe(100_000n);
    expect(l.entries().map((e) => e.kind)).toEqual(["reserve", "lenderBonus"]);
  });

  it("keeps memos of different kinds independent", () => {
    const l = new ReserveLedger(undefined, { reserveUsdc: 1_000_000n, stakes: { [seller]: 500_000n } });
    expect(l.cover(seller, 700_000n, "job_1")).toEqual({ fromStake: 500_000n, fromReserve: 200_000n, lenderLoss: 0n });
    l.creditReserve(300_000n, "job_1");
    l.accrueLenderBonus(receivable, 40_000n, "job_1");
    expect(l.reserve()).toBe(1_100_000n);
    expect(l.lenderBonus(receivable)).toBe(40_000n);
    expect(l.entries().map((e) => [e.kind, e.memo])).toEqual([
      ["cover", "job_1"],
      ["reserve", "job_1"],
      ["lenderBonus", "job_1"],
    ]);
  });

  it("remembers applied reserve credits and lender bonuses across a restart", () => {
    const file = tempFile();
    const l = new ReserveLedger(reopen(file));
    l.creditReserve(200_000n, "tip:job_1");
    l.accrueLenderBonus(receivable, 100_000n, "tip:job_1");

    const reopened = new ReserveLedger(reopen(file));
    reopened.creditReserve(200_000n, "tip:job_1");
    reopened.accrueLenderBonus(receivable, 100_000n, "tip:job_1");
    expect(reopened.reserve()).toBe(200_000n);
    expect(reopened.lenderBonus(receivable)).toBe(100_000n);
    expect(new ReserveLedger(reopen(file)).entries()).toHaveLength(2);
  });

  it("refuses negative amounts", () => {
    const l = new ReserveLedger();
    expect(() => l.addStake(seller, -1n)).toThrow(RangeError);
    expect(() => l.creditReserve(-1n, "x")).toThrow(RangeError);
    expect(() => l.accrueLenderBonus(receivable, -1n, "x")).toThrow(RangeError);
    expect(() => l.cover(seller, -1n, "cover:job_1")).toThrow(RangeError);
    expect(() => new ReserveLedger(undefined, { reserveUsdc: -1n, stakes: {} })).toThrow(RangeError);
    expect(() => new ReserveLedger(undefined, { reserveUsdc: 0n, stakes: { [seller]: -1n } })).toThrow(RangeError);
    expect(l.entries()).toEqual([]);
  });

  it("returns copies of its entries", () => {
    const l = new ReserveLedger();
    l.creditReserve(1n, "tip:job_1");
    l.entries()[0]!.amounts.usdc = "999";
    expect(l.entries()[0]!.amounts.usdc).toBe("1");
  });

  it("persists bigints as decimal strings, and survives a restart", () => {
    const file = tempFile();
    const db = reopen(file);
    const l = new ReserveLedger(db, { reserveUsdc: 5_000_000n, stakes: { [seller]: 3_000_000n } }, { now: clock() });
    l.accrueLenderBonus(receivable, 70_000n, "tip:job_0");
    const split = l.cover(seller, 4_000_000n, "cover:job_1");
    expect(db.sql.prepare("SELECT usdc FROM ledger_reserve").get()).toEqual({ usdc: "4000000" });
    expect(db.sql.prepare("SELECT seller, usdc FROM ledger_stakes").all()).toEqual([{ seller: lower, usdc: "0" }]);
    expect(db.sql.prepare("SELECT receivable_id, usdc FROM ledger_lender_bonus").all()).toEqual([{ receivable_id: receivable.toLowerCase(), usdc: "70000" }]);
    const entries = l.entries();
    db.close();

    const reopened = new ReserveLedger(reopen(file), { reserveUsdc: 99n, stakes: { [seller]: 99n } });
    expect(reopened.reserve()).toBe(4_000_000n);
    expect(reopened.stakeOf(seller)).toBe(0n);
    expect(reopened.lenderBonus(receivable)).toBe(70_000n);
    expect(reopened.entries()).toEqual(entries);
    expect(reopened.cover(seller, 4_000_000n, "cover:job_1")).toEqual(split);
    expect(reopened.reserve()).toBe(4_000_000n);
  });

  it("keeps the seed across a restart before anything else was written", () => {
    const file = tempFile();
    new ReserveLedger(reopen(file), { reserveUsdc: 5_000_000n, stakes: { [seller]: 3_000_000n } });
    const reopened = new ReserveLedger(reopen(file), { reserveUsdc: 1n, stakes: {} });
    expect(reopened.reserve()).toBe(5_000_000n);
    expect(reopened.stakeOf(seller)).toBe(3_000_000n);
  });

  it("seeds a ledger that was opened before without a seed and never written (vault mode, then the ledger)", () => {
    const file = tempFile();
    new ReserveLedger(reopen(file));
    expect(new ReserveLedger(reopen(file), { reserveUsdc: 5n, stakes: {} }).reserve()).toBe(5n);
  });

  it("applies a cover in one transaction: a failed entry write leaves stake and reserve unchanged", () => {
    const db = CardDb.open();
    const l = new ReserveLedger(db, { reserveUsdc: 5_000_000n, stakes: { [seller]: 3_000_000n } });
    db.sql.exec("CREATE TRIGGER no_cover BEFORE INSERT ON ledger_entries WHEN NEW.kind = 'cover' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => l.cover(seller, 4_000_000n, "cover:job_1")).toThrow("disk full");
    expect(l.stakeOf(seller)).toBe(3_000_000n);
    expect(l.reserve()).toBe(5_000_000n);
  });

  it("summarises its balances", () => {
    const l = new ReserveLedger(undefined, { reserveUsdc: 5_000_000n, stakes: { [seller]: 3_000_000n, [other]: 1n } });
    l.accrueLenderBonus(receivable, 70_000n, "tip:job_0");
    expect(l.balances()).toEqual({
      reserveUsdc: "5000000",
      stakes: { [lower]: "3000000", [other]: "1" },
      lenderBonus: { [receivable.toLowerCase()]: "70000" },
    });
  });
});

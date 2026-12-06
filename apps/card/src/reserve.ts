/**
 * Operator stakes, the reserve and the lenders' accrued tip bonuses: an off-chain ledger in the card database
 * (`db.ts`), not a contract. A failed financed job is covered from the operator's stake, then the reserve; lenders
 * bear the rest. Every change and its entry are written in one transaction.
 */
import { lossWaterfall } from "@credeth/engine";
import type { Address, Hex } from "viem";
import { CardDb } from "./db.js";

export type LedgerEntry = { at: number; kind: string; memo: string; amounts: Record<string, string> };
export type CoverSplit = { fromStake: bigint; fromReserve: bigint; lenderLoss: bigint };
/** Every amount a decimal string in USDC base units, every address and id lower case. */
export type LedgerBalances = { reserveUsdc: string; stakes: Record<string, string>; lenderBonus: Record<string, string> };

const key = (s: string) => s.toLowerCase();

function nonNegative(usdc: bigint, what: string): bigint {
  if (usdc < 0n) throw new RangeError(`${what} must not be negative, got ${usdc}`);
  return usdc;
}

/**
 * The entry of a per-memo operation (never a `stake` entry). `kind <> 'stake'` lets SQLite use the partial unique
 * index `ledger_entries_once` instead of scanning the ledger; that index allows one row, so no ordering is needed.
 */
export const LEDGER_APPLIED_SQL = "SELECT at, kind, memo, amounts FROM ledger_entries WHERE kind = ? AND memo = ? AND kind <> 'stake'";

export class ReserveLedger {
  readonly db: CardDb;
  private readonly now: () => number;

  /**
   * No `db` means a private in-memory database. `seed` applies only to a ledger that was never written (no import,
   * no seed, no entry yet); `now` is the entries' clock in unix seconds.
   */
  constructor(db?: CardDb, seed?: { reserveUsdc: bigint; stakes: Record<Address, bigint> }, o: { now?: () => number } = {}) {
    this.db = db ?? CardDb.open();
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
    if (!seed || this.db.meta("ledger_initialised")) return;
    nonNegative(seed.reserveUsdc, "seed reserve");
    for (const [seller, usdc] of Object.entries(seed.stakes)) nonNegative(usdc, `seed stake of ${seller}`);
    this.db.tx(() => {
      this.setReserve(seed.reserveUsdc);
      for (const [seller, usdc] of Object.entries(seed.stakes)) this.setStake(seller, usdc);
      this.db.setMeta("ledger_initialised", "1");
    });
  }

  stakeOf(seller: Address): bigint {
    const row = this.db.sql.prepare("SELECT usdc FROM ledger_stakes WHERE seller = ?").get(key(seller)) as { usdc: string } | undefined;
    return BigInt(row?.usdc ?? "0");
  }

  reserve(): bigint {
    const row = this.db.sql.prepare("SELECT usdc FROM ledger_reserve WHERE id = 1").get() as { usdc: string } | undefined;
    return BigInt(row?.usdc ?? "0");
  }

  lenderBonus(receivableId: Hex): bigint {
    const row = this.db.sql.prepare("SELECT usdc FROM ledger_lender_bonus WHERE receivable_id = ?").get(key(receivableId)) as { usdc: string } | undefined;
    return BigInt(row?.usdc ?? "0");
  }

  /** The reserve, every stake and every accrued lender bonus. */
  balances(): LedgerBalances {
    const pairs = (q: string) => Object.fromEntries((this.db.sql.prepare(q).all() as { k: string; usdc: string }[]).map((r) => [r.k, r.usdc]));
    return {
      reserveUsdc: this.reserve().toString(),
      stakes: pairs("SELECT seller AS k, usdc FROM ledger_stakes ORDER BY seller"),
      lenderBonus: pairs("SELECT receivable_id AS k, usdc FROM ledger_lender_bonus ORDER BY receivable_id"),
    };
  }

  addStake(seller: Address, usdc: bigint): void {
    nonNegative(usdc, "stake");
    this.db.tx(() => {
      this.setStake(seller, this.stakeOf(seller) + usdc);
      this.record("stake", key(seller), { usdc });
    });
  }

  /** Applies once per memo: a repeat with the same memo changes nothing. */
  creditReserve(usdc: bigint, memo: string): void {
    nonNegative(usdc, "reserve credit");
    this.db.tx(() => {
      if (this.applied("reserve", memo)) return;
      this.setReserve(this.reserve() + usdc);
      this.record("reserve", memo, { usdc });
    });
  }

  /** Applies once per memo: a repeat with the same memo changes nothing. */
  accrueLenderBonus(receivableId: Hex, usdc: bigint, memo: string): void {
    nonNegative(usdc, "lender bonus");
    this.db.tx(() => {
      if (this.applied("lenderBonus", memo)) return;
      this.db.sql
        .prepare("INSERT INTO ledger_lender_bonus (receivable_id, usdc) VALUES (?, ?) ON CONFLICT (receivable_id) DO UPDATE SET usdc = excluded.usdc")
        .run(key(receivableId), (this.lenderBonus(receivableId) + usdc).toString());
      this.record("lenderBonus", memo, { receivableId: key(receivableId), usdc });
    });
  }

  /** Applies the engine's lossWaterfall to `owed`, debits stake then reserve, records the entry, returns the split. */
  cover(seller: Address, owed: bigint, memo: string): CoverSplit {
    nonNegative(owed, "owed");
    return this.db.tx(() => {
      const prior = this.applied("cover", memo);
      if (prior) {
        return { fromStake: BigInt(prior.amounts.fromStake!), fromReserve: BigInt(prior.amounts.fromReserve!), lenderLoss: BigInt(prior.amounts.lenderLoss!) };
      }
      const split = lossWaterfall({ owed, stake: this.stakeOf(seller), reserve: this.reserve() });
      this.setStake(seller, this.stakeOf(seller) - split.fromStake);
      this.setReserve(this.reserve() - split.fromReserve);
      this.record("cover", memo, { owed, ...split });
      return split;
    });
  }

  entries(): LedgerEntry[] {
    const rows = this.db.sql.prepare("SELECT at, kind, memo, amounts FROM ledger_entries ORDER BY seq").all() as { at: number; kind: string; memo: string; amounts: string }[];
    return rows.map((r) => ({ at: Number(r.at), kind: r.kind, memo: r.memo, amounts: JSON.parse(r.amounts) as Record<string, string> }));
  }

  /** Memos are keyed per kind, so the same memo under two kinds is two separate operations. */
  private applied(kind: string, memo: string): LedgerEntry | undefined {
    const row = this.db.sql.prepare(LEDGER_APPLIED_SQL).get(kind, memo) as
      | { at: number; kind: string; memo: string; amounts: string }
      | undefined;
    return row && { at: Number(row.at), kind: row.kind, memo: row.memo, amounts: JSON.parse(row.amounts) as Record<string, string> };
  }

  private setReserve(usdc: bigint): void {
    this.db.sql.prepare("INSERT INTO ledger_reserve (id, usdc) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET usdc = excluded.usdc").run(usdc.toString());
  }

  private setStake(seller: string, usdc: bigint): void {
    this.db.sql.prepare("INSERT INTO ledger_stakes (seller, usdc) VALUES (?, ?) ON CONFLICT (seller) DO UPDATE SET usdc = excluded.usdc").run(key(seller), usdc.toString());
  }

  private record(kind: string, memo: string, amounts: Record<string, bigint | string>): void {
    const strings = Object.fromEntries(Object.entries(amounts).map(([k, v]) => [k, v.toString()]));
    this.db.sql.prepare("INSERT INTO ledger_entries (at, kind, memo, amounts) VALUES (?, ?, ?, ?)").run(this.now(), kind, memo, JSON.stringify(strings));
    this.db.setMeta("ledger_initialised", "1");
  }
}

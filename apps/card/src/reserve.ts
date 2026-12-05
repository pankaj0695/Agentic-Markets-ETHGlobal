/**
 * Operator stakes, the reserve and the lenders' accrued tip bonuses (`data/reserve.json`): an off-chain ledger, not a
 * contract. A failed financed job is covered from the operator's stake, then the reserve; lenders bear the rest.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { lossWaterfall } from "@casheth/engine";
import type { Address, Hex } from "viem";

export type LedgerEntry = { at: number; kind: string; memo: string; amounts: Record<string, string> };
export type CoverSplit = { fromStake: bigint; fromReserve: bigint; lenderLoss: bigint };

/** On disk every amount is a decimal string, and every address and id lower case. */
type State = {
  reserveUsdc: string;
  stakes: Record<string, string>;
  lenderBonus: Record<string, string>;
  entries: LedgerEntry[];
};

const key = (s: string) => s.toLowerCase();

function nonNegative(usdc: bigint, what: string): bigint {
  if (usdc < 0n) throw new RangeError(`${what} must not be negative, got ${usdc}`);
  return usdc;
}

export class ReserveLedger {
  private state: State;
  private readonly now: () => number;

  /** `seed` applies only when `file` does not exist yet; `now` is the entries' clock in unix seconds. */
  constructor(
    private readonly file?: string,
    seed?: { reserveUsdc: bigint; stakes: Record<Address, bigint> },
    o: { now?: () => number } = {},
  ) {
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
    if (file && existsSync(file)) {
      this.state = JSON.parse(readFileSync(file, "utf8")) as State;
      this.state.reserveUsdc ??= "0";
      this.state.stakes ??= {};
      this.state.lenderBonus ??= {};
      this.state.entries ??= [];
      return;
    }
    this.state = { reserveUsdc: "0", stakes: {}, lenderBonus: {}, entries: [] };
    if (!seed) return;
    this.state.reserveUsdc = nonNegative(seed.reserveUsdc, "seed reserve").toString();
    for (const [seller, usdc] of Object.entries(seed.stakes)) this.state.stakes[key(seller)] = nonNegative(usdc, `seed stake of ${seller}`).toString();
    this.save();
  }

  stakeOf(seller: Address): bigint {
    return BigInt(this.state.stakes[key(seller)] ?? "0");
  }

  reserve(): bigint {
    return BigInt(this.state.reserveUsdc);
  }

  lenderBonus(receivableId: Hex): bigint {
    return BigInt(this.state.lenderBonus[key(receivableId)] ?? "0");
  }

  addStake(seller: Address, usdc: bigint): void {
    nonNegative(usdc, "stake");
    this.state.stakes[key(seller)] = (this.stakeOf(seller) + usdc).toString();
    this.record("stake", key(seller), { usdc });
  }

  creditReserve(usdc: bigint, memo: string): void {
    nonNegative(usdc, "reserve credit");
    this.state.reserveUsdc = (this.reserve() + usdc).toString();
    this.record("reserve", memo, { usdc });
  }

  accrueLenderBonus(receivableId: Hex, usdc: bigint): void {
    nonNegative(usdc, "lender bonus");
    this.state.lenderBonus[key(receivableId)] = (this.lenderBonus(receivableId) + usdc).toString();
    this.record("lenderBonus", key(receivableId), { usdc });
  }

  /** Applies the engine's lossWaterfall to `owed`, debits stake then reserve, records the entry, returns the split. */
  cover(seller: Address, owed: bigint, memo: string): CoverSplit {
    nonNegative(owed, "owed");
    const prior = this.state.entries.find((e) => e.kind === "cover" && e.memo === memo);
    if (prior) {
      return { fromStake: BigInt(prior.amounts.fromStake!), fromReserve: BigInt(prior.amounts.fromReserve!), lenderLoss: BigInt(prior.amounts.lenderLoss!) };
    }
    const split = lossWaterfall({ owed, stake: this.stakeOf(seller), reserve: this.reserve() });
    this.state.stakes[key(seller)] = (this.stakeOf(seller) - split.fromStake).toString();
    this.state.reserveUsdc = (this.reserve() - split.fromReserve).toString();
    this.record("cover", memo, { owed, ...split });
    return split;
  }

  entries(): LedgerEntry[] {
    return structuredClone(this.state.entries);
  }

  private record(kind: string, memo: string, amounts: Record<string, bigint>): void {
    const strings = Object.fromEntries(Object.entries(amounts).map(([k, v]) => [k, v.toString()]));
    this.state.entries.push({ at: this.now(), kind, memo, amounts: strings });
    this.save();
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`);
    renameSync(tmp, this.file);
  }
}

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** A lender's spending hold on a credit facility it funded (CredETH). Enforced off chain on `reserve_spend`. */
export type Hold = {
  facilityId: `0x${string}`;
  /** Lender address. */
  placedBy: `0x${string}`;
  /** Short, human readable. */
  reason: string;
  /** Tx hashes, receivable ids, HCS sequence numbers. */
  evidence: string[];
  /** Unix seconds. */
  placedAt: number;
  /** Optional auto-release, unix seconds. */
  expiresAt?: number;
};

const key = (facilityId: string, by: string): string => `${facilityId.toLowerCase()}:${by.toLowerCase()}`;

const active = (h: Hold, now: number): boolean => h.expiresAt === undefined || now < h.expiresAt;

/** Holds keyed by (facilityId, placedBy), persisted as a JSON array on every change; in memory when no file is given. */
export class HoldStore {
  readonly #file: string | undefined;
  readonly #holds = new Map<string, Hold>();

  constructor(file?: string) {
    this.#file = file;
    if (file !== undefined && existsSync(file)) {
      for (const h of JSON.parse(readFileSync(file, "utf8")) as Hold[]) this.#holds.set(key(h.facilityId, h.placedBy), h);
    }
  }

  /** Idempotent per (facilityId, placedBy): placing again replaces the earlier hold. */
  place(h: Hold): void {
    this.#holds.set(key(h.facilityId, h.placedBy), { ...h, evidence: [...h.evidence] });
    this.#save();
  }

  release(facilityId: `0x${string}`, by: `0x${string}`): boolean {
    const removed = this.#holds.delete(key(facilityId, by));
    if (removed) this.#save();
    return removed;
  }

  /** True when any unexpired hold names the facility. */
  isHeld(facilityId: `0x${string}`, now: number): boolean {
    const id = facilityId.toLowerCase();
    return [...this.#holds.values()].some((h) => h.facilityId.toLowerCase() === id && active(h, now));
  }

  /** Unexpired holds, oldest first. */
  list(now: number): Hold[] {
    return [...this.#holds.values()].filter((h) => active(h, now)).sort((a, b) => a.placedAt - b.placedAt);
  }

  #save(): void {
    if (this.#file === undefined) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(this.#file, JSON.stringify([...this.#holds.values()], null, 2));
  }
}

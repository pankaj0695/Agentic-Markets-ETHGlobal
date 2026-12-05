/**
 * Operators: the parties that run catalogue agents. Each has its own seller identity (the receivables' seller and the
 * owner of the stake), a bearer token for its routes and a status. They are kept in the card database's `operators`
 * table: the configuration (`CARD_OPERATORS`) seeds new ones and updates the name and token hash of known ones (one
 * that left it is marked removed and its token revoked), while
 * the status (`active` | `suspended`) belongs to the database and is changed only through the admin API. The start-up
 * checks (`checkOperators`) decide which operators take new jobs in this process: a failed one is refused, one whose
 * checks could not be read is unchecked until the sweep reads them, the others run. Usability gates new jobs only: the
 * jobs an operator already has in flight keep running whatever its checks say.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Address } from "viem";
import type { OperatorConfig } from "./config.js";
import type { CardDb } from "./db.js";

export type OperatorStatus = "active" | "suspended";

/** An operator as the service sees it: never its token or the token's hash. */
export type OperatorView = {
  id: string;
  name: string;
  /** The seller identity prefix recorded when the operator was first seeded. */
  identity: string;
  /** The seller address, once its identity resolved on some start. */
  seller?: Address;
  status: OperatorStatus;
  createdAt: number;
  hasToken: boolean;
  /** When the operator left the configuration: it takes no new jobs, its token was revoked, its jobs in flight finish. */
  removedAt?: number;
  /** Whether this process takes new jobs for the operator: its start-up checks passed and it is still configured. */
  usable: boolean;
  unusableReason?: string;
  /** Its checks could not be read (a transport error): the sweep runs them again until they give a definite answer. */
  unchecked?: true;
};

/**
 * A start-up check's result: the seller address the identity resolved to; a definite failure (`error`: a missing key,
 * a KYA level below 2, a mismatched seller); or `unreadable`, a check that could not be read (a relay error), which
 * leaves the operator unchecked rather than failed.
 */
export type OperatorCheck = { address: Address } | { error: string } | { unreadable: string };

/** The operator's seller agent could not be had (its identity or connection failed): nothing was attempted for the job. */
export class OperatorUnavailable extends Error {
  constructor(
    readonly operatorId: string,
    reason: string,
  ) {
    super(`operator ${operatorId} is unavailable: ${reason}`);
    this.name = "OperatorUnavailable";
  }
}

/** The minimum `KYARegistry.level` of an operator's seller (the level the credit market needs of a seller). */
export const MIN_OPERATOR_KYA_LEVEL = 2;

type Row = {
  id: string;
  name: string;
  seller_address: string | null;
  identity_prefix: string;
  status: OperatorStatus;
  token_hash: string | null;
  created_at: number;
  removed_at: number | null;
};

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();
const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class OperatorRegistry {
  private readonly now: () => number;
  /** Why an operator takes no new jobs in this process (set by `load` and `recheck`); absent means usable. */
  private readonly unusable = new Map<string, { reason: string; unchecked: boolean }>();

  constructor(
    private readonly db: CardDb,
    o: { now?: () => number } = {},
  ) {
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Seeds and updates the configured operators in one transaction and records this process's start-up checks. A new
   * operator is inserted `active` with its identity and, if it resolved, its seller address. A known one gets the
   * configured name and token hash; its status is left alone. An operator takes no new jobs when its check failed (or
   * is missing), when its identity or resolved address differs from the recorded one (its stake is keyed by the
   * recorded seller), or when it is no longer configured; it is `unchecked` when its check could not be read.
   */
  load(operators: OperatorConfig[], checks: Record<string, OperatorCheck>): void {
    this.unusable.clear();
    this.db.tx(() => {
      for (const op of operators) {
        const tokenHash = op.token ? sha256(op.token).toString("hex") : null;
        const row = this.row(op.id);
        const check = Object.hasOwn(checks, op.id) ? checks[op.id] : undefined;
        const resolved = check && "address" in check ? check.address : undefined;
        const twin = resolved ? this.ownerOf(resolved, op.id) : undefined;
        if (twin) throw new Error(this.twinMessage(op, resolved!, twin));
        if (!row) {
          this.db.sql
            .prepare("INSERT INTO operators (id, name, seller_address, identity_prefix, status, token_hash, created_at) VALUES (?, ?, ?, ?, 'active', ?, ?)")
            .run(op.id, op.name, resolved ?? null, op.seller, tokenHash, this.now());
        } else {
          this.db.sql.prepare("UPDATE operators SET name = ?, token_hash = ?, removed_at = NULL WHERE id = ?").run(op.name, tokenHash, op.id);
        }
        this.apply(op, check, row);
      }
      // An operator no longer configured is removed: its token is revoked; its jobs in flight still finish.
      const configured = new Set(operators.map((o) => o.id));
      for (const row of this.rows()) {
        if (configured.has(row.id)) continue;
        this.db.sql.prepare("UPDATE operators SET token_hash = NULL, removed_at = COALESCE(removed_at, ?) WHERE id = ?").run(this.now(), row.id);
        this.unusable.set(row.id, { reason: "removed from the configuration", unchecked: false });
      }
    });
  }

  /** The configured operators whose checks could not be read yet (the sweep checks them again). */
  unchecked(operators: OperatorConfig[]): OperatorConfig[] {
    return operators.filter((o) => this.unusable.get(o.id)?.unchecked === true);
  }

  /** Applies new check results to operators that are still unchecked; any other operator is left as it is. */
  recheck(operators: OperatorConfig[], checks: Record<string, OperatorCheck>): void {
    this.db.tx(() => {
      for (const op of this.unchecked(operators)) {
        if (!Object.hasOwn(checks, op.id)) continue;
        this.unusable.delete(op.id);
        this.apply(op, checks[op.id], this.row(op.id));
      }
    });
  }

  /** Records one operator's check result against its row as it was before this start (`row`, absent for a new one). */
  private apply(op: OperatorConfig, check: OperatorCheck | undefined, row: Row | undefined): void {
    const set = (reason: string, unchecked = false) => this.unusable.set(op.id, { reason, unchecked });
    if (!check) return void set("not checked");
    if ("error" in check) return void set(check.error);
    if ("unreadable" in check) return void set(check.unreadable, true);
    const twin = this.ownerOf(check.address, op.id);
    if (twin) return void set(this.twinMessage(op, check.address, twin));
    if (row && row.identity_prefix !== op.seller) return void set(`identity ${op.seller} is configured, but the operator was recorded with identity ${row.identity_prefix}`);
    if (row?.seller_address && !sameAddress(row.seller_address, check.address)) {
      return void set(`identity ${op.seller} resolves to ${check.address}, but the operator's recorded seller is ${row.seller_address}`);
    }
    if (row && !row.seller_address) this.db.sql.prepare("UPDATE operators SET seller_address = ? WHERE id = ?").run(check.address, op.id);
  }

  /** Another operator (not `id`) whose recorded seller is `address`: one seller address is one stake, so one operator. */
  private ownerOf(address: Address, id: string): Row | undefined {
    return this.rows().find((r) => r.id !== id && r.seller_address !== null && sameAddress(r.seller_address, address));
  }

  private twinMessage(op: OperatorConfig, address: Address, twin: Row): string {
    return (
      `CARD_OPERATORS: operator ${op.id} (identity ${op.seller}) resolves to seller ${address}, which is already operator ${twin.id}'s; ` +
      `keep the id "${twin.id}" for that seller (moving from CARD_SELLER to CARD_OPERATORS, keep the id "default")`
    );
  }

  get(id: string): OperatorView | undefined {
    const row = this.row(id);
    return row && this.view(row);
  }

  /** Every operator in the table, configured or not, by id. */
  list(): OperatorView[] {
    return this.rows().map((r) => this.view(r));
  }

  /** The operator whose token this is: every stored hash is compared in constant time, with no early exit. */
  byToken(token: string): OperatorView | undefined {
    if (typeof token !== "string" || token.length === 0) return undefined;
    const presented = sha256(token);
    let found: Row | undefined;
    for (const row of this.rows()) {
      const stored = row.token_hash && /^[0-9a-f]{64}$/.test(row.token_hash) ? Buffer.from(row.token_hash, "hex") : sha256(`no token:${row.id}`);
      if (timingSafeEqual(presented, stored) && row.token_hash) found = row;
    }
    return found && this.view(found);
  }

  /** The operator whose recorded seller is `address` (any letter case). */
  bySeller(address: Address): OperatorView | undefined {
    const row = this.rows().find((r) => r.seller_address !== null && sameAddress(r.seller_address, address));
    return row && this.view(row);
  }

  /** Sets the status; undefined for an unknown operator. */
  setStatus(id: string, status: OperatorStatus): OperatorView | undefined {
    if (!this.row(id)) return undefined;
    this.db.sql.prepare("UPDATE operators SET status = ? WHERE id = ?").run(status, id);
    return this.get(id);
  }

  private row(id: string): Row | undefined {
    return this.db.sql.prepare("SELECT * FROM operators WHERE id = ?").get(id) as Row | undefined;
  }

  private rows(): Row[] {
    return this.db.sql.prepare("SELECT * FROM operators ORDER BY id").all() as Row[];
  }

  private view(r: Row): OperatorView {
    const problem = this.unusable.get(r.id);
    return {
      id: r.id,
      name: r.name,
      identity: r.identity_prefix,
      ...(r.seller_address ? { seller: r.seller_address as Address } : {}),
      status: r.status,
      createdAt: Number(r.created_at),
      hasToken: r.token_hash !== null,
      ...(r.removed_at !== null && r.removed_at !== undefined ? { removedAt: Number(r.removed_at) } : {}),
      usable: problem === undefined,
      ...(problem ? { unusableReason: problem.reason } : {}),
      ...(problem?.unchecked ? { unchecked: true as const } : {}),
    };
  }
}

/** What the start-up checks need from the outside world (the live wiring reads the environment and the chain). */
export interface OperatorChecks {
  /** The address of a seller identity (its key in the environment); throws when it cannot be loaded. */
  resolve(identity: string): Promise<Address>;
  /** `KYARegistry.level` of an address. */
  kyaLevel(address: Address): Promise<number>;
  /** Vault mode only: reads the operator's `StakeVault` position (throws when it cannot be read). */
  stakePosition?(address: Address): Promise<unknown>;
}

/**
 * Checks every configured operator, in parallel: its identity resolves to an address, every agent of it that still
 * names a `seller` names that address, its KYA level on chain is at least `MIN_OPERATOR_KYA_LEVEL`, and in vault mode
 * its stake position can be read. A read that fails (KYA level, stake position) is `unreadable`, not a failure. Each
 * failure is logged and returned for that operator only; this never throws.
 */
export async function checkOperators(
  operators: OperatorConfig[],
  agents: { id: string; operatorId: string; seller?: Address }[],
  checks: OperatorChecks,
  log: (line: string, fields?: Record<string, unknown>) => void = () => {},
): Promise<Record<string, OperatorCheck>> {
  const one = async (op: OperatorConfig): Promise<OperatorCheck> => {
    let address: Address;
    try {
      address = await checks.resolve(op.seller);
    } catch (err) {
      return { error: `identity ${op.seller} does not resolve: ${message(err)}` };
    }
    const other = agents.find((a) => a.operatorId === op.id && a.seller !== undefined && !sameAddress(a.seller, address));
    if (other) return { error: `agent ${other.id} names seller ${other.seller}, not the operator's identity ${op.seller} (${address})` };
    let level: number;
    try {
      level = await checks.kyaLevel(address);
    } catch (err) {
      return { unreadable: `KYA level of ${address} cannot be read: ${message(err)}` };
    }
    if (level < MIN_OPERATOR_KYA_LEVEL) return { error: `KYA level ${level} on chain for ${address}, at least ${MIN_OPERATOR_KYA_LEVEL} needed` };
    if (checks.stakePosition) {
      try {
        await checks.stakePosition(address);
      } catch (err) {
        return { unreadable: `stake position of ${address} cannot be read: ${message(err)}` };
      }
    }
    return { address };
  };
  const results = await Promise.all(operators.map(async (op) => [op.id, await one(op)] as const));
  for (const [operatorId, result] of results) {
    if ("error" in result) log("card operator unusable: its agents are hidden and its new jobs refused", { operatorId, reason: result.error });
    if ("unreadable" in result) log("card operator unchecked: its checks could not be read; new jobs wait until the sweep reads them", { operatorId, reason: result.unreadable });
  }
  return Object.fromEntries(results);
}

/** The sweep's recheck: runs the checks of the operators still unchecked (none: nothing is read) and applies the answers. */
export async function recheckUnchecked(
  registry: OperatorRegistry,
  operators: OperatorConfig[],
  agents: { id: string; operatorId: string; seller?: Address }[],
  checks: OperatorChecks,
  log?: (line: string, fields?: Record<string, unknown>) => void,
): Promise<void> {
  const pending = registry.unchecked(operators);
  if (pending.length === 0) return;
  registry.recheck(operators, await checkOperators(pending, agents, checks, log));
}

/**
 * Operators: the parties that run catalogue agents. Each has its own seller identity (the receivables' seller and the
 * owner of the stake), a bearer token for its routes and a status. They are kept in the card database's `operators`
 * table: the configuration (`CARD_OPERATORS`) seeds new ones and updates the name and token hash of known ones, while
 * the status (`active` | `suspended`) belongs to the database and is changed only through the admin API. The start-up
 * checks (`checkOperators`) decide which operators this process can use; a failed one is refused, the others run.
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
  /** Whether this process can run the operator's jobs: its start-up checks passed and it is still configured. */
  usable: boolean;
  unusableReason?: string;
};

/** A start-up check's result: the seller address the identity resolved to, or why the operator cannot run. */
export type OperatorCheck = { address: Address } | { error: string };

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
};

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();
const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class OperatorRegistry {
  private readonly now: () => number;
  /** Why an operator cannot run in this process (set by `load`); absent means usable. */
  private readonly unusable = new Map<string, string>();

  constructor(
    private readonly db: CardDb,
    o: { now?: () => number } = {},
  ) {
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Seeds and updates the configured operators in one transaction and records this process's start-up checks. A new
   * operator is inserted `active` with its identity and, if it resolved, its seller address. A known one gets the
   * configured name and token hash; its status is left alone. An operator is unusable when its check failed (or is
   * missing), when its identity or resolved address differs from the recorded one (its stake is keyed by the recorded
   * seller), or when it is no longer configured.
   */
  load(operators: OperatorConfig[], checks: Record<string, OperatorCheck>): void {
    this.unusable.clear();
    this.db.tx(() => {
      for (const op of operators) {
        const check = Object.hasOwn(checks, op.id) ? checks[op.id] : undefined;
        const resolved = check && "address" in check ? check.address : undefined;
        const tokenHash = op.token ? sha256(op.token).toString("hex") : null;
        const row = this.row(op.id);
        if (!row) {
          this.db.sql
            .prepare("INSERT INTO operators (id, name, seller_address, identity_prefix, status, token_hash, created_at) VALUES (?, ?, ?, ?, 'active', ?, ?)")
            .run(op.id, op.name, resolved ?? null, op.seller, tokenHash, this.now());
        } else {
          this.db.sql.prepare("UPDATE operators SET name = ?, token_hash = ? WHERE id = ?").run(op.name, tokenHash, op.id);
        }
        const reason = !check
          ? "not checked"
          : "error" in check
            ? check.error
            : row && row.identity_prefix !== op.seller
              ? `identity ${op.seller} is configured, but the operator was recorded with identity ${row.identity_prefix}`
              : row?.seller_address && !sameAddress(row.seller_address, check.address)
                ? `identity ${op.seller} resolves to ${check.address}, but the operator's recorded seller is ${row.seller_address}`
                : undefined;
        if (reason) this.unusable.set(op.id, reason);
        else if (row && !row.seller_address && resolved) this.db.sql.prepare("UPDATE operators SET seller_address = ? WHERE id = ?").run(resolved, op.id);
      }
    });
    const configured = new Set(operators.map((o) => o.id));
    for (const row of this.rows()) if (!configured.has(row.id)) this.unusable.set(row.id, "not in the configuration");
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
    const reason = this.unusable.get(r.id);
    return {
      id: r.id,
      name: r.name,
      identity: r.identity_prefix,
      ...(r.seller_address ? { seller: r.seller_address as Address } : {}),
      status: r.status,
      createdAt: Number(r.created_at),
      hasToken: r.token_hash !== null,
      usable: reason === undefined,
      ...(reason !== undefined ? { unusableReason: reason } : {}),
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
 * its stake position can be read. A failure is logged and returned for that operator only; this never throws.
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
      return { error: `KYA level of ${address} cannot be read: ${message(err)}` };
    }
    if (level < MIN_OPERATOR_KYA_LEVEL) return { error: `KYA level ${level} on chain for ${address}, at least ${MIN_OPERATOR_KYA_LEVEL} needed` };
    if (checks.stakePosition) {
      try {
        await checks.stakePosition(address);
      } catch (err) {
        return { error: `stake position of ${address} cannot be read: ${message(err)}` };
      }
    }
    return { address };
  };
  const results = await Promise.all(operators.map(async (op) => [op.id, await one(op)] as const));
  for (const [operatorId, result] of results) {
    if ("error" in result) log("card operator unusable: its agents are hidden and its new jobs refused", { operatorId, reason: result.error });
  }
  return Object.fromEntries(results);
}

/**
 * The officer's mandate from the `OFFICER_*` and `TOPUP_*` environment (docs/CREDETH_BUILD.md section 8). When
 * `TOPUP_ADDRESS` is set, the two top-up limits must equal the deployed `CredEthTopUp` caps, so the policy and
 * the contract can never disagree.
 */
import type { OfficerMandate, OfficerSlab } from "@credeth/engine";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { baseSepolia } from "viem/chains";

type Env = Record<string, string | undefined>;

const SLABS: readonly OfficerSlab[] = ["low", "medium", "high"];

/** Decimal USDC ("2", "0.50") to 6-decimal units; at most 6 decimals, never negative. */
export function parseUsdc(value: string, field: string): bigint {
  const v = value.trim();
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(v);
  if (!m) throw new Error(`${field} must be a decimal USDC amount with at most 6 decimals, got "${value}"`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

function int(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} must be an integer in ${min}..${max}, got "${raw}"`);
  return n;
}

const usdc = (env: Env, key: string, fallback: string): bigint => parseUsdc(env[key]?.trim() || fallback, key);

export function loadMandate(env: Env): OfficerMandate {
  const slabs = (env.OFFICER_ALLOWED_SLABS?.trim() || "low,medium").split(",").map((s) => s.trim()).filter(Boolean);
  for (const s of slabs) if (!SLABS.includes(s as OfficerSlab)) throw new Error(`OFFICER_ALLOWED_SLABS: unknown slab "${s}" (low, medium, high)`);
  if (slabs.length === 0) throw new Error("OFFICER_ALLOWED_SLABS names no slab");
  const mandate: OfficerMandate = {
    allowedSlabs: [...new Set(slabs)] as OfficerSlab[],
    maxActionUsdc: usdc(env, "OFFICER_MAX_ACTION_USDC", "5"),
    maxSellerShareBps: int(env, "OFFICER_MAX_SELLER_SHARE_BPS", 4000, 1, 10_000),
    minIdleBps: int(env, "OFFICER_MIN_IDLE_BPS", 2000, 0, 10_000),
    maxActionsPerHour: int(env, "OFFICER_MAX_ACTIONS_PER_HOUR", 6, 1, 1_000),
    dataBudgetDailyUsdc: usdc(env, "OFFICER_DATA_BUDGET_DAILY_USDC", "0.50"),
    instantTopUpUsdc: usdc(env, "TOPUP_SMALL_CAP_USDC", "2"),
    reviewedTopUpUsdc: usdc(env, "TOPUP_LARGE_CAP_USDC", "20"),
  };
  if (mandate.instantTopUpUsdc > mandate.reviewedTopUpUsdc) throw new Error("TOPUP_SMALL_CAP_USDC must not exceed TOPUP_LARGE_CAP_USDC");
  return mandate;
}

/** OFFICER_STRESS_BPS (default 500: a 5% 24 h move). */
export const stressBpsOf = (env: Env): number => int(env, "OFFICER_STRESS_BPS", 500, 1, 10_000);

/** OFFICER_INTERVAL_SEC (default 60). */
export const intervalOf = (env: Env): number => int(env, "OFFICER_INTERVAL_SEC", 60, 5, 86_400);

/** `lenderA` / `lender_a` / `LENDER_A` -> the `.env.accounts` prefix `LENDER_A`. */
export function accountPrefix(name: string): string {
  return name
    .trim()
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toUpperCase();
}

export type TopUpCaps = { small: bigint; large: bigint };

/** Throws when the mandate's top-up limits differ from the deployed contract's caps. */
export function checkTopUpCaps(m: OfficerMandate, caps: TopUpCaps): void {
  if (m.instantTopUpUsdc !== caps.small || m.reviewedTopUpUsdc !== caps.large) {
    throw new Error(
      `officer top-up limits (instant ${m.instantTopUpUsdc}, reviewed ${m.reviewedTopUpUsdc} units) differ from CredEthTopUp ` +
        `(SMALL_CAP ${caps.small}, LARGE_CAP ${caps.large}): set TOPUP_SMALL_CAP_USDC / TOPUP_LARGE_CAP_USDC to the deployed caps`,
    );
  }
}

const TOPUP_CAPS_ABI = parseAbi(["function SMALL_CAP() view returns (uint256)", "function LARGE_CAP() view returns (uint256)"]);

/** Reads `SMALL_CAP` and `LARGE_CAP` from the deployed `CredEthTopUp` on Base Sepolia. */
export async function readTopUpCaps(rpcUrl: string, topUp: Address): Promise<TopUpCaps> {
  const client = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) });
  const [small, large] = await Promise.all([
    client.readContract({ address: topUp, abi: TOPUP_CAPS_ABI, functionName: "SMALL_CAP" }),
    client.readContract({ address: topUp, abi: TOPUP_CAPS_ABI, functionName: "LARGE_CAP" }),
  ]);
  return { small, large };
}

/** `loadMandate`, then the cap check against the deployed contract when `TOPUP_ADDRESS` is set. */
export async function loadCheckedMandate(env: Env, read: typeof readTopUpCaps = readTopUpCaps): Promise<OfficerMandate> {
  const mandate = loadMandate(env);
  const topUp = env.TOPUP_ADDRESS?.trim();
  if (topUp) checkTopUpCaps(mandate, await read(env.BASE_SEPOLIA_RPC?.trim() || "https://sepolia.base.org", topUp as Address));
  return mandate;
}

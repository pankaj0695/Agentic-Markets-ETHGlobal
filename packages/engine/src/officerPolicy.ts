/**
 * Cash2ETH Credit Officer guardrails: every action the LLM proposes passes through `checkOfficerAction`
 * before anything is executed. Pure: no I/O, all amounts in USDC units (6 decimals).
 */

export type OfficerSlab = "low" | "medium" | "high";

export type OfficerAction =
  | { kind: "ship_credit"; slabs: OfficerSlab[]; sellers?: `0x${string}`[]; creditUsdc: bigint; rationale: string }
  | { kind: "dock_strategy"; strategyHash: `0x${string}`; rationale: string }
  | { kind: "place_hold"; facilityId: `0x${string}`; reason: string; evidence: string[]; rationale: string }
  | { kind: "release_hold"; facilityId: `0x${string}`; rationale: string }
  | { kind: "mark_overdue"; receivableId: `0x${string}`; rationale: string }
  | { kind: "request_topup"; amountUsdc: bigint; rationale: string }
  | { kind: "buy_data"; service: "price-feed"; rationale: string }
  | { kind: "no_op"; rationale: string };

export type OfficerActionKind = OfficerAction["kind"];

export const OFFICER_ACTION_KINDS: readonly OfficerActionKind[] = [
  "ship_credit",
  "dock_strategy",
  "place_hold",
  "release_hold",
  "mark_overdue",
  "request_topup",
  "buy_data",
  "no_op",
];

/** The lender's written mandate for its officer (named `OfficerMandate`: `Mandate` is the spend mandate). */
export type OfficerMandate = {
  allowedSlabs: OfficerSlab[];
  /** Per ship_credit. */
  maxActionUsdc: bigint;
  /** Max share of the lender's capital behind one seller. */
  maxSellerShareBps: number;
  /** Keep at least this share of capital idle in the wallet. */
  minIdleBps: number;
  maxActionsPerHour: number;
  /** x402 data spend per UTC day. */
  dataBudgetDailyUsdc: bigint;
  /** Must equal CredEthTopUp.SMALL_CAP. */
  instantTopUpUsdc: bigint;
  /** Must equal CredEthTopUp.LARGE_CAP. */
  reviewedTopUpUsdc: bigint;
};

export type OfficerContext = {
  now: number;
  /** Wallet USDC + USDC committed to open credit strategies. */
  capital: bigint;
  /** Wallet USDC not backing any strategy. */
  idle: bigint;
  exposureBySeller: Record<string, bigint>;
  openStrategies: { strategyHash: `0x${string}`; kind: "credit" | "base"; slabs?: string[] }[];
  /** Receivables past dueDate + 7 days and still Financed. */
  overdueEligible: `0x${string}`[];
  /** Facilities where this lender has a position. */
  positionsByFacility: Record<string, bigint>;
  heldFacilities: string[];
  actionsLastHour: number;
  dataSpentToday: bigint;
};

export type Verdict =
  | { ok: true; action: OfficerAction; route?: "instant" | "reviewed" }
  | { ok: false; action: OfficerAction; reason: string };

export type CheckOfficerOptions = {
  /** Price of the data purchase the caller is about to make (buy_data only). */
  dataPriceUsdc?: bigint;
};

export const MAX_SELLERS_PER_SHIP = 3;

const lc = (s: string): string => s.toLowerCase();

function lookup(rec: Record<string, bigint>, k: string): bigint {
  const want = lc(k);
  for (const [key, v] of Object.entries(rec)) if (lc(key) === want) return v;
  return 0n;
}

const includesCi = (list: readonly string[], k: string): boolean => list.some((x) => lc(x) === lc(k));

/** Decimal USDC for reasons, e.g. 2500000n -> "2.5". */
export function usdcString(units: bigint): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

function checkShip(a: Extract<OfficerAction, { kind: "ship_credit" }>, m: OfficerMandate, c: OfficerContext): string | null {
  if (a.slabs.length === 0) return "ship_credit names no slab";
  for (const s of a.slabs) if (!m.allowedSlabs.includes(s)) return `slab ${s} is outside the mandate (${m.allowedSlabs.join(",")})`;
  if (a.creditUsdc <= 0n) return "creditUsdc must be positive";
  if (a.creditUsdc > m.maxActionUsdc) {
    return `creditUsdc ${usdcString(a.creditUsdc)} is above maxActionUsdc ${usdcString(m.maxActionUsdc)}`;
  }
  const floor = (c.capital * BigInt(m.minIdleBps)) / 10_000n;
  if (c.idle - a.creditUsdc < floor) {
    return `idle would fall to ${usdcString(c.idle - a.creditUsdc)}, below the minimum idle ${usdcString(floor)}`;
  }
  const sellers = a.sellers ?? [];
  if (sellers.length > MAX_SELLERS_PER_SHIP) return `a credit strategy names at most ${MAX_SELLERS_PER_SHIP} sellers`;
  const cap = (c.capital * BigInt(m.maxSellerShareBps)) / 10_000n;
  for (const s of sellers) {
    const after = lookup(c.exposureBySeller, s) + a.creditUsdc;
    if (after > cap) return `seller ${s} exposure would be ${usdcString(after)}, above the cap ${usdcString(cap)}`;
  }
  return null;
}

function rejection(a: OfficerAction, m: OfficerMandate, c: OfficerContext, opts: CheckOfficerOptions): string | null {
  if (a.kind !== "no_op" && c.actionsLastHour >= m.maxActionsPerHour) {
    return `actions per hour limit reached (${c.actionsLastHour} of ${m.maxActionsPerHour})`;
  }
  switch (a.kind) {
    case "ship_credit":
      return checkShip(a, m, c);
    case "dock_strategy":
      return c.openStrategies.some((s) => lc(s.strategyHash) === lc(a.strategyHash))
        ? null
        : `strategy ${a.strategyHash} is not one of this lender's open strategies`;
    case "place_hold":
      if (lookup(c.positionsByFacility, a.facilityId) <= 0n) return `lender has no position in facility ${a.facilityId}`;
      if (includesCi(c.heldFacilities, a.facilityId)) return `facility ${a.facilityId} is already held`;
      if (a.evidence.length === 0) return "a hold needs evidence";
      return null;
    case "release_hold":
      return includesCi(c.heldFacilities, a.facilityId) ? null : `facility ${a.facilityId} is not held by this lender`;
    case "mark_overdue":
      return includesCi(c.overdueEligible, a.receivableId)
        ? null
        : `receivable ${a.receivableId} is not eligible for markOverdue (needs Financed and dueDate + 7 days)`;
    case "request_topup":
      if (a.amountUsdc <= 0n) return "amountUsdc must be positive";
      if (a.amountUsdc > m.reviewedTopUpUsdc) {
        return `top-up ${usdcString(a.amountUsdc)} is above reviewedTopUpUsdc ${usdcString(m.reviewedTopUpUsdc)}`;
      }
      return null;
    case "buy_data": {
      if (opts.dataPriceUsdc === undefined) return "data price unknown";
      const after = c.dataSpentToday + opts.dataPriceUsdc;
      if (after > m.dataBudgetDailyUsdc) {
        return `data spend would be ${usdcString(after)}, above the daily data budget ${usdcString(m.dataBudgetDailyUsdc)}`;
      }
      return null;
    }
    case "no_op":
      return null;
  }
}

/** Deterministic mandate check. `route` is set for allowed top-ups: instant at or below the small cap, else reviewed. */
export function checkOfficerAction(
  a: OfficerAction,
  m: OfficerMandate,
  c: OfficerContext,
  opts: CheckOfficerOptions = {},
): Verdict {
  const reason = rejection(a, m, c, opts);
  if (reason !== null) return { ok: false, action: a, reason };
  if (a.kind === "request_topup") return { ok: true, action: a, route: a.amountUsdc <= m.instantTopUpUsdc ? "instant" : "reviewed" };
  return { ok: true, action: a };
}

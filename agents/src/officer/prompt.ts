/** The Credit Officer's system prompt and the situation report it gets each cycle (docs/CREDETH_BUILD.md 7.3.1). */
import { usdcString, type OfficerMandate } from "@credeth/engine";
import type { OfficerContextDto, PastDecision, PriceSample, Signal } from "./types.js";

export const SYSTEM_PROMPT = `You are the Credit Officer for one lender on CredETH. You manage working capital that funds AI-agent businesses
against customers' card holds on Hedera. Your goals, in order: 1) avoid losses, 2) keep capital earning more than plain farming,
3) keep enough idle cash for new good receivables.
You get a situation report as JSON. Reply with JSON only: {"actions":[...]} with at most 3 actions from this menu:
ship_credit {slabs, sellers?, creditUsdc, rationale}
dock_strategy {strategyHash, rationale}
place_hold {facilityId, reason, evidence[], rationale}
release_hold {facilityId, rationale}
mark_overdue {receivableId, rationale}
request_topup {amountUsdc, rationale}
buy_data {service:"price-feed", rationale}
no_op {rationale}
Amounts are decimal USDC strings. Every rationale names the numbers it relies on. A policy checks your actions and
rejects any that break the mandate, so stay inside it.`;

const usdc = (units: string | bigint): string => usdcString(typeof units === "bigint" ? units : BigInt(units));

export type SituationInput = {
  dto: OfficerContextDto;
  mandate: OfficerMandate;
  signals: Signal[];
  recentDecisions: PastDecision[];
  price?: PriceSample;
};

/** JSON situation report: every amount as a decimal USDC string, so the model never sees 6-decimal units. */
export function situationReport({ dto, mandate, signals, recentDecisions, price }: SituationInput): string {
  const map = (r: Record<string, string>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, usdc(v)]));
  return JSON.stringify({
    context: {
      lender: dto.lender,
      now: new Date(dto.now * 1000).toISOString(),
      walletUsdc: usdc(dto.walletUsdc),
      committedToCreditStrategiesUsdc: usdc(dto.committedUsdc),
      idleUsdc: usdc(dto.idle),
      lentUsdc: usdc(dto.lent),
      capitalUsdc: usdc(dto.capital),
      openStrategies: dto.openStrategies.map((s) => ({ ...s, usdc: usdc(s.usdc) })),
      outstandingByFacilityUsdc: map(dto.positionsByFacility),
      exposureBySellerUsdc: map(dto.exposureBySeller),
      overdueEligible: dto.overdueEligible,
      myHolds: dto.holds.filter((h) => dto.heldFacilities.includes(h.facilityId)),
      actionsLastHour: dto.actionsLastHour,
      dataSpentTodayUsdc: usdc(dto.dataSpentToday),
      aprPct: dto.apr,
    },
    mandate: {
      allowedSlabs: mandate.allowedSlabs,
      maxShipUsdc: usdc(mandate.maxActionUsdc),
      maxSellerSharePct: mandate.maxSellerShareBps / 100,
      minIdlePct: mandate.minIdleBps / 100,
      maxActionsPerHour: mandate.maxActionsPerHour,
      dataBudgetDailyUsdc: usdc(mandate.dataBudgetDailyUsdc),
      instantTopUpMaxUsdc: usdc(mandate.instantTopUpUsdc),
      reviewedTopUpMaxUsdc: usdc(mandate.reviewedTopUpUsdc),
      maxSellersPerShip: 3,
    },
    signals,
    recentDecisions: recentDecisions.map((d) => ({
      cycleId: d.cycleId,
      at: d.at,
      verdicts: d.verdicts,
      executed: d.executed.map((e) => ({ kind: e.kind, ...(e.error ? { error: e.error } : { ok: true }) })),
    })),
    latestPriceFeed: price ?? null,
  });
}

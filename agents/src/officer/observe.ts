/**
 * Observe step: one `get_officer_context` call, the unauthenticated read API (`/events`, `/agents`,
 * `/officer/decisions`) and the latest paid price sample from the officer's state, turned into signals.
 */
import type { OfficerContext, OfficerMandate } from "@credeth/engine";
import type { ToolCaller } from "../mcpClient.js";
import { extractSignals } from "./signals.js";
import type { OfficerState } from "./state.js";
import type { AgentRow, AuditEventLike, Observation, OfficerContextDto, PastDecision } from "./types.js";

export interface ReadApi {
  events(): Promise<AuditEventLike[]>;
  agents(): Promise<AgentRow[]>;
  decisions(limit: number): Promise<PastDecision[]>;
}

/** The MCP server's read API at the origin of `MCP_RESOURCE_URL`. */
export function readApi(mcpUrl: string, fetchImpl: typeof fetch = fetch): ReadApi {
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetchImpl(new URL(path, mcpUrl));
    if (!res.ok) throw new Error(`GET ${path} failed with HTTP ${res.status}`);
    return (await res.json()) as T;
  };
  return {
    events: () => get<AuditEventLike[]>("/events"),
    agents: () => get<AgentRow[]>("/agents"),
    decisions: (limit) => get<PastDecision[]>(`/officer/decisions?limit=${limit}`),
  };
}

const big = (s: string): bigint => BigInt(s);
const bigMap = (r: Record<string, string>): Record<string, bigint> => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, big(v)]));

/** The policy's view of the context (bigint amounts). */
export function toOfficerContext(dto: OfficerContextDto): OfficerContext {
  return {
    now: dto.now,
    capital: big(dto.capital),
    idle: big(dto.idle),
    exposureBySeller: bigMap(dto.exposureBySeller),
    openStrategies: dto.openStrategies.map((s) => ({ strategyHash: s.strategyHash, kind: s.kind, ...(s.slabs ? { slabs: s.slabs } : {}) })),
    overdueEligible: dto.overdueEligible,
    positionsByFacility: bigMap(dto.positionsByFacility),
    heldFacilities: dto.heldFacilities,
    actionsLastHour: dto.actionsLastHour,
    dataSpentToday: big(dto.dataSpentToday),
  };
}

export type ObserveDeps = {
  client: ToolCaller;
  read: ReadApi;
  mandate: OfficerMandate;
  state: OfficerState;
  stressBps: number;
};

export async function observe(deps: ObserveDeps): Promise<Observation> {
  const [dto, events, agents, recentDecisions] = await Promise.all([
    deps.client.call<OfficerContextDto>("get_officer_context", {}),
    deps.read.events(),
    deps.read.agents().catch(() => [] as AgentRow[]),
    deps.read.decisions(5).catch(() => [] as PastDecision[]),
  ]);
  const context = toOfficerContext(dto);
  const price = deps.state.priceSamples.at(-1);
  const signals = extractSignals({
    context,
    mandate: deps.mandate,
    events,
    lastEventSeq: deps.state.lastEventSeq,
    agents,
    previousSlabs: deps.state.sellerSlabs,
    ...(price ? { price } : {}),
    stressBps: deps.stressBps,
  });
  const sellerSlabs = Object.fromEntries(agents.filter((a) => a.role === "seller").map((a) => [a.address.toLowerCase(), a.slab]));
  return {
    dto,
    context,
    signals,
    recentDecisions,
    ...(price ? { price } : {}),
    lastEventSeq: events.reduce((m, e) => Math.max(m, e.seq), deps.state.lastEventSeq),
    sellerSlabs: { ...deps.state.sellerSlabs, ...sellerSlabs },
  };
}

/**
 * One Credit Officer cycle:
 *   observe -> signals -> (no signals and the last cycle < 10 min ago ? skip)
 *   -> propose (LLM) -> for each: checkOfficerAction -> allowed ? execute : record rejection
 *   -> record OfficerDecision (proposals, verdicts, tx hashes, rationale hash)
 * The policy sees the context as it changes inside the cycle (idle after a ship, actions this hour, data spend).
 * Without a model the cycle records `no_op` "model unavailable": every executed action comes from a model decision.
 */
import { randomBytes } from "node:crypto";
import { checkOfficerAction, type OfficerAction, type OfficerContext, type OfficerMandate, type Verdict } from "@credeth/engine";
import { NoProviderError } from "../llm/provider.js";
import type { ChatModel } from "../llm/types.js";
import { executeAction, type ExecDeps } from "./execute.js";
import { recordDecision } from "./log.js";
import { propose, type Dropped } from "./plan.js";
import { situationReport } from "./prompt.js";
import type { OfficerState, StateStore } from "./state.js";
import type { CycleResult, ExecResult, Observation, PriceSample } from "./types.js";

/** A quiet cycle (no signals) is skipped when the last one ran less than this long ago. */
export const QUIET_SKIP_SECONDS = 600;

export type CycleDeps = ExecDeps & {
  observe(state: OfficerState): Promise<Observation>;
  /** Resolves the model; throws `NoProviderError` when none is available. */
  model(): Promise<ChatModel>;
  mandate: OfficerMandate;
  state: StateStore;
  stressBps: number;
  /** Unix seconds. */
  now(): number;
  log(line: string): void;
};

export type CycleOptions = { dryRun?: boolean; force?: boolean; cycleId?: string };

export const newCycleId = (now: number): string => `c${now}-${randomBytes(3).toString("hex")}`;

async function plan(deps: CycleDeps, obs: Observation): Promise<{ actions: OfficerAction[]; dropped: Dropped[] }> {
  try {
    const model = await deps.model();
    const situation = situationReport({ dto: obs.dto, mandate: deps.mandate, signals: obs.signals, recentDecisions: obs.recentDecisions, ...(obs.price ? { price: obs.price } : {}) });
    const p = await propose(model, situation);
    deps.log(`model ${p.model}: ${p.actions.length} action(s), ${p.dropped.length} dropped`);
    return p;
  } catch (error) {
    const rationale = error instanceof NoProviderError ? "model unavailable" : `model error: ${error instanceof Error ? error.message : String(error)}`;
    deps.log(`${rationale}${error instanceof NoProviderError ? ` (${error.message})` : ""}`);
    return { actions: [{ kind: "no_op", rationale }], dropped: [] };
  }
}

/** The context after an executed action, so later actions in the same cycle are checked against it. */
function after(c: OfficerContext, a: OfficerAction, r: ExecResult): OfficerContext {
  const next: OfficerContext = { ...c, exposureBySeller: { ...c.exposureBySeller }, actionsLastHour: c.actionsLastHour + 1 };
  if (a.kind === "ship_credit") {
    next.idle = c.idle - a.creditUsdc;
    for (const s of a.sellers ?? []) next.exposureBySeller[s] = (next.exposureBySeller[s] ?? 0n) + a.creditUsdc;
  }
  if (a.kind === "buy_data" && r.amount) next.dataSpentToday = c.dataSpentToday + BigInt(r.amount);
  if (a.kind === "place_hold") next.heldFacilities = [...c.heldFacilities, a.facilityId];
  if (a.kind === "release_hold") next.heldFacilities = c.heldFacilities.filter((f) => f.toLowerCase() !== a.facilityId.toLowerCase());
  return next;
}

export async function runCycle(deps: CycleDeps, opts: CycleOptions = {}): Promise<CycleResult> {
  const now = deps.now();
  const cycleId = opts.cycleId ?? newCycleId(now);
  const state = deps.state.load();
  const obs = await deps.observe(state);
  const empty = { cycleId, signals: obs.signals, proposals: [], dropped: [], verdicts: [], executed: [], rationale: "" };
  if (!opts.force && obs.signals.length === 0 && state.lastCycleAt !== undefined && now - state.lastCycleAt < QUIET_SKIP_SECONDS) {
    return { ...empty, skipped: `no signals and the last cycle ran ${now - state.lastCycleAt} s ago` };
  }

  const { actions, dropped } = await plan(deps, obs);
  let context = obs.context;
  const verdicts: Verdict[] = [];
  const executed: ExecResult[] = [];
  const samples: PriceSample[] = [];
  for (const [index, action] of actions.entries()) {
    const dataPriceUsdc = action.kind === "buy_data" && deps.data ? await deps.data.quote().catch(() => undefined) : undefined;
    const verdict = checkOfficerAction(action, deps.mandate, context, dataPriceUsdc !== undefined ? { dataPriceUsdc } : {});
    verdicts.push(verdict);
    deps.log(`${action.kind}: ${verdict.ok ? `allowed${verdict.route ? ` (${verdict.route})` : ""}` : `rejected: ${verdict.reason}`}`);
    if (!verdict.ok || opts.dryRun || action.kind === "no_op") continue;
    try {
      const { sample, ...result } = await executeAction(action, verdict, deps, cycleId, index);
      if (sample) samples.push(sample);
      executed.push(result);
      context = after(context, action, result);
      deps.log(`  executed ${action.kind}${result.hashscan ? ` ${result.hashscan}` : ""}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      executed.push({ kind: action.kind, error: message });
      deps.log(`  ${action.kind} failed: ${message}`);
    }
  }

  const rationale = [
    ...actions.map((a) => `${a.kind}: ${a.rationale}`),
    ...dropped.map((d) => `dropped: ${d.reason}`),
  ].join("\n");
  const result: CycleResult = { cycleId, signals: obs.signals, proposals: actions, dropped, verdicts, executed, rationale };
  if (opts.dryRun) return result;

  deps.state.save({
    lastCycleAt: now,
    lastEventSeq: obs.lastEventSeq,
    sellerSlabs: obs.sellerSlabs,
    priceSamples: [...state.priceSamples, ...samples],
  });
  try {
    const recorded = await recordDecision(deps.client, { cycleId, signals: obs.signals, proposals: actions, verdicts, executed, rationale });
    result.recorded = { seq: recorded.seq, rationaleHash: recorded.rationaleHash, ...(recorded.hcsSequence !== undefined ? { hcsSequence: recorded.hcsSequence } : {}) };
  } catch (error) {
    deps.log(`recording the decision failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
  return result;
}

/** Runs a cycle every `intervalSec` until `signal` aborts; an abort lets the current cycle finish first. */
export async function watch(
  deps: CycleDeps,
  intervalSec: number,
  opts: Omit<CycleOptions, "cycleId" | "force">,
  signal: AbortSignal,
  onCycle: (r: CycleResult) => void = (r) => deps.log(r.skipped ? `cycle ${r.cycleId} skipped: ${r.skipped}` : `cycle ${r.cycleId} done`),
): Promise<void> {
  while (!signal.aborted) {
    try {
      onCycle(await runCycle(deps, opts));
    } catch (error) {
      deps.log(`cycle failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (signal.aborted) break;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, intervalSec * 1000);
      signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
    });
  }
}

/** A `JobService` wired in governed mode over the in-memory card stack (`governedFakes.ts`), for the governed tests. */
import { computeReceivableId } from "@credeth/shared";
import { type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { expect } from "vitest";
import { holdRef } from "../commitment.js";
import type { AgentOffer, CardConfig, OperatorConfig } from "../config.js";
import { OperatorRegistry } from "../operators.js";
import { ReserveLedger } from "../reserve.js";
import { JobError, JobService } from "../service.js";
import { JobStore } from "../store.js";
import { FakeCredit, FakeHcs, FakePayout, FakeStake, FakeStripe, FakeWorker } from "./fakes.js";
import { FakeGoverned } from "./governedFakes.js";

export const T0 = 1_800_000_000;
export const DAY = 86_400;
export const SELLER_KEY: Hex = `0x${"5e".repeat(32)}`;
export const sellerAccount = privateKeyToAccount(SELLER_KEY);
export const seller: Address = sellerAccount.address;
export const TOKEN_ACME = "acme-operator-token-0123456789";
export const operators: OperatorConfig[] = [{ id: "acme", name: "Acme", seller: "SELLER", token: TOKEN_ACME }];
export const agent: AgentOffer = {
  id: "research-bot",
  name: "Research Bot",
  description: "researches things",
  operatorId: "acme",
  worker: "WORKER_RESEARCH",
  priceCents: 2_000,
  maxDurationSec: 3_600,
  criteria: { minChars: 40, minSources: 1, mustInclude: ["hedera"] },
  stakeUsdc: "0",
};
export const GOOD = "A report on Hedera stablecoin payments, see https://example.com/hedera-usdc for details.";
export const BRIEF = "Summarise USDC payments on Hedera";

export function setup(o: { allowance?: bigint; stake?: bigint; reserve?: bigint; sellerWaitMs?: number; financingOnly?: boolean; agent?: Partial<AgentOffer> } = {}) {
  let t = T0;
  const clock = { now: () => t, advance: (s: number) => void (t += s) };
  const config: CardConfig = {
    port: 0,
    dbFile: ":memory:",
    dataFile: "unused.json",
    publicUrl: "https://app.test",
    corsOrigins: [],
    reserveUsdc: "0",
    createRatePerMin: 6,
    maxUnpaidPerClient: 5,
    trustProxy: false,
    agents: [o.agent ? { ...agent, ...o.agent } : agent],
    operators,
  };
  const store = new JobStore();
  const registry = new OperatorRegistry(store.db, { now: clock.now });
  registry.load(operators, { acme: { address: seller } });
  const stripe = new FakeStripe();
  const credit = new FakeCredit();
  const stake = new FakeStake(credit);
  stake.mirrorNow = clock.now;
  stake.bond(seller, o.stake ?? 10_000_000n);
  stake.reserve = o.reserve ?? 50_000_000n;
  stake.allowances.set(seller.toLowerCase(), o.allowance ?? 20_000_000n);
  const gov = new FakeGoverned({ now: clock.now, credit, stake, stripe });
  if (o.financingOnly) gov.financingOnly = { lockBufferBps: 1_000n, withdrawHoldSec: 7 * DAY };
  const worker = new FakeWorker();
  const payout = new FakePayout();
  const hcs = new FakeHcs();
  let seq = 0;
  const audits: { type: string; jobId: string; at: number; fields: Record<string, unknown> }[] = [];
  const logs: { line: string; fields?: Record<string, unknown> }[] = [];
  const reserve = new ReserveLedger(undefined, { reserveUsdc: 0n, stakes: {} }, { now: clock.now });
  const deps: ConstructorParameters<typeof JobService>[0] = {
    config,
    store,
    operators: registry,
    stripe,
    credit,
    reserve,
    stake,
    governed: gov.deps(),
    worker,
    payout,
    hcs,
    reconcile: {
      mode: "governed",
      lenderDue: async (id) => (credit.receivables.has(id) ? credit.due(id) : 0n),
      stripeReceived: (pi) => stripe.received(pi),
      float: async () => {
        const v = await gov.settlement.summary();
        return { available: v.available, outstanding: v.outstanding, revenue: v.revenue, maxOutstanding: v.maxOutstanding };
      },
      stake: async () => ({ vaultBalance: [...stake.stakes.values()].reduce((a, b) => a + b, 0n) + stake.reserve, reserve: stake.reserve }),
      holdsOpenTotal: async () => [...gov.holdRows.values()].filter((r) => r.open).reduce((a, r) => a + r.amount, 0n),
      isSettled: (id) => gov.settlement.isSettled(id),
      settledIn: (tx, id) => gov.settlement.settledIn(tx, id),
      verdictOutcome: async (id) => gov.status(id).outcome,
    },
    now: clock.now,
    randomBytes: (n: number) => Buffer.alloc(n, ++seq),
    audit: (e) => audits.push(e),
    log: (line, fields) => logs.push({ line, ...(fields ? { fields } : {}) }),
    ...(o.sellerWaitMs !== undefined ? { sellerWaitMs: o.sellerWaitMs } : {}),
  };
  const service = new JobService(deps);
  /** The same ports without `governed`: the service as it was before governed mode. */
  const plain = () => new JobService({ ...deps, governed: undefined });
  return { clock, config, store, stripe, credit, stake, gov, worker, payout, hcs, service, audits, logs, reserve, plain };
}
export type H = ReturnType<typeof setup>;

export async function hire(h: H, o: { captureBefore?: number; fingerprint?: string } = {}) {
  const created = await h.service.createJob({ agentId: agent.id, brief: BRIEF, maxTipCents: 600 });
  const event = h.stripe.placeHold(created.jobId, { amountCents: 2_600, captureBefore: o.captureBefore ?? T0 + 7 * DAY, fingerprint: o.fingerprint ?? "fp_card_1" });
  if (event.type !== "hold_placed") throw new Error("expected a hold_placed event");
  await h.service.onCardEvent(event);
  await h.service.idle();
  return { ...created, pi: event.paymentIntentId };
}

export const job = (h: H, id: string) => h.store.get(id)!;
export const events = (h: H, id: string) => job(h, id).history.map((e) => e.event);
export const audited = (h: H, type: string) => h.audits.filter((a) => a.type === type);
export const rid = (h: H, pi: string) => computeReceivableId(h.credit.guarantor, holdRef(pi));

export async function expectJobError(p: Promise<unknown>, code: string, status: number) {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(JobError);
  expect((err as JobError).code).toBe(code);
  expect((err as JobError).status).toBe(status);
}


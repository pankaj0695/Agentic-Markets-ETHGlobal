/** CredETH risk tools: holds on the spend path, place/release hold, mark_overdue, the officer context and decisions. */
import { CreditFacilityAbi } from "@credeth/shared";
import request from "supertest";
import { decodeFunctionData, getAddress, keccak256, toHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { ADDRS, budget, fakeOrchestrator, kyaAgent, NOW, testApp, ZERO32, type TestOrchestrator } from "./test/fakes.js";
import { callTool } from "./test/rpc.js";

const DAY = 86_400n;
const LENDER_SCOPES = "receivable:read credit:read stats:read lend:write risk:write";
const lender = getAddress("0x00000000000000000000000000000000000000a9");
const otherLender = getAddress("0x00000000000000000000000000000000000000aa");
const seller = getAddress("0x00000000000000000000000000000000000000c1");
const buyer = getAddress("0x00000000000000000000000000000000000000c2");
const worker = getAddress("0x00000000000000000000000000000000000000d1");
const spendWallet = getAddress("0x0000000000000000000000000000000000ad06dc");
const merchant = getAddress("0x00000000000000000000000000000000000000e1");
const id = keccak256(toHex("receivable-held"));
const id2 = keccak256(toHex("receivable-2"));

async function setup() {
  const o = fakeOrchestrator();
  o.chain.agents.set(lender.toLowerCase(), kyaAgent(2, 4, "lender-co"));
  const t = await testApp(o);
  const tokens = {
    lender: await t.issuer.mint({ agent: lender, role: 4, level: 2, scope: LENDER_SCOPES }),
    other: await t.issuer.mint({ agent: otherLender, role: 4, level: 2, scope: LENDER_SCOPES }),
    lenderNoRisk: await t.issuer.mint({ agent: lender, role: 4, level: 2, scope: "receivable:read credit:read stats:read lend:write" }),
    seller: await t.issuer.mint({ agent: seller, role: 1, level: 2, scope: "receivable:write receivable:read credit:read facility:open budget:write spend:reserve stats:read" }),
    worker: await t.issuer.mint({ agent: worker, role: 3, level: 2, scope: "receivable:read credit:read spend:reserve spend:pay spend:commit stats:read" }),
  };
  return { ...t, o: o as TestOrchestrator, tokens };
}

function fundedFacility(o: TestOrchestrator, dueDate = NOW + 30n * DAY) {
  o.chain.facilities.set(id.toLowerCase(), {
    seller,
    buyer,
    receivableAmount: 10_000_000n,
    dueDate,
    funded: 6_000_000n,
    committed: 0n,
    reserved: 0n,
    status: 1,
  });
  o.chain.receivables.set(id.toLowerCase(), {
    seller,
    buyer,
    currency: ADDRS.usdc,
    amount: 10_000_000n,
    dueDate,
    detailsCommitment: ZERO32,
    state: 2,
    registeredAt: NOW - 10n * DAY,
  });
  o.chain.available_ = 6_000_000n;
  o.chain.merchantLists.set(`${id}:${worker}`.toLowerCase(), [merchant]);
  o.chain.budgets.set(`${id}:${worker}`.toLowerCase(), budget({ alloc: 1_000_000n, maxPerTx: 500_000n, maxDaily: 2_000_000n }));
  o.spendWallets.register(spendWallet, worker);
  o.chain.positions.set(`${id}:${lender}`.toLowerCase(), { principal: 4_000_000n, aprBps: 1010, start: NOW - DAY, paidPrincipal: 0n, paidFee: 0n });
}

const reserve = (key: string) => ({ id, worker, spendWallet, merchant, amount: "250000", idempotencyKey: key });
const hold = (key = "hold-key-1") => ({ id, reason: "two late repayments", evidence: ["0xabc", "hcs:12"], idempotencyKey: key });

describe("place_hold and the spend path", () => {
  it("a lender with a position holds the facility: reserve_spend fails with FACILITY_ON_HOLD until it is released", async () => {
    const { app, tokens, o } = await setup();
    fundedFacility(o);

    const placed = await callTool(app, tokens.lender, "place_hold", hold());
    expect(placed.result.isError).toBeFalsy();
    expect(placed.json).toMatchObject({ facilityId: id, placedBy: lender, reason: "two late repayments" });
    expect(o.events.list().at(-1)).toMatchObject({ type: "HoldPlaced", id, placedBy: lender, evidence: ["0xabc", "hcs:12"] });

    const blocked = await callTool(app, tokens.worker, "reserve_spend", reserve("reserve-key-h1"));
    expect(blocked.result.isError).toBe(true);
    expect(blocked.json).toMatchObject({ code: "FACILITY_ON_HOLD", stage: "engine" });
    expect(o.chain.sent).toHaveLength(0);
    expect(o.events.list().at(-1)).toMatchObject({ type: "SpendRejected", code: "FACILITY_ON_HOLD" });

    const released = await callTool(app, tokens.lender, "release_hold", { id, idempotencyKey: "release-key-1" });
    expect(released.json).toMatchObject({ released: true });
    expect(o.events.list().at(-1)).toMatchObject({ type: "HoldReleased", id, releasedBy: lender });

    const ok = await callTool(app, tokens.worker, "reserve_spend", reserve("reserve-key-h2"));
    expect(ok.result.isError).toBeFalsy();
    expect(o.chain.sent).toHaveLength(1);
  });

  it("place_hold without a position in the facility is HOLD_NOT_ALLOWED", async () => {
    const { app, tokens, o } = await setup();
    fundedFacility(o);
    const { result, json } = await callTool(app, tokens.other, "place_hold", hold("hold-key-2"));
    expect(result.isError).toBe(true);
    expect(json).toMatchObject({ code: "HOLD_NOT_ALLOWED" });
    expect(o.holds.list(Number(NOW))).toEqual([]);
  });

  it("place_hold with an expiry stores expiresAt", async () => {
    const { app, tokens, o } = await setup();
    fundedFacility(o);
    await callTool(app, tokens.lender, "place_hold", { ...hold("hold-key-3"), expiresInHours: 2 });
    expect(o.holds.list(Number(NOW))[0]).toMatchObject({ expiresAt: Number(NOW) + 7200 });
    expect(o.holds.isHeld(id, Number(NOW) + 7200)).toBe(false);
  });

  it("release_hold by a lender that did not place it is HOLD_NOT_ALLOWED", async () => {
    const { app, tokens, o } = await setup();
    fundedFacility(o);
    await callTool(app, tokens.lender, "place_hold", hold("hold-key-4"));
    const { json } = await callTool(app, tokens.other, "release_hold", { id, idempotencyKey: "release-key-2" });
    expect(json).toMatchObject({ code: "HOLD_NOT_ALLOWED" });
    expect(o.holds.isHeld(id, Number(NOW))).toBe(true);
  });

  it("the risk tools need risk:write and the lender role", async () => {
    const { app, tokens, o } = await setup();
    fundedFacility(o);
    const noScope = await callTool(app, tokens.lenderNoRisk, "place_hold", hold("hold-key-5"));
    expect(noScope.json).toMatchObject({ code: "INSUFFICIENT_SCOPE", required: "risk:write" });
    const seller_ = await callTool(app, tokens.seller, "mark_overdue", { id, idempotencyKey: "overdue-key-0" });
    expect(seller_.result.isError).toBe(true);
  });

  it("GET /holds lists active holds and is empty on a fresh start", async () => {
    const { app, tokens, o } = await setup();
    await request(app).get("/holds").expect(200, []);
    fundedFacility(o);
    await callTool(app, tokens.lender, "place_hold", hold("hold-key-6"));
    const res = await request(app).get("/holds").expect(200);
    expect(res.body).toEqual([expect.objectContaining({ facilityId: id, placedBy: lender, evidence: ["0xabc", "hcs:12"] })]);
  });
});

describe("mark_overdue", () => {
  it("sends CreditFacility.markOverdue with the lender's own key when the server holds it and records MarkedOverdue", async () => {
    const { app, tokens, o } = await setup();
    fundedFacility(o, NOW - 8n * DAY);
    o.chain.held.add(lender.toLowerCase());
    const { result, json } = await callTool(app, tokens.lender, "mark_overdue", { id, idempotencyKey: "overdue-key-1" });
    expect(result.isError).toBeFalsy();
    expect(json).toMatchObject({ id, txHash: expect.stringMatching(/^0x/), hashscan: expect.stringContaining("hashscan") });
    const sent = o.chain.sent[0]!;
    expect(sent.from).toEqual({ agent: lender });
    expect(sent.call.to).toBe(ADDRS.creditFacility);
    expect(decodeFunctionData({ abi: CreditFacilityAbi, data: sent.call.data })).toMatchObject({ functionName: "markOverdue", args: [id] });
    expect(o.events.list().at(-1)).toMatchObject({ type: "MarkedOverdue", id, txHash: json.txHash });
  });

  it("falls back to the coordinator when the server does not hold the caller's key", async () => {
    const { app, tokens, o } = await setup();
    fundedFacility(o, NOW - 8n * DAY);
    await callTool(app, tokens.lender, "mark_overdue", { id, idempotencyKey: "overdue-key-2" });
    expect(o.chain.sent[0]!.from).toBe("coordinator");
  });

  it("maps a NOT_DUE revert to a clear error naming when it becomes eligible", async () => {
    const { app, tokens, o } = await setup();
    fundedFacility(o, NOW - DAY);
    o.chain.revertNext = "NOT_DUE";
    const { result, json } = await callTool(app, tokens.lender, "mark_overdue", { id, idempotencyKey: "overdue-key-3" });
    expect(result.isError).toBe(true);
    expect(json).toMatchObject({ code: "NOT_DUE", eligibleAt: Number(NOW - DAY + 7n * DAY) });
    expect(String(json.message)).toMatch(/7 days/);
  });
});

describe("get_officer_context", () => {
  it("returns wallet, strategies, positions, exposure, overdue-eligible receivables, holds and counters as strings", async () => {
    const { app, tokens, o } = await setup();
    fundedFacility(o, NOW - 8n * DAY);
    o.chain.balances.set(lender.toLowerCase(), 10_000_000n);
    o.stats.positions = [
      { id, maker: lender, seller, principal: 4_000_000n },
      { id: id2, maker: lender, seller, principal: 1_000_000n },
    ];
    o.chain.positions.set(`${id2}:${lender}`.toLowerCase(), { principal: 1_000_000n, aprBps: 800, start: NOW - DAY, paidPrincipal: 1_000_000n, paidFee: 10n });
    o.chain.receivables.set(id2.toLowerCase(), { seller, buyer, currency: ADDRS.usdc, amount: 2_000_000n, dueDate: NOW + DAY, detailsCommitment: ZERO32, state: 3, registeredAt: NOW });
    const strategyHash = keccak256(toHex("credit-strategy")) as Hex;
    o.aqua.strategies = [
      {
        kind: "credit",
        maker: lender,
        strategyHash,
        order: { maker: lender, traits: 0n, data: "0x01" },
        args: { maxTenorDays: 60, maxAdvanceBps: 8000, maxPerBuyer: 0n, slabMask: 3, minReserve: 0n, sellerSet: [seller] },
        salt: 1n,
        tokens: [ADDRS.usdc, ADDRS.usdc],
        virtual: { [ADDRS.usdc]: 3_000_000n },
        realUsdc: 10_000_000n,
        allowance: 3_000_000n,
      },
      {
        kind: "credit",
        maker: otherLender,
        strategyHash: keccak256(toHex("not-mine")),
        order: { maker: otherLender, traits: 0n, data: "0x02" },
        args: { maxTenorDays: 60, maxAdvanceBps: 8000, maxPerBuyer: 0n, slabMask: 1, minReserve: 0n, sellerSet: [] },
        salt: 2n,
        tokens: [ADDRS.usdc, ADDRS.usdc],
        virtual: { [ADDRS.usdc]: 9_000_000n },
        realUsdc: 0n,
        allowance: 0n,
      },
    ];
    o.stats.lenders = [
      {
        address: lender,
        label: "lenderA",
        slabs: ["low", "medium"],
        sellers: [seller],
        capital: "14000000",
        lent: "4000000",
        idle: "10000000",
        baseFees: "0",
        creditFees: "0",
        baseApr: 3.1,
        creditApr: 10.1,
        blendedApr: 5.1,
        extraEarned: "0",
        strategies: { credit: strategyHash },
      },
    ];
    o.holds.place({ facilityId: id, placedBy: lender, reason: "r", evidence: ["e"], placedAt: Number(NOW) });
    o.events.append({ type: "OfficerDecision", agent: lender, actionsExecuted: 2, ts: new Date(Number(NOW - 600n) * 1000).toISOString() });
    o.events.append({ type: "OfficerDecision", agent: lender, actionsExecuted: 5, ts: new Date(Number(NOW - 7200n) * 1000).toISOString() });
    o.events.append({ type: "DataPurchased", agent: lender, amount: "100000", ts: new Date(Number(NOW - 60n) * 1000).toISOString() });

    const { result, json } = await callTool(app, tokens.lender, "get_officer_context", {});
    expect(result.isError).toBeFalsy();
    expect(json).toMatchObject({
      lender,
      now: Number(NOW),
      walletUsdc: "10000000",
      committedUsdc: "3000000",
      idle: "7000000",
      lent: "4000000",
      capital: "14000000",
      openStrategies: [{ strategyHash, kind: "credit", slabs: ["low", "medium"], sellers: [seller], usdc: "3000000" }],
      positionsByFacility: { [id]: "4000000" },
      exposureBySeller: { [seller]: "4000000" },
      overdueEligible: [id],
      heldFacilities: [id],
      actionsLastHour: 2,
      dataSpentToday: "100000",
      apr: { base: 3.1, credit: 10.1, blended: 5.1 },
    });
    expect((json.holds as unknown[]).length).toBe(1);
  });
});

describe("record_officer_decision and GET /officer/decisions", () => {
  const decision = (cycleId: string, key: string) => ({
    cycleId,
    signals: [{ kind: "idleTooHigh", detail: "idle 7 of 14" }],
    proposals: [
      { kind: "ship_credit", slabs: ["low"], creditUsdc: "2000000", rationale: "idle 7 > floor" },
      { kind: "ship_credit", slabs: ["high"], creditUsdc: "9000000", rationale: "go big" },
    ],
    verdicts: [
      { kind: "ship_credit", ok: true },
      { kind: "ship_credit", ok: false, reason: "slab high is outside the mandate" },
    ],
    executed: [{ kind: "ship_credit", txHash: keccak256(toHex("ship")), hashscan: "https://hashscan.io/testnet/transaction/0x1" }],
    rationale: "Idle capital is 7 USDC against a 2.8 USDC floor; ship 2 USDC to the low slab.",
    idempotencyKey: key,
  });

  it("stores the full decision locally, publishes only hashes and counts to HCS, and serves it newest first", async () => {
    const { app, tokens, o } = await setup();
    const r1 = await callTool(app, tokens.lender, "record_officer_decision", decision("cycle-1", "decision-key-1"));
    expect(r1.result.isError).toBeFalsy();
    await callTool(app, tokens.lender, "record_officer_decision", decision("cycle-2", "decision-key-2"));

    const hcs = o.hcsPublished.at(-1)!;
    expect(hcs).toMatchObject({ type: "OfficerDecision", cycleId: "cycle-2", agent: lender, actionsProposed: 2, actionsAllowed: 1, actionsExecuted: 1 });
    expect(hcs.rationaleHash).toBe(keccak256(toHex(decision("x", "y").rationale)));
    expect(hcs).not.toHaveProperty("rationale");
    expect(hcs).not.toHaveProperty("proposals");
    expect(Buffer.byteLength(JSON.stringify(hcs))).toBeLessThanOrEqual(1024);

    const res = await request(app).get("/officer/decisions?limit=1").expect(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      cycleId: "cycle-2",
      agent: lender,
      rationale: decision("x", "y").rationale,
      rationaleHash: hcs.rationaleHash,
      hcsSequence: expect.any(Number),
      verdicts: [{ ok: true }, { ok: false, reason: "slab high is outside the mandate" }],
      executed: [{ kind: "ship_credit", txHash: keccak256(toHex("ship")) }],
    });
    const all = await request(app).get("/officer/decisions").expect(200);
    expect(all.body.map((d: { cycleId: string }) => d.cycleId)).toEqual(["cycle-2", "cycle-1"]);
  });
});

describe("record_officer_decision data purchases", () => {
  it("records a DataPurchased event for each paid buy_data, which get_officer_context then counts", async () => {
    const { app, tokens, o } = await setup();
    o.stats.lenders = [];
    await callTool(app, tokens.lender, "record_officer_decision", {
      cycleId: "cycle-data",
      proposals: [{ kind: "buy_data", service: "price-feed", rationale: "stale" }],
      verdicts: [{ kind: "buy_data", ok: true }],
      executed: [{ kind: "buy_data", ref: "0.0.5005@1800000000.000000001", amount: "500000", hashscan: "https://hashscan.io/testnet/transaction/0.0.5005@1800000000.000000001" }],
      rationale: "price feed is a day old",
      idempotencyKey: "decision-key-data",
    });
    const purchased = o.events.list().filter((e) => e.type === "DataPurchased");
    expect(purchased).toEqual([expect.objectContaining({ agent: lender, amount: "500000", txId: "0.0.5005@1800000000.000000001", service: "price-feed", cycleId: "cycle-data" })]);
    const { json } = await callTool(app, tokens.lender, "get_officer_context", {});
    expect(json).toMatchObject({ dataSpentToday: "500000" });
  });
});

describe("GET /treasury", () => {
  it("proxies the bridge status and reports unavailable when the bridge is down", async () => {
    const up = await testApp(fakeOrchestrator(), { treasuryStatus: async () => ({ account: "0xabc", pending: [] }) });
    await request(up.app).get("/treasury").expect(200, { available: true, account: "0xabc", pending: [] });
    const down = await testApp(fakeOrchestrator(), {
      treasuryStatus: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await request(down.app).get("/treasury").expect(200, { available: false });
    const none = await testApp(fakeOrchestrator());
    await request(none.app).get("/treasury").expect(200, { available: false });
  });
});

import type { OfficerAction, Verdict } from "@credeth/engine";
import { keccak256, toHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { actionKey, executeAction, topUpRef, type DataPort, type TreasuryPort } from "./execute.js";

const FAC = `0x${"aa".repeat(32)}` as const;
const STRAT = `0x${"cc".repeat(32)}` as const;
const SELLER = "0x00000000000000000000000000000000000000c1" as const;
const TX = keccak256(toHex("tx")) as Hex;

function fakeClient(results: Record<string, unknown> = {}) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
      calls.push({ tool, args });
      return (results[tool] ?? { txHash: TX, hashscan: `https://hashscan.io/testnet/transaction/${TX}` }) as T;
    },
  };
}

const ok = (action: OfficerAction, route?: "instant" | "reviewed"): Verdict => ({ ok: true, action, ...(route ? { route } : {}) });

describe("executeAction", () => {
  it("ship_credit calls fund_agents with unit strings and the officer idempotency key", async () => {
    const client = fakeClient({ fund_agents: { mode: "shipped", credit: { strategyHash: STRAT, txHash: TX, hashscan: "h" } } });
    const a: OfficerAction = { kind: "ship_credit", slabs: ["low", "medium"], sellers: [SELLER], creditUsdc: 2_500_000n, rationale: "r" };
    const r = await executeAction(a, ok(a), { client }, "cyc1", 0);
    expect(client.calls).toEqual([
      { tool: "fund_agents", args: { slabs: ["low", "medium"], sellers: [SELLER], creditUsdc: "2500000", idempotencyKey: "officer:cyc1:0" } },
    ]);
    expect(r).toEqual({ kind: "ship_credit", txHash: TX, hashscan: "h", ref: STRAT, amount: "2500000" });
  });

  it("ship_credit signs the returned calldata with the officer's wallet when the server does not hold the key", async () => {
    const calls = [
      { to: "0x0000000000000000000000000000000000068cda", data: "0x01", description: "approve" },
      { to: "0x00000000000000000000000000000000000000b1", data: "0x02", description: "ship" },
    ];
    const client = fakeClient({ fund_agents: { mode: "calldata", calls, strategies: { credit: STRAT } } });
    const sent: string[] = [];
    const send = async (c: { description: string }) => (sent.push(c.description), keccak256(toHex(c.description)) as Hex);
    const a: OfficerAction = { kind: "ship_credit", slabs: ["low"], creditUsdc: 1_000_000n, rationale: "r" };
    const r = await executeAction(a, ok(a), { client, send }, "cyc2", 1);
    expect(sent).toEqual(["approve", "ship"]);
    expect(r).toMatchObject({ kind: "ship_credit", txHash: keccak256(toHex("ship")), ref: STRAT });
  });

  it("dock, holds and mark_overdue map to close_strategy, place_hold, release_hold and mark_overdue", async () => {
    const client = fakeClient({ close_strategy: { mode: "sent", txHash: TX, hashscan: "h" }, place_hold: { facilityId: FAC }, release_hold: { released: true } });
    const actions: OfficerAction[] = [
      { kind: "dock_strategy", strategyHash: STRAT, rationale: "r" },
      { kind: "place_hold", facilityId: FAC, reason: "late", evidence: ["0x1"], rationale: "r" },
      { kind: "release_hold", facilityId: FAC, rationale: "r" },
      { kind: "mark_overdue", receivableId: FAC, rationale: "r" },
    ];
    for (const [i, a] of actions.entries()) await executeAction(a, ok(a), { client }, "cyc3", i);
    expect(client.calls).toEqual([
      { tool: "close_strategy", args: { strategyHash: STRAT, idempotencyKey: "officer:cyc3:0" } },
      { tool: "place_hold", args: { id: FAC, reason: "late", evidence: ["0x1"], idempotencyKey: "officer:cyc3:1" } },
      { tool: "release_hold", args: { id: FAC, idempotencyKey: "officer:cyc3:2" } },
      { tool: "mark_overdue", args: { id: FAC, idempotencyKey: "officer:cyc3:3" } },
    ]);
  });

  it("request_topup goes to the treasury on the verdict's route with a ref derived from the cycle", async () => {
    const seen: unknown[] = [];
    const treasury: TreasuryPort = {
      async requestTopUp(route, amount, ref) {
        seen.push({ route, amount, ref });
        return { txHash: TX, explorer: `https://sepolia.basescan.org/tx/${TX}` };
      },
    };
    const a: OfficerAction = { kind: "request_topup", amountUsdc: 15_000_000n, rationale: "r" };
    const r = await executeAction(a, ok(a, "reviewed"), { client: fakeClient(), treasury }, "cyc4", 2);
    expect(seen).toEqual([{ route: "reviewed", amount: 15_000_000n, ref: topUpRef("cyc4", 2) }]);
    expect(topUpRef("cyc4", 2)).toBe(keccak256(toHex(actionKey("cyc4", 2))));
    expect(r).toEqual({ kind: "request_topup", txHash: TX, hashscan: `https://sepolia.basescan.org/tx/${TX}`, ref: topUpRef("cyc4", 2), amount: "15000000" });
  });

  it("buy_data buys through the data port and returns the sample", async () => {
    const sample = { asOf: "t", prices: [{ symbol: "HBAR", price: 0.27, change24hPct: 1 }], transactionId: "0.0.5@1.2" };
    const data: DataPort = {
      quote: async () => 500_000n,
      buy: async () => ({ sample, transactionId: "0.0.5@1.2", priceUnits: 500_000n, hashscan: "https://hashscan.io/testnet/transaction/0.0.5@1.2" }),
    };
    const a: OfficerAction = { kind: "buy_data", service: "price-feed", rationale: "r" };
    const r = await executeAction(a, ok(a), { client: fakeClient(), data }, "cyc5", 0);
    expect(r).toEqual({ kind: "buy_data", ref: "0.0.5@1.2", hashscan: "https://hashscan.io/testnet/transaction/0.0.5@1.2", amount: "500000", sample });
  });

  it("refuses to execute a rejected verdict and reports a missing port as an error", async () => {
    const a: OfficerAction = { kind: "request_topup", amountUsdc: 1n, rationale: "r" };
    await expect(executeAction(a, { ok: false, action: a, reason: "no" }, { client: fakeClient() }, "c", 0)).rejects.toThrow(/rejected/);
    await expect(executeAction(a, ok(a, "instant"), { client: fakeClient() }, "c", 0)).rejects.toThrow(/treasury/);
  });
});

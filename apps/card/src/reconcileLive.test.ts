/** The reconciliation's chain and Stripe reads over a viem public client: which contract answers which part, per mode. */
import { encodeEventTopics, encodeAbiParameters, getAddress, type Hex } from "viem";
import { SettlementVaultAbi } from "@casheth/shared";
import { describe, expect, it } from "vitest";
import { reconcileReads } from "./reconcileLive.js";

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const ROUTER = A(1);
const USDC = A(2);
const VAULT = A(3);
const SETTLEMENT = A(4);
const HOLDS = A(5);
const VERDICTS = A(6);
const ID: Hex = `0x${"ab".repeat(32)}`;
const TX: Hex = `0x${"cd".repeat(32)}`;

function client() {
  const calls: string[] = [];
  const answers: Record<string, unknown> = {
    [`${ROUTER}.lenderDue`]: 8_050_000n,
    [`${USDC}.balanceOf`]: 15_000_000n,
    [`${VAULT}.reserve`]: 5_000_000n,
    [`${SETTLEMENT}.available`]: 90n,
    [`${SETTLEMENT}.outstanding`]: 26n,
    [`${SETTLEMENT}.revenue`]: 2n,
    [`${SETTLEMENT}.maxOutstanding`]: 1_000n,
    [`${SETTLEMENT}.settled`]: true,
    [`${HOLDS}.openTotal`]: 20_000_000n,
    [`${VERDICTS}.outcomeOf`]: 2,
  };
  const topics = encodeEventTopics({ abi: SettlementVaultAbi, eventName: "Settled", args: { id: ID, chargeHash: `0x${"11".repeat(32)}` } }) as Hex[];
  const data = encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
    [20_000_000n, 6_000_000n, 8_000_000n, 400_000n, 600_000n, 800_000n],
  );
  return {
    calls,
    public: {
      readContract: async (r: { address: string; functionName: string; args?: readonly unknown[] }) => {
        calls.push(`${r.address}.${r.functionName}`);
        return answers[`${getAddress(r.address)}.${r.functionName}`];
      },
      getTransactionReceipt: async () => ({ status: "success", logs: [{ address: SETTLEMENT, topics, data }] }),
    },
  };
}

const stripe = { received: async () => ({ status: "succeeded", amountReceivedCents: 2_600 }) };

describe("reconcileReads", () => {
  it("governed mode reads the float, the stake vault, HoldAttestor, settlements and verdicts", async () => {
    const c = client();
    const r = reconcileReads({ mode: "governed", public: c.public as never, router: ROUTER, usdc: USDC, stakeVault: VAULT, settlementVault: SETTLEMENT, holdAttestor: HOLDS, verdictRegistry: VERDICTS, stripe });
    expect(await r.lenderDue(ID)).toBe(8_050_000n);
    expect(await r.float!()).toEqual({ available: 90n, outstanding: 26n, revenue: 2n, maxOutstanding: 1_000n });
    expect(await r.stake!()).toEqual({ vaultBalance: 15_000_000n, reserve: 5_000_000n });
    expect(await r.holdsOpenTotal!()).toBe(20_000_000n);
    expect(await r.isSettled!(ID)).toBe(true);
    expect(await r.verdictOutcome!(ID)).toBe(2);
    expect(await r.settledIn!(TX, ID)).toMatchObject({ priceUsdc: 20_000_000n, tipUsdc: 6_000_000n });
    expect(await r.stripeReceived("pi_1")).toEqual({ status: "succeeded", amountReceivedCents: 2_600 });
  });

  it("vault mode has the stake vault only; ledger mode has neither float, stake nor holds", () => {
    const c = client();
    const vault = reconcileReads({ mode: "vault", public: c.public as never, router: ROUTER, usdc: USDC, stakeVault: VAULT, stripe });
    expect([vault.float, vault.stake, vault.holdsOpenTotal, vault.isSettled].map(Boolean)).toEqual([false, true, false, false]);
    const ledger = reconcileReads({ mode: "ledger", public: c.public as never, router: ROUTER, stripe });
    expect([ledger.float, ledger.stake, ledger.holdsOpenTotal].map(Boolean)).toEqual([false, false, false]);
  });
});

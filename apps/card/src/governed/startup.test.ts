import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HoldAttestorAbi, RepaymentRouterAbi, SettlementVaultAbi, SignerSetAbi, StakeVaultV2Abi, VerdictRegistryAbi } from "@casheth/shared";
import { createPublicClient, getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { rpcNode, testChain } from "../test/rpcNode.js";
import { checkGovernedWiring, checkSigners, loadGovernedStack, signersInUse, wiringWarnings } from "./startup.js";

const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const ROUTER = A(1), USDC = A(2), REGISTRY = A(3), RELAYER = A(4);
const stack = { chainId: 296, council: A(20), timelock: A(21), attestors: A(10), evaluators: A(11), arbiters: A(12), holdAttestor: A(13), verdictRegistry: A(14), settlementVault: A(15), stakeVaultV2: A(16) };
const members = [A(100), A(101), A(102)];

function write(json: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "card-stack-"));
  const file = join(dir, "card-stack.json");
  writeFileSync(file, typeof json === "string" ? json : JSON.stringify(json));
  return file;
}

describe("loadGovernedStack", () => {
  it("reads the deploy script's real record (a copy of the testnet card-stack.json)", () => {
    const stack = loadGovernedStack(fileURLToPath(new URL("../test/fixtures/card-stack.json", import.meta.url)));
    expect(stack).toMatchObject({ chainId: 296, attestors: "0xee17EF95A5959F00A73d59Da3D99a62F26CDD82C", stakeVaultV2: "0xB308a3dEC6AEb21453dCCA5956d912dFD6564EB4" });
  });

  it("refuses a missing file, bad JSON and the {} placeholder", () => {
    expect(() => loadGovernedStack("/no/such/card-stack.json")).toThrow(/Missing/);
    expect(() => loadGovernedStack(write("{"))).toThrow(/not valid JSON/);
    expect(() => loadGovernedStack(write({}))).toThrow(/Invalid/);
  });
});

function wiredNode(over: Partial<Record<string, Address | bigint | boolean>> = {}) {
  const { node, transport } = rpcNode();
  const v = (k: string, d: Address | bigint) => () => over[k] ?? d;
  node.add(ROUTER, { abi: RepaymentRouterAbi, view: { USDC: v("routerUsdc", USDC), REGISTRY: v("routerRegistry", REGISTRY) } });
  const flag = (k: string) => () => (over as Record<string, unknown>)[k] === true;
  node.add(stack.holdAttestor, { abi: HoldAttestorAbi, view: { ATTESTORS: v("hAtt", stack.attestors), REGISTRY: v("hReg", REGISTRY), paused: flag("hPaused") } });
  node.add(stack.verdictRegistry, {
    abi: VerdictRegistryAbi,
    view: { EVALUATORS: v("vEval", stack.evaluators), ARBITERS: v("vArb", stack.arbiters), REGISTRY: v("vReg", REGISTRY), USDC: v("vUsdc", USDC), CUSTOMER_RELAY: v("vRelay", RELAYER), DISPUTE_BOND: v("bond", 1_000_000n), DISPUTE_WINDOW: v("window", 300n) },
  });
  node.add(stack.settlementVault, { abi: SettlementVaultAbi, view: { ROUTER: v("sRouter", ROUTER), ATTESTORS: v("sAtt", stack.attestors), VERDICTS: v("sVer", stack.verdictRegistry), stakeVault: v("sStake", stack.stakeVaultV2), paused: flag("sPaused") } });
  node.add(stack.stakeVaultV2, {
    abi: StakeVaultV2Abi,
    view: {
      ROUTER: v("kRouter", ROUTER),
      HOLDS: v("kHolds", stack.holdAttestor),
      ATTESTORS: v("kAtt", stack.attestors),
      VERDICTS: v("kVer", stack.verdictRegistry),
      SETTLEMENT: v("kSet", stack.settlementVault),
      USDC: v("kUsdc", USDC),
      controller: v("kController", RELAYER),
      MIN_LOCK: v("minLock", 1_000_000n),
      paused: flag("kPaused"),
    },
  });
  for (const set of [stack.attestors, stack.evaluators, stack.arbiters]) node.add(set, { abi: SignerSetAbi, view: { signers: () => members, threshold: () => (set === stack.arbiters ? 3 : 2) } });
  return createPublicClient({ chain: testChain, transport });
}

describe("checkGovernedWiring", () => {
  const expected = { router: ROUTER, usdc: USDC, relayer: RELAYER };

  it("passes a stack wired to the live router, USDC, registry and the relayer, returning the sets, the minimum lock and the bond", async () => {
    const out = await checkGovernedWiring(wiredNode(), stack, expected);
    expect(out).toEqual({
      sets: { attestors: { members, threshold: 2 }, evaluators: { members, threshold: 2 }, arbiters: { members, threshold: 3 } },
      minLock: 1_000_000n,
      disputeBond: 1_000_000n,
      usdc: USDC,
      disputeWindow: 300,
      paused: { holdAttestor: false, settlementVault: false, stakeVaultV2: false },
    });
    expect(wiringWarnings(out)).toEqual([]);
  });

  it("refuses, naming every wrong cross-reference", async () => {
    const err = await checkGovernedWiring(wiredNode({ kController: A(99), vRelay: A(98), sStake: A(97), hReg: A(96) }), stack, expected).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const m = (err as Error).message;
    expect(m).toMatch(/StakeVaultV2 controller\(\) .* is 0x0+63, expected 0x0+4/);
    expect(m).toMatch(/VerdictRegistry CUSTOMER_RELAY\(\)/);
    expect(m).toMatch(/SettlementVault stakeVault\(\)/);
    expect(m).toMatch(/HoldAttestor REGISTRY\(\)/);
  });

  it("warns about a dispute window longer than the accept window and about paused contracts", async () => {
    const out = await checkGovernedWiring(wiredNode({ window: 86_401n, kPaused: true, hPaused: true }), stack, expected);
    expect(wiringWarnings(out)).toEqual([
      expect.stringMatching(/DISPUTE_WINDOW is 86401 s, longer than the 86400 s accept window/),
      "holdAttestor is paused by its guardian",
      "stakeVaultV2 is paused by its guardian",
    ]);
  });

  it("refuses a router on another USDC and a zero minimum lock", async () => {
    await expect(checkGovernedWiring(wiredNode({ routerUsdc: A(77) }), stack, expected)).rejects.toThrow(/RepaymentRouter USDC\(\)/);
    await expect(checkGovernedWiring(wiredNode({ minLock: 0n }), stack, expected)).rejects.toThrow(/MIN_LOCK\(\) is 0/);
  });
});

describe("checkSigners", () => {
  const sets = { attestors: { members, threshold: 2 }, evaluators: { members, threshold: 1 }, arbiters: { members, threshold: 1 } };
  const ep = (url: string) => ({ url, token: "t".repeat(24) });
  const health = (byUrl: Record<string, Address | "down">): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input).replace(/\/health$/, "");
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${"t".repeat(24)}`);
      const s = byUrl[url];
      if (s === "down" || s === undefined) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ ok: true, signer: s }));
    }) as typeof fetch;

  it("passes members, warns about a signer that is down and about too few answering for the threshold", async () => {
    const out = await checkSigners({ attestors: [ep("http://a1"), ep("http://a2")], evaluators: [ep("http://e1")], arbiters: [ep("http://r1")] }, sets, health({ "http://a1": members[0]!, "http://a2": "down", "http://e1": members[1]!, "http://r1": members[2]! }));
    expect(out.warnings).toEqual([expect.stringMatching(/attestors signer http:\/\/a2 does not answer/), expect.stringMatching(/only 1 attestors answer now for a threshold of 2/)]);
  });

  it("stops the start for a signer that is not a member", async () => {
    await expect(checkSigners({ attestors: [ep("http://a1")], evaluators: [ep("http://e1")], arbiters: [ep("http://r1")] }, sets, health({ "http://a1": A(55), "http://e1": members[1]!, "http://r1": members[2]! }))).rejects.toThrow(
      /attestors signer http:\/\/a1 signs as 0x0+37, which is not a member/,
    );
  });
});

describe("checkGovernedWiring in financing-only mode (VERDICTS() zero on both vaults)", () => {
  const expected = { router: ROUTER, usdc: USDC, relayer: RELAYER };
  const ZERO = A(0);
  function financingNode(o: { sVer?: Address; kVer?: Address } = {}) {
    const { node, transport } = rpcNode();
    node.add(ROUTER, { abi: RepaymentRouterAbi, view: { USDC: () => USDC, REGISTRY: () => REGISTRY } });
    node.add(stack.holdAttestor, { abi: HoldAttestorAbi, view: { ATTESTORS: () => stack.attestors, REGISTRY: () => REGISTRY, paused: () => false } });
    node.add(stack.settlementVault, { abi: SettlementVaultAbi, view: { ROUTER: () => ROUTER, ATTESTORS: () => stack.attestors, VERDICTS: () => o.sVer ?? ZERO, stakeVault: () => stack.stakeVaultV2, paused: () => false } });
    node.add(stack.stakeVaultV2, {
      abi: StakeVaultV2Abi,
      view: {
        ROUTER: () => ROUTER,
        HOLDS: () => stack.holdAttestor,
        ATTESTORS: () => stack.attestors,
        VERDICTS: () => o.kVer ?? ZERO,
        SETTLEMENT: () => stack.settlementVault,
        USDC: () => USDC,
        controller: () => RELAYER,
        MIN_LOCK: () => 1_000_000n,
        paused: () => false,
        LOCK_BUFFER_BPS: () => 1_000n,
        WITHDRAW_HOLD: () => 604_800n,
      },
    });
    node.add(stack.attestors, { abi: SignerSetAbi, view: { signers: () => members, threshold: () => 2 } });
    return createPublicClient({ chain: testChain, transport });
  }

  it("reads no VerdictRegistry and no evaluator or arbiter set, and returns the lock buffer and the withdrawal hold", async () => {
    const out = await checkGovernedWiring(financingNode(), stack, expected);
    expect(out.financing).toEqual({ lockBufferBps: 1_000n, withdrawHoldSec: 604_800 });
    expect(out.sets.attestors).toEqual({ members, threshold: 2 });
    expect(out.sets.evaluators).toEqual({ members: [], threshold: 0 });
    expect(wiringWarnings(out)).toEqual([]);
  });

  it("refuses vaults that disagree (one zero, one not)", async () => {
    await expect(checkGovernedWiring(financingNode({ kVer: stack.verdictRegistry }), stack, expected)).rejects.toThrow(/SettlementVault VERDICTS\(\) is zero but StakeVaultV2 VERDICTS\(\) is not/);
  });
});

describe("signersInUse (financing-only start-up)", () => {
  const ep = (url: string) => ({ url, token: "t".repeat(24) });
  const all = { attestors: [ep("http://a1")], evaluators: [ep("http://e1")], arbiters: [ep("http://r1")] };

  it("financing-only mode ignores the evaluator and arbiter lists entirely, saying so once", () => {
    expect(signersInUse(all, true)).toEqual({ endpoints: { attestors: [ep("http://a1")], evaluators: [], arbiters: [] }, note: expect.stringMatching(/CARD_EVALUATOR_URLS and CARD_ARBITER_URLS are set but unused/) });
    expect(signersInUse({ ...all, evaluators: [], arbiters: [] }, true).note).toBeUndefined();
  });

  it("the verdict mode uses every list as configured", () => {
    expect(signersInUse(all, false)).toEqual({ endpoints: all });
  });
});

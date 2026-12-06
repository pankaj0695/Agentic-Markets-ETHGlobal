import { AquaRouterAbi } from "@credeth/shared";
import { describe, expect, it } from "vitest";
import {
  ContractFunctionRevertedError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  getAddress,
  keccak256,
  type Address,
  type Hex,
} from "viem";
import { createAquaLogCache, decodeStrategy, discoverStrategies, listOpenStrategies, LOG_CHUNK_BLOCKS, openStrategyHashes } from "./discover.js";
import { creditArgs } from "./types.js";

const A = "0x00000000000000000000000000000000000000a1" as const;

// ------------------------------------------------------------------ untrusted Shipped data

const AQUA = getAddress("0x000000000000000000000000000000000000a0a0");
const ROUTER = getAddress("0x000000000000000000000000000000000000beef");
const BUILDER = getAddress("0x000000000000000000000000000000000000b111");
const USDC = getAddress("0x0000000000000000000000000000000000000c01");
const RCN = getAddress("0x0000000000000000000000000000000000000c02");
const LENDER = getAddress("0x00000000000000000000000000000000000000a1");
const LENDER_ONE_TOKEN = getAddress("0x00000000000000000000000000000000000000b2");
const ATTACKER = getAddress("0x0000000000000000000000000000000000000bad");
const STRANGER = getAddress("0x0000000000000000000000000000000000000c3c");
const addrs = { aqua: AQUA, swapRouter: ROUTER, orderBuilder: BUILDER, usdc: USDC, rcn: RCN };

const ORDER_TUPLE = [
  { type: "tuple", components: [{ type: "address" }, { type: "uint256" }, { type: "bytes" }] },
] as const;
/** `useAquaInsteadOfSignature` (bit 254 of the swap-vm MakerTraits), as `CashEthOrderBuilder` sets it. */
const AQUA_TRAITS = 1n << 254n;
const orderBytes = (maker: Address, traits = AQUA_TRAITS): Hex => encodeAbiParameters(ORDER_TUPLE, [[maker, traits, "0x21"]]);

function shippedLog(maker: Address, strategy: Hex) {
  const data = encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "bytes" }],
    [maker, ROUTER, keccak256(strategy), strategy],
  );
  return { address: AQUA, data, topics: encodeEventTopics({ abi: AquaRouterAbi, eventName: "Shipped" }) };
}

const revertSafeBalances = (maker: Address, token: Address) =>
  new ContractFunctionRevertedError({
    abi: AquaRouterAbi,
    functionName: "safeBalances",
    data: encodeErrorResult({
      abi: AquaRouterAbi,
      errorName: "SafeBalancesForTokenNotInActiveStrategy",
      args: [maker, ROUTER, `0x${"00".repeat(32)}`, token],
    }),
  });

/** A chain whose Aqua log holds the given Shipped events; the builder accepts every order as a credit order. */
function stubChain(logs: ReturnType<typeof shippedLog>[], safeBalances: (maker: Address) => readonly [bigint, bigint]) {
  return {
    getBlockNumber: async () => 10n,
    getLogs: async () => logs,
    readContract: async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
      switch (functionName) {
        case "decodeLenderOrder":
          return [creditArgs(["high"]), 1n, USDC, RCN];
        case "safeBalances":
          return safeBalances(args[0] as Address);
        case "balanceOf":
        case "allowance":
          return 9_000_000n;
        default:
          throw new Error(`unexpected ${functionName}`);
      }
    },
  } as unknown as Parameters<typeof discoverStrategies>[0];
}

describe("discoverStrategies with untrusted Shipped data", () => {
  const good = orderBytes(LENDER);
  const logs = [
    shippedLog(STRANGER, "0xdeadbeef"), // (a) not abi.encode(Order)
    shippedLog(LENDER_ONE_TOKEN, orderBytes(LENDER_ONE_TOKEN)), // (b) shipped with USDC only
    shippedLog(LENDER, good),
    shippedLog(ATTACKER, good), // (c) the lender's exact order bytes, shipped by someone else
  ];
  const balances = (maker: Address) => {
    if (maker === LENDER_ONE_TOKEN) throw revertSafeBalances(maker, RCN);
    return [4_000_000n, 0n] as const;
  };

  it("skips and reports malformed, one-token and re-shipped strategies instead of failing", async () => {
    const { strategies, skipped } = await discoverStrategies(stubChain(logs, balances), addrs);
    expect(strategies.map((s) => [s.maker, s.strategyHash])).toEqual([[LENDER, keccak256(good)]]);
    expect(strategies[0]!.virtual).toEqual({ [USDC]: 4_000_000n, [RCN]: 0n });
    expect(skipped).toEqual([
      { maker: STRANGER, strategyHash: keccak256("0xdeadbeef"), reason: "MALFORMED_STRATEGY" },
      {
        maker: LENDER_ONE_TOKEN,
        strategyHash: keccak256(orderBytes(LENDER_ONE_TOKEN)),
        reason: "BALANCES_REVERTED:SafeBalancesForTokenNotInActiveStrategy",
      },
      { maker: ATTACKER, strategyHash: keccak256(good), reason: "MAKER_MISMATCH" },
    ]);
    expect(await listOpenStrategies(stubChain(logs, balances), addrs)).toEqual(strategies);
  });

  it("skips orders whose maker traits set a hook or permit2 flag, before decoding them", async () => {
    const hooked = [
      ["pre-transfer-in hook", 1n << 252n],
      ["post-transfer-in hook", 1n << 251n],
      ["pre-transfer-out hook", 1n << 250n],
      ["post-transfer-out hook", 1n << 249n],
      ["pre-transfer-in hook target", 1n << 248n],
      ["post-transfer-out hook target", 1n << 245n],
      ["permit2", 1n << 244n],
    ] as const;
    const makers = hooked.map((_, i) => getAddress(`0x${(0xd00 + i).toString(16).padStart(40, "0")}`));
    const hookedLogs = hooked.map(([, flag], i) => shippedLog(makers[i]!, orderBytes(makers[i]!, AQUA_TRAITS | flag)));
    const { strategies, skipped } = await discoverStrategies(stubChain([...hookedLogs, shippedLog(LENDER, good)], () => [4_000_000n, 0n]), addrs);

    expect(strategies.map((s) => s.maker)).toEqual([LENDER]);
    expect(skipped).toEqual(
      makers.map((maker, i) => ({ maker, strategyHash: keccak256(orderBytes(maker, AQUA_TRAITS | hooked[i]![1])), reason: "UNSUPPORTED_ORDER_FLAGS" })),
    );
  });

  it("reads the Aqua logs from a mirror source without a relay head read or log scan", async () => {
    const asMirror = (l: ReturnType<typeof shippedLog>, i: number) => ({
      address: l.address.toLowerCase(),
      data: l.data,
      topics: l.topics,
      block_number: 100 + i,
      block_hash: `0x${"11".repeat(48)}`,
      timestamp: `${1_000 + i}.000000001`,
      transaction_hash: `0x${(i + 1).toString(16).padStart(64, "0")}`,
      transaction_index: 0,
      index: 0,
    });
    const mirror = async <T>() => ({ logs: logs.map(asMirror), links: { next: null } }) as T;
    const relay = {
      ...stubChain([], balances),
      getBlockNumber: async () => {
        throw new Error("relay head read");
      },
      getLogs: async () => {
        throw new Error("relay log scan");
      },
    } as unknown as Parameters<typeof discoverStrategies>[0];
    const { strategies } = await discoverStrategies(relay, addrs, { fromBlock: 0n, cache: createAquaLogCache({ mirror }) });
    expect(strategies.map((s) => [s.maker, s.strategyHash])).toEqual([[LENDER, keccak256(good)]]);
  });

  it("still throws on transport errors", async () => {
    const down = () => {
      throw new Error("socket hang up");
    };
    await expect(discoverStrategies(stubChain(logs, down), addrs)).rejects.toThrow(/socket hang up/);
  });
});

describe("listOpenStrategies log scanning", () => {
  it("reads logs in ranges of at most 1,000 blocks", async () => {
    const ranges: [bigint, bigint][] = [];
    const client = {
      getBlockNumber: async () => 2_500n,
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        ranges.push([fromBlock, toBlock]);
        return [];
      },
      readContract: async () => {
        throw new Error("unexpected read");
      },
    } as unknown as Parameters<typeof listOpenStrategies>[0];
    const addrs = { aqua: A, swapRouter: A, orderBuilder: A, usdc: A, rcn: A };

    expect(await listOpenStrategies(client, addrs, { fromBlock: 10n })).toEqual([]);
    expect(LOG_CHUNK_BLOCKS).toBe(1_000n);
    expect(ranges).toEqual([
      [10n, 1_009n],
      [1_010n, 2_009n],
      [2_010n, 2_500n],
    ]);
  });
});

describe("openStrategyHashes", () => {
  it("lists shipped strategies that were not docked, without decoding them", async () => {
    const kept = orderBytes(LENDER);
    const docked = orderBytes(LENDER_ONE_TOKEN);
    const dockedLog = {
      address: AQUA,
      data: encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes32" }], [LENDER_ONE_TOKEN, ROUTER, keccak256(docked)]),
      topics: encodeEventTopics({ abi: AquaRouterAbi, eventName: "Docked" }),
    };
    const client = {
      getBlockNumber: async () => 10n,
      getLogs: async () => [shippedLog(LENDER, kept), shippedLog(LENDER_ONE_TOKEN, docked), dockedLog],
      readContract: async () => {
        throw new Error("openStrategyHashes must not read contracts");
      },
    } as unknown as Parameters<typeof openStrategyHashes>[0];

    expect(await openStrategyHashes(client, { aqua: AQUA, swapRouter: ROUTER })).toEqual([keccak256(kept)]);
  });
});

describe("decodeStrategy", () => {
  it("decodes abi.encode(order)", () => {
    const strategy = encodeAbiParameters(
      [{ type: "tuple", components: [{ type: "address" }, { type: "uint256" }, { type: "bytes" }] }],
      [[A, 5n, "0x1234"]],
    );
    expect(decodeStrategy(strategy)).toEqual({ maker: "0x00000000000000000000000000000000000000A1", traits: 5n, data: "0x1234" });
  });
});

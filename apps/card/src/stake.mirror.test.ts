/**
 * The stuck-mirror fallback of `vaultStake` (vault mode v1 and governed mode alike): when the mirror node is
 * unreachable or more than `MIRROR_STALE_SEC` behind the clock, the cover's view of the chain comes from the JSON-RPC
 * node: its latest block's time, and `Covered` logs read with `eth_getLogs` in ranges of at most 1,000 blocks.
 */
import { StakeVaultAbi } from "@credeth/shared";
import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { MIRROR_STALE_SEC, vaultStake } from "./stake.js";
import { eventLog, rpcNode, testChain } from "./test/rpcNode.js";

const VAULT: Address = getAddress("0x00000000000000000000000000000000000057a0");
const OPERATOR: Address = getAddress("0x1111111111111111111111111111111111111111");
const ID: Hex = keccak256(toHex("receivable-1"));
const CONTROLLER = privateKeyToAccount(`0x${"11".repeat(32)}`);
const NOW = 1_800_000_000;

function setup(mirror: { down?: boolean; latest?: number }) {
  const { node, transport } = rpcNode({ now: () => NOW });
  const u256 = Array.from({ length: 4 }, () => ({ type: "uint256" }));
  node.add(VAULT, {
    abi: StakeVaultAbi,
    view: { lockOf: () => [OPERATOR, 0n], previewCover: () => [0n, 0n, 0n, 0n] },
    write: { cover: ([id]) => () => [eventLog(VAULT, StakeVaultAbi, "Covered", { id, operator: OPERATOR }, { types: u256, values: [8_000_000n, 3_000_000n, 5_000_000n, 0n] })] },
  });
  const mirrorRequests: string[] = [];
  const get = async <T,>(path: string): Promise<T> => {
    mirrorRequests.push(path);
    if (mirror.down) throw new Error("mirror node 503");
    if (path === "/blocks?order=desc&limit=1") return { blocks: mirror.latest === undefined ? [] : [{ number: 1, timestamp: { from: `${mirror.latest}.0`, to: `${mirror.latest}.5` } }] } as T;
    return { logs: [], links: { next: null } } as T;
  };
  const wallet = createWalletClient({ account: CONTROLLER, chain: testChain, transport, pollingInterval: 1 });
  const pub = createPublicClient({ chain: testChain, transport, pollingInterval: 1 });
  const port = vaultStake({ address: VAULT, public: pub, wallet, minLock: 1_000_000n, mirror: get, now: () => NOW });
  return { node, port, mirrorRequests, wallet };
}

/** Mines a cover of `ID` at block `at` (the node's head moves on to `head`). */
async function mineCover(h: ReturnType<typeof setup>, at: number, head: number): Promise<Hex> {
  h.node.block = at - 1;
  const hash = await h.wallet.sendTransaction({ chain: testChain, to: VAULT, data: encodeFunctionData({ abi: StakeVaultAbi, functionName: "cover", args: [ID] }), gas: 3_000_000n });
  h.node.block = head;
  return hash;
}

describe("vaultStake with a stuck mirror", () => {
  it("mirrorBlockTime is the mirror's while it is fresh, and the JSON-RPC node's latest block once it is stale or down", async () => {
    expect(await setup({ latest: NOW - MIRROR_STALE_SEC }).port.mirrorBlockTime()).toBe(NOW - MIRROR_STALE_SEC);
    const stale = setup({ latest: NOW - MIRROR_STALE_SEC - 1 });
    expect(await stale.port.mirrorBlockTime()).toBe(NOW);
    expect(stale.node.requests).toContain("eth_getBlockByNumber");
    expect(await setup({ down: true }).port.mirrorBlockTime()).toBe(NOW);
  });

  it("coverEvent reads the Covered log through eth_getLogs, newest 1,000-block ranges first, when the mirror is down", async () => {
    const h = setup({ down: true });
    const hash = await mineCover(h, 51, 2_600);
    expect(await h.port.coverEvent(ID, NOW - 86_400)).toEqual({ owed: 8_000_000n, fromStake: 3_000_000n, fromReserve: 5_000_000n, lenderLoss: 0n, txHash: hash });
    expect(h.node.logRanges).toEqual([
      { from: 1_601, to: 2_600 },
      { from: 601, to: 1_600 },
      { from: 0, to: 600 },
    ]);
    expect(h.node.logRanges.every((r) => r.to - r.from + 1 <= 1_000)).toBe(true);
  });

  it("coverEvent reads through the JSON-RPC node when the mirror answers but is stale, and finds nothing for another id", async () => {
    const h = setup({ latest: NOW - 600 });
    await mineCover(h, 10, 20);
    expect(await h.port.coverEvent(keccak256(toHex("other")), undefined)).toBeUndefined();
    expect(h.mirrorRequests).toEqual(["/blocks?order=desc&limit=1"]);
    expect(await h.port.coverEvent(ID)).toMatchObject({ owed: 8_000_000n });
  });

  it("a fresh mirror still serves the logs (no eth_getLogs)", async () => {
    const h = setup({ latest: NOW - 5 });
    expect(await h.port.coverEvent(ID, NOW - 100)).toBeUndefined();
    expect(h.node.logRanges).toEqual([]);
    expect(h.mirrorRequests[1]).toMatch(/results\/logs/);
  });
});

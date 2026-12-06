/**
 * `vaultStake` against viem clients whose transport is an in-memory JSON-RPC node speaking the real `StakeVault` ABI:
 * every read and write is ABI-encoded and decoded exactly as on Hedera. Writes are signed locally by a private-key
 * account, as in production (`eth_sendRawTransaction`), and the node records what was sent and by whom.
 */
import type { MirrorGet, MirrorLog } from "@credeth/aqua";
import { StakeVaultAbi } from "@credeth/shared";
import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionData,
  defineChain,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  HttpRequestError,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  BroadcastRejected,
  COVER_GAS,
  CoverEventMissing,
  LOCK_GAS,
  MAX_LOCKS_PER_OPERATOR,
  NothingToPay,
  RELEASE_GAS,
  VaultReverted,
  promisedRefusal,
  stakeRefusal,
  vaultStake,
} from "./stake.js";

const VAULT: Address = getAddress("0x00000000000000000000000000000000000057a0");
const CONTROLLER_KEY: Hex = `0x${"11".repeat(32)}`;
const CONTROLLER = privateKeyToAccount(CONTROLLER_KEY);
const OPERATOR: Address = getAddress("0x1111111111111111111111111111111111111111");
const ID: Hex = keccak256(toHex("receivable-1"));
const OTHER_ID: Hex = keccak256(toHex("receivable-2"));
const chain = defineChain({ id: 296, name: "Hedera Testnet", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: ["http://unused"] } } });

type Split = readonly [bigint, bigint, bigint, bigint];
type Sent = { functionName: string; args: readonly unknown[]; gas: bigint; to: Address; from: Address; hash: Hex };
type RpcLog = { address: Address; topics: Hex[]; data: Hex };

const coveredLog = (id: Hex, s: Split, address: Address = VAULT): RpcLog => ({
  address,
  topics: encodeEventTopics({ abi: StakeVaultAbi, eventName: "Covered", args: { id, operator: OPERATOR } }) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [...s]),
});

/** A JSON-RPC node holding the vault's readable state; signed writes apply their effect and leave a receipt. */
function fakeNode() {
  const node = {
    locks: new Map<string, { operator: Address; amount: bigint }>(),
    previews: new Map<string, Split>(),
    position: { stake: 9_000_000n, free: 4_000_000n, debt: 0n, locks: 3n },
    /** The split the next `cover` transaction's `Covered` event carries. */
    nextCover: [8_000_000n, 3_000_000n, 5_000_000n, 0n] as Split,
    /** The address the node reports in receipt logs (Hedera may use the long-zero form). */
    logAddress: VAULT,
    /** The status of the next write's receipt. */
    revertNext: false,
    /** The next broadcast fails before it reaches the node (a relay 502): nothing is mined. */
    dropNext: false,
    /** The relay refuses the next broadcast outright with a JSON-RPC error (its precheck): nothing is mined. */
    rejectNext: undefined as string | undefined,
    sent: [] as Sent[],
    receipts: new Map<string, { status: "0x1" | "0x0"; logs: RpcLog[] }>(),
    requests: [] as string[],
  };
  const result = (functionName: string, args: readonly unknown[]): unknown => {
    const id = String(args[0]).toLowerCase();
    switch (functionName) {
      case "stakeOf":
        return node.position.stake;
      case "freeStakeOf":
        return node.position.free;
      case "debtOf":
        return node.position.debt;
      case "lockCountOf":
        return node.position.locks;
      case "lockOf": {
        const l = node.locks.get(id);
        return [l?.operator ?? zeroAddress, l?.amount ?? 0n];
      }
      case "previewCover":
        return node.previews.get(id) ?? [0n, 0n, 0n, 0n];
      default:
        throw new Error(`unexpected read ${functionName}`);
    }
  };
  const sendRaw = async (serialized: Hex): Promise<Hex> => {
    if (node.dropNext) {
      node.dropNext = false;
      throw new HttpRequestError({ url: "https://relay.test", status: 502, details: "relay 502" });
    }
    if (node.rejectNext) {
      const message = node.rejectNext;
      node.rejectNext = undefined;
      throw Object.assign(new Error(message), { code: -32000 });
    }
    const tx = parseTransaction(serialized);
    const from = await recoverTransactionAddress({ serializedTransaction: serialized as never });
    const { functionName, args = [] } = decodeFunctionData({ abi: StakeVaultAbi, data: tx.data! });
    const hash = keccak256(serialized);
    node.sent.push({ functionName, args, gas: tx.gas!, to: getAddress(tx.to!), from: getAddress(from), hash });
    const reverted = node.revertNext;
    node.revertNext = false;
    const logs: RpcLog[] = [];
    const id = String(args[0]).toLowerCase();
    if (!reverted && functionName === "lock") node.locks.set(id, { operator: args[1] as Address, amount: args[2] as bigint });
    if (!reverted && functionName === "release") node.locks.delete(id);
    if (!reverted && functionName === "cover") logs.push(coveredLog(args[0] as Hex, node.nextCover, node.logAddress));
    node.receipts.set(hash, { status: reverted ? "0x0" : "0x1", logs });
    return hash;
  };
  const receipt = (hash: Hex) => {
    const r = node.receipts.get(hash);
    if (!r) return null;
    const block = { blockHash: `0x${"bb".repeat(32)}` as Hex, blockNumber: "0x10", transactionHash: hash, transactionIndex: "0x0" };
    return {
      ...block,
      status: r.status,
      from: CONTROLLER.address,
      to: VAULT,
      contractAddress: null,
      cumulativeGasUsed: "0x1",
      gasUsed: "0x1",
      effectiveGasPrice: "0x1",
      logsBloom: `0x${"00".repeat(256)}`,
      type: "0x2",
      logs: r.logs.map((l, i) => ({ ...l, ...block, logIndex: toHex(i), removed: false })),
    };
  };
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    node.requests.push(method);
    const p = (params ?? []) as unknown[];
    switch (method) {
      case "eth_chainId":
        return toHex(296);
      case "eth_blockNumber":
        return "0x10";
      case "eth_getTransactionCount":
        return toHex(node.sent.length);
      case "eth_gasPrice":
      case "eth_maxPriorityFeePerGas":
        return "0x1";
      case "eth_getBlockByNumber":
        return { number: "0x10", hash: `0x${"bb".repeat(32)}`, baseFeePerGas: "0x1", timestamp: "0x1", transactions: [] };
      case "eth_call": {
        const { data } = p[0] as { data: Hex };
        const { functionName, args = [] } = decodeFunctionData({ abi: StakeVaultAbi, data });
        return encodeFunctionResult({ abi: StakeVaultAbi, functionName, result: result(functionName, args) } as never);
      }
      case "eth_sendRawTransaction":
        return sendRaw(p[0] as Hex);
      case "eth_getTransactionReceipt":
        return receipt(p[0] as Hex);
      case "eth_getTransactionByHash":
        return null;
      default:
        throw new Error(`unexpected RPC ${method}`);
    }
  };
  return { node, transport: custom({ request }) };
}

type MirrorEvent = { id: Hex; split: Split; txHash: Hex; timestamp: string };

/** A mirror node serving the vault's logs on one page and contract results by tx hash; records every request. */
function fakeMirror(logs: MirrorEvent[]) {
  const requests: string[] = [];
  /** What `/contracts/results/{hash}` answers for any transaction (404 while unset). */
  const results: { revert?: { result: string; error_message: string | null } } = {};
  const state: { latestBlock?: { number: number; timestamp: { from: string; to: string } } } = {};
  const get: MirrorGet = async <T,>(path: string): Promise<T> => {
    requests.push(path);
    if (path === "/blocks?order=desc&limit=1") return { blocks: state.latestBlock ? [state.latestBlock] : [] } as T;
    if (/^\/contracts\/results\/0x[0-9a-f]{64}$/.test(path)) {
      if (!results.revert) throw new Error(`mirror node 404 for ${path}`);
      return results.revert as T;
    }
    const body: { logs: MirrorLog[]; links: { next: null } } = {
      logs: logs.map((l, i) => {
        const log = coveredLog(l.id, l.split);
        return {
          address: VAULT.toLowerCase(),
          data: log.data,
          topics: log.topics,
          block_number: 100 + i,
          block_hash: `0x${"cd".repeat(48)}`,
          timestamp: l.timestamp,
          transaction_hash: l.txHash,
          transaction_index: 0,
          index: 0,
        };
      }),
      links: { next: null },
    };
    return body as T;
  };
  return {
    get,
    requests,
    results,
    set latestBlock(b: { number: number; timestamp: { from: string; to: string } }) {
      state.latestBlock = b;
    },
  };
}

/** The clock the mirror's freshness is measured against; the mirror is up to date unless a test says otherwise. */
const NOW = 1_800_000_100;

function setup(mirrorLogs: MirrorEvent[] = []) {
  const { node, transport } = fakeNode();
  const mirror = fakeMirror(mirrorLogs);
  mirror.latestBlock = { number: 5, timestamp: { from: `${NOW - 2}.000000001`, to: `${NOW - 1}.999999999` } };
  const port = vaultStake({
    address: VAULT,
    public: createPublicClient({ chain, transport, pollingInterval: 1 }),
    wallet: createWalletClient({ account: CONTROLLER, chain, transport, pollingInterval: 1 }),
    minLock: 1_000_000n,
    mirror: mirror.get,
    now: () => NOW,
  });
  return { node, mirror, port };
}

const writes = (node: ReturnType<typeof fakeNode>["node"]) => node.sent.map((s) => s.functionName);
const LOGS_PATH = `/contracts/${VAULT}/results/logs?order=asc&limit=100`;

describe("stakeRefusal", () => {
  const ok = { stake: 5_000_000n, free: 1_000_000n, debt: 0n, locks: MAX_LOCKS_PER_OPERATOR - 1 };
  it("refuses debt first, then free stake below the minimum lock, then the lock limit", () => {
    expect(stakeRefusal(ok, 1_000_000n)).toBeUndefined();
    expect(stakeRefusal({ ...ok, debt: 1n, free: 0n, locks: 32 }, 1_000_000n)).toBe("OPERATOR_HAS_DEBT");
    expect(stakeRefusal({ ...ok, free: 999_999n, locks: 32 }, 1_000_000n)).toBe("OPERATOR_NO_FREE_STAKE");
    expect(stakeRefusal({ ...ok, locks: 32 }, 1_000_000n)).toBe("OPERATOR_LOCK_LIMIT");
  });

  it("a short recapture allowance is reported before missing free stake, so a revocation cannot hide behind it (S2 re-review N-1 C)", () => {
    const v2 = { ...ok, free: 0n, allowance: 0n };
    expect(stakeRefusal(v2, 1_000_000n, 8_000_000n)).toBe("OPERATOR_RECAPTURE_NOT_APPROVED");
    expect(stakeRefusal({ ...v2, debt: 1n }, 1_000_000n, 8_000_000n)).toBe("OPERATOR_HAS_DEBT");
  });
});

describe("promisedRefusal (the guarantor's check, counting what the seller's other jobs already need)", () => {
  const p = { stake: 10_000_000n, free: 10_000_000n, debt: 0n, locks: 0, frozen: 0n, allowance: 30_000_000n };
  const none = { pendingLocks: [] as bigint[], openAdvances: 0n, advance: 8_000_000n };
  it("takes each funded-but-unlocked job's coming lock out of free stake", () => {
    expect(promisedRefusal(p, 1_000_000n, none)).toBeUndefined();
    expect(promisedRefusal(p, 1_000_000n, { ...none, pendingLocks: [8_000_000n] })).toBeUndefined(); // 2 left
    expect(promisedRefusal(p, 1_000_000n, { ...none, pendingLocks: [9_500_000n] })).toBe("OPERATOR_NO_FREE_STAKE");
    expect(promisedRefusal(p, 1_000_000n, { ...none, pendingLocks: [5_000_000n, 4_500_000n] })).toBe("OPERATOR_NO_FREE_STAKE");
  });

  it("a chargeback not yet frozen on chain is taken out of free stake up to its claim", () => {
    expect(promisedRefusal(p, 1_000_000n, { ...none, pendingFreezes: [9_500_000n] })).toBe("OPERATOR_NO_FREE_STAKE");
    expect(promisedRefusal(p, 1_000_000n, { ...none, pendingFreezes: [2_000_000n] })).toBeUndefined();
  });

  it("a withdrawal request, pending or matured, is not free stake", () => {
    expect(promisedRefusal({ ...p, withdrawRequest: { amount: 9_500_000n, availableAt: 1n } }, 1_000_000n, none)).toBe("OPERATOR_NO_FREE_STAKE");
    expect(promisedRefusal({ ...p, withdrawRequest: { amount: 5_000_000n, availableAt: 1n } }, 1_000_000n, none)).toBeUndefined();
  });

  it("the allowance must cover the seller's open advances plus this one (M11)", () => {
    expect(promisedRefusal(p, 1_000_000n, { ...none, openAdvances: 22_000_000n })).toBeUndefined();
    expect(promisedRefusal(p, 1_000_000n, { ...none, openAdvances: 22_000_001n })).toBe("OPERATOR_RECAPTURE_NOT_APPROVED");
  });

  it("counts the coming locks against the vault's lock limit, and reports debt first", () => {
    expect(promisedRefusal({ ...p, locks: MAX_LOCKS_PER_OPERATOR - 1 }, 1n, { ...none, pendingLocks: [1n] })).toBe("OPERATOR_LOCK_LIMIT");
    expect(promisedRefusal({ ...p, debt: 1n, allowance: 0n }, 1n, none)).toBe("OPERATOR_HAS_DEBT");
  });
});

describe("vaultStake reads", () => {
  it("position reads stake, free stake, debt and the open lock count", async () => {
    const { port, node } = setup();
    expect(await port.position(OPERATOR)).toEqual({ stake: 9_000_000n, free: 4_000_000n, debt: 0n, locks: 3 });
    expect(node.sent).toEqual([]);
  });

  it("lockOf is undefined without a lock and the operator and amount with one", async () => {
    const { port, node } = setup();
    expect(await port.lockOf(ID)).toBeUndefined();
    node.locks.set(ID, { operator: OPERATOR, amount: 2_000_000n });
    expect(await port.lockOf(ID)).toEqual({ operator: OPERATOR, amount: 2_000_000n });
  });

  it("preview returns previewCover's split", async () => {
    const { port, node } = setup();
    node.previews.set(ID, [8_000_000n, 3_000_000n, 4_000_000n, 1_000_000n]);
    expect(await port.preview(ID)).toEqual({ owed: 8_000_000n, fromStake: 3_000_000n, fromReserve: 4_000_000n, lenderLoss: 1_000_000n });
  });

  it("exposes the minimum lock it was built with", () => {
    expect(setup().port.minLock).toBe(1_000_000n);
  });
});

describe("vaultStake writes are signed locally by the controller's key", () => {
  it("lock signs lock(id, operator, amount) with an explicit 1,000,000 gas, broadcasts it raw and waits for the receipt", async () => {
    const { port, node } = setup();
    const out = await port.lock(ID, OPERATOR, 2_000_000n);
    expect(node.sent).toEqual([{ functionName: "lock", args: [ID, OPERATOR, 2_000_000n], gas: LOCK_GAS, to: VAULT, from: CONTROLLER.address, hash: out.txHash }]);
    expect(LOCK_GAS).toBe(1_000_000n);
    expect(node.requests).toContain("eth_sendRawTransaction");
    expect(node.requests).not.toContain("eth_sendTransaction");
    expect(node.requests).toContain("eth_getTransactionReceipt");
  });

  it("refuses a wallet without a local account: the transaction hash must be known before it is broadcast", async () => {
    const { transport } = fakeNode();
    const port = vaultStake({
      address: VAULT,
      public: createPublicClient({ chain, transport }),
      wallet: createWalletClient({ account: CONTROLLER.address, chain, transport }),
      minLock: 1n,
      mirror: fakeMirror([]).get,
    });
    await expect(port.lock(ID, OPERATOR, 2n)).rejects.toThrow(/local account/);
  });

  it("a lock that already exists for the id is success without a transaction", async () => {
    const { port, node } = setup();
    node.locks.set(ID, { operator: OPERATOR, amount: 2_000_000n });
    expect(await port.lock(ID, OPERATOR, 3_000_000n)).toEqual({});
    expect(node.sent).toEqual([]);
  });

  it("a reverted lock throws VaultReverted with the transaction hash and the revert decoded from the mirror node", async () => {
    const s = setup();
    s.node.revertNext = true;
    s.mirror.results.revert = { result: "CONTRACT_REVERT_EXECUTED", error_message: encodeErrorResult({ abi: StakeVaultAbi, errorName: "INSUFFICIENT_FREE_STAKE", args: [2_000_000n, 1_500_000n] }) };
    const err = await s.port.lock(ID, OPERATOR, 2_000_000n).catch((e: unknown) => e);
    const hash = s.node.sent[0]!.hash;
    expect(s.mirror.requests).toEqual([`/contracts/results/${hash}`]);
    expect(err).toBeInstanceOf(VaultReverted);
    expect(err).toMatchObject({ fn: "lock", txHash: hash, reason: "INSUFFICIENT_FREE_STAKE(2000000, 1500000)" });
    expect(String((err as Error).message)).toContain("INSUFFICIENT_FREE_STAKE(2000000, 1500000)");
  });

  it("a revert whose reason the mirror does not have yet still throws VaultReverted, without a reason", async () => {
    const s = setup();
    s.node.revertNext = true;
    const err = await s.port.lock(ID, OPERATOR, 2_000_000n).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VaultReverted);
    expect((err as VaultReverted).reason).toBeUndefined();
  });

  it("a non-hex mirror error message (such as an out-of-gas status) is kept as the reason", async () => {
    const s = setup();
    s.node.revertNext = true;
    s.mirror.results.revert = { result: "INSUFFICIENT_GAS", error_message: "INSUFFICIENT_GAS" };
    expect(await s.port.lock(ID, OPERATOR, 2_000_000n).catch((e: unknown) => e)).toMatchObject({ reason: "INSUFFICIENT_GAS" });
  });

  it("release signs release(id) with 1,000,000 gas when a lock exists, and is success without one", async () => {
    const { port, node } = setup();
    expect(await port.release(ID)).toEqual({});
    expect(node.sent).toEqual([]);
    node.locks.set(ID, { operator: OPERATOR, amount: 2_000_000n });
    const out = await port.release(ID);
    expect(node.sent).toEqual([{ functionName: "release", args: [ID], gas: RELEASE_GAS, to: VAULT, from: CONTROLLER.address, hash: out.txHash }]);
    expect(RELEASE_GAS).toBe(1_000_000n);
  });

  it("a reverted release throws VaultReverted", async () => {
    const { port, node } = setup();
    node.locks.set(ID, { operator: OPERATOR, amount: 2_000_000n });
    node.revertNext = true;
    await expect(port.release(ID)).rejects.toBeInstanceOf(VaultReverted);
  });
});

describe("vaultStake cover", () => {
  const locked = (s: ReturnType<typeof setup>, amount = 2_000_000n) => s.node.locks.set(ID, { operator: OPERATOR, amount });

  it("hands the signed hash to onSigned before broadcasting, sends cover(id) with 3,000,000 gas and returns the receipt's Covered split", async () => {
    const s = setup();
    locked(s);
    s.node.previews.set(ID, [8_000_000n, 3_000_000n, 5_000_000n, 0n]);
    s.node.nextCover = [8_000_000n, 3_000_000n, 4_000_000n, 1_000_000n];
    const signed: { hash: Hex; broadcastBefore: number }[] = [];
    const out = await s.port.cover(ID, { onSigned: (hash) => void signed.push({ hash, broadcastBefore: s.node.sent.length }) });
    expect(s.node.sent).toEqual([{ functionName: "cover", args: [ID], gas: COVER_GAS, to: VAULT, from: CONTROLLER.address, hash: out.txHash }]);
    expect(signed).toEqual([{ hash: out.txHash, broadcastBefore: 0 }]);
    expect(COVER_GAS).toBe(3_000_000n);
    expect(out).toEqual({ owed: 8_000_000n, fromStake: 3_000_000n, fromReserve: 4_000_000n, lenderLoss: 1_000_000n, txHash: out.txHash });
    expect(s.mirror.requests).toEqual([]);
  });

  it("reads the Covered log by its topics, whatever address form the receipt reports for the vault", async () => {
    const s = setup();
    locked(s);
    s.node.previews.set(ID, [8_000_000n, 3_000_000n, 5_000_000n, 0n]);
    s.node.logAddress = getAddress("0x0000000000000000000000000000000000abcdef");
    expect((await s.port.cover(ID)).fromStake).toBe(3_000_000n);
  });

  it("reports the end of the broadcast call (onBroadcastEnded) after sending and before waiting for the receipt", async () => {
    const s = setup();
    locked(s);
    s.node.previews.set(ID, [8_000_000n, 3_000_000n, 5_000_000n, 0n]);
    const seen: string[] = [];
    await s.port.cover(ID, {
      onSigned: () => void seen.push(`signed:${s.node.sent.length}`),
      onBroadcastEnded: () => void seen.push(`ended:${s.node.sent.length}:${s.node.requests.filter((r) => r === "eth_getTransactionReceipt").length}`),
    });
    expect(seen).toEqual(["signed:0", "ended:1:0"]);
  });

  it("a relay that refuses the broadcast outright throws BroadcastRejected with its message; the broadcast end is still reported", async () => {
    const s = setup();
    locked(s);
    s.node.previews.set(ID, [8_000_000n, 3_000_000n, 5_000_000n, 0n]);
    s.node.rejectNext = "INSUFFICIENT_PAYER_BALANCE";
    let signed: Hex | undefined;
    let ended = 0;
    const err = await s.port.cover(ID, { onSigned: (h) => void (signed = h), onBroadcastEnded: () => void ended++ }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BroadcastRejected);
    expect(err).toMatchObject({ fn: "cover", txHash: signed });
    expect((err as BroadcastRejected).reason).toContain("INSUFFICIENT_PAYER_BALANCE");
    expect(ended).toBe(1);
    expect(s.node.sent).toEqual([]);
  });

  it("a broadcast that fails after onSigned leaves the hash with the caller and throws", async () => {
    const s = setup();
    locked(s);
    s.node.previews.set(ID, [8_000_000n, 3_000_000n, 5_000_000n, 0n]);
    s.node.dropNext = true;
    const signed: Hex[] = [];
    let ended = 0;
    const err = await s.port.cover(ID, { onSigned: (h) => void signed.push(h), onBroadcastEnded: () => void ended++ }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/relay 502/);
    expect(err).not.toBeInstanceOf(BroadcastRejected); // it may have landed: not a definite refusal
    expect(ended).toBe(1);
    expect(signed).toHaveLength(1);
    expect(s.node.sent).toEqual([]);
  });

  it("nothing to pay (stake and reserve empty): throws NothingToPay with what is owed, signs and sends nothing", async () => {
    const s = setup();
    locked(s);
    s.node.previews.set(ID, [8_000_000n, 0n, 0n, 8_000_000n]);
    const signed: Hex[] = [];
    const err = await s.port.cover(ID, { onSigned: (h) => void signed.push(h) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NothingToPay);
    expect(err).toMatchObject({ receivableId: ID, owed: 8_000_000n });
    expect(s.node.sent).toEqual([]);
    expect(signed).toEqual([]);
  });

  it("with no recorded hash and nothing owed: returns this id's last Covered event from the mirror, after `since`", async () => {
    const coverTx = keccak256(toHex("earlier-cover"));
    const s = setup([
      { id: OTHER_ID, split: [1n, 1n, 0n, 0n], txHash: keccak256(toHex("other")), timestamp: "1.0" },
      { id: ID, split: [8_000_000n, 3_000_000n, 5_000_000n, 0n], txHash: coverTx, timestamp: "2.0" },
    ]);
    locked(s, 0n);
    const out = await s.port.cover(ID, { since: 1_800_000_000 });
    expect(out).toEqual({ owed: 8_000_000n, fromStake: 3_000_000n, fromReserve: 5_000_000n, lenderLoss: 0n, txHash: coverTx });
    expect(s.node.sent).toEqual([]);
    // The mirror's freshness is read first; a fresh mirror then serves the logs.
    expect(s.mirror.requests).toEqual(["/blocks?order=desc&limit=1", `${LOGS_PATH}&timestamp=gt:1800000000.000000000`]);
  });

  it("with an emptied lock and loss still owed: returns the earlier event, sends nothing", async () => {
    const coverTx = keccak256(toHex("partial-cover"));
    const s = setup([{ id: ID, split: [8_000_000n, 3_000_000n, 0n, 5_000_000n], txHash: coverTx, timestamp: "2.0" }]);
    locked(s, 0n);
    s.node.previews.set(ID, [5_000_000n, 0n, 0n, 5_000_000n]);
    expect(await s.port.cover(ID)).toEqual({ owed: 8_000_000n, fromStake: 3_000_000n, fromReserve: 0n, lenderLoss: 5_000_000n, txHash: coverTx });
    expect(s.mirror.requests).toEqual(["/blocks?order=desc&limit=1", LOGS_PATH]);
    expect(s.node.sent).toEqual([]);
  });

  it("nothing owed and no Covered event for the id: throws CoverEventMissing, never invents a split", async () => {
    const s = setup([{ id: OTHER_ID, split: [1n, 1n, 0n, 0n], txHash: keccak256(toHex("other")), timestamp: "1.0" }]);
    locked(s);
    const err = await s.port.cover(ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CoverEventMissing);
    expect(err).toMatchObject({ receivableId: ID });
    expect(s.node.sent).toEqual([]);
  });

  it("a lock emptied by another job's cover, with no event of its own, is covered normally", async () => {
    const s = setup();
    locked(s, 0n);
    s.node.previews.set(ID, [8_000_000n, 0n, 5_000_000n, 3_000_000n]);
    s.node.nextCover = [8_000_000n, 0n, 5_000_000n, 3_000_000n];
    expect((await s.port.cover(ID)).fromReserve).toBe(5_000_000n);
    expect(writes(s.node)).toEqual(["cover"]);
  });

  it("a reverted cover throws VaultReverted", async () => {
    const s = setup();
    locked(s);
    s.node.previews.set(ID, [8_000_000n, 3_000_000n, 5_000_000n, 0n]);
    s.node.revertNext = true;
    await expect(s.port.cover(ID)).rejects.toBeInstanceOf(VaultReverted);
  });

  it("refuses to cover a receivable with no lock (the vault would revert NOT_LOCKED), sending nothing", async () => {
    const s = setup();
    s.node.previews.set(ID, [8_000_000n, 0n, 0n, 8_000_000n]);
    await expect(s.port.cover(ID)).rejects.toThrow(/no stake lock/);
    expect(s.node.sent).toEqual([]);
  });
});

describe("vaultStake coverEvent (the mirror's record of a cover)", () => {
  it("returns this id's last Covered event after `since`, or undefined; it never sends", async () => {
    const coverTx = keccak256(toHex("landed"));
    const s = setup([
      { id: ID, split: [8_000_000n, 3_000_000n, 4_000_000n, 1_000_000n], txHash: coverTx, timestamp: "2.0" },
      { id: OTHER_ID, split: [1n, 1n, 0n, 0n], txHash: keccak256(toHex("other")), timestamp: "3.0" },
    ]);
    expect(await s.port.coverEvent(ID, 1_800_000_000)).toEqual({ owed: 8_000_000n, fromStake: 3_000_000n, fromReserve: 4_000_000n, lenderLoss: 1_000_000n, txHash: coverTx });
    // The mirror's freshness is read first; a fresh mirror then serves the logs.
    expect(s.mirror.requests).toEqual(["/blocks?order=desc&limit=1", `${LOGS_PATH}&timestamp=gt:1800000000.000000000`]);
    expect(await setup().port.coverEvent(ID)).toBeUndefined();
    expect(s.node.sent).toEqual([]);
  });
});

describe("vaultStake mirrorBlockTime (how fresh the mirror's view is)", () => {
  it("returns the end of the mirror's latest block, in unix seconds", async () => {
    const s = setup();
    s.mirror.latestBlock = { number: 5, timestamp: { from: "1800000100.000000001", to: "1800000101.999999999" } };
    expect(await s.port.mirrorBlockTime()).toBe(1_800_000_101);
    expect(s.mirror.requests).toEqual(["/blocks?order=desc&limit=1"]);
  });

  it("falls back to the JSON-RPC node's latest block when the mirror reports no block", async () => {
    const s = setup();
    s.mirror.latestBlock = undefined as never;
    expect(await s.port.mirrorBlockTime()).toBe(1); // the fake node's latest block is stamped 0x1
    expect(s.node.requests).toContain("eth_getBlockByNumber");
  });
});

describe("vaultStake coverOutcome (a cover sent earlier, by hash)", () => {
  const sentCover = async (s: ReturnType<typeof setup>) => {
    s.node.locks.set(ID, { operator: OPERATOR, amount: 2_000_000n });
    s.node.previews.set(ID, [8_000_000n, 3_000_000n, 5_000_000n, 0n]);
    return (await s.port.cover(ID)).txHash;
  };

  it("mined and successful: the split from that transaction's Covered log", async () => {
    const s = setup();
    s.node.nextCover = [8_000_000n, 3_000_000n, 4_000_000n, 1_000_000n];
    const hash = await sentCover(s);
    expect(await s.port.coverOutcome(ID, hash)).toEqual({
      status: "success",
      split: { owed: 8_000_000n, fromStake: 3_000_000n, fromReserve: 4_000_000n, lenderLoss: 1_000_000n, txHash: hash },
    });
    expect(s.mirror.requests).toEqual([]);
  });

  it("mined and reverted: reverted, with the reason when the mirror has it", async () => {
    const s = setup();
    s.node.revertNext = true;
    const hash = await sentCover(s).catch(() => s.node.sent[0]!.hash);
    s.mirror.results.revert = { result: "CONTRACT_REVERT_EXECUTED", error_message: encodeErrorResult({ abi: StakeVaultAbi, errorName: "NOTHING_TO_PAY" }) };
    expect(await s.port.coverOutcome(ID, hash)).toEqual({ status: "reverted", reason: "NOTHING_TO_PAY()" });
  });

  it("not found: pending", async () => {
    const s = setup();
    expect(await s.port.coverOutcome(ID, keccak256(toHex("never-broadcast")))).toEqual({ status: "pending" });
  });
});

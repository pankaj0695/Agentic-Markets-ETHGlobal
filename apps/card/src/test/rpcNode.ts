/**
 * An in-memory JSON-RPC node for viem clients that holds several simulated contracts behind their real ABIs: every
 * read (`eth_call`) and every locally signed write (`eth_sendRawTransaction`) is ABI-encoded and decoded exactly as
 * on Hedera. A write handler checks first (it throws `Revert` to refuse, and an `eth_call` of a write runs only that
 * check, as a simulation does) and returns the effect, which a mined transaction applies. The node records what was
 * sent, by whom and with what gas, keeps receipts and logs, and has switches for a dropped broadcast, a lost receipt
 * and a mined revert.
 */
import {
  custom,
  decodeFunctionData,
  defineChain,
  encodeErrorResult,
  encodeEventTopics,
  encodeAbiParameters,
  encodeFunctionResult,
  getAddress,
  HttpRequestError,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";

export const testChain = defineChain({ id: 296, name: "Hedera Testnet", nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 }, rpcUrls: { default: { http: ["http://unused"] } } });

/** A simulated contract refuses: the custom error `errorName(args)` of `abi`. */
export class Revert extends Error {
  constructor(
    readonly abi: Abi,
    readonly errorName: string,
    readonly args: readonly unknown[] = [],
  ) {
    super(`${errorName}(${args.map(String).join(", ")})`);
    this.name = "Revert";
  }
}

export type CallCtx = { from: Address; now: number };
export type RpcLog = { address: Address; topics: Hex[]; data: Hex };
/* eslint-disable @typescript-eslint/no-explicit-any */
type Args = readonly any[];
export type ContractSim = {
  abi: Abi;
  view?: Record<string, (args: Args, ctx: CallCtx) => unknown>;
  /** Checks (throw `Revert`) and returns the effect, which returns the logs it emits. */
  write?: Record<string, (args: Args, ctx: CallCtx) => () => RpcLog[] | void>;
};

export type Sent = { to: Address; functionName: string; args: readonly unknown[]; gas: bigint; from: Address; hash: Hex; status: "success" | "reverted" };

/** A log of a simulated contract's event. */
export function eventLog(address: Address, abi: Abi, eventName: string, args: Record<string, unknown>, data: { types: readonly { type: string }[]; values: readonly unknown[] }): RpcLog {
  return {
    address,
    topics: encodeEventTopics({ abi, eventName, args } as never) as Hex[],
    data: encodeAbiParameters(data.types as never, data.values as never),
  };
}

export function rpcNode(o: { now?: () => number } = {}) {
  const contracts = new Map<string, ContractSim>();
  const node = {
    now: o.now ?? (() => 1_800_000_000),
    sent: [] as Sent[],
    calls: [] as { to: Address; functionName: string }[],
    receipts: new Map<string, { status: "0x1" | "0x0"; logs: RpcLog[]; blockNumber: number; revert?: string }>(),
    /** Every mined log, in order, with its block and transaction (for `eth_getLogs`). */
    logs: [] as (RpcLog & { blockNumber: number; transactionHash: Hex; logIndex: number })[],
    block: 100,
    /** The next broadcast fails before it reaches the node (a relay 502): nothing is mined. */
    dropNext: 0,
    /** The next broadcast is mined, but the response is lost (a transport error after the relay accepted it). */
    loseResponseNext: 0,
    /** The next mined write reverts on chain although its simulation passed (the state moved in between). */
    revertNext: undefined as Revert | undefined,
    /** Every RPC method asked, in order. */
    requests: [] as string[],
    /** Every `eth_getLogs` block range asked. */
    logRanges: [] as { from: number; to: number }[],
    /** When set, every RPC request throws (the node is unreachable). */
    down: false,
    add(address: Address, sim: ContractSim) {
      contracts.set(address.toLowerCase(), sim);
    },
  };

  const sim = (to: string): ContractSim => {
    const c = contracts.get(to.toLowerCase());
    if (!c) throw new Error(`no contract at ${to}`);
    return c;
  };

  const revertData = (r: Revert): Hex => encodeErrorResult({ abi: r.abi, errorName: r.errorName, args: r.args } as never);

  const call = (to: Address, data: Hex, from: Address): Hex => {
    const c = sim(to);
    const { functionName, args = [] } = decodeFunctionData({ abi: c.abi, data });
    node.calls.push({ to: getAddress(to), functionName });
    const ctx = { from, now: node.now() };
    const view = c.view?.[functionName];
    if (view) {
      const result = view(args, ctx);
      return encodeFunctionResult({ abi: c.abi, functionName, result } as never);
    }
    const write = c.write?.[functionName];
    if (!write) throw new Error(`${to} has no ${functionName}`);
    write(args, ctx); // the check only: a simulation applies nothing
    const fn = c.abi.find((x) => x.type === "function" && x.name === functionName) as { outputs?: readonly { type: string }[] } | undefined;
    const outputs = fn?.outputs ?? [];
    if (outputs.length === 0) return "0x";
    const zero = (t: string): unknown => (t === "bool" ? true : t.startsWith("uint") || t.startsWith("int") ? 0n : t === "address" ? "0x0000000000000000000000000000000000000000" : t.startsWith("bytes") && t !== "bytes" ? `0x${"00".repeat(Number(t.slice(5)))}` : t === "bytes" ? "0x" : "");
    return encodeAbiParameters(outputs as never, outputs.map((x) => zero(x.type)) as never);
  };

  const sendRaw = async (serialized: Hex): Promise<Hex> => {
    if (node.dropNext > 0) {
      node.dropNext--;
      throw new HttpRequestError({ url: "https://relay.test", status: 502, details: "relay 502" });
    }
    const tx = parseTransaction(serialized);
    const from = getAddress(await recoverTransactionAddress({ serializedTransaction: serialized as never }));
    // Like the relay: a transaction whose nonce is not the sender's next one is refused outright.
    const expected = node.sent.filter((x) => x.from === from).length;
    if (tx.nonce !== expected) throw Object.assign(new Error(`nonce too low: expected ${expected}, got ${tx.nonce}`), { code: -32000 });
    const to = getAddress(tx.to!);
    const c = sim(to);
    const { functionName, args = [] } = decodeFunctionData({ abi: c.abi, data: tx.data! });
    const hash = keccak256(serialized);
    const blockNumber = ++node.block;
    let status: "0x1" | "0x0" = "0x1";
    let logs: RpcLog[] = [];
    let revert: string | undefined;
    try {
      if (node.revertNext) {
        const r = node.revertNext;
        node.revertNext = undefined;
        throw r;
      }
      const write = c.write?.[functionName];
      if (!write) throw new Error(`${to} has no write ${functionName}`);
      const emitted = write(args, { from, now: node.now() })();
      logs = Array.isArray(emitted) ? emitted : [];
    } catch (err) {
      if (!(err instanceof Revert)) throw err;
      status = "0x0";
      revert = revertData(err);
      logs = [];
    }
    node.sent.push({ to, functionName, args, gas: tx.gas!, from, hash, status: status === "0x1" ? "success" : "reverted" });
    node.receipts.set(hash, { status, logs, blockNumber, ...(revert ? { revert } : {}) });
    logs.forEach((l, i) => node.logs.push({ ...l, blockNumber, transactionHash: hash, logIndex: i }));
    if (node.loseResponseNext > 0) {
      node.loseResponseNext--;
      throw new HttpRequestError({ url: "https://relay.test", status: 504, details: "gateway timeout after the relay accepted it" });
    }
    return hash;
  };

  const rpcLog = (l: RpcLog & { blockNumber: number; transactionHash: Hex; logIndex: number }) => ({
    address: l.address,
    topics: l.topics,
    data: l.data,
    blockNumber: toHex(l.blockNumber),
    blockHash: keccak256(toHex(`block-${l.blockNumber}`)),
    transactionHash: l.transactionHash,
    transactionIndex: "0x0",
    logIndex: toHex(l.logIndex),
    removed: false,
  });

  const receipt = (hash: Hex) => {
    const r = node.receipts.get(hash);
    if (!r) return null;
    return {
      blockHash: keccak256(toHex(`block-${r.blockNumber}`)),
      blockNumber: toHex(r.blockNumber),
      transactionHash: hash,
      transactionIndex: "0x0",
      status: r.status,
      from: node.sent.find((s) => s.hash === hash)?.from,
      to: node.sent.find((s) => s.hash === hash)?.to,
      contractAddress: null,
      cumulativeGasUsed: "0x1",
      gasUsed: "0x1",
      effectiveGasPrice: "0x1",
      logsBloom: `0x${"00".repeat(256)}`,
      type: "0x2",
      logs: node.logs.filter((l) => l.transactionHash === hash).map(rpcLog),
    };
  };

  const getLogs = (filter: { address?: string | string[]; fromBlock?: Hex; toBlock?: Hex; topics?: (Hex | Hex[] | null)[] }) => {
    const from = filter.fromBlock && filter.fromBlock !== "earliest" ? Number(filter.fromBlock) : 0;
    const to = filter.toBlock && filter.toBlock !== "latest" ? Number(filter.toBlock) : node.block;
    node.logRanges.push({ from, to });
    const addresses = filter.address === undefined ? undefined : (Array.isArray(filter.address) ? filter.address : [filter.address]).map((a) => a.toLowerCase());
    return node.logs
      .filter((l) => l.blockNumber >= from && l.blockNumber <= to)
      .filter((l) => !addresses || addresses.includes(l.address.toLowerCase()))
      .filter((l) =>
        (filter.topics ?? []).every((t, i) => t === null || t === undefined || (Array.isArray(t) ? t.map((x) => x.toLowerCase()) : [t.toLowerCase()]).includes(l.topics[i]?.toLowerCase() ?? "")),
      )
      .map(rpcLog);
  };

  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    node.requests.push(method);
    if (node.down) throw new HttpRequestError({ url: "https://relay.test", status: 503, details: "node down" });
    const p = (params ?? []) as unknown[];
    switch (method) {
      case "eth_chainId":
        return toHex(296);
      case "eth_blockNumber":
        return toHex(node.block);
      case "eth_getTransactionCount": {
        const who = getAddress(p[0] as string);
        return toHex(node.sent.filter((x) => x.from === who).length);
      }
      case "eth_gasPrice":
      case "eth_maxPriorityFeePerGas":
        return "0x1";
      case "eth_estimateGas":
        throw new Error("eth_estimateGas must not be used: every write carries an explicit gas limit");
      case "eth_getBlockByNumber":
        return { number: toHex(node.block), hash: keccak256(toHex(`block-${node.block}`)), baseFeePerGas: "0x1", timestamp: toHex(node.now()), transactions: [] };
      case "eth_call": {
        const { to, data, from } = p[0] as { to: Address; data: Hex; from?: Address };
        try {
          return call(to, data, from ? getAddress(from) : "0x0000000000000000000000000000000000000000");
        } catch (err) {
          if (!(err instanceof Revert)) throw err;
          throw Object.assign(new Error("execution reverted"), { code: 3, data: revertData(err) });
        }
      }
      case "eth_sendRawTransaction":
        return sendRaw(p[0] as Hex);
      case "eth_getTransactionReceipt":
        return receipt(p[0] as Hex);
      case "eth_getTransactionByHash":
        return null;
      case "eth_getLogs":
        return getLogs(p[0] as never);
      case "eth_fillTransaction":
        // Not served by the Hedera relay: viem falls back to filling the transaction itself.
        throw Object.assign(new Error("the method eth_fillTransaction does not exist"), { code: -32601 });
      default:
        throw new Error(`unexpected RPC ${method}`);
    }
  };

  return { node, transport: custom({ request }, { retryCount: 0 }), revertData };
}

export type RpcNode = ReturnType<typeof rpcNode>["node"];

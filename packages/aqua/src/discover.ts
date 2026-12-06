/**
 * Open-strategy discovery from Aqua's `Shipped` / `Docked` logs (decoded with `@1inch/aqua-sdk`), enriched with
 * the live Aqua virtual balances and the maker's real USDC balance and allowance.
 */
import { limitConcurrency, RELAY_CONCURRENCY, retryBehindHead, retryEmptyResult } from "./relayRead.js";
import { DockedEvent, ShippedEvent } from "@1inch/aqua-sdk";
import { AquaRouterAbi } from "@credeth/shared";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeAbiParameters,
  erc20Abi,
  getAddress,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
} from "viem";
import { decodeBaseYieldOrder, decodeLenderOrder } from "./orderBuilder.js";
import { revertReason } from "./solver.js";
import type { AquaAddresses, LenderStrategy, Order } from "./types.js";

/** Hashio (Hedera JSON-RPC relay) rejects `eth_getLogs` ranges wider than this. */
export const LOG_CHUNK_BLOCKS = 1_000n;

const ORDER_PARAMS = [
  {
    type: "tuple",
    components: [
      { name: "maker", type: "address" },
      { name: "traits", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
  },
] as const;

/** `strategy = abi.encode(order)` (see `CashEthOrderBuilder`). */
export function decodeStrategy(strategy: Hex): Order {
  const [o] = decodeAbiParameters(ORDER_PARAMS, strategy);
  return { maker: getAddress(o.maker), traits: o.traits, data: o.data };
}

const LIFECYCLE_EVENTS = AquaRouterAbi.filter(
  (e): e is Extract<(typeof AquaRouterAbi)[number], { type: "event" }> =>
    e.type === "event" && (e.name === "Shipped" || e.name === "Docked"),
);

const SHIPPED = ShippedEvent.TOPIC.toString().toLowerCase();
const DOCKED = DockedEvent.TOPIC.toString().toLowerCase();

type Reader = Pick<PublicClient, "getBlockNumber" | "getLogs" | "readContract">;

/** Aqua logs in `[from, to]`, fetched in ranges of at most `LOG_CHUNK_BLOCKS` blocks, in chain order. */
async function aquaLogs(client: Pick<Reader, "getLogs">, aqua: Address, from: bigint, to: bigint): Promise<Log[]> {
  const out: Log[] = [];
  for (let start = from; start <= to; start += LOG_CHUNK_BLOCKS) {
    const end = start + LOG_CHUNK_BLOCKS - 1n < to ? start + LOG_CHUNK_BLOCKS - 1n : to;
    const logs = await retryBehindHead(() => client.getLogs({ address: aqua, events: LIFECYCLE_EVENTS, fromBlock: start, toBlock: end }));
    out.push(...logs);
  }
  return out;
}

/** One log of the mirror node's `GET /api/v1/contracts/{address}/results/logs`. */
export type MirrorLog = {
  address: string;
  data: string | null;
  topics: string[];
  block_number: number;
  block_hash: string;
  timestamp: string;
  transaction_hash: string;
  transaction_index: number;
  index: number;
};

/**
 * A GET on the mirror node REST API returning the parsed JSON body. It is given either a path relative to
 * `/api/v1` (`/contracts/...`) or a `links.next` value, which starts with `/api/v1`.
 */
export type MirrorGet = <T>(path: string) => Promise<T>;

/** A mirror-node log in the viem shape discovery reads (block hashes are cut to 32 bytes, as the relay does). */
export function fromMirrorLog(l: MirrorLog): Log {
  return {
    address: getAddress(l.address),
    data: (l.data ?? "0x") as Hex,
    topics: l.topics as [Hex, ...Hex[]],
    blockNumber: BigInt(l.block_number),
    blockHash: l.block_hash.slice(0, 66) as Hex,
    transactionHash: l.transaction_hash as Hex,
    transactionIndex: l.transaction_index,
    logIndex: l.index,
    removed: false,
  };
}

const isLifecycle = (l: MirrorLog) => {
  const t = l.topics[0]?.toLowerCase();
  return t === SHIPPED || t === DOCKED;
};

/**
 * A contract's logs from the mirror node after the consensus timestamp `opts.after` (all of them when undefined), in
 * chain order, keeping those `opts.keep` accepts (all without it), and the timestamp of the last log read. Topics
 * are filtered here, not by the mirror: its `topic0` filter demands a timestamp range of at most 7 days, while the
 * unfiltered histories of our contracts are small (Aqua: about 120 logs a month on testnet).
 */
export async function mirrorContractLogs(
  get: MirrorGet,
  address: Address,
  opts: { after?: string; keep?: (l: MirrorLog) => boolean } = {},
): Promise<{ logs: Log[]; cursor: string | undefined }> {
  const { after, keep } = opts;
  const out: Log[] = [];
  let cursor = after;
  let next: string | null = `/contracts/${address}/results/logs?order=asc&limit=100${after ? `&timestamp=gt:${after}` : ""}`;
  while (next) {
    const body: { logs: MirrorLog[]; links?: { next?: string | null } } = await get(next);
    for (const l of body.logs) {
      if (!keep || keep(l)) out.push(fromMirrorLog(l));
      cursor = l.timestamp;
    }
    next = body.links?.next ?? null;
  }
  return { logs: out, cursor };
}

/** Aqua's `Shipped` and `Docked` logs after `after` (see `mirrorContractLogs`). */
const mirrorAquaLogs = (get: MirrorGet, aqua: Address, after: string | undefined) => mirrorContractLogs(get, aqua, { ...(after ? { after } : {}), keep: isLifecycle });

/**
 * Remembers the Aqua logs already read, so a long-running server reads only what is new since its last discovery
 * instead of the whole history. With a `mirror`, logs come from the mirror node and later reads ask only for logs
 * after the last consensus timestamp seen; if a mirror read fails, the blocks after the last mirror log are scanned
 * through the relay for that call (with a warning). Without one, the relay is scanned in 1,000-block ranges. Either
 * way, concurrent calls share one read.
 */
export type AquaLogCache = {
  /** Lifecycle logs in `[from, to]` in chain order; `to` defaults to the relay head (unbounded with a mirror). */
  logs(client: Pick<Reader, "getBlockNumber" | "getLogs">, aqua: Address, from: bigint, to?: bigint): Promise<Log[]>;
  /** A strategy's kind never changes (its bytes are hashed), so it is decoded once per process. */
  kindOf<K>(strategyHash: Hex, decode: () => Promise<K | undefined>): Promise<K | undefined>;
};

type CacheState = {
  aqua: Address;
  from: bigint;
  logs: Log[];
  /** Relay source: last block scanned. */
  scannedTo: bigint;
  /** Mirror source: consensus timestamp of the last log read. */
  cursor?: string;
  /** The read in flight, shared by concurrent callers. */
  inflight?: Promise<void>;
};

export function createAquaLogCache(opts: { mirror?: MirrorGet; warn?: (message: string) => void } = {}): AquaLogCache {
  const { mirror } = opts;
  const warn = opts.warn ?? ((m: string) => console.warn(m));
  let state: CacheState | undefined;
  const kinds = new Map<string, Promise<unknown>>();

  /** Runs `read` unless one is already in flight for `s`, in which case callers share it. */
  const shared = (s: CacheState, read: () => Promise<void>) => (s.inflight ??= read().finally(() => (s.inflight = undefined)));

  const relayHead = async (client: Pick<Reader, "getBlockNumber">, to: bigint | undefined) => to ?? (await client.getBlockNumber({ cacheTime: 0 }));

  async function viaRelay(s: CacheState, client: Pick<Reader, "getBlockNumber" | "getLogs">, to: bigint | undefined): Promise<void> {
    const head = await relayHead(client, to);
    while (head > s.scannedTo) {
      await shared(s, async () => {
        const logs = await aquaLogs(client, s.aqua, s.scannedTo + 1n, head);
        s.logs.push(...logs);
        s.scannedTo = head;
      });
    }
  }

  /** Mirror read, or on failure the relay blocks after the last mirror log (returned, not cached). */
  async function viaMirror(s: CacheState, get: MirrorGet, client: Pick<Reader, "getBlockNumber" | "getLogs">, to: bigint | undefined): Promise<Log[]> {
    try {
      await shared(s, async () => {
        // Committed only once every page is read: a partial read would move the cursor past logs that share a
        // consensus timestamp with the last one kept.
        const { logs, cursor } = await mirrorAquaLogs(get, s.aqua, s.cursor);
        s.logs.push(...logs);
        s.cursor = cursor;
      });
      return [];
    } catch (err) {
      // The mirror serves a block's logs together, so nothing in the last mirror log's block can be missing.
      const last = s.logs.at(-1)?.blockNumber;
      const start = last != null ? last + 1n : s.from;
      const head = await relayHead(client, to);
      warn(`Aqua logs: mirror node read failed (${err instanceof Error ? err.message : String(err)}); scanning blocks ${start}..${head} through the relay`);
      return start <= head ? aquaLogs(client, s.aqua, start, head) : [];
    }
  }

  return {
    kindOf<K>(strategyHash: Hex, decode: () => Promise<K | undefined>) {
      const key = strategyHash.toLowerCase();
      if (!kinds.has(key)) kinds.set(key, decode().catch((err: unknown) => (kinds.delete(key), Promise.reject(err))));
      return kinds.get(key) as Promise<K | undefined>;
    },
    async logs(client, aqua, from, to) {
      const reusable = state && state.aqua.toLowerCase() === aqua.toLowerCase() && state.from <= from;
      if (!reusable) state = { aqua, from, scannedTo: from - 1n, logs: [] };
      const current = state!;
      const extra = mirror ? await viaMirror(current, mirror, client, to) : (await viaRelay(current, client, to), []);
      return [...current.logs, ...extra].filter((l) => l.blockNumber === null || (l.blockNumber >= from && (to === undefined || l.blockNumber <= to)));
    },
  };
}

type Shipped = { maker: Address; strategyHash: Hex; strategy: Hex };

/** Strategies shipped to `app` and not docked since, keyed by `maker:hash`, in shipping order. */
function openFromLogs(logs: Log[], app: Address): Shipped[] {
  const open = new Map<string, Shipped>();
  const key = (maker: Address, hash: Hex) => `${maker}:${hash.toLowerCase()}`;
  for (const log of logs) {
    const topic = log.topics[0]?.toLowerCase();
    if (topic !== SHIPPED && topic !== DOCKED) continue;
    const raw = { data: log.data, topics: log.topics as [Hex, ...Hex[]] };
    if (topic === SHIPPED) {
      const ev = ShippedEvent.fromLog(raw);
      if (getAddress(ev.app.toString()) !== app) continue;
      const maker = getAddress(ev.maker.toString());
      const strategyHash = ev.strategyHash.toString();
      open.set(key(maker, strategyHash), { maker, strategyHash, strategy: ev.strategy.toString() });
    } else {
      const ev = DockedEvent.fromLog(raw);
      if (getAddress(ev.app.toString()) !== app) continue;
      open.delete(key(getAddress(ev.maker.toString()), ev.strategyHash.toString()));
    }
  }
  return [...open.values()];
}

/**
 * swap-vm `MakerTraitsLib` bits that hand control to code outside the order: the four transfer hooks, their
 * explicit hook targets, and Permit2 transfers. CredETH lender orders never set them, and a hook can pass the
 * solver's eth_call dry run yet revert every real `openAndFund` (or take a fee on the way).
 */
const HOOK_OR_PERMIT2_FLAGS = [252n, 251n, 250n, 249n, 248n, 247n, 246n, 245n, 244n].reduce((mask, bit) => mask | (1n << bit), 0n);

/** Whether the order's maker traits set a hook or Permit2 flag. */
export function hasUnsupportedFlags(traits: bigint): boolean {
  return (traits & HOOK_OR_PERMIT2_FLAGS) !== 0n;
}

/** Whether a failed eth_call reverted (as opposed to a transport or RPC failure). */
function isRevert(err: unknown): boolean {
  return err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError) !== null;
}

async function classify(
  client: Reader,
  addrs: Pick<AquaAddresses, "orderBuilder" | "usdc" | "rcn" | "tUsdt">,
  order: Order,
): Promise<Pick<LenderStrategy, "kind" | "args" | "feeBps" | "salt" | "tokens"> | undefined> {
  const pair = (a: Address, b: Address) => new Set([getAddress(a), getAddress(b)]);
  const same = (x: Set<Address>, y: Set<Address>) => x.size === y.size && [...x].every((v) => y.has(v));
  try {
    const d = await retryEmptyResult(() => decodeLenderOrder(client, addrs.orderBuilder, order));
    if (!same(pair(d.tokenA, d.tokenB), pair(addrs.usdc, addrs.rcn))) return undefined;
    return { kind: "credit", args: d.args, salt: d.salt, tokens: [addrs.usdc, addrs.rcn] };
  } catch (err) {
    if (!isRevert(err)) throw err; // NotLenderOrder: try base yield
  }
  if (!addrs.tUsdt) return undefined;
  try {
    const d = await retryEmptyResult(() => decodeBaseYieldOrder(client, addrs.orderBuilder, order));
    if (!same(pair(d.tokenA, d.tokenB), pair(addrs.usdc, addrs.tUsdt))) return undefined;
    return { kind: "base", feeBps: d.feeBps, salt: d.salt, tokens: [addrs.usdc, addrs.tUsdt] };
  } catch (err) {
    if (!isRevert(err)) throw err; // NotBaseYieldOrder: not ours
    return undefined;
  }
}

/** A shipped strategy discovery left out, and why. */
export type DiscoverySkip = { maker: Address; strategyHash: Hex; reason: string };

/** Reasons `discoverStrategies` leaves a `Shipped` strategy out. */
export const DISCOVERY_SKIP = {
  /** The strategy bytes are not `abi.encode(Order)`. */
  MALFORMED_STRATEGY: "MALFORMED_STRATEGY",
  /** The order's maker is not the account that shipped it (someone re-shipped another maker's order). */
  MAKER_MISMATCH: "MAKER_MISMATCH",
  /** The maker traits set a transfer hook or Permit2 (see `hasUnsupportedFlags`). */
  UNSUPPORTED_ORDER_FLAGS: "UNSUPPORTED_ORDER_FLAGS",
  /** Neither a CredETH credit order over (USDC, RCN) nor a base-yield order over (USDC, tUSDT). */
  NOT_CREDETH_ORDER: "NOT_CREDETH_ORDER",
  /** `aqua.safeBalances` reverted (e.g. shipped without both tokens); suffixed with `:<error name>`. */
  BALANCES_REVERTED: "BALANCES_REVERTED",
} as const;

/**
 * Like `listOpenStrategies`, but also returns the shipped strategies it left out. Aqua's `ship` is
 * permissionless and takes arbitrary bytes, so every `Shipped` event is untrusted: malformed strategy bytes,
 * orders whose maker is not the shipper, orders with transfer hooks or Permit2, foreign programs and strategies whose balances cannot be read are
 * skipped and reported per strategy. Transport and RPC failures still throw.
 */
export async function discoverStrategies(
  client: Reader,
  addrs: Pick<AquaAddresses, "aqua" | "swapRouter" | "orderBuilder" | "usdc" | "rcn" | "tUsdt">,
  opts: { fromBlock?: bigint; toBlock?: bigint; cache?: AquaLogCache } = {},
): Promise<{ strategies: LenderStrategy[]; skipped: DiscoverySkip[] }> {
  const from = opts.fromBlock ?? 0n;
  // A cache reads the relay head itself when it needs it (a mirror-backed one does not).
  const logs = opts.cache
    ? await opts.cache.logs(client, addrs.aqua, from, opts.toBlock)
    : await aquaLogs(client, addrs.aqua, from, opts.toBlock ?? (await client.getBlockNumber({ cacheTime: 0 })));
  const app = getAddress(addrs.swapRouter);

  // Open strategies are inspected a few at a time (each needs several relay round trips); results keep shipping order.
  const results = await limitConcurrency(openFromLogs(logs, app), RELAY_CONCURRENCY, (s) => inspect(client, addrs, app, s, opts.cache));
  const out = results.flatMap((r) => ("strategy" in r ? [r.strategy] : []));
  const skipped = results.flatMap((r) => ("skip" in r ? [r.skip] : []));

  return { strategies: [...out.filter((s) => s.kind === "credit"), ...out.filter((s) => s.kind === "base")], skipped };
}

type Inspected = { strategy: LenderStrategy } | { skip: DiscoverySkip };

/** One shipped strategy: decoded, checked, classified and priced; or the reason it is skipped. */
async function inspect(
  client: Reader,
  addrs: Pick<AquaAddresses, "aqua" | "swapRouter" | "orderBuilder" | "usdc" | "rcn" | "tUsdt">,
  app: Address,
  s: Shipped,
  cache: AquaLogCache | undefined,
): Promise<Inspected> {
  const skip = (reason: string): Inspected => ({ skip: { maker: s.maker, strategyHash: s.strategyHash, reason } });
  let order: Order;
  try {
    order = decodeStrategy(s.strategy);
  } catch {
    return skip(DISCOVERY_SKIP.MALFORMED_STRATEGY);
  }
  // Aqua keys balances by the shipper while the router pulls from `order.maker`: they must be the same
  // account, or a copy of a lender's order shipped by someone else would count as that lender's liquidity.
  if (order.maker !== s.maker) return skip(DISCOVERY_SKIP.MAKER_MISMATCH);
  if (hasUnsupportedFlags(order.traits)) return skip(DISCOVERY_SKIP.UNSUPPORTED_ORDER_FLAGS);
  const kind = cache ? await cache.kindOf(s.strategyHash, () => classify(client, addrs, order)) : await classify(client, addrs, order);
  if (!kind) return skip(DISCOVERY_SKIP.NOT_CREDETH_ORDER);
  const [balances, realUsdc, allowance] = await Promise.all([
    retryEmptyResult(() =>
      client.readContract({ address: addrs.aqua, abi: AquaRouterAbi, functionName: "safeBalances", args: [s.maker, app, s.strategyHash, kind.tokens[0], kind.tokens[1]] }),
    )
      // revertReason rethrows anything that is not a contract revert.
      .catch((err: unknown) => ({ reverted: revertReason(err) })),
    retryEmptyResult(() => client.readContract({ address: addrs.usdc, abi: erc20Abi, functionName: "balanceOf", args: [s.maker] })),
    retryEmptyResult(() => client.readContract({ address: addrs.usdc, abi: erc20Abi, functionName: "allowance", args: [s.maker, addrs.aqua] })),
  ]);
  if ("reverted" in balances) return skip(`${DISCOVERY_SKIP.BALANCES_REVERTED}:${balances.reverted}`);
  const [b0, b1] = balances;
  return {
    strategy: { ...kind, maker: s.maker, strategyHash: s.strategyHash, order, virtual: { [kind.tokens[0]]: b0, [kind.tokens[1]]: b1 }, realUsdc, allowance },
  };
}

/**
 * Hashes of the strategies shipped to `addrs.swapRouter` and not docked since, in shipping order, read from Aqua's
 * logs alone. Unlike `listOpenStrategies` nothing is decoded, so it also works for strategies of a replaced stack
 * whose order builder speaks an older argument format (a redeploy docks them).
 */
export async function openStrategyHashes(
  client: Pick<Reader, "getBlockNumber" | "getLogs">,
  addrs: Pick<AquaAddresses, "aqua" | "swapRouter">,
  opts: { fromBlock?: bigint; toBlock?: bigint } = {},
): Promise<Hex[]> {
  const to = opts.toBlock ?? (await client.getBlockNumber({ cacheTime: 0 }));
  const logs = await aquaLogs(client, addrs.aqua, opts.fromBlock ?? 0n, to);
  return openFromLogs(logs, getAddress(addrs.swapRouter)).map((s) => s.strategyHash);
}

/**
 * Open CredETH strategies on `addrs.swapRouter`: credit strategies, then base-yield strategies, each in shipping
 * order. Untrusted or foreign `Shipped` data is
 * skipped; use `discoverStrategies` to also see what was skipped and why.
 * @param opts.fromBlock First block to scan (default 0; pass the deployment block on long chains).
 */
export async function listOpenStrategies(
  client: Reader,
  addrs: Pick<AquaAddresses, "aqua" | "swapRouter" | "orderBuilder" | "usdc" | "rcn" | "tUsdt">,
  opts: { fromBlock?: bigint; toBlock?: bigint } = {},
): Promise<LenderStrategy[]> {
  return (await discoverStrategies(client, addrs, opts)).strategies;
}

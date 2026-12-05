/**
 * The card service's way into the on-chain `StakeVault` (`contracts/src/core/StakeVault.sol`): operator stake locked
 * against each financed job receivable, and the vault's own loss cover (stake, then the capped reserve, paid to the
 * lenders through the `RepaymentRouter`). `vaultStake` is the viem implementation; the service is the vault's
 * controller. Every write reads the chain first, so repeating one after a crash or a lost response is safe.
 */
import { mirrorContractLogs, type MirrorGet } from "@casheth/aqua";
import { withSignerTurn } from "./relayerLock.js";
import { StakeVaultAbi, StakeVaultV2Abi, VerdictRegistryAbi } from "@casheth/shared";
import type { ChargebackNotice } from "@casheth/shared";
import {
  BaseError,
  ContractFunctionRevertedError,
  HttpRequestError,
  RpcError,
  RpcRequestError,
  TimeoutError,
  TransactionReceiptNotFoundError,
  decodeErrorResult,
  erc20Abi,
  decodeEventLog,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  zeroAddress,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type WalletClient,
} from "viem";

/** `StakeVault.MAX_LOCKS_PER_OPERATOR`: a constant of the contract. */
export const MAX_LOCKS_PER_OPERATOR = 32;

/**
 * Explicit gas limits for the vault's writes. Hedera's gas estimate is unreliable for a contract call that does an
 * HTS `approve` inside it (`cover` approves the router for the exact payout, and the router moves HTS USDC), and the
 * relay can fail the estimate outright, so no write depends on one. HTS `approve` alone needs about 730k gas.
 */
export const COVER_GAS = 3_000_000n;
export const LOCK_GAS = 1_000_000n;
export const RELEASE_GAS = 1_000_000n;
/** StakeVaultV2 chargebacks: a lost one approves and pays the float (HTS), so both get the HTS limit. */
export const CHARGEBACK_GAS = 3_000_000n;
/** StakeVaultV2 `openChargeback` only freezes stake (no USDC moves). */
export const OPEN_CHARGEBACK_GAS = 1_000_000n;
/** The mirror node counts as stale when its latest block is this much older than the clock: its reads then fall back to the JSON-RPC node. */
export const MIRROR_STALE_SEC = 120;
/** `eth_getLogs` is asked for at most this many blocks at a time (the relay's limit). */
export const RPC_LOG_RANGE = 1_000n;
/** At most this many ranges are scanned back for a `Covered` log through the JSON-RPC node (about 4.6 days of blocks). */
export const RPC_LOG_MAX_RANGES = 200;

export type CoverSplit = { owed: bigint; fromStake: bigint; fromReserve: bigint; lenderLoss: bigint };
/** What became of a cover transaction sent earlier: its split, a revert, or no receipt (yet). */
export type CoverOutcome = { status: "success"; split: CoverSplit & { txHash: Hex } } | { status: "reverted"; reason?: string } | { status: "pending" };
/**
 * An operator's vault position. StakeVaultV2 adds `frozen` (stake frozen by open chargebacks, already excluded from
 * `free`) and `allowance` (the operator's USDC allowance to the vault: the recapture allowance a lock needs).
 */
export type StakePosition = {
  stake: bigint;
  free: bigint;
  debt: bigint;
  locks: number;
  frozen?: bigint;
  allowance?: bigint;
  /** V2: the operator's withdrawal request (pending or matured), absent when there is none. `free` still counts it. */
  withdrawRequest?: { amount: bigint; availableAt: bigint };
};
/** `StakeVaultV2.chargebackOf`: no operator when none was ever opened for the id. */
export type ChargebackRecord = { operator: Address; open: boolean; claimed: bigint; frozen: bigint };

export interface StakePort {
  /** `StakeVault.MIN_LOCK`: the smallest lock, in USDC base units. */
  readonly minLock: bigint;
  /** 2 for `StakeVaultV2` (governed mode): the vault itself sizes each lock, and covers may wait for a ground. */
  readonly version?: 1 | 2;
  /** Free stake, total stake, debt and open lock count of an operator. Reads only. */
  position(operator: Address): Promise<StakePosition>;
  /** The lock for a receivable, or undefined. Reads only. */
  lockOf(receivableId: Hex): Promise<{ operator: Address; amount: bigint } | undefined>;
  /**
   * Locks stake for a financed receivable. A lock that already exists for this id is success, not an error. V2 sends
   * `amountUsdc` only as the minimum (the vault locks `min(free stake, funded)`) and returns the amount it locked.
   */
  lock(receivableId: Hex, operator: Address, amountUsdc: bigint): Promise<{ txHash?: Hex; amount?: bigint }>;
  /** Frees the lock. No lock is success. */
  release(receivableId: Hex): Promise<{ txHash?: Hex }>;
  /**
   * Runs the vault's cover. Returns the split from the `Covered` event of the transaction. `onSigned` receives the
   * signed transaction's hash before it is broadcast, so the caller can record it first (write-ahead) and look its
   * receipt up with `coverOutcome` after a crash. `onBroadcastEnded` runs when the broadcast call returns or throws:
   * the transport may resubmit the signed bytes until then. `since` (unix seconds) bounds the mirror-log fallback.
   */
  cover(receivableId: Hex, o?: CoverOptions): Promise<CoverSplit & { txHash: Hex }>;
  /**
   * The last `Covered` event for `receivableId` in the vault's logs after `since` (unix seconds): from the mirror node,
   * or, when it is unreachable or stale, from the JSON-RPC node (`eth_getLogs`, 1,000 blocks at a time). Reads only.
   */
  coverEvent(receivableId: Hex, since?: number): Promise<(CoverSplit & { txHash: Hex }) | undefined>;
  /**
   * The time (unix seconds) up to which the chain view is known complete: the mirror node's latest block, or, when the
   * mirror is unreachable or more than `MIRROR_STALE_SEC` behind the clock, the JSON-RPC node's latest block. Reads only.
   */
  mirrorBlockTime(): Promise<number>;
  /** The outcome of the cover transaction `txHash` sent earlier for `receivableId`. Reads only. */
  coverOutcome(receivableId: Hex, txHash: Hex): Promise<CoverOutcome>;
  /** What a cover would pay now (`previewCover`). Reads only. */
  preview(receivableId: Hex): Promise<CoverSplit>;
  /** V2: whether the guardian paused new locks (`paused()`). Reads only. */
  paused?(): Promise<boolean>;
  /** V2: the chargeback recorded for a job, if any. Reads only. */
  chargebackOf?(receivableId: Hex): Promise<ChargebackRecord | undefined>;
  /** V2: records an opened chargeback (an attestor quorum's notice, status 1); one already recorded is success. */
  openChargeback?(notice: ChargebackNotice, sigs: readonly Hex[]): Promise<{ txHash?: Hex }>;
  /** V2: resolves the open chargeback (status 2 won, 3 lost); one already resolved is success. */
  resolveChargeback?(notice: ChargebackNotice, sigs: readonly Hex[]): Promise<{ txHash?: Hex }>;
  /** V2: the receivable's `ChargebackResolved` event (mirror logs), if visible: won or lost, the slash and the shortfall. Reads only. */
  chargebackResolved?(receivableId: Hex): Promise<{ lost: boolean; slashed: bigint; shortfall: bigint; txHash: Hex } | undefined>;
}

export type CoverOptions = {
  onSigned?(txHash: Hex): void | Promise<void>;
  onBroadcastEnded?(): void | Promise<void>;
  since?: number;
};

export type StakeRefusal = "OPERATOR_HAS_DEBT" | "OPERATOR_NO_FREE_STAKE" | "OPERATOR_LOCK_LIMIT" | "OPERATOR_RECAPTURE_NOT_APPROVED" | "OPERATOR_UNDER_STAKED";

/**
 * Why the vault would refuse this operator a new lock (debt, free stake below `minLock`, the lock limit), or undefined.
 * With `allowanceNeeded` (StakeVaultV2), a recapture allowance below it is refused too. The operator's own choices
 * (debt, allowance) are reported before free stake, so a revoked allowance never hides behind stake its other jobs
 * hold.
 */
export function stakeRefusal(p: StakePosition, minLock: bigint, allowanceNeeded?: bigint): StakeRefusal | undefined {
  if (p.debt > 0n) return "OPERATOR_HAS_DEBT";
  if (allowanceNeeded !== undefined && p.allowance !== undefined && p.allowance < allowanceNeeded) return "OPERATOR_RECAPTURE_NOT_APPROVED";
  if (p.free < minLock) return "OPERATOR_NO_FREE_STAKE";
  if (p.locks >= MAX_LOCKS_PER_OPERATOR) return "OPERATOR_LOCK_LIMIT";
  return undefined;
}

/**
 * Governed mode, the guarantor's check before it signs: `stakeRefusal` for one more lock, counting what is already
 * promised. Free stake loses the operator's withdrawal request (pending or matured: it may be taken before the lock)
 * and, in turn, each coming lock of its funded-but-unlocked jobs (`pendingLocks`, their advances: the vault locks
 * `min(free, funded)`); those locks count against the lock limit; the allowance must cover the operator's open
 * advances (`openAdvances`, every funded job not yet settled or covered) plus this one (`advance`).
 */
export function promisedRefusal(
  p: StakePosition,
  minLock: bigint,
  o: { pendingLocks: bigint[]; openAdvances: bigint; advance: bigint; pendingFreezes?: bigint[]; requiredFree?: bigint; lockBufferBps?: bigint },
): StakeRefusal | undefined {
  let free = p.free;
  const take = (x: bigint) => {
    free = free > x ? free - x : 0n;
  };
  if (p.withdrawRequest) take(p.withdrawRequest.amount);
  // A chargeback recorded but not yet opened on chain will freeze up to its claim.
  for (const claim of o.pendingFreezes ?? []) take(claim);
  // Financing-only mode: the vault locks each coming advance with its buffer.
  const buffered = (x: bigint) => (o.lockBufferBps !== undefined ? x + (x * o.lockBufferBps) / 10_000n : x);
  for (const funded of o.pendingLocks) take(buffered(funded) < free ? buffered(funded) : free);
  const refusal = stakeRefusal({ ...p, free, locks: p.locks + o.pendingLocks.length }, minLock, o.openAdvances + o.advance);
  if (refusal === "OPERATOR_HAS_DEBT" || refusal === "OPERATOR_RECAPTURE_NOT_APPROVED") return refusal;
  // Financing-only mode: the operator's free stake must back the largest advance plus the vault's lock buffer.
  if (o.requiredFree !== undefined && free < o.requiredFree) return "OPERATOR_UNDER_STAKED";
  return refusal;
}

/** Financing-only mode: the free stake a job needs: its price x the largest advance (`maxAdvanceBps`) x (1 + the lock buffer). */
export function requiredStake(priceUsdc: bigint, maxAdvanceBps: bigint, lockBufferBps: bigint): bigint {
  return (priceUsdc * maxAdvanceBps * (10_000n + lockBufferBps)) / 100_000_000n;
}

/** The operator cannot take a new lock (read from the vault before sending anything). */
export class StakeRefused extends Error {
  constructor(readonly code: StakeRefusal) {
    super(`stake lock refused: ${code}`);
    this.name = "StakeRefused";
  }
}

/** A vault write was mined and reverted; `reason` is the decoded custom error (or the mirror's status) when known. */
export class VaultReverted extends Error {
  constructor(
    readonly fn: string,
    readonly txHash: Hex,
    readonly reason?: string,
  ) {
    super(`StakeVault.${fn} reverted in ${txHash}${reason ? `: ${reason}` : ""}`);
    this.name = "VaultReverted";
  }
}

/**
 * The relay refused the signed transaction outright with a JSON-RPC error (its precheck: balance, nonce, fee), as
 * opposed to a transport failure after which it may still have landed.
 */
export class BroadcastRejected extends Error {
  constructor(
    readonly fn: string,
    readonly txHash: Hex,
    readonly reason: string,
  ) {
    super(`StakeVault.${fn} broadcast ${txHash} was rejected by the relay: ${reason}`);
    this.name = "BroadcastRejected";
  }
}

/**
 * V2: the vault refused a write in its simulation (nothing was sent); `reason` is the decoded custom error. A lock
 * refused this way is a refusal like a mined revert.
 */
export class VaultRefused extends Error {
  constructor(
    readonly fn: string,
    readonly reason: string,
  ) {
    super(`StakeVault.${fn} refused: ${reason}`);
    this.name = "VaultRefused";
  }
}

/**
 * V2: the job cannot be covered yet (`NOT_COVERABLE`, `VERDICT_NOT_FINAL`), or a final Pass found nothing to pay (the
 * cover only emptied the lock, so the id is not covered and the card settlement or a later cover may still pay).
 * Nothing that counts as a failed cover: the job waits.
 */
export class CoverNotYet extends Error {
  constructor(
    readonly receivableId: Hex,
    readonly reason: string,
  ) {
    super(`${receivableId} cannot be covered yet: ${reason}`);
    this.name = "CoverNotYet";
  }
}

/** A JSON-RPC error answer from the relay, not an HTTP failure or a timeout (after which the bytes may have landed). */
function rejectedByRelay(err: unknown): err is BaseError {
  if (!(err instanceof BaseError)) return false;
  if (err.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError)) return false;
  return err.walk((e) => e instanceof RpcError || e instanceof RpcRequestError) !== null;
}

/** The lenders are owed but neither the operator's stake nor the reserve (within its caps) can pay anything. */
export class NothingToPay extends Error {
  constructor(
    readonly receivableId: Hex,
    readonly owed: bigint,
  ) {
    super(`nothing to pay towards ${receivableId}: stake and reserve are empty for it, ${owed} owed`);
    this.name = "NothingToPay";
  }
}

/** Nothing is owed any more, yet no `Covered` event for the receivable was found: the split cannot be known. */
export class CoverEventMissing extends Error {
  constructor(readonly receivableId: Hex) {
    super(`nothing is owed on ${receivableId} and no Covered event for it was found in the vault's logs`);
    this.name = "CoverEventMissing";
  }
}

const COVERED_TOPIC = encodeEventTopics({ abi: StakeVaultAbi, eventName: "Covered" })[0]!.toLowerCase();
const LOCKED_TOPIC = encodeEventTopics({ abi: StakeVaultV2Abi, eventName: "Locked" })[0]!.toLowerCase();
const RESOLVED_TOPIC = encodeEventTopics({ abi: StakeVaultV2Abi, eventName: "ChargebackResolved" })[0]!.toLowerCase();

/** V2: the amount the vault locked for `id`, from its `Locked` event among the lock transaction's logs. */
function lockedAmount(logs: Log[], id: Hex): bigint | undefined {
  for (const log of logs) {
    if (log.topics[0]?.toLowerCase() !== LOCKED_TOPIC || log.topics[1]?.toLowerCase() !== id.toLowerCase()) continue;
    return decodeEventLog({ abi: StakeVaultV2Abi, eventName: "Locked", data: log.data, topics: log.topics as [Hex, ...Hex[]] }).args.amount;
  }
  return undefined;
}

/**
 * The split of the last `Covered` event for `id` among `logs`, with its transaction. The logs are the vault's own (its
 * receipt, or the mirror's per-contract endpoint), so topic0 and the id decide: Hedera may report the emitter in
 * long-zero form.
 */
function lastCovered(logs: Log[], id: Hex): (CoverSplit & { txHash: Hex }) | undefined {
  let found: (CoverSplit & { txHash: Hex }) | undefined;
  for (const log of logs) {
    if (log.topics[0]?.toLowerCase() !== COVERED_TOPIC) continue;
    if (log.topics[1]?.toLowerCase() !== id.toLowerCase() || !log.transactionHash) continue;
    const { args } = decodeEventLog({ abi: StakeVaultAbi, eventName: "Covered", data: log.data, topics: log.topics as [Hex, ...Hex[]] });
    found = { owed: args.owed, fromStake: args.fromStake, fromReserve: args.fromReserve, lenderLoss: args.lenderLoss, txHash: log.transactionHash };
  }
  return found;
}

/** A mirror `/contracts/results/{hash}` error message as a readable reason: the decoded custom error, or the text itself. */
export function revertReasonOf(errorMessage: string | null | undefined, abi: typeof StakeVaultAbi | typeof StakeVaultV2Abi = StakeVaultAbi): string | undefined {
  if (!errorMessage) return undefined;
  if (!/^0x[0-9a-fA-F]{8,}$/.test(errorMessage)) return errorMessage;
  try {
    const { errorName, args } = decodeErrorResult({ abi, data: errorMessage as Hex });
    return `${errorName}(${(args ?? []).map(String).join(", ")})`;
  } catch {
    return errorMessage;
  }
}

export function vaultStake(o: {
  address: Address;
  public: Pick<PublicClient, "readContract" | "waitForTransactionReceipt" | "getTransactionReceipt"> & Partial<Pick<PublicClient, "simulateContract" | "getBlock" | "getBlockNumber" | "getLogs">>;
  /** The clock (unix seconds) the mirror's staleness is measured against. */
  now?: () => number;
  /** The controller's wallet: it must carry a local (private-key) account, which signs every write. */
  wallet: WalletClient;
  minLock: bigint;
  /** The mirror node: the vault's `Covered` logs when no cover hash is on record, and revert reasons. */
  mirror: MirrorGet;
  /**
   * `StakeVaultV2` (governed mode): its USDC (for the operator's recapture allowance) and VerdictRegistry (a final
   * Pass shields the operator). Every V2 write is simulated first.
   */
  v2?: { usdc: Address; verdicts: Address };
}): StakePort {
  const { address } = o;
  const v2 = o.v2;
  const errorsAbi = v2 ? StakeVaultV2Abi : StakeVaultAbi;
  const clock = o.now ?? (() => Math.floor(Date.now() / 1000));
  const coveredEvent = StakeVaultAbi.find((x) => x.type === "event" && x.name === "Covered")!;

  /** The mirror's latest block time when the mirror answers and is at most `MIRROR_STALE_SEC` behind the clock. */
  async function freshMirrorTime(): Promise<number | undefined> {
    try {
      const { blocks } = await o.mirror<{ blocks: { timestamp: { to: string } }[] }>("/blocks?order=desc&limit=1");
      const latest = blocks[0];
      if (!latest) return undefined;
      const t = Number(latest.timestamp.to.split(".")[0]); // whole seconds: a float would round 0.999999999 up
      return clock() - t > MIRROR_STALE_SEC ? undefined : t;
    } catch {
      return undefined;
    }
  }

  function rpc() {
    const { getBlock, getBlockNumber, getLogs } = o.public;
    if (!getBlock || !getBlockNumber || !getLogs) throw new Error("the mirror node is unreachable or stale and this client cannot read blocks and logs from the JSON-RPC node");
    return { getBlock, getBlockNumber, getLogs };
  }

  /** The vault's last `Covered` log for `id` through the JSON-RPC node, newest ranges first, back to `since`. */
  async function rpcCoverEvent(id: Hex, since: number | undefined): Promise<(CoverSplit & { txHash: Hex }) | undefined> {
    const r = rpc();
    let to = await r.getBlockNumber();
    for (let i = 0; i < RPC_LOG_MAX_RANGES; i++) {
      const from = to >= RPC_LOG_RANGE - 1n ? to - (RPC_LOG_RANGE - 1n) : 0n;
      const logs = await r.getLogs({ address, event: coveredEvent, args: { id }, fromBlock: from, toBlock: to } as never);
      const found = lastCovered(logs as Log[], id);
      if (found) return found;
      if (from === 0n) return undefined;
      if (since !== undefined && Number((await r.getBlock({ blockNumber: from })).timestamp) < since) return undefined;
      to = from - 1n;
    }
    return undefined;
  }

  /** Best effort: the decoded revert of `txHash` from the mirror node (undefined when it has none yet). */
  async function revertReason(txHash: Hex): Promise<string | undefined> {
    try {
      const r = await o.mirror<{ error_message?: string | null }>(`/contracts/results/${txHash}`);
      return revertReasonOf(r.error_message, errorsAbi);
    } catch {
      return undefined;
    }
  }

  /**
   * Signs one vault call locally with its explicit gas limit, hands the hash to `onSigned`, broadcasts it raw and
   * waits for the receipt; a revert throws `VaultReverted` with the reason when the mirror has it.
   */
  /** V2: the decoded custom error when `fn(args)` would revert now, else undefined (a transport failure throws). */
  async function simulate(fn: string, args: readonly unknown[], gas: bigint): Promise<string | undefined> {
    if (!v2) return undefined;
    if (!o.public.simulateContract) throw new Error("vaultStake: StakeVaultV2 needs a client that can simulate");
    try {
      await o.public.simulateContract({ account: o.wallet.account!, address, abi: StakeVaultV2Abi, functionName: fn, args, gas } as never);
      return undefined;
    } catch (err) {
      if (!(err instanceof BaseError)) throw err;
      const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
      if (!(reverted instanceof ContractFunctionRevertedError)) throw err;
      return reverted.data?.errorName ?? reverted.reason ?? "UNKNOWN_REVERT";
    }
  }

  async function write(fn: "lock" | "release" | "cover" | "openChargeback" | "resolveChargeback", data: Hex, gas: bigint, cb: Pick<CoverOptions, "onSigned" | "onBroadcastEnded"> = {}): Promise<{ hash: Hex; logs: Log[] }> {
    const account = o.wallet.account;
    if (account?.type !== "local") throw new Error("vaultStake: the wallet needs a local account (privateKeyToAccount): a cover's hash must be known before it is broadcast");
    // One transaction at a time per key, from the nonce read to the receipt (relayerLock.ts).
    return withSignerTurn(account.address, async () => {
      const request = await o.wallet.prepareTransactionRequest({ account, chain: o.wallet.chain, to: address, data, gas });
      const serializedTransaction = await o.wallet.signTransaction({ ...request, chain: o.wallet.chain });
      const hash = keccak256(serializedTransaction);
      await cb.onSigned?.(hash);
      try {
        await o.wallet.sendRawTransaction({ serializedTransaction });
      } catch (err) {
        if (rejectedByRelay(err)) throw new BroadcastRejected(fn, hash, err.details || err.shortMessage);
        throw err;
      } finally {
        await cb.onBroadcastEnded?.();
      }
      const receipt = await o.public.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new VaultReverted(fn, hash, await revertReason(hash));
      return { hash, logs: receipt.logs };
    });
  }

  const port: StakePort = {
    minLock: o.minLock,
    version: v2 ? 2 : 1,

    async position(operator) {
      const at = { address, abi: StakeVaultAbi, args: [operator] } as const;
      const [stake, free, debt, locks] = await Promise.all([
        o.public.readContract({ ...at, functionName: "stakeOf" }),
        o.public.readContract({ ...at, functionName: "freeStakeOf" }),
        o.public.readContract({ ...at, functionName: "debtOf" }),
        o.public.readContract({ ...at, functionName: "lockCountOf" }),
      ]);
      if (!v2) return { stake, free, debt, locks: Number(locks) };
      const [frozen, allowance, [amount, availableAt]] = await Promise.all([
        o.public.readContract({ address, abi: StakeVaultV2Abi, functionName: "frozenOf", args: [operator] }),
        o.public.readContract({ address: v2.usdc, abi: erc20Abi, functionName: "allowance", args: [operator, address] }),
        o.public.readContract({ address, abi: StakeVaultV2Abi, functionName: "withdrawRequestOf", args: [operator] }),
      ]);
      return { stake, free, debt, locks: Number(locks), frozen, allowance, ...(availableAt !== 0n ? { withdrawRequest: { amount, availableAt } } : {}) };
    },

    async lockOf(receivableId) {
      const [operator, amount] = await o.public.readContract({ address, abi: StakeVaultAbi, functionName: "lockOf", args: [receivableId] });
      return operator === zeroAddress ? undefined : { operator, amount };
    },

    async lock(receivableId, operator, amountUsdc) {
      const existing = await port.lockOf(receivableId);
      if (existing) return v2 ? { amount: existing.amount } : {};
      // V2 sizes the lock itself (min(free stake, funded)); what is sent is only the minimum it may lock.
      const args = [receivableId, operator, v2 ? o.minLock : amountUsdc] as const;
      const refused = await simulate("lock", args, LOCK_GAS);
      if (refused) throw new VaultRefused("lock", refused);
      const data = encodeFunctionData({ abi: StakeVaultAbi, functionName: "lock", args });
      const sent = await write("lock", data, LOCK_GAS);
      if (!v2) return { txHash: sent.hash };
      // What the vault locked is its own choice: read from its Locked event (the lock record only as a fallback).
      const amount = lockedAmount(sent.logs, receivableId) ?? (await port.lockOf(receivableId))?.amount;
      return { txHash: sent.hash, ...(amount !== undefined ? { amount } : {}) };
    },

    async release(receivableId) {
      if (!(await port.lockOf(receivableId))) return {};
      const refused = await simulate("release", [receivableId], RELEASE_GAS);
      if (refused) throw new VaultRefused("release", refused);
      const data = encodeFunctionData({ abi: StakeVaultAbi, functionName: "release", args: [receivableId] });
      return { txHash: (await write("release", data, RELEASE_GAS)).hash };
    },

    async preview(receivableId) {
      const [owed, fromStake, fromReserve, lenderLoss] = await o.public.readContract({ address, abi: StakeVaultAbi, functionName: "previewCover", args: [receivableId] });
      return { owed, fromStake, fromReserve, lenderLoss };
    },

    /**
     * For a job with no cover hash on record. Decides from the chain: when nothing is owed any more, or the job's lock
     * was emptied, a cover may have run before the hash was kept, so the receivable's last `Covered` event (mirror
     * logs after `since`) is returned instead of covering again. Nothing owed and no event is `CoverEventMissing`;
     * owed with nothing to pay is `NothingToPay` (the vault would revert). A split never comes from `previewCover`.
     */
    async cover(receivableId, opts = {}) {
      const lock = await port.lockOf(receivableId);
      if (!lock) throw new Error(`no stake lock for ${receivableId}: the vault covers only registered jobs`);
      const now = await port.preview(receivableId);
      if (now.owed === 0n || lock.amount === 0n) {
        const prior = await port.coverEvent(receivableId, opts.since);
        if (prior) return prior;
        if (now.owed === 0n) throw new CoverEventMissing(receivableId);
      }
      if (now.fromStake + now.fromReserve === 0n) {
        if (v2 && (await o.public.readContract({ address: v2.verdicts, abi: VerdictRegistryAbi, functionName: "finalOutcome", args: [receivableId] })) === 1) {
          // A final Pass with nothing to pay: the cover only frees the operator's stake and the id stays uncovered.
          if (lock.amount > 0n && !(await simulate("cover", [receivableId], COVER_GAS))) {
            await write("cover", encodeFunctionData({ abi: StakeVaultAbi, functionName: "cover", args: [receivableId] }), COVER_GAS);
          }
          throw new CoverNotYet(receivableId, "PASS_NOTHING_TO_PAY");
        }
        throw new NothingToPay(receivableId, now.owed);
      }
      const refused = await simulate("cover", [receivableId], COVER_GAS);
      if (refused) throw new CoverNotYet(receivableId, refused);
      const data = encodeFunctionData({ abi: StakeVaultAbi, functionName: "cover", args: [receivableId] });
      const sent = await write("cover", data, COVER_GAS, opts);
      const split = lastCovered(sent.logs, receivableId);
      if (!split) throw new CoverEventMissing(receivableId);
      return { ...split, txHash: sent.hash };
    },

    async coverEvent(receivableId, since) {
      if ((await freshMirrorTime()) !== undefined) {
        try {
          const after = since !== undefined ? `${since}.000000000` : undefined;
          const { logs } = await mirrorContractLogs(o.mirror, address, { ...(after ? { after } : {}), keep: (l) => l.topics[0]?.toLowerCase() === COVERED_TOPIC });
          return lastCovered(logs, receivableId);
        } catch {
          // the mirror failed between the two reads: the JSON-RPC node answers instead
        }
      }
      return rpcCoverEvent(receivableId, since);
    },

    async mirrorBlockTime() {
      const fresh = await freshMirrorTime();
      if (fresh !== undefined) return fresh;
      const { getBlock } = rpc();
      return Number((await getBlock({ blockTag: "latest" })).timestamp);
    },

    async coverOutcome(receivableId, txHash) {
      let receipt: Awaited<ReturnType<typeof o.public.getTransactionReceipt>>;
      try {
        receipt = await o.public.getTransactionReceipt({ hash: txHash });
      } catch (err) {
        if (err instanceof TransactionReceiptNotFoundError) return { status: "pending" };
        throw err;
      }
      if (receipt.status !== "success") {
        const reason = await revertReason(txHash);
        return reason ? { status: "reverted", reason } : { status: "reverted" };
      }
      const split = lastCovered(receipt.logs, receivableId);
      if (!split) throw new CoverEventMissing(receivableId);
      return { status: "success", split: { ...split, txHash } };
    },
  };
  if (!v2) return port;

  port.paused = () => o.public.readContract({ address, abi: StakeVaultV2Abi, functionName: "paused" });
  port.chargebackOf = async (receivableId) => {
    const [operator, open, claimed, frozen] = await o.public.readContract({ address, abi: StakeVaultV2Abi, functionName: "chargebackOf", args: [receivableId] });
    return operator === zeroAddress ? undefined : { operator, open, claimed, frozen };
  };
  const chargeback = async (fn: "openChargeback" | "resolveChargeback", notice: ChargebackNotice, sigs: readonly Hex[], done: (c: ChargebackRecord | undefined) => boolean) => {
    if (done(await port.chargebackOf!(notice.id))) return {};
    const args = [notice, sigs] as const;
    const gas = fn === "openChargeback" ? OPEN_CHARGEBACK_GAS : CHARGEBACK_GAS;
    const refused = await simulate(fn, args, gas);
    if (refused) throw new VaultRefused(fn, refused);
    try {
      return { txHash: (await write(fn, encodeFunctionData({ abi: StakeVaultV2Abi, functionName: fn, args }), gas)).hash };
    } catch (err) {
      if (done(await port.chargebackOf!(notice.id).catch(() => undefined))) return {};
      throw err;
    }
  };
  port.chargebackResolved = async (receivableId) => {
    const { logs } = await mirrorContractLogs(o.mirror, address, { keep: (l) => l.topics[0]?.toLowerCase() === RESOLVED_TOPIC && l.topics[1]?.toLowerCase() === receivableId.toLowerCase() });
    const log = logs.at(-1);
    if (!log?.transactionHash) return undefined;
    const { args } = decodeEventLog({ abi: StakeVaultV2Abi, eventName: "ChargebackResolved", data: log.data, topics: log.topics as [Hex, ...Hex[]] });
    return { lost: args.lost, slashed: args.slashed, shortfall: args.shortfall, txHash: log.transactionHash };
  };
  port.openChargeback = (notice, sigs) => chargeback("openChargeback", notice, sigs, (c) => c !== undefined);
  port.resolveChargeback = (notice, sigs) => chargeback("resolveChargeback", notice, sigs, (c) => c !== undefined && !c.open);
  return port;
}

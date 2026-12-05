/**
 * The card service's way into the on-chain `StakeVault` (`contracts/src/core/StakeVault.sol`): operator stake locked
 * against each financed job receivable, and the vault's own loss cover (stake, then the capped reserve, paid to the
 * lenders through the `RepaymentRouter`). `vaultStake` is the viem implementation; the service is the vault's
 * controller. Every write reads the chain first, so repeating one after a crash or a lost response is safe.
 */
import { mirrorContractLogs, type MirrorGet } from "@casheth/aqua";
import { StakeVaultAbi } from "@casheth/shared";
import { decodeEventLog, encodeEventTopics, zeroAddress, type Address, type Hex, type Log, type PublicClient, type WalletClient } from "viem";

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

export type CoverSplit = { owed: bigint; fromStake: bigint; fromReserve: bigint; lenderLoss: bigint };
export type StakePosition = { stake: bigint; free: bigint; debt: bigint; locks: number };

export interface StakePort {
  /** `StakeVault.MIN_LOCK`: the smallest lock, in USDC base units. */
  readonly minLock: bigint;
  /** Free stake, total stake, debt and open lock count of an operator. Reads only. */
  position(operator: Address): Promise<StakePosition>;
  /** The lock for a receivable, or undefined. Reads only. */
  lockOf(receivableId: Hex): Promise<{ operator: Address; amount: bigint } | undefined>;
  /** Locks stake for a financed receivable. A lock that already exists for this id is success, not an error. */
  lock(receivableId: Hex, operator: Address, amountUsdc: bigint): Promise<{ txHash?: Hex }>;
  /** Frees the lock. No lock is success. */
  release(receivableId: Hex): Promise<{ txHash?: Hex }>;
  /** Runs the vault's cover. Returns the split from the `Covered` event of the transaction. */
  cover(receivableId: Hex): Promise<CoverSplit & { txHash: Hex }>;
  /** What a cover would pay now (`previewCover`). Reads only. */
  preview(receivableId: Hex): Promise<CoverSplit>;
}

export type StakeRefusal = "OPERATOR_HAS_DEBT" | "OPERATOR_NO_FREE_STAKE" | "OPERATOR_LOCK_LIMIT";

/** Why the vault would refuse this operator a new lock (debt, free stake below `minLock`, the lock limit), or undefined. */
export function stakeRefusal(p: StakePosition, minLock: bigint): StakeRefusal | undefined {
  if (p.debt > 0n) return "OPERATOR_HAS_DEBT";
  if (p.free < minLock) return "OPERATOR_NO_FREE_STAKE";
  if (p.locks >= MAX_LOCKS_PER_OPERATOR) return "OPERATOR_LOCK_LIMIT";
  return undefined;
}

/** The operator cannot take a new lock (read from the vault before sending anything). */
export class StakeRefused extends Error {
  constructor(readonly code: StakeRefusal) {
    super(`stake lock refused: ${code}`);
    this.name = "StakeRefused";
  }
}

/** A vault write was mined and reverted. */
export class VaultReverted extends Error {
  constructor(
    readonly fn: string,
    readonly txHash: Hex,
  ) {
    super(`StakeVault.${fn} reverted in ${txHash}`);
    this.name = "VaultReverted";
  }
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

/** The split of the last `Covered` event for `id` among `logs` (the vault's own), with its transaction. */
function lastCovered(logs: Log[], vault: Address, id: Hex): (CoverSplit & { txHash: Hex }) | undefined {
  let found: (CoverSplit & { txHash: Hex }) | undefined;
  for (const log of logs) {
    if (log.address.toLowerCase() !== vault.toLowerCase() || log.topics[0]?.toLowerCase() !== COVERED_TOPIC) continue;
    if (log.topics[1]?.toLowerCase() !== id.toLowerCase() || !log.transactionHash) continue;
    const { args } = decodeEventLog({ abi: StakeVaultAbi, eventName: "Covered", data: log.data, topics: log.topics as [Hex, ...Hex[]] });
    found = { owed: args.owed, fromStake: args.fromStake, fromReserve: args.fromReserve, lenderLoss: args.lenderLoss, txHash: log.transactionHash };
  }
  return found;
}

export function vaultStake(o: {
  address: Address;
  public: Pick<PublicClient, "readContract" | "waitForTransactionReceipt">;
  /** The controller's wallet: it must carry the account that signs. */
  wallet: WalletClient;
  minLock: bigint;
  /** The mirror node, for the vault's `Covered` logs when a cover's response was lost. */
  mirror: MirrorGet;
}): StakePort {
  const { address } = o;
  const read = <T>(functionName: string, args: readonly unknown[]): Promise<T> =>
    o.public.readContract({ address, abi: StakeVaultAbi, functionName, args } as never) as Promise<T>;

  /** Sends one vault call with its explicit gas limit and waits for the receipt; a revert throws `VaultReverted`. */
  async function write(functionName: "lock" | "release" | "cover", args: readonly unknown[], gas: bigint) {
    const account = o.wallet.account;
    if (!account) throw new Error("vaultStake: the wallet client has no account");
    const hash = await o.wallet.writeContract({ address, abi: StakeVaultAbi, functionName, args, gas, account, chain: o.wallet.chain } as never);
    const receipt = await o.public.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new VaultReverted(functionName, hash);
    return { hash, logs: receipt.logs as Log[] };
  }

  const port: StakePort = {
    minLock: o.minLock,

    async position(operator) {
      const [stake, free, debt, locks] = await Promise.all([
        read<bigint>("stakeOf", [operator]),
        read<bigint>("freeStakeOf", [operator]),
        read<bigint>("debtOf", [operator]),
        read<bigint>("lockCountOf", [operator]),
      ]);
      return { stake, free, debt, locks: Number(locks) };
    },

    async lockOf(receivableId) {
      const [operator, amount] = await read<readonly [Address, bigint]>("lockOf", [receivableId]);
      return operator === zeroAddress ? undefined : { operator, amount };
    },

    async lock(receivableId, operator, amountUsdc) {
      if (await port.lockOf(receivableId)) return {};
      return { txHash: (await write("lock", [receivableId, operator, amountUsdc], LOCK_GAS)).hash };
    },

    async release(receivableId) {
      if (!(await port.lockOf(receivableId))) return {};
      return { txHash: (await write("release", [receivableId], RELEASE_GAS)).hash };
    },

    async preview(receivableId) {
      const [owed, fromStake, fromReserve, lenderLoss] = await read<readonly [bigint, bigint, bigint, bigint]>("previewCover", [receivableId]);
      return { owed, fromStake, fromReserve, lenderLoss };
    },

    /**
     * Decides from the chain: a cover whose response was lost left the lenders whole (nothing owed) or the job's lock
     * emptied, so then the receivable's last `Covered` event is returned instead of covering again. Nothing owed and
     * no event is `CoverEventMissing`; owed with nothing to pay is `NothingToPay` (the vault would revert).
     */
    async cover(receivableId) {
      const lock = await port.lockOf(receivableId);
      if (!lock) throw new Error(`no stake lock for ${receivableId}: the vault covers only registered jobs`);
      const now = await port.preview(receivableId);
      if (now.owed === 0n || lock.amount === 0n) {
        const { logs } = await mirrorContractLogs(o.mirror, address, { keep: (l) => l.topics[0]?.toLowerCase() === COVERED_TOPIC });
        const prior = lastCovered(logs, address, receivableId);
        if (prior) return prior;
        if (now.owed === 0n) throw new CoverEventMissing(receivableId);
      }
      if (now.fromStake + now.fromReserve === 0n) throw new NothingToPay(receivableId, now.owed);
      const sent = await write("cover", [receivableId], COVER_GAS);
      const split = lastCovered(sent.logs, address, receivableId);
      if (!split) throw new CoverEventMissing(receivableId);
      return { ...split, txHash: sent.hash };
    },
  };
  return port;
}

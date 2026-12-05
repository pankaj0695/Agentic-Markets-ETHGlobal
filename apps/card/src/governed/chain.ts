/**
 * What the governed-mode chain ports share: one relayer account signs every write locally with an explicit gas limit
 * (Hedera's estimate is unreliable around HTS calls), each write is simulated first so a contract refusal is known,
 * decoded, before anything is sent, and a mined revert carries the decoded custom error when the mirror node has it.
 */
import type { MirrorGet } from "@casheth/aqua";
import { withSignerTurn } from "../relayerLock.js";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  encodeFunctionData,
  keccak256,
  type Abi,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type WalletClient,
} from "viem";

/** Any call that moves HTS USDC or approves it. */
export const HTS_GAS = 3_000_000n;
/** Every other write. */
export const CALL_GAS = 1_000_000n;

/** The simulation of a write reverted: nothing was sent. `reason` is the custom error's name, `detail` with its arguments. */
export class ContractRefused extends Error {
  constructor(
    readonly contract: string,
    readonly fn: string,
    readonly reason: string,
    readonly detail: string = reason,
  ) {
    super(`${contract}.${fn} refused: ${detail}`);
    this.name = "ContractRefused";
  }
}

/** A write was mined and reverted; `reason` is the decoded custom error (or the mirror's text) when known. */
export class ContractReverted extends Error {
  constructor(
    readonly contract: string,
    readonly fn: string,
    readonly txHash: Hex,
    readonly reason?: string,
  ) {
    super(`${contract}.${fn} reverted in ${txHash}${reason ? `: ${reason}` : ""}`);
    this.name = "ContractReverted";
  }
}

/** The custom error's name of a refusal (`ContractRefused`) or a mined revert (`ContractReverted`), else undefined. */
export function refusalName(err: unknown): string | undefined {
  if (err instanceof ContractRefused) return err.reason;
  if (err instanceof ContractReverted) return err.reason?.replace(/\(.*$/, "");
  return undefined;
}

export type ChainClients = {
  public: Pick<PublicClient, "readContract" | "simulateContract" | "waitForTransactionReceipt" | "getTransactionReceipt">;
  /** The relayer's wallet: it must carry a local (private-key) account. */
  wallet: WalletClient;
  /** The mirror node, for the decoded reason of a mined revert. */
  mirror?: MirrorGet;
};

/** A mirror `/contracts/results/{hash}` error message decoded against `abi`, or the text itself. */
export function decodeRevertMessage(abi: Abi, message: string | null | undefined): string | undefined {
  if (!message) return undefined;
  if (!/^0x[0-9a-fA-F]{8,}$/.test(message)) return message;
  try {
    const { errorName, args } = decodeErrorResult({ abi, data: message as Hex });
    return `${errorName}(${(args ?? []).map(String).join(", ")})`;
  } catch {
    return message;
  }
}

/** The decoded custom error of a failed simulation, or undefined when the failure was not a revert. */
export function simulatedRevert(err: unknown): { name: string; detail: string } | undefined {
  if (!(err instanceof BaseError)) return undefined;
  const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(reverted instanceof ContractFunctionRevertedError)) return undefined;
  const name = reverted.data?.errorName ?? reverted.reason ?? "UNKNOWN_REVERT";
  const args = reverted.data?.args ?? [];
  return { name, detail: `${name}(${args.map(String).join(", ")})` };
}

export type WriteRequest = {
  contract: string;
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
  gas: bigint;
  /** Receives the signed transaction's hash before it is broadcast (write-ahead). */
  onSigned?(txHash: Hex): void | Promise<void>;
};

/** Simulates, signs locally with the explicit gas limit, broadcasts raw and waits for the receipt. */
export function contractWriter(c: ChainClients) {
  async function revertReason(abi: Abi, txHash: Hex): Promise<string | undefined> {
    if (!c.mirror) return undefined;
    try {
      const r = await c.mirror<{ error_message?: string | null }>(`/contracts/results/${txHash}`);
      return decodeRevertMessage(abi, r.error_message);
    } catch {
      return undefined;
    }
  }

  return async function send(w: WriteRequest): Promise<{ hash: Hex; logs: Log[] }> {
    const account = c.wallet.account;
    if (account?.type !== "local") throw new Error("governed mode: the relayer wallet needs a local account (privateKeyToAccount)");
    try {
      await c.public.simulateContract({ account, address: w.address, abi: w.abi, functionName: w.functionName, args: w.args, gas: w.gas } as never);
    } catch (err) {
      const r = simulatedRevert(err);
      if (r) throw new ContractRefused(w.contract, w.functionName, r.name, r.detail);
      throw err;
    }
    const data = encodeFunctionData({ abi: w.abi, functionName: w.functionName, args: w.args } as never);
    // One transaction at a time per key, from the nonce read to the receipt (relayerLock.ts).
    const receipt = await withSignerTurn(account.address, async () => {
      const request = await c.wallet.prepareTransactionRequest({ account, chain: c.wallet.chain, to: w.address, data, gas: w.gas });
      const serializedTransaction = await c.wallet.signTransaction({ ...request, chain: c.wallet.chain } as never);
      const hash = keccak256(serializedTransaction);
      await w.onSigned?.(hash);
      await c.wallet.sendRawTransaction({ serializedTransaction });
      return c.public.waitForTransactionReceipt({ hash });
    });
    const hash = receipt.transactionHash;
    if (receipt.status !== "success") throw new ContractReverted(w.contract, w.functionName, hash, await revertReason(w.abi, hash));
    return { hash, logs: receipt.logs };
  };
}

export type Send = ReturnType<typeof contractWriter>;

/**
 * The owner's one-time USDC allowance from the treasury account to `CredEthTopUp`: an exact amount (never max), set
 * by a request-and-approve meta-transaction the owner signs and the broadcaster submits. That allowance is the total
 * the officer can ever move through the top-up contract.
 */
import { GUARD_CONTROLLER_FUNCTION_SELECTORS as GC, GuardController, MetaTransactionSigner, TxAction, type MetaTransaction } from "@bloxchain/sdk";
import { encodeAbiParameters, erc20Abi, parseAbiParameters, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { OP_USDC_APPROVE, USDC_APPROVE_SELECTOR, operationType } from "./batches.js";
import { chain } from "./clients.js";
import { META_TTL_SEC, signNewMetaTx } from "./metatx.js";
import type { Unsigned } from "./review.js";

export const APPROVE_GAS = 100_000n;

export const approveParams = (spender: Address, amount: bigint): Hex =>
  encodeAbiParameters(parseAbiParameters("address, uint256"), [spender, amount]);

export type AllowanceTarget = { publicClient: PublicClient; account: Address; usdc: Address; topUp: Address };

const MAX_UINT256 = (1n << 256n) - 1n;

function checkAmount(amount: bigint): void {
  if (amount <= 0n) throw new Error("allowance must be positive");
  if (amount === MAX_UINT256) throw new Error("refusing an unlimited allowance: approve an exact amount");
}

/** Script path: the owner's key signs. */
export function signUsdcApproval(t: AllowanceTarget, owner: WalletClient, amount: bigint): Promise<MetaTransaction> {
  checkAmount(amount);
  return signNewMetaTx({
    publicClient: t.publicClient,
    signer: owner,
    account: t.account,
    handlerSelector: GC.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: t.usdc,
    gasLimit: APPROVE_GAS,
    operationType: operationType(OP_USDC_APPROVE),
    executionSelector: USDC_APPROVE_SELECTOR,
    executionParams: approveParams(t.topUp, amount),
  });
}

/** Browser path: the unsigned meta-transaction and typed data for the passkey vault to sign. */
export async function buildUsdcApproval(t: AllowanceTarget, owner: Address, amount: bigint): Promise<Unsigned> {
  checkAmount(amount);
  const gc = new GuardController(t.publicClient, undefined, t.account, chain, owner);
  const params = await gc.createMetaTxParams(t.account, GC.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, TxAction.SIGN_META_REQUEST_AND_APPROVE, META_TTL_SEC, 0n, owner);
  const unsigned = await gc.generateUnsignedMetaTransactionForNew(
    owner,
    t.usdc,
    0n,
    APPROVE_GAS,
    operationType(OP_USDC_APPROVE),
    USDC_APPROVE_SELECTOR,
    approveParams(t.topUp, amount),
    params,
  );
  const typedData = await new MetaTransactionSigner(t.publicClient, undefined, t.account, chain).buildTypedData(unsigned);
  return { unsigned, typedData };
}

export async function readAllowance(t: AllowanceTarget): Promise<{ allowance: bigint; balance: bigint }> {
  const [allowance, balance] = await Promise.all([
    t.publicClient.readContract({ address: t.usdc, abi: erc20Abi, functionName: "allowance", args: [t.account, t.topUp] }),
    t.publicClient.readContract({ address: t.usdc, abi: erc20Abi, functionName: "balanceOf", args: [t.account] }),
  ]);
  return { allowance, balance };
}

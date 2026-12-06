/**
 * The officer's two ways to move USDC out of the treasury, both into `CredEthTopUp` only:
 *
 * - instant (<= SMALL_CAP, DAILY_CAP a day): the officer signs a request-and-approve meta-transaction for
 *   `topUpInstant(amount, ref)` and the broadcaster submits it (the bridge's `POST /meta/submit`);
 * - reviewed (<= LARGE_CAP): the officer calls `executeWithTimeLock` for `topUpReviewed(amount, ref)` itself; the
 *   request waits for the owner, who approves or cancels it with a meta-transaction (review.ts).
 *
 * The officer's key signs; it never holds the broadcaster's key, and its role has no other selector.
 */
import { GUARD_CONTROLLER_FUNCTION_SELECTORS as GC, GuardController, TxAction, TxStatus, txIdFromReceipt, type MetaTransaction } from "@bloxchain/sdk";
import { encodeAbiParameters, parseAbiParameters, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { OP_TOPUP_INSTANT, OP_TOPUP_REVIEWED, TOPUP_INSTANT_SELECTOR, TOPUP_REVIEWED_SELECTOR, operationType } from "./batches.js";
import { chain } from "./clients.js";
import { confirmInner, signNewMetaTx } from "./metatx.js";

/** Gas for the inner `topUp*` call (a SafeERC20 transferFrom plus two storage writes and an event). */
export const TOPUP_GAS = 200_000n;

/** `abi.encode(amount, ref)`: the execution params of both top-up selectors (arguments only). */
export function topUpParams(amount: bigint, ref: Hex): Hex {
  if (amount <= 0n) throw new Error("top-up amount must be positive");
  if (!/^0x[0-9a-fA-F]{64}$/.test(ref)) throw new Error("top-up ref must be bytes32");
  return encodeAbiParameters(parseAbiParameters("uint256, bytes32"), [amount, ref]);
}

export type OfficerTreasury = {
  publicClient: PublicClient;
  /** The officer's Base Sepolia wallet (`TREASURY_OFFICER_KEY`). */
  officer: WalletClient;
  account: Address;
  topUp: Address;
};

/** Signs (does not submit) an instant top-up; the broadcaster submits it. */
export function signInstantTopUp(t: OfficerTreasury, amount: bigint, ref: Hex): Promise<MetaTransaction> {
  return signNewMetaTx({
    publicClient: t.publicClient,
    signer: t.officer,
    account: t.account,
    handlerSelector: GC.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: t.topUp,
    gasLimit: TOPUP_GAS,
    operationType: operationType(OP_TOPUP_INSTANT),
    executionSelector: TOPUP_INSTANT_SELECTOR,
    executionParams: topUpParams(amount, ref),
  });
}

export type InstantResult = { hash: Hex; txId?: string };

/** Signs an instant top-up and hands it to `submit` (the bridge, or `submitSigned` with the broadcaster's wallet). */
export async function requestInstantTopUp(
  t: OfficerTreasury,
  amount: bigint,
  ref: Hex,
  submit: (signed: MetaTransaction) => Promise<InstantResult>,
): Promise<InstantResult> {
  return submit(await signInstantTopUp(t, amount, ref));
}

export type ReviewedResult = { hash: Hex; txId: bigint; releaseTime?: bigint };

/** The officer requests a time-locked `topUpReviewed`; the owner reviews it. Returns the pending tx id. */
export async function requestReviewedTopUp(t: OfficerTreasury, amount: bigint, ref: Hex): Promise<ReviewedResult> {
  const from = t.officer.account?.address;
  if (!from) throw new Error("the officer wallet has no account");
  const gc = new GuardController(t.publicClient, t.officer, t.account, chain);
  const tx = await gc.executeWithTimeLock(
    t.topUp,
    0n,
    TOPUP_REVIEWED_SELECTOR,
    topUpParams(amount, ref),
    TOPUP_GAS,
    operationType(OP_TOPUP_REVIEWED),
    { from },
  );
  const receipt = await tx.wait();
  confirmInner(receipt, t.account, TxStatus.PENDING);
  const txId = txIdFromReceipt(receipt, { address: t.account });
  if (txId === undefined) throw new Error(`no TransactionEvent in ${tx.hash}: cannot tell the pending tx id`);
  return { hash: tx.hash, txId };
}

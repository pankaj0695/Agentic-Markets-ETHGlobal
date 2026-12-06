/**
 * The reconciliation's reads (`ReconcileReads`) over a viem public client and the Stripe port, for the service and for
 * `pnpm card:reconcile`: per mode, only the parts that exist (governed: the SettlementVault, StakeVaultV2, HoldAttestor
 * and VerdictRegistry; vault: the StakeVault; ledger: neither). Reads only.
 */
import { HoldAttestorAbi, RepaymentRouterAbi, SettlementVaultAbi, StakeVaultAbi, VerdictRegistryAbi } from "@credeth/shared";
import { erc20Abi, TransactionReceiptNotFoundError, type Address, type PublicClient } from "viem";
import { settledSplit } from "./governed/settlement.js";
import type { ReconcileReads } from "./reconcile.js";
import type { StripePort } from "./stripe.js";

export function reconcileReads(o: {
  mode: ReconcileReads["mode"];
  public: Pick<PublicClient, "readContract" | "getTransactionReceipt">;
  router: Address;
  usdc?: Address;
  stakeVault?: Address;
  settlementVault?: Address;
  holdAttestor?: Address;
  verdictRegistry?: Address;
  stripe: Pick<StripePort, "received">;
}): ReconcileReads {
  const pc = o.public;
  const reads: ReconcileReads = {
    mode: o.mode,
    lenderDue: (id) => pc.readContract({ address: o.router, abi: RepaymentRouterAbi, functionName: "lenderDue", args: [id] }),
    stripeReceived: (pi) => o.stripe.received(pi),
  };
  const { usdc, stakeVault, settlementVault: sv, holdAttestor, verdictRegistry } = o;
  if (stakeVault && usdc && o.mode !== "ledger") {
    reads.stake = async () => {
      const [vaultBalance, reserve] = await Promise.all([
        pc.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [stakeVault] }),
        pc.readContract({ address: stakeVault, abi: StakeVaultAbi, functionName: "reserve" }),
      ]);
      return { vaultBalance, reserve };
    };
  }
  if (o.mode !== "governed") return reads;
  if (sv) {
    const at = { address: sv, abi: SettlementVaultAbi } as const;
    reads.float = async () => {
      const [available, outstanding, revenue, maxOutstanding] = await Promise.all([
        pc.readContract({ ...at, functionName: "available" }),
        pc.readContract({ ...at, functionName: "outstanding" }),
        pc.readContract({ ...at, functionName: "revenue" }),
        pc.readContract({ ...at, functionName: "maxOutstanding" }),
      ]);
      return { available, outstanding, revenue, maxOutstanding };
    };
    reads.isSettled = (id) => pc.readContract({ ...at, functionName: "settled", args: [id] });
    reads.settledIn = async (hash, id) => {
      try {
        const receipt = await pc.getTransactionReceipt({ hash });
        return receipt.status === "success" ? settledSplit(receipt.logs, id) : undefined;
      } catch (err) {
        if (err instanceof TransactionReceiptNotFoundError) return undefined;
        throw err;
      }
    };
  }
  if (holdAttestor) reads.holdsOpenTotal = () => pc.readContract({ address: holdAttestor, abi: HoldAttestorAbi, functionName: "openTotal" });
  if (verdictRegistry) reads.verdictOutcome = async (id) => Number(await pc.readContract({ address: verdictRegistry, abi: VerdictRegistryAbi, functionName: "outcomeOf", args: [id] }));
  return reads;
}

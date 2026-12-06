/**
 * `VerdictPort`: the card service's way into `VerdictRegistry` (`contracts/src/card/VerdictRegistry.sol`): evaluator
 * verdicts, the relayer's dispute (it posts the bond after an exact approval), arbiter rulings, expiry of an unruled
 * dispute and the claim of the relayer's credited bonds. Every write reads the verdict first and, on failure, again.
 */
import { VerdictRegistryAbi } from "@credeth/shared";
import type { Verdict } from "@credeth/shared";
import { erc20Abi, type Address, type Hex } from "viem";
import { CALL_GAS, HTS_GAS, contractWriter, type ChainClients } from "./chain.js";

/** `VerdictRegistry.Status`. */
export const VERDICT_STATUS = ["none", "pending", "disputed", "final"] as const;
export type VerdictStatusName = (typeof VERDICT_STATUS)[number];
export const PASS = 1;
export const FAIL = 2;

export type VerdictState = {
  status: VerdictStatusName;
  /** The current stored outcome (0 when there is no verdict). */
  outcome: number;
  /** The outcome once Final, else 0. */
  finalOutcome: number;
  specHash: Hex;
  deliverableHash: Hex;
  issuedAt: number;
  submittedAt: number;
  challenger: Address;
  disputedAt: number;
  resolved: boolean;
  /** `DISPUTE_WINDOW` and `RULING_TIMEOUT`, in seconds. */
  window: number;
  timeout: number;
};

export type VerdictParams = { window: number; timeout: number; bond: bigint; usdc: Address };

export interface VerdictPort {
  readonly address: Address;
  /** The registry's immutables (read once). */
  params(): Promise<VerdictParams>;
  status(id: Hex): Promise<VerdictState>;
  /** Submits an evaluator quorum's verdict; a verdict already on chain for the id is success. */
  submit(v: Verdict, sigs: readonly Hex[]): Promise<{ txHash?: Hex }>;
  /** Disputes as the relayer (`CUSTOMER_RELAY`), approving exactly the bond first; an existing dispute is success. */
  dispute(id: Hex): Promise<{ txHash?: Hex; approveTx?: Hex }>;
  /** Submits an arbiter quorum's ruling; a resolved dispute is success. */
  resolve(id: Hex, outcome: number, sigs: readonly Hex[]): Promise<{ txHash?: Hex }>;
  /** Closes a dispute left unruled past `RULING_TIMEOUT` (credits the bond back); already closed is success. */
  expire(id: Hex): Promise<{ txHash?: Hex }>;
  /** The bonds credited to the relayer and not claimed yet. */
  claimable(): Promise<bigint>;
  /** Claims the relayer's credited bonds; nothing credited is success with no transaction. */
  claim(): Promise<{ txHash?: Hex; amount: bigint }>;
}

export function verdictRegistry(o: ChainClients & { address: Address }): VerdictPort {
  const send = contractWriter(o);
  const at = { address: o.address, abi: VerdictRegistryAbi } as const;
  const relayer = (): Address => {
    const a = o.wallet.account;
    if (!a) throw new Error("governed mode: the relayer wallet has no account");
    return a.address;
  };
  let params: Promise<VerdictParams> | undefined;

  const port: VerdictPort = {
    address: o.address,

    params() {
      params ??= Promise.all([
        o.public.readContract({ ...at, functionName: "DISPUTE_WINDOW" }),
        o.public.readContract({ ...at, functionName: "RULING_TIMEOUT" }),
        o.public.readContract({ ...at, functionName: "DISPUTE_BOND" }),
        o.public.readContract({ ...at, functionName: "USDC" }),
      ]).then(([w, t, bond, usdc]) => ({ window: Number(w), timeout: Number(t), bond, usdc }));
      params.catch(() => {
        params = undefined;
      });
      return params;
    },

    async status(id) {
      const [{ window, timeout }, r, [status, outcome]] = await Promise.all([
        port.params(),
        o.public.readContract({ ...at, functionName: "verdictOf", args: [id] }),
        o.public.readContract({ ...at, functionName: "statusOf", args: [id] }),
      ]);
      const name = VERDICT_STATUS[Number(status)] ?? "none";
      return {
        status: name,
        outcome: Number(outcome),
        finalOutcome: name === "final" ? Number(outcome) : 0,
        specHash: r.specHash,
        deliverableHash: r.deliverableHash,
        issuedAt: Number(r.issuedAt),
        submittedAt: Number(r.submittedAt),
        challenger: r.challenger,
        disputedAt: Number(r.disputedAt),
        resolved: r.resolved,
        window,
        timeout,
      };
    },

    async submit(v, sigs) {
      const done = async () => (await port.status(v.id)).submittedAt !== 0;
      if (await done()) return {};
      try {
        const sent = await send({ contract: "VerdictRegistry", ...at, functionName: "submit", args: [v, sigs], gas: CALL_GAS });
        return { txHash: sent.hash };
      } catch (err) {
        if (await done().catch(() => false)) return {};
        throw err;
      }
    },

    async dispute(id) {
      const done = async () => (await port.status(id)).disputedAt !== 0;
      if (await done()) return {};
      const { bond, usdc } = await port.params();
      const out: { txHash?: Hex; approveTx?: Hex } = {};
      const allowance = await o.public.readContract({ address: usdc, abi: erc20Abi, functionName: "allowance", args: [relayer(), o.address] });
      if (allowance < bond) {
        // Exact, never more: the registry pulls exactly the bond.
        out.approveTx = (await send({ contract: "USDC", address: usdc, abi: erc20Abi, functionName: "approve", args: [o.address, bond], gas: HTS_GAS })).hash;
      }
      try {
        out.txHash = (await send({ contract: "VerdictRegistry", ...at, functionName: "dispute", args: [id], gas: HTS_GAS })).hash;
        return out;
      } catch (err) {
        if (await done().catch(() => false)) return out;
        throw err;
      }
    },

    async resolve(id, outcome, sigs) {
      const done = async () => (await port.status(id)).resolved;
      if (await done()) return {};
      try {
        const sent = await send({ contract: "VerdictRegistry", ...at, functionName: "resolve", args: [id, outcome, sigs], gas: CALL_GAS });
        return { txHash: sent.hash };
      } catch (err) {
        if (await done().catch(() => false)) return {};
        throw err;
      }
    },

    async expire(id) {
      const done = async () => (await port.status(id)).resolved;
      if (await done()) return {};
      try {
        const sent = await send({ contract: "VerdictRegistry", ...at, functionName: "expireDispute", args: [id], gas: CALL_GAS });
        return { txHash: sent.hash };
      } catch (err) {
        if (await done().catch(() => false)) return {};
        throw err;
      }
    },

    claimable: () => o.public.readContract({ ...at, functionName: "claimable", args: [relayer()] }),

    async claim() {
      const amount = await port.claimable();
      if (amount === 0n) return { amount };
      try {
        const sent = await send({ contract: "VerdictRegistry", ...at, functionName: "claim", args: [relayer()], gas: HTS_GAS });
        return { txHash: sent.hash, amount };
      } catch (err) {
        if ((await port.claimable().catch(() => amount)) === 0n) return { amount };
        throw err;
      }
    },
  };
  return port;
}

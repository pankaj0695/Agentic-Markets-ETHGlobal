/**
 * `HoldPort`: the card service's way into `HoldAttestor` (`contracts/src/card/HoldAttestor.sol`). Every write reads
 * the hold first (a hold already attested, void or closed is success, not a second transaction) and, when the write
 * fails, reads it again: a write that landed with only its response lost is success too.
 */
import { HoldAttestorAbi } from "@casheth/shared";
import type { Hold } from "@casheth/shared";
import type { Address, Hex } from "viem";
import { CALL_GAS, contractWriter, type ChainClients } from "./chain.js";

const ZERO32 = /^0x0{64}$/;

/** `HoldAttestor.holdOf`, with `attested` false when no hold was ever attested for the id. */
export type HoldRecord = {
  attested: boolean;
  operator: Address;
  cardHash: Hex;
  holdHash: Hex;
  amount: bigint;
  holdExpiry: number;
  open: boolean;
  void: boolean;
};

export interface HoldPort {
  readonly address: Address;
  holdOf(id: Hex): Promise<HoldRecord>;
  /** Attests `hold` with an attestor quorum's signatures; a hold already attested with the same hold hash is success. */
  attest(hold: Hold, sigs: readonly Hex[]): Promise<{ txHash?: Hex }>;
  /** Declares the attested hold void (the card hold was cancelled); already void is success. */
  voidHold(id: Hex, issuedAt: bigint, sigs: readonly Hex[]): Promise<{ txHash?: Hex }>;
  /** Closes an open hold (registry Repaid or Cancelled, or a day past its expiry); not open is success. */
  close(id: Hex): Promise<{ txHash?: Hex }>;
  /** Whether the guardian paused attestations (`paused()`). */
  paused(): Promise<boolean>;
}

export function holdAttestor(o: ChainClients & { address: Address }): HoldPort {
  const send = contractWriter(o);
  const at = { address: o.address, abi: HoldAttestorAbi } as const;

  const port: HoldPort = {
    address: o.address,

    async holdOf(id) {
      const [operator, cardHash, holdHash, amount, holdExpiry, open, void_] = await o.public.readContract({ ...at, functionName: "holdOf", args: [id] });
      return { attested: !ZERO32.test(holdHash), operator, cardHash, holdHash, amount, holdExpiry: Number(holdExpiry), open, void: void_ };
    },

    async attest(hold, sigs) {
      const done = async () => {
        const h = await port.holdOf(hold.id);
        if (!h.attested) return false;
        if (h.holdHash.toLowerCase() !== hold.holdHash.toLowerCase()) throw new Error(`HoldAttestor holds another hold (${h.holdHash}) for ${hold.id}`);
        return true;
      };
      if (await done()) return {};
      try {
        const sent = await send({ contract: "HoldAttestor", ...at, functionName: "attest", args: [hold, sigs], gas: CALL_GAS });
        return { txHash: sent.hash };
      } catch (err) {
        if (await done().catch(() => false)) return {};
        throw err;
      }
    },

    async voidHold(id, issuedAt, sigs) {
      const done = async () => (await port.holdOf(id)).void;
      if (await done()) return {};
      try {
        const sent = await send({ contract: "HoldAttestor", ...at, functionName: "voidHold", args: [id, issuedAt, sigs], gas: CALL_GAS });
        return { txHash: sent.hash };
      } catch (err) {
        if (await done().catch(() => false)) return {};
        throw err;
      }
    },

    paused: () => o.public.readContract({ ...at, functionName: "paused" }),

    async close(id) {
      const done = async () => {
        const h = await port.holdOf(id);
        return h.attested && !h.open;
      };
      if (await done()) return {};
      try {
        const sent = await send({ contract: "HoldAttestor", ...at, functionName: "close", args: [id], gas: CALL_GAS });
        return { txHash: sent.hash };
      } catch (err) {
        if (await done().catch(() => false)) return {};
        throw err;
      }
    },
  };
  return port;
}

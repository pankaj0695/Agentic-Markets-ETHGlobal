/**
 * The signers' own view of the chain: the receivable as `ReceivableRegistry.get` returns it, and the verdict and its
 * dispute as `VerdictRegistry` stores them. Read-only; each signer reads through its own RPC connection.
 */
import { ReceivableRegistryAbi } from "@casheth/shared";
import { parseAbi, type Address, type Hex, type PublicClient } from "viem";

/** `IReceivableRegistry.State`: 0 None (no receivable), 1 Confirmed, 2 Financed, 3 Repaid, 4 Overdue, 5 Defaulted, 6 Cancelled. */
export const RECEIVABLE_NONE = 0;

export type OnChainReceivable = { seller: Address; buyer: Address; amount: bigint; state: number; detailsCommitment: Hex };

export interface ReceivableReader {
  /** The receivable `id` (state 0 when there is none). */
  receivable(id: Hex): Promise<OnChainReceivable>;
}

/** `HoldAttestor.holdOf`: all zero when no hold was attested for the id. */
export type OnChainHold = { operator: Address; cardHash: Hex; holdHash: Hex; amount: bigint; holdExpiry: bigint; open: boolean; void_: boolean };

export interface HoldReader {
  hold(id: Hex): Promise<OnChainHold>;
}

export const HOLD_ATTESTOR_READ_ABI = parseAbi([
  "function holdOf(bytes32 id) view returns (address operator, bytes32 cardHash, bytes32 holdHash, uint256 amount, uint64 holdExpiry, bool open, bool void_)",
]);

export function liveHolds(client: PublicClient, holdAttestor: Address): HoldReader {
  return {
    async hold(id) {
      const [operator, cardHash, holdHash, amount, holdExpiry, open, void_] = await client.readContract({ address: holdAttestor, abi: HOLD_ATTESTOR_READ_ABI, functionName: "holdOf", args: [id] });
      return { operator, cardHash, holdHash, amount, holdExpiry, open, void_ };
    },
  };
}

export type OnChainVerdict = {
  specHash: Hex;
  deliverableHash: Hex;
  outcome: number;
  submittedAt: bigint;
  challenger: Address;
  disputedAt: bigint;
  resolved: boolean;
  /** `VerdictRegistry.isDisputed`: raised, not ruled on and not past its ruling timeout. */
  disputed: boolean;
};

export interface VerdictReader {
  /** The verdict on `id` and its dispute (all zero when there is none). */
  verdict(id: Hex): Promise<OnChainVerdict>;
}

export const VERDICT_REGISTRY_READ_ABI = parseAbi([
  "struct Record { bytes32 specHash; bytes32 deliverableHash; uint8 outcome; uint8 reason; uint64 issuedAt; uint64 submittedAt; address challenger; uint64 disputedAt; bool resolved; }",
  "function verdictOf(bytes32 id) view returns (Record)",
  "function isDisputed(bytes32 id) view returns (bool)",
]);

export const SIGNER_SET_READ_ABI = parseAbi(["function isSigner(address) view returns (bool)", "function threshold() view returns (uint8)"]);

export function liveReceivables(client: PublicClient, receivableRegistry: Address): ReceivableReader {
  return {
    async receivable(id) {
      const r = await client.readContract({ address: receivableRegistry, abi: ReceivableRegistryAbi, functionName: "get", args: [id] });
      return { seller: r.seller, buyer: r.buyer, amount: r.amount, state: Number(r.state), detailsCommitment: r.detailsCommitment };
    },
  };
}

export function liveVerdicts(client: PublicClient, verdictRegistry: Address): VerdictReader {
  return {
    async verdict(id) {
      const [r, disputed] = await Promise.all([
        client.readContract({ address: verdictRegistry, abi: VERDICT_REGISTRY_READ_ABI, functionName: "verdictOf", args: [id] }),
        client.readContract({ address: verdictRegistry, abi: VERDICT_REGISTRY_READ_ABI, functionName: "isDisputed", args: [id] }),
      ]);
      return {
        specHash: r.specHash,
        deliverableHash: r.deliverableHash,
        outcome: Number(r.outcome),
        submittedAt: r.submittedAt,
        challenger: r.challenger,
        disputedAt: r.disputedAt,
        resolved: r.resolved,
        disputed,
      };
    },
  };
}

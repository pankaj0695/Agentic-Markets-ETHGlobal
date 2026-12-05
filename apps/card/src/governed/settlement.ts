/**
 * `SettlementPort`: the card service's way into `SettlementVault` (`contracts/src/card/SettlementVault.sol`), the
 * capped float that repays a job's lenders from its captured card charge. `settle` reads `settled(id)` first, hands
 * the signed transaction's hash to `onSigned` before broadcasting it (write-ahead), returns the `Settled` event's
 * split, and after a failure reads `settled(id)` again (with the receipt of the hash for the split).
 */
import { SettlementVaultAbi } from "@casheth/shared";
import type { Capture } from "@casheth/shared";
import { decodeEventLog, encodeEventTopics, parseAbi, TransactionReceiptNotFoundError, type Abi, type Address, type Hex, type Log } from "viem";
import { CALL_GAS, HTS_GAS, contractWriter, type ChainClients } from "./chain.js";

export type SettledSplit = { priceUsdc: bigint; tipUsdc: bigint; toLenders: bigint; feeKept: bigint; lenderTip: bigint; reserveIn: bigint };

export type SettlementSummary = {
  available: bigint;
  outstanding: bigint;
  revenue: bigint;
  feeBps: bigint;
  maxPerSettle: bigint;
  maxOutstanding: bigint;
};

export interface SettlementPort {
  readonly address: Address;
  isSettled(id: Hex): Promise<boolean>;
  /**
   * Settles `capture` with an attestor quorum's signatures. A receivable already settled returns no hash (and no
   * split); `onSigned` receives the hash before the broadcast.
   */
  settle(capture: Capture, sigs: readonly Hex[], o?: { onSigned?(txHash: Hex): void | Promise<void> }): Promise<{ txHash?: Hex; split?: SettledSplit }>;
  /** The `Settled` split of the mined transaction `txHash` for `id`: undefined with no receipt yet. */
  settledIn(txHash: Hex, id: Hex): Promise<SettledSplit | undefined>;
  summary(): Promise<SettlementSummary>;
  /** Financing-only vault: records an attested capture without moving money (once; one already noted returns no hash). */
  noteCapture?(capture: Capture, sigs: readonly Hex[]): Promise<{ txHash?: Hex }>;
  /** Financing-only vault: when the receivable's capture was noted or settled (`capturedAt(id)`), 0 when never. */
  capturedAt?(id: Hex): Promise<number>;
}

/**
 * The financing-only SettlementVault's additions, as a local fragment until the shared ABI carries them
 * (`noteCapture`, `capturedAt`), and StakeVaultV2's lock buffer and withdrawal hold.
 */
export const FINANCING_ABI = parseAbi([
  "function noteCapture((bytes32 id, bytes32 chargeHash, uint256 priceUsdc, uint256 tipUsdc, uint64 capturedAt, address vault) c, bytes[] sigs)",
  "function capturedAt(bytes32 id) view returns (uint64)",
  "function LOCK_BUFFER_BPS() view returns (uint256)",
  "function WITHDRAW_HOLD() view returns (uint256)",
  "error FLOAT_TOO_LOW()",
]);

const SETTLED_TOPIC = encodeEventTopics({ abi: SettlementVaultAbi, eventName: "Settled" })[0]!.toLowerCase();

/** The split of the `Settled` event for `id` among the vault's receipt logs (topic0 and the id decide: Hedera may report the emitter in long-zero form). */
export function settledSplit(logs: Log[], id: Hex): SettledSplit | undefined {
  for (const log of logs) {
    if (log.topics[0]?.toLowerCase() !== SETTLED_TOPIC || log.topics[1]?.toLowerCase() !== id.toLowerCase()) continue;
    const { args } = decodeEventLog({ abi: SettlementVaultAbi, eventName: "Settled", data: log.data, topics: log.topics as [Hex, ...Hex[]] });
    return { priceUsdc: args.priceUsdc, tipUsdc: args.tipUsdc, toLenders: args.toLenders, feeKept: args.feeKept, lenderTip: args.lenderTip, reserveIn: args.reserveIn };
  }
  return undefined;
}

export function settlementVault(o: ChainClients & { address: Address }): SettlementPort {
  const send = contractWriter(o);
  const at = { address: o.address, abi: SettlementVaultAbi } as const;

  const port: SettlementPort = {
    address: o.address,

    isSettled: (id) => o.public.readContract({ ...at, functionName: "settled", args: [id] }),

    async settle(capture, sigs, opts = {}) {
      if (await port.isSettled(capture.id)) return {};
      let hash: Hex | undefined;
      try {
        const sent = await send({
          contract: "SettlementVault",
          ...at,
          functionName: "settle",
          args: [capture, sigs],
          gas: HTS_GAS,
          onSigned: async (h) => {
            hash = h;
            await opts.onSigned?.(h);
          },
        });
        const split = settledSplit(sent.logs, capture.id);
        if (!split) throw new Error(`settle ${sent.hash} has no Settled event for ${capture.id}`);
        return { txHash: sent.hash, split };
      } catch (err) {
        if (!(await port.isSettled(capture.id).catch(() => false))) throw err;
        const split = hash ? await port.settledIn(hash, capture.id).catch(() => undefined) : undefined;
        return { ...(hash && split ? { txHash: hash, split } : {}) };
      }
    },

    async settledIn(txHash, id) {
      try {
        const receipt = await o.public.getTransactionReceipt({ hash: txHash });
        if (receipt.status !== "success") return undefined;
        return settledSplit(receipt.logs, id);
      } catch (err) {
        if (err instanceof TransactionReceiptNotFoundError) return undefined;
        throw err;
      }
    },

    capturedAt: async (id) => Number(await o.public.readContract({ address: o.address, abi: FINANCING_ABI, functionName: "capturedAt", args: [id] })),

    async noteCapture(capture, sigs) {
      if ((await port.capturedAt!(capture.id)) !== 0) return {};
      try {
        const sent = await send({ contract: "SettlementVault", address: o.address, abi: [...(SettlementVaultAbi as Abi), ...FINANCING_ABI.filter((x) => x.type === "function")] as Abi, functionName: "noteCapture", args: [capture, sigs], gas: CALL_GAS });
        return { txHash: sent.hash };
      } catch (err) {
        if ((await port.capturedAt!(capture.id).catch(() => 0)) !== 0) return {};
        throw err;
      }
    },

    async summary() {
      const [available, outstanding, revenue, feeBps, maxPerSettle, maxOutstanding] = await Promise.all([
        o.public.readContract({ ...at, functionName: "available" }),
        o.public.readContract({ ...at, functionName: "outstanding" }),
        o.public.readContract({ ...at, functionName: "revenue" }),
        o.public.readContract({ ...at, functionName: "feeBps" }),
        o.public.readContract({ ...at, functionName: "maxPerSettle" }),
        o.public.readContract({ ...at, functionName: "maxOutstanding" }),
      ]);
      return { available, outstanding, revenue, feeBps, maxPerSettle, maxOutstanding };
    },
  };
  return port;
}

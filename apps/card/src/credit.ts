/**
 * The card service's way into the Hedera credit market: a job's hold becomes a receivable with the card guarantor as
 * its buyer, lenders fund it, and the guarantor repays it. `mcpCredit` drives the existing MCP tools through each
 * operator's seller agent and the one guarantor (buyer) agent.
 */
import { ToolCallError, type BuyerAgent, type SellerAgent } from "@casheth/agents";
import { computeReceivableId } from "@casheth/shared";
import type { Address, Hex } from "viem";
import { z } from "zod";

export { holdRef, jobCommitment } from "./commitment.js";

/** The credit decision declined the receivable, or no lender funded it. */
export class CreditDeclined extends Error {
  constructor(readonly reasons: string[]) {
    super(`credit declined: ${reasons.join("; ")}`);
    this.name = "CreditDeclined";
  }
}

/** What exists on chain for a hold's receivable. */
export type ReceivableLookup =
  | { state: "none" } // no receivable for this buyerRef
  | { state: "unfunded"; receivableId: Hex } // uploaded (maybe confirmed), no facility drawn
  | { state: "funded"; receivableId: Hex; fundedUsdc: bigint; txHash?: Hex };

export type FinanceOptions = {
  /**
   * Runs right before the guarantor signs the receivable's confirmation (governed mode: the hold must be attested on
   * chain for this operator and amount). A throw stops the financing with that error, which is never a decline.
   */
  beforeConfirm?(): Promise<void>;
};

export interface CreditPort {
  guarantor: Address;
  /**
   * Resumable: a receivable already funded for `buyerRef` is returned without writing (its opening transaction only
   * when it can still be read), and one uploaded or confirmed earlier is carried on from the missing step.
   */
  finance(i: {
    jobId: string;
    agentId: string;
    /** The job's operator: its seller agent uploads the receivable and opens the facility. */
    operatorId: string;
    seller: Address;
    amountUsdc: bigint;
    dueDate: bigint;
    buyerRef: Hex;
    detailsCommitment: Hex;
  }, o?: FinanceOptions): Promise<{ receivableId: Hex; fundedUsdc: bigint; txHash?: Hex }>;
  /** What exists on chain for this hold. Never writes. */
  lookup(buyerRef: Hex): Promise<ReceivableLookup>;
  /** What lenders are due now (principal + fee). */
  owed(receivableId: Hex): Promise<bigint>;
  repay(receivableId: Hex, amountUsdc: bigint, attempt: string): Promise<{ txHash: Hex }>;
}

/** The hash of the last transaction a repayment sent: the server's own, or the last one the guarantor's wallet sent. */
function lastTxHash(result: Record<string, unknown>): Hex {
  const hashes = result.txHashes;
  const last = Array.isArray(hashes) ? hashes.at(-1) : result.txHash;
  if (typeof last !== "string") throw new Error("repay_receivable returned no transaction hash");
  return last as Hex;
}

/** The fields of `get_receivable_status` the adapter relies on (docs/API.md: the `GET /receivables/:id` object + `decision`). */
const ReceivableStatus = z.object({
  state: z.string(),
  seller: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  funded: z.string().regex(/^\d+$/),
  evidence: z.array(z.object({ label: z.string(), url: z.string() })),
  decision: z.object({ approved: z.boolean(), reasons: z.array(z.string()) }).optional(),
});
type ReceivableStatus = z.infer<typeof ReceivableStatus>;

/** `get_receivable_status` for `id`, or undefined when the server knows no receivable (registered or pending) by that id. */
async function statusOf(agent: SellerAgent, id: Hex): Promise<ReceivableStatus | undefined> {
  try {
    return ReceivableStatus.parse(await agent.status(id));
  } catch (err) {
    if (err instanceof ToolCallError && err.code === "NOT_FOUND") return undefined;
    throw err;
  }
}

/** Funded once the facility records a principal; the opening transaction from the server's `FacilityFunded` evidence link. */
function lookupOf(receivableId: Hex, status: ReceivableStatus | undefined): ReceivableLookup {
  if (!status) return { state: "none" };
  const fundedUsdc = BigInt(status.funded);
  if (fundedUsdc === 0n) return { state: "unfunded", receivableId };
  const txHash = status.evidence.find((e) => e.label === "FacilityFunded")?.url.match(/\/(0x[0-9a-fA-F]{64})$/)?.[1] as Hex | undefined;
  return { state: "funded", receivableId, fundedUsdc, ...(txHash ? { txHash } : {}) };
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function mcpCredit(o: {
  guarantor: BuyerAgent;
  guarantorAddress: Address;
  /** The seller agent of an operator (connected on first use); throws for an operator it cannot serve. */
  seller(operatorId: string): Promise<SellerAgent>;
  /** Any seller agent, to read receivable statuses with (`get_receivable_status` is open to every role). */
  reader(): Promise<SellerAgent>;
  /** Reads `RepaymentRouter.lenderDue`. */
  lenderDue(receivableId: Hex): Promise<bigint>;
}): CreditPort {
  return {
    guarantor: o.guarantorAddress,

    async finance({ operatorId, seller: sellerAddress, amountUsdc, dueDate, buyerRef, detailsCommitment }, opts = {}) {
      const seller = await o.seller(operatorId);
      const receivableId = computeReceivableId(o.guarantorAddress, buyerRef);
      const checkSeller = (actual: string) => {
        if (!sameAddress(actual, sellerAddress)) throw new Error(`receivable ${receivableId} names seller ${actual}, not ${sellerAddress}`);
      };

      const status = await statusOf(seller, receivableId);
      const found = lookupOf(receivableId, status);
      // A funded receivable is the guarantor's loan whoever its seller is: returned as is. The seller checks guard writes.
      if (found.state === "funded") return { receivableId, fundedUsdc: found.fundedUsdc, ...(found.txHash ? { txHash: found.txHash } : {}) };
      if (status && status.state !== "Pending") {
        // Registered but not funded: only the facility is missing.
        checkSeller(status.seller);
        if (status.decision && !status.decision.approved) throw new CreditDeclined(status.decision.reasons);
      } else {
        // Nothing, or only a pending upload: the same idempotency key replays that upload rather than adding one.
        const upload = await seller.run({ invoice: { buyer: o.guarantorAddress, amount: amountUsdc, dueDate, buyerRef, detailsCommitment } });
        if (!sameAddress(upload.id, receivableId)) throw new Error(`upload_receivable returned id ${upload.id}, expected ${receivableId}`);
        const message = upload.confirmationRequest.typedData.message;
        checkSeller(message.seller);
        // The guarantor signs only the terms this job asked for (a replayed upload may carry other terms).
        const expected = { amount: amountUsdc.toString(), buyer: o.guarantorAddress, dueDate: dueDate.toString(), buyerRef, detailsCommitment };
        for (const [field, want] of Object.entries(expected)) {
          const got = String(message[field as keyof typeof expected]);
          if (got.toLowerCase() !== want.toLowerCase()) throw new Error(`receivable ${receivableId} upload names ${field} ${got}, not ${want}`);
        }
        await opts.beforeConfirm?.();
        const { decision } = await o.guarantor.confirm(upload);
        if (!decision.approved) throw new CreditDeclined(decision.reasons);
      }
      const opened = await seller.openFacility(receivableId);
      const fundedUsdc = BigInt(opened.funded);
      if (fundedUsdc === 0n) throw new CreditDeclined(["NO_LENDER_FUNDS"]);
      return { receivableId, fundedUsdc, txHash: opened.txHash };
    },

    async lookup(buyerRef) {
      const reader = await o.reader();
      const receivableId = computeReceivableId(o.guarantorAddress, buyerRef);
      return lookupOf(receivableId, await statusOf(reader, receivableId));
    },

    owed: (receivableId) => o.lenderDue(receivableId),

    async repay(receivableId, amountUsdc, attempt) {
      return { txHash: lastTxHash(await o.guarantor.repay(receivableId, amountUsdc, { attempt })) };
    },
  };
}

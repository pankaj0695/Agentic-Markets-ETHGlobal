/**
 * The card service's way into the Hedera credit market: a job's hold becomes a receivable with the card guarantor as
 * its buyer, lenders fund it, and the guarantor repays it. `mcpCredit` drives the existing MCP tools through the
 * seller and buyer agents.
 */
import type { BuyerAgent, SellerAgent } from "@casheth/agents";
import { keccak256, toHex, type Address, type Hex } from "viem";

/** The credit decision declined the receivable, or no lender funded it. */
export class CreditDeclined extends Error {
  constructor(readonly reasons: string[]) {
    super(`credit declined: ${reasons.join("; ")}`);
    this.name = "CreditDeclined";
  }
}

export interface CreditPort {
  guarantor: Address;
  finance(i: {
    jobId: string;
    agentId: string;
    seller: Address;
    amountUsdc: bigint;
    dueDate: bigint;
    buyerRef: Hex;
    detailsCommitment: Hex;
  }): Promise<{ receivableId: Hex; fundedUsdc: bigint; txHash: Hex }>;
  /** What lenders are due now (principal + fee). */
  owed(receivableId: Hex): Promise<bigint>;
  repay(receivableId: Hex, amountUsdc: bigint, attempt: string): Promise<{ txHash: Hex }>;
}

const sortKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
  );
};

/** The receivable's `detailsCommitment`: keccak256 of the job spec as canonical JSON (fixed field order, criteria keys sorted). */
export function jobCommitment(job: { id: string; agentId: string; brief: string; criteria: unknown; priceCents: number; maxTipCents: number }): Hex {
  const { id, agentId, brief, criteria, priceCents, maxTipCents } = job;
  return keccak256(toHex(JSON.stringify({ id, agentId, brief, criteria: sortKeys(criteria), priceCents, maxTipCents })));
}

/** The receivable's `buyerRef`: keccak256 of the payment intent id's UTF-8 bytes. */
export function holdRef(paymentIntentId: string): Hex {
  return keccak256(toHex(paymentIntentId));
}

/** The hash of the last transaction a repayment sent: the server's own, or the last one the guarantor's wallet sent. */
function lastTxHash(result: Record<string, unknown>): Hex {
  const hashes = result.txHashes;
  const last = Array.isArray(hashes) ? hashes.at(-1) : result.txHash;
  if (typeof last !== "string") throw new Error("repay_receivable returned no transaction hash");
  return last as Hex;
}

export function mcpCredit(o: {
  guarantor: BuyerAgent;
  guarantorAddress: Address;
  /** By agentId. */
  sellers: Record<string, SellerAgent>;
  /** Reads `RepaymentRouter.lenderDue`. */
  lenderDue(receivableId: Hex): Promise<bigint>;
}): CreditPort {
  return {
    guarantor: o.guarantorAddress,

    async finance({ agentId, amountUsdc, dueDate, buyerRef, detailsCommitment }) {
      const seller = Object.hasOwn(o.sellers, agentId) ? o.sellers[agentId] : undefined;
      if (!seller) throw new Error(`no seller agent for agent ${agentId}`);
      const upload = await seller.run({ invoice: { buyer: o.guarantorAddress, amount: amountUsdc, dueDate, buyerRef, detailsCommitment } });
      const { decision } = await o.guarantor.confirm(upload);
      if (!decision.approved) throw new CreditDeclined(decision.reasons);
      const opened = await seller.openFacility(upload.id);
      const fundedUsdc = BigInt(opened.funded);
      if (fundedUsdc === 0n) throw new CreditDeclined(["NO_LENDER_FUNDS"]);
      return { receivableId: upload.id, fundedUsdc, txHash: opened.txHash };
    },

    owed: (receivableId) => o.lenderDue(receivableId),

    async repay(receivableId, amountUsdc, attempt) {
      return { txHash: lastTxHash(await o.guarantor.repay(receivableId, amountUsdc, { attempt })) };
    },
  };
}

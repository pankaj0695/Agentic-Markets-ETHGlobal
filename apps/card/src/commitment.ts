/**
 * The hashes that tie a job to the chain: the receivable's `detailsCommitment` (the job spec) and its `buyerRef` (the
 * card hold). Kept free of network dependencies so the signer services compute them exactly as the service does.
 */
import { keccak256, toHex, type Hex } from "viem";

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

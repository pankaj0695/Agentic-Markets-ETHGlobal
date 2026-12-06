/**
 * What the evaluator and the arbiter share: the job spec they are sent, checked against the receivable's
 * `detailsCommitment` on chain exactly as the service computes it (`jobCommitment`), and their own evaluation of the
 * deliverable (the deterministic checks, then the judge when one is configured). They never take a verdict from the
 * caller.
 */
import { cardTypedData, verdictsDomain } from "@credeth/shared";
import { keccak256, recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { z } from "zod";
import { jobCommitment } from "../commitment.js";
import { evaluate, type Evaluation, type JudgePort } from "../evaluate.js";
import { RECEIVABLE_NONE, type ReceivableReader } from "./chain.js";
import type { DecisionStore } from "./decisions.js";
import { Refusal, Unavailable } from "./http.js";

/** The job spec, field for field what `jobCommitment` hashes; unknown fields are refused. */
export const SpecSchema = z.strictObject({
  id: z.string().min(1).max(200),
  agentId: z.string().min(1).max(200),
  brief: z.string().max(10_000),
  criteria: z.strictObject({
    minChars: z.number().int().nonnegative().max(1_000_000),
    minSources: z.number().int().nonnegative().max(1_000),
    mustInclude: z.array(z.string().max(500)).max(100),
  }),
  priceCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  maxTipCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type Spec = z.infer<typeof SpecSchema>;

/** The deliverable text as sent (the 200 kb body limit bounds it; the checks refuse more than 60,000 characters). */
export const DeliverableSchema = z.string();

/** The seller's `Delivery` signature over the deliverable (65-byte hex). */
export const DeliverySignatureSchema = z.string().regex(/^0x[0-9a-fA-F]{2,200}$/, "must be a hex signature");

/** The spec's commitment, once it equals the receivable's `detailsCommitment` on chain, and the receivable's seller. */
export async function checkSpec(receivables: ReceivableReader, receivableId: Hex, spec: Spec): Promise<{ commitment: Hex; seller: Address }> {
  let r;
  try {
    r = await receivables.receivable(receivableId);
  } catch {
    throw new Unavailable("CHAIN_UNAVAILABLE", "the receivable cannot be read from the chain now");
  }
  if (r.state === RECEIVABLE_NONE) throw new Refusal("UNKNOWN_RECEIVABLE", "no receivable exists with this id");
  const commitment = jobCommitment(spec);
  if (commitment.toLowerCase() !== r.detailsCommitment.toLowerCase()) throw new Refusal("SPEC_MISMATCH", "the spec does not match the receivable's detailsCommitment");
  return { commitment, seller: r.seller };
}

/**
 * The deliverable must be what the receivable's seller delivered: a non-empty text whose `Delivery { id,
 * deliverableHash }` (CardVerdicts domain, verifying contract the VerdictRegistry) the seller signed. Nothing else is
 * judged, so neither an empty text nor one the caller made up can be given a verdict or a ruling.
 */
export async function checkDelivery(
  stack: { chainId: number; verdictRegistry: Address },
  receivableId: Hex,
  deliverable: string,
  signature: string,
  seller: Address,
): Promise<void> {
  if (deliverable.trim().length === 0) throw new Refusal("EMPTY_DELIVERABLE", "an empty deliverable is never judged");
  const td = cardTypedData("Delivery", verdictsDomain(stack.verdictRegistry, stack.chainId), { id: receivableId, deliverableHash: deliverableHash(deliverable) });
  let signer: Address | undefined;
  try {
    signer = await recoverTypedDataAddress({ ...td, signature: signature as Hex } as Parameters<typeof recoverTypedDataAddress>[0]);
  } catch {
    signer = undefined;
  }
  if (!signer || signer.toLowerCase() !== seller.toLowerCase()) throw new Refusal("DELIVERY_NOT_SIGNED", "the deliverable is not signed by the receivable's seller");
}

/** The signer's own evaluation; a judge that cannot answer is `503 JUDGE_UNAVAILABLE` (nothing is signed). */
export async function evaluateOwn(spec: Spec, deliverable: string, judge: JudgePort | undefined): Promise<Evaluation> {
  try {
    return await evaluate({ brief: spec.brief, criteria: spec.criteria, deliverable, ...(judge ? { judge } : {}) });
  } catch {
    throw new Unavailable("JUDGE_UNAVAILABLE", "the judge cannot be reached now");
  }
}

/** keccak256 of the deliverable's UTF-8 bytes, as the VerdictRegistry stores it. */
export const deliverableHash = (deliverable: string): Hex => keccak256(toHex(deliverable));

/** Verdict and ruling outcomes: 1 Pass, 2 Fail. */
export const outcomeOf = (e: Evaluation): 1 | 2 => (e.verdict === "pass" ? 1 : 2);

export type JudgedAnswer = { outcome: number; body: Record<string, unknown>; code: "SIGNED" | "REPEATED" };

/** A stored decision: its outcome and the answer first sent for it. */
export type StoredAnswer = { outcome: number; body: Record<string, unknown> };

/**
 * One decision per question (`key`), taken alone per key in this process (concurrent first requests share one judging
 * run): a stored decision with the same `terms` is answered again (`REPEATED`), through `resign` when given (the
 * evaluator re-signs the stored outcome for the requested `issuedAt`), else as it was first sent; one with other terms
 * is `ALREADY_DECIDED`; with none, `decide` runs and its outcome and answer are stored. Refusals are not stored, so a
 * corrected request is decided afresh.
 */
export function decideOnce(
  store: DecisionStore,
  key: string,
  terms: string,
  at: number,
  decide: () => Promise<StoredAnswer>,
  resign?: (stored: StoredAnswer) => Promise<StoredAnswer>,
): Promise<JudgedAnswer> {
  return store.exclusive(key, async () => {
    const already = () => new Refusal("ALREADY_DECIDED", "this signer already decided this question on another deliverable or spec");
    const answerOf = (r: Record<string, unknown>) => r as StoredAnswer;
    const stored = store.get(key);
    if (stored) {
      if (stored.terms !== terms) throw already();
      const answer = answerOf(stored.response);
      return { ...(resign ? await resign(answer) : answer), code: "REPEATED" as const };
    }
    const fresh = await decide();
    const kept = store.putIfAbsent(key, terms, fresh, at);
    if (kept.terms !== terms) throw already();
    const answer = answerOf(kept.response);
    return { ...answer, code: JSON.stringify(answer) === JSON.stringify(fresh) ? ("SIGNED" as const) : ("REPEATED" as const) };
  });
}

/** A decision's key, scoped to the chain and verifying contract it was signed for (a redeployed stack starts afresh). */
export const decisionKey = (domain: { chainId: number; verifyingContract: string }, question: string): string =>
  `${domain.chainId}:${domain.verifyingContract.toLowerCase()}:${question}`;

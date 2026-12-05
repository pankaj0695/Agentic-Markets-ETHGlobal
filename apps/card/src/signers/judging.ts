/**
 * What the evaluator and the arbiter share: the job spec they are sent, checked against the receivable's
 * `detailsCommitment` on chain exactly as the service computes it (`jobCommitment`), and their own evaluation of the
 * deliverable (the deterministic checks, then the judge when one is configured). They never take a verdict from the
 * caller.
 */
import { keccak256, toHex, type Hex } from "viem";
import { z } from "zod";
import { jobCommitment } from "../commitment.js";
import { evaluate, type Evaluation, type JudgePort } from "../evaluate.js";
import { RECEIVABLE_NONE, type ReceivableReader } from "./chain.js";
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

/** The spec's commitment, once it equals the receivable's `detailsCommitment` on chain. */
export async function checkSpec(receivables: ReceivableReader, receivableId: Hex, spec: Spec): Promise<Hex> {
  let r;
  try {
    r = await receivables.receivable(receivableId);
  } catch {
    throw new Unavailable("CHAIN_UNAVAILABLE", "the receivable cannot be read from the chain now");
  }
  if (r.state === RECEIVABLE_NONE) throw new Refusal("UNKNOWN_RECEIVABLE", "no receivable exists with this id");
  const commitment = jobCommitment(spec);
  if (commitment.toLowerCase() !== r.detailsCommitment.toLowerCase()) throw new Refusal("SPEC_MISMATCH", "the spec does not match the receivable's detailsCommitment");
  return commitment;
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

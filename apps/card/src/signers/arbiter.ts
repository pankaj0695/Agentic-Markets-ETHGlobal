/**
 * The arbiter (`pnpm card:arbiter`): one of an independent set of signers whose quorum resolves a dispute on a
 * verdict. Given a receivable id, the job spec, the deliverable and the seller's `Delivery` signature over it, it checks
 * the spec against the receivable's commitment and the signature against the receivable's seller, reads the VerdictRegistry itself (a dispute must be open, and the deliverable must be the one the verdict
 * was given on), re-evaluates the work independently (deterministic checks, then its own judge when configured) and
 * signs `Ruling(id, outcome, disputedAt)` with the dispute's `disputedAt` as read on chain. It rules once per dispute
 * (`id`, `disputedAt`): a repeat gets the same signed ruling back.
 */
import { cardTypedData, verdictsDomain } from "@credeth/shared";
import type express from "express";
import { z } from "zod";
import type { VerdictReader } from "./chain.js";
import { decisionLog, type JudgeSignerDeps } from "./evaluator.js";
import { Refusal, Unavailable, createSignerApp, hex32, parseBody, signCard, unixNow, wrap } from "./http.js";
import { DeliverableSchema, DeliverySignatureSchema, SpecSchema, checkDelivery, checkSpec, decideOnce, decisionKey, deliverableHash, evaluateOwn, outcomeOf } from "./judging.js";

export type ArbiterDeps = JudgeSignerDeps & { verdicts: VerdictReader };

const RuleBody = z.strictObject({ receivableId: hex32, spec: SpecSchema, deliverable: DeliverableSchema, deliverySignature: DeliverySignatureSchema });

export function createArbiterApp(d: ArbiterDeps): express.Express {
  const now = d.now ?? Date.now;
  const log = d.log ?? (() => {});
  return createSignerApp({
    authToken: d.authToken,
    signer: d.account.address,
    now,
    log,
    routes: (app) => {
      app.post(
        "/rule",
        wrap(async (req, res) => {
          const b = parseBody(RuleBody, req.body);
          const receivableId = b.receivableId.toLowerCase() as `0x${string}`;
          const answer = await decisionLog(log, "arbiter", receivableId, async () => {
            const { commitment: specHash, seller } = await checkSpec(d.receivables, receivableId, b.spec);
            await checkDelivery(d.stack, receivableId, b.deliverable, b.deliverySignature, seller);
            let verdict;
            try {
              verdict = await d.verdicts.verdict(receivableId);
            } catch {
              throw new Unavailable("CHAIN_UNAVAILABLE", "the verdict cannot be read from the chain now");
            }
            if (!verdict.disputed) throw new Refusal("NOT_DISPUTED", "no dispute is open on this receivable's verdict");
            if (verdict.deliverableHash.toLowerCase() !== deliverableHash(b.deliverable)) {
              throw new Refusal("DELIVERABLE_MISMATCH", "the deliverable is not the one the verdict was given on");
            }
            const key = decisionKey(verdictsDomain(d.stack.verdictRegistry, d.stack.chainId), `ruling:${receivableId}:${verdict.disputedAt}`);
            return decideOnce(d.decisions, key, JSON.stringify({ specHash, deliverableHash: deliverableHash(b.deliverable) }), unixNow(now), async () => {
              const evaluation = await evaluateOwn(b.spec, b.deliverable, d.judge);
              const outcome = outcomeOf(evaluation);
              const td = cardTypedData("Ruling", verdictsDomain(d.stack.verdictRegistry, d.stack.chainId), { id: receivableId, outcome, disputedAt: verdict.disputedAt });
              const signed = await signCard(d.account, td);
              return { outcome, body: { ruling: signed.typedData.message, ...signed, checks: evaluation.checks, ...(evaluation.judge ? { judge: evaluation.judge } : {}) } };
            });
          });
          res.json(answer.body);
        }),
      );
    },
  });
}

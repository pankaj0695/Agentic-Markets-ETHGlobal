/**
 * The evaluator (`pnpm card:evaluator`): one of an independent set of signers whose quorum the VerdictRegistry needs
 * for a verdict. Given a receivable id, the job spec, the deliverable and the seller's `Delivery` signature over it, it
 * checks the spec against the receivable's commitment on chain and the signature against the receivable's seller,
 * refuses an empty deliverable, evaluates the deliverable itself (deterministic checks, then its own judge when
 * `ANTHROPIC_API_KEY` is set) and signs `Verdict` (outcome 1 Pass / 2 Fail, reason 1 when failed). It decides once
 * per receivable and keeps the outcome: an identical request gets that outcome re-signed for its own `issuedAt`
 * (within 300 s of the evaluator's clock), so a late evaluator can still join its peers on one struct; another
 * deliverable is `ALREADY_DECIDED`.
 */
import { cardTypedData, verdictsDomain } from "@credeth/shared";
import type express from "express";
import type { LocalAccount } from "viem";
import { z } from "zod";
import type { JudgePort } from "../evaluate.js";
import type { ReceivableReader } from "./chain.js";
import type { DecisionStore } from "./decisions.js";
import { Refusal, Unavailable, createSignerApp, hex32, issuedAtOf, parseBody, signCard, unixNow, unixSeconds, wrap, type SignerLog } from "./http.js";
import { DeliverableSchema, DeliverySignatureSchema, SpecSchema, checkDelivery, checkSpec, decideOnce, decisionKey, deliverableHash, evaluateOwn, outcomeOf, type JudgedAnswer } from "./judging.js";
import type { CardStack } from "./stack.js";

export type JudgeSignerDeps = {
  account: LocalAccount;
  authToken: string;
  receivables: ReceivableReader;
  stack: Pick<CardStack, "chainId" | "verdictRegistry">;
  /** The signer's durable record of its decisions (`<ROLE>_DATA_FILE`). */
  decisions: DecisionStore;
  /** The signer's own LLM judge; absent: the deterministic checks only. */
  judge?: JudgePort;
  /** Milliseconds. */
  now?: () => number;
  log?: SignerLog;
};

const EvaluateBody = z.strictObject({ receivableId: hex32, spec: SpecSchema, deliverable: DeliverableSchema, deliverySignature: DeliverySignatureSchema, issuedAt: unixSeconds });

/** Logs one decision (id, code and outcome; never the brief or the deliverable). */
export function decisionLog(log: SignerLog, role: string, id: string, run: () => Promise<JudgedAnswer>): Promise<JudgedAnswer> {
  return run().then(
    (out) => {
      log(`${role} decision`, { id, code: out.code, outcome: out.outcome });
      return out;
    },
    (err: unknown) => {
      log(`${role} decision`, { id, code: err instanceof Refusal || err instanceof Unavailable ? err.code : "ERROR" });
      throw err;
    },
  );
}

export function createEvaluatorApp(d: JudgeSignerDeps): express.Express {
  const now = d.now ?? Date.now;
  const log = d.log ?? (() => {});
  return createSignerApp({
    authToken: d.authToken,
    signer: d.account.address,
    now,
    log,
    routes: (app) => {
      app.post(
        "/evaluate",
        wrap(async (req, res) => {
          const b = parseBody(EvaluateBody, req.body);
          const receivableId = b.receivableId.toLowerCase() as `0x${string}`;
          const answer = await decisionLog(log, "evaluator", receivableId, async () => {
            const { commitment: specHash, seller } = await checkSpec(d.receivables, receivableId, b.spec);
            await checkDelivery(d.stack, receivableId, b.deliverable, b.deliverySignature, seller);
            const delivered = deliverableHash(b.deliverable);
            const at = unixNow(now);
            const domain = verdictsDomain(d.stack.verdictRegistry, d.stack.chainId);
            const sign = async (outcome: number, issuedAt: number, extra: Record<string, unknown>) => {
              const td = cardTypedData("Verdict", domain, { id: receivableId, specHash, deliverableHash: delivered, outcome, reason: outcome === 2 ? 1 : 0, issuedAt: BigInt(issuedAt) });
              const signed = await signCard(d.account, td);
              return { outcome, body: { verdict: signed.typedData.message, ...signed, ...extra } };
            };
            return decideOnce(
              d.decisions,
              decisionKey(domain, `verdict:${receivableId}`),
              JSON.stringify({ specHash, deliverableHash: delivered }),
              at,
              async () => {
                const issuedAt = issuedAtOf(b.issuedAt, at);
                const evaluation = await evaluateOwn(b.spec, b.deliverable, d.judge);
                return sign(outcomeOf(evaluation), issuedAt, { checks: evaluation.checks, ...(evaluation.judge ? { judge: evaluation.judge } : {}) });
              },
              // The decision is the outcome: an identical request gets it re-signed for its own issuedAt, never re-judged.
              async (stored) => {
                const issuedAt = issuedAtOf(b.issuedAt, at);
                const prev = stored.body.verdict as { issuedAt?: string } | undefined;
                if (prev?.issuedAt === String(issuedAt)) return stored;
                const { verdict: _v, signature: _s, signer: _r, typedData: _t, ...extra } = stored.body;
                return sign(stored.outcome, issuedAt, extra);
              },
            );
          });
          res.json(answer.body);
        }),
      );
    },
  });
}

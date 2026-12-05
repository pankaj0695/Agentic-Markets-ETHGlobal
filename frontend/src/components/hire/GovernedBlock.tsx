"use client";

/**
 * "Who checked this": in the order things happen, the attestors' hold attestation, the evaluators' verdict, any
 * dispute and the settlement (or the cover and the voided hold), each with its HashScan link. Shared by the
 * customer's job page and the public audit page. Renders nothing for a job without governed fields.
 */
import { useEffect, useState } from "react";
import type { AuditJob } from "@/lib/hire/api";
import { dollars, hashscanTx, timeLeft, usdc } from "@/lib/hire/format";
import styles from "./Hire.module.css";

type GovernedJob = Pick<AuditJob, "state" | "attestation" | "verdict" | "dispute" | "settlement" | "holdVoided" | "cover" | "tipSplit" | "txs" | "rejected" | "failure" | "evaluation">;

/** Unix seconds, ticking once a second until `until` has passed (and not at all without one). */
export function useNowSec(until?: number): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (until === undefined) return;
    const tick = () => {
      const n = Math.floor(Date.now() / 1000);
      setNow(n);
      if (n >= until) clearInterval(id);
    };
    const first = setTimeout(tick, 0);
    const id = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [until]);
  return now;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function Tx({ hash, label }: { hash?: string; label: string }) {
  if (!hash) return null;
  return (
    <>
      {" "}
      <a href={hashscanTx(hash)} target="_blank" rel="noopener noreferrer" className={styles.txLink}>
        {label}
      </a>
    </>
  );
}

function settledParts(split?: Record<string, string>): string {
  const parts: string[] = [];
  if (split?.toLenders !== undefined) parts.push(`lenders repaid ${usdc(split.toLenders)}`);
  if (split?.feeKept !== undefined) parts.push(`fee ${usdc(split.feeKept)}`);
  return parts.length ? `Settled: ${parts.join(", ")}.` : "Settled.";
}

export function isGoverned(job: GovernedJob): boolean {
  return !!(job.attestation || job.verdict || job.dispute || job.settlement || job.holdVoided);
}

/** `customer` is the job's own customer (the token holder); `public` is anyone reading the audit page. */
export function GovernedBlock({ job, viewer = "public" }: { job: GovernedJob; viewer?: "customer" | "public" }) {
  const finalAt = job.verdict?.finalAt;
  const now = useNowSec(finalAt);
  if (!isGoverned(job)) return null;

  const { attestation, verdict, dispute, settlement, holdVoided, cover } = job;
  const left = verdict && finalAt !== undefined ? timeLeft(finalAt, now) : null;
  const covered = job.state === "covered" || !!settlement?.covered;
  const split = settlement?.split;
  const financingOnly = !verdict && !dispute && !job.evaluation;
  const rejected = !!job.rejected || job.failure === "CUSTOMER_REJECTED";
  const coverTx = cover?.tx ?? job.txs?.cover;

  const heading = financingOnly ? "How this job was financed and settled" : "Who checked this";

  return (
    <section className={styles.panel} aria-label={heading}>
      <h2 className={styles.panelTitle}>{heading}</h2>
      <ol className={styles.govList}>
        {attestation && (
          <li>
            Card hold attested: {plural(attestation.signers.length, "attestor")} signed.
            <Tx hash={attestation.tx} label="View attestation transaction" />
            {!attestation.tx && <span className={styles.muted}> (already recorded on chain)</span>}
          </li>
        )}
        {verdict && (
          <li>
            Verdict: <strong className={verdict.outcome === "pass" ? styles.ok : styles.bad}>{verdict.outcome === "pass" ? "Pass" : "Fail"}</strong>, {plural(verdict.signers.length, "evaluator")} signed.
            <Tx hash={verdict.tx} label="View verdict transaction" />
            {left && <span className={styles.muted}> Open to dispute for {left}.</span>}
          </li>
        )}
        {dispute && (
          <li>
            {dispute.by === "operator" ? "The operator disputed this result." : viewer === "customer" ? "You disputed this result." : "The customer disputed this result."}
            <Tx hash={dispute.txs.dispute} label="View dispute transaction" />
            {dispute.status === "open" && " The arbiters are re-checking the work."}
            {dispute.status === "resolved" &&
              (dispute.overturned
                ? ` The arbiters ruled: the result was overturned to ${dispute.outcome === "pass" ? "pass" : "fail"}.`
                : ` The arbiters ruled: the ${dispute.outcome === "fail" ? "fail" : "pass"} stands.`)}
            {dispute.status === "expired" && " No ruling came in time, so the original verdict stands."}
            <Tx hash={dispute.txs.resolve} label="View ruling transaction" />
            <Tx hash={dispute.txs.expire} label="View expiry transaction" />
          </li>
        )}
        {financingOnly && rejected && (
          <li>{viewer === "customer" ? "You rejected this result. Your card was not charged." : "The customer rejected this result. The card was not charged."}</li>
        )}
        {holdVoided && (
          <li>
            {financingOnly ? "Card hold released: nothing was charged." : "Card hold voided: nothing was charged."}
            <Tx hash={holdVoided.tx} label="View hold void transaction" />
          </li>
        )}
        {covered && (
          <li>
            The lenders were covered from the operator&apos;s stake{cover && cover.fromStake !== "0" ? ` (${usdc(cover.fromStake)})` : ""}.
            <Tx hash={coverTx} label="View cover transaction" />
          </li>
        )}
        {settlement && !settlement.covered && (
          <li>
            {financingOnly && "Card captured and lenders repaid. "}
            {settledParts(split)}
            {job.tipSplit && job.tipSplit.operator + job.tipSplit.lenders + job.tipSplit.reserve > 0 && (
              <> Tip split: operator {dollars(job.tipSplit.operator)}, lenders {dollars(job.tipSplit.lenders)}, reserve {dollars(job.tipSplit.reserve)}.</>
            )}
            <Tx hash={settlement.tx} label="View settlement transaction" />
          </li>
        )}
      </ol>
    </section>
  );
}

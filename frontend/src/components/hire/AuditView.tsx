"use client";

/**
 * /audit/[id]: the public record of one card job, readable by anyone with the job id and no token. It shows the
 * job's status, who checked it, its history and the contracts of the governed card stack. The service publishes no
 * brief or deliverable here, only what is on chain or in the public audit view.
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CARD_HCS_TOPIC, CardApiError, getAudit, getStack, type AuditJob, type CardStack } from "@/lib/hire/api";
import { dollars, hashscanContract, hashscanTopic, hashscanTx, isFinal, stateLabel, usdc } from "@/lib/hire/format";
import { GovernedBlock } from "./GovernedBlock";
import { HireChrome } from "./HireApp";
import styles from "./Hire.module.css";

export type AuditDeps = {
  getAudit: (id: string) => Promise<AuditJob>;
  getStack: () => Promise<CardStack | null>;
  intervalMs?: number;
};

const defaultDeps: AuditDeps = { getAudit: (id) => getAudit(id), getStack: () => getStack() };

/** Plain words for the history events the service writes; any other event is shown by its name. */
const EVENTS: Record<string, string> = {
  created: "Job created",
  holdConfirmed: "Card hold confirmed",
  hold_attested: "Hold attested by the attestors",
  funded: "Lenders funded the job",
  stake_locked: "Operator stake locked",
  financed: "Agent started the work",
  delivered: "Work delivered",
  verdict_submitted: "Verdict submitted by the evaluators",
  evaluatedPass: "Work passed the checks",
  evaluatedFail: "Work failed the checks",
  dispute_opened: "Verdict disputed",
  dispute_resolved: "Dispute ruled on",
  dispute_expired: "Dispute expired without a ruling",
  accepted: "Customer accepted",
  captured: "Card charged",
  settled_on_chain: "Settled on chain",
  stake_released: "Operator stake released",
  repaid: "Lenders repaid",
  released: "Card hold released",
  hold_voided: "Card hold voided by the attestors",
  hold_closed: "Card hold closed",
  covered: "Lenders covered from the operator's stake",
  error: "A step was retried",
  verdict_stale: "Verdict was refreshed and signed again",
  dispute_window_cut: "Accepted before the dispute window ended, because the card hold was about to expire",
  settle_after_cover: "Settlement recorded after the lenders were already covered",
  cover_halt_cleared: "Cover was restarted by the operator",
  cover_failed: "Covering the lenders failed and was paused",
  cover_resolved: "Covering the lenders completed",
  cover_waiting: "Covering the lenders is waiting for funds",
  cover_unfunded: "Covering the lenders could not be funded yet",
  cover_unconfirmed: "Covering the lenders is being confirmed",
  customer_rejected: "Customer rejected the result",
  capture_noted: "Card capture noted on chain",
  capture_note_failed: "Noting the card capture on chain failed and was stopped",
  settle_blocked: "Settlement is waiting for the float",
  finance_recovered: "Financing was found on chain after a retry",
  finance_unconfirmed: "Financing could not be confirmed",
  late_hold_cancelled: "A late card hold was cancelled",
  stake_slashed: "Operator stake taken to repay the lenders",
  stake_unwound: "Operator stake lock undone",
  operator_suspended: "Operator suspended",
  chargeback_opened: "The customer's bank opened a chargeback",
  chargeback_won: "Chargeback won",
  chargeback_lost: "Chargeback lost",
  holdLost: "Card hold lost",
  holdFailed: "Card hold failed",
  financingFailed: "Financing failed",
  deadlinePassed: "Deadline passed",
  attestationRefused: "Attestors refused the hold",
};

/** Financing-only mode: nobody checks the work, so a delivery is simply ready for the customer. */
const FINANCING_ONLY_EVENTS: Record<string, string> = {
  evaluatedPass: "Ready for the customer's review",
};

/** A readable name for an event with no wording of its own: `made_up_event` becomes "made up event". */
const humanise = (event: string): string => event.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();

/** The service's failure codes in plain words, for a reader who is not the customer; an unknown code shows as is. */
const FAILURES: Record<string, string> = {
  CUSTOMER_REJECTED: "The customer rejected the result, so the card was not charged.",
  DEADLINE_PASSED: "The agent did not deliver in time, so the card was not charged.",
  CREDIT_DECLINED: "Lenders would not fund the job.",
  FINANCE_UNCONFIRMED: "Funding could not be confirmed before the deadline.",
  HOLD_LOST: "The card hold was lost before it could be charged.",
  HOLD_AMOUNT_MISMATCH: "The amount held on the card did not match the job, so the hold was released.",
  TOO_MANY_OPEN_JOBS: "The customer had too many jobs open at once.",
  EXPOSURE_EXCEEDED: "The customer had too many jobs open at once.",
  DEADLINE_PAST: "The card's hold window was too short for the job.",
  HOLD_TOO_SHORT: "The card's hold window was too short for the job.",
  UNKNOWN_AGENT: "The agent left the catalogue.",
  OPERATOR_SUSPENDED: "The agent's operator is suspended.",
  OPERATOR_UNAVAILABLE: "The agent's operator was unavailable.",
  ABANDONED: "Checkout was not completed within 24 hours.",
  ATTESTATION_REFUSED: "The card hold was refused by the attestors.",
  ATTESTATION_UNAVAILABLE: "The attestors could not be reached in time.",
  EVALUATION_FAILED: "The work did not pass the checks.",
  EVALUATION_UNAVAILABLE: "The evaluators did not give a verdict in time.",
  DISPUTE_UPHELD: "The arbiters upheld a dispute against the result.",
};

/** The job's transactions in the order money moves, each with what it proves. */
const MONEY_TXS: { key: string; label: string }[] = [
  { key: "finance", label: "Lenders advanced the money" },
  { key: "lock", label: "Operator stake locked against the job" },
  { key: "repay", label: "Lenders repaid from the card payment" },
  { key: "tip", label: "Tip paid out" },
  { key: "cover", label: "Lenders repaid from the operator's stake" },
  { key: "release", label: "Operator stake released" },
];

/** Plain words for the HCS event types the card service publishes. */
const hcsLabel = (type: string): string => EVENTS[type] ?? humanise(type.replace(/^Card/, ""));

/** What each contract of the stack enforces, in the order they are listed. */
const VERDICT_KEYS = new Set(["verdictRegistry", "evaluators", "arbiters"]);

const CONTRACTS: { key: string; label: string; does: string }[] = [
  { key: "holdAttestor", label: "Hold attestor", does: "Accepts a card hold only when a quorum of attestors signed it and the customer limits allow it." },
  { key: "verdictRegistry", label: "Verdict registry", does: "Records one evaluator-quorum verdict per job, keeps its dispute window and takes disputes and the arbiters' rulings." },
  { key: "settlementVault", label: "Settlement vault", does: "Splits a captured payment between the lenders, the fee and the tip, and only after a quorum attested the capture." },
  { key: "stakeVaultV2", label: "Stake vault", does: "Locks the operator's stake against each job and pays the lenders from it when a job fails." },
  { key: "attestors", label: "Attestors", does: "The independent signers that vouch for card holds and captures; a quorum must agree." },
  { key: "evaluators", label: "Evaluators", does: "The independent signers that check delivered work and sign the verdict; a quorum must agree." },
  { key: "arbiters", label: "Arbiters", does: "The independent signers that re-check disputed work and rule on it." },
  { key: "council", label: "Council", does: "The group that owns the stack and decides changes to it." },
  { key: "timelock", label: "Timelock", does: "Holds every council change for a delay before it can take effect, so a change can be seen before it happens." },
];

type View = { kind: "loading" } | { kind: "notFound" } | { kind: "unreachable" } | { kind: "ok"; job: AuditJob };

export function AuditView({ jobId, deps = defaultDeps }: { jobId: string; deps?: AuditDeps }) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [stack, setStack] = useState<CardStack | null>(null);
  const [stackError, setStackError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const load = useCallback(() => {
    setView({ kind: "loading" });
    setAttempt((n) => n + 1);
  }, []);

  // The job is read again every few seconds until it is in a final state. A first failure ends the loop (the retry
  // button starts it again); a later one keeps the last record and tries again.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const base = deps.intervalMs ?? 3000;
    let shown = false;
    const tick = async () => {
      let again = true;
      try {
        const job = await deps.getAudit(jobId);
        if (stopped) return;
        shown = true;
        setView({ kind: "ok", job });
        again = !isFinal(job);
      } catch (e) {
        if (stopped) return;
        if (!shown) {
          setView(e instanceof CardApiError && e.status === 404 ? { kind: "notFound" } : { kind: "unreachable" });
          again = false;
        }
      }
      if (again && !stopped) timer = setTimeout(() => void tick(), base);
    };
    timer = setTimeout(() => void tick(), 0);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, deps, attempt]);

  useEffect(() => {
    let stopped = false;
    deps
      .getStack()
      .then((s) => {
        if (stopped) return;
        setStack(s);
        setStackError(false);
      })
      .catch(() => !stopped && setStackError(true));
    return () => {
      stopped = true;
    };
  }, [deps, attempt]);

  const job = view.kind === "ok" ? view.job : undefined;
  const financingOnly = stack?.verdictsRequired === false || (!!job && !job.verdict && !job.evaluation && !job.dispute);

  return (
    <HireChrome>
      <h1 className={styles.title}>Public record of a job</h1>
      <p className={styles.muted}>Anyone can read this page without signing in. It shows how the job was financed and what happened to the money, with every transaction on HashScan. It never shows the brief, the work or any card details.</p>

      {view.kind === "loading" && <p className={styles.muted}>Loading…</p>}
      {view.kind === "notFound" && <p className={styles.notice}>There is no job with this id. Check the link, or ask whoever sent it for the right one.</p>}
      {view.kind === "unreachable" && (
        <div className={styles.disputeBox}>
          <p role="alert" className={styles.error}>
            Could not reach the card service, so this record cannot be shown right now.
          </p>
          <button type="button" className={styles.secondary} onClick={load}>
            Try again
          </button>
        </div>
      )}

      {job && (
        <>
          <section className={`${styles.statusCard} ${job.state === "settled" ? styles.toneOk : isFinal(job) ? styles.toneMuted : styles.toneLive}`} aria-label="Status">
            <p className={styles.stateLabel}>{stateLabel(job.state)}</p>
            <p className={styles.muted}>
              Job <span className={styles.addr}>{job.id}</span> · agent {job.agentId} · price {dollars(job.priceCents)}
              {job.capturedCents !== undefined && ` · charged ${dollars(job.capturedCents)}`}
            </p>
            {job.failure && <p className={styles.muted} data-testid="audit-failure">{FAILURES[job.failure] ?? `Stopped: ${job.failure}.`}</p>}
            <p className={styles.hint}>
              <Link href={`/audit/agents/${encodeURIComponent(job.agentId)}`}>This agent&apos;s profit and loss</Link> · <Link href="/audit/reserves">Proof of reserves</Link>
            </p>
          </section>

          <GovernedBlock job={job} />

          {(job.fundedUsdc !== undefined || MONEY_TXS.some((t) => job.txs?.[t.key])) && (
            <section className={styles.panel} aria-label="Money">
              <h2 className={styles.panelTitle}>Where the money went</h2>
              {job.fundedUsdc !== undefined && (
                <p data-testid="funded">
                  Lenders advanced <strong className={styles.amount}>{usdc(job.fundedUsdc)}</strong> USDC on Hedera so the agent could pay for what it needed.
                </p>
              )}
              <ol className={styles.govList}>
                {MONEY_TXS.filter((t) => job.txs?.[t.key]).map((t) => (
                  <li key={t.key}>
                    {t.label}.{" "}
                    <a href={hashscanTx(job.txs![t.key])} target="_blank" rel="noopener noreferrer" className={styles.txLink}>
                      View on HashScan
                    </a>
                  </li>
                ))}
              </ol>
              {(job.receivableId || job.holdHash) && (
                <dl className={styles.facts}>
                  {job.receivableId && (
                    <>
                      <dt>Receivable</dt>
                      <dd className={styles.addr}>{job.receivableId}</dd>
                    </>
                  )}
                  {job.holdHash && (
                    <>
                      <dt>Card hold fingerprint</dt>
                      <dd className={styles.addr}>{job.holdHash}</dd>
                    </>
                  )}
                </dl>
              )}
            </section>
          )}

          {job.hcs && job.hcs.length > 0 && (
            <section className={styles.panel} aria-label="Hedera audit trail">
              <h2 className={styles.panelTitle}>On the Hedera audit trail</h2>
              <p className={styles.muted}>Each money event of this job is also published as a message on a Hedera Consensus Service topic, in order and with a timestamp nobody can change.</p>
              <ol className={styles.govList}>
                {job.hcs.map((m, i) => (
                  <li key={`${m.type}-${i}`}>
                    {hcsLabel(m.type)}
                    {m.sequence !== undefined ? (
                      CARD_HCS_TOPIC ? (
                        <>
                          {" "}
                          <a href={hashscanTopic(CARD_HCS_TOPIC, m.sequence)} target="_blank" rel="noopener noreferrer" className={styles.txLink}>
                            message #{m.sequence}
                          </a>
                        </>
                      ) : (
                        <span className={styles.muted}> (message #{m.sequence})</span>
                      )
                    ) : (
                      <span className={styles.muted}> (waiting to be published)</span>
                    )}
                  </li>
                ))}
              </ol>
            </section>
          )}

          <section className={styles.panel} aria-label="History">
            <h2 className={styles.panelTitle}>History</h2>
            <ol className={styles.timeline} aria-label="History of the job">
              {job.history.map((h, i) => (
                <li key={`${h.event}-${i}`}>
                  <span className={styles.timelineAt}>{new Date(h.at * 1000).toLocaleString()}</span>
                  {(financingOnly ? FINANCING_ONLY_EVENTS[h.event] : undefined) ?? EVENTS[h.event] ?? humanise(h.event)}
                </li>
              ))}
            </ol>
          </section>
        </>
      )}

      {stack && (
        <section className={styles.panel} aria-label="Contracts">
          <h2 className={styles.panelTitle}>Contracts</h2>
          <p className={styles.muted}>The contracts on Hedera testnet that hold and move the money for this job. Each address opens on HashScan.</p>
          {stack.verdictsRequired === false && <p className={styles.muted}>This deployment is financing-only: the customer accepts or rejects the work; no third party judges it.</p>}
          <ul className={styles.contracts}>
            {CONTRACTS.filter((c) => typeof stack[c.key] === "string" && !(stack.verdictsRequired === false && VERDICT_KEYS.has(c.key))).map((c) => (
              <li key={c.key}>
                <strong>{c.label}</strong>
                <br />
                <a href={hashscanContract(stack[c.key] as string)} target="_blank" rel="noopener noreferrer" className={`${styles.txLink} ${styles.addr}`}>
                  {stack[c.key] as string}
                </a>
                <br />
                <span className={styles.muted}>{c.does}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {job && stackError && <p className={styles.muted}>Could not load the contract list.</p>}
      <p className={styles.hint}>Hedera testnet and Stripe test mode: no real money moves. The attestors are run by the Cash2ETH team today, so the page shows that several signers agreed, not that they are independent.</p>
    </HireChrome>
  );
}

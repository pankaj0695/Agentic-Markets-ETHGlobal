"use client";

/**
 * /audit/reserves: proof of reserves. The card service reconciles, every 24 hours, what Stripe received for each
 * captured card job against what was settled on Hedera, and what lenders are owed against the float, the operators'
 * stake and the open card holds. This page shows the latest report as it is, mismatches included: a check that
 * catches something is the point. No sign-in.
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { CARD_HCS_TOPIC, getReserves, type Mismatch, type ReservesReport } from "@/lib/hire/api";
import { hashscanTopic, hashscanTx, usdc } from "@/lib/hire/format";
import { HireChrome } from "../hire/HireApp";
import hire from "../hire/Hire.module.css";
import styles from "./Audit.module.css";

export type ReservesDeps = { getReserves: () => Promise<ReservesReport | null>; now?: () => number };

const defaultDeps: ReservesDeps = { getReserves: () => getReserves() };

const MISMATCH_WORDS: Record<string, string> = {
  missing_settlement: "The card was charged, but no settlement for it was found on chain.",
  amount_difference: "The amount the card paid and the amount settled on chain differ.",
  settlement_without_capture: "Money was settled on chain for a job whose card was never charged.",
};

const PART_WORDS: Record<string, string> = {
  float: "the settlement float",
  stake: "the stake vault",
  holds: "the open card holds",
  stripe: "Stripe",
  settlement: "the on-chain settlement",
};

/** "3 h ago", "12 min ago", "just now" from unix seconds. */
export function ago(at: number, nowSec: number): string {
  const s = Math.max(0, Math.floor(nowSec - at));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function JobLink({ id }: { id: string }) {
  return (
    <Link href={`/audit/${encodeURIComponent(id)}`} className={styles.mono}>
      {id}
    </Link>
  );
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className={styles.tile}>
      <span className={styles.tileLabel}>{label}</span>
      <span className={styles.tileValue}>{value}</span>
      {note && <span className={styles.tileNote}>{note}</span>}
    </div>
  );
}

const issueCount = (r: ReservesReport) => r.mismatches.length + r.capturedThenFailed.length + r.coveredThenCaptured.length + r.errors.length;

/** `nowSec` is when the report was read, for "written 3 h ago". */
type View = { kind: "loading" } | { kind: "none" } | { kind: "error" } | { kind: "ok"; report: ReservesReport; nowSec: number };

export function ReservesView({ deps = defaultDeps }: { deps?: ReservesDeps }) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let live = true;
    deps
      .getReserves()
      .then((report) => live && setView(report ? { kind: "ok", report, nowSec: Math.floor((deps.now ? deps.now() : Date.now()) / 1000) } : { kind: "none" }))
      .catch(() => live && setView({ kind: "error" }));
    return () => {
      live = false;
    };
  }, [deps, attempt]);

  const r = view.kind === "ok" ? view.report : undefined;
  const nowSec = view.kind === "ok" ? view.nowSec : 0;

  return (
    <HireChrome wide>
      <header className={styles.head}>
        <p className={styles.kicker}>Public audit</p>
        <h1 className={hire.title}>Proof of reserves</h1>
        <p className={styles.lede}>
          Do the card dollars and the on-chain dollars agree? Every 24 hours the service checks each captured card payment against its settlement on Hedera, and what lenders are owed against the money that backs it. This is the latest report, unedited.
        </p>
      </header>

      {view.kind === "loading" && <p className={hire.muted}>Loading the latest report…</p>}
      {view.kind === "none" && <p className={hire.notice}>No report has been written yet. The first one appears within 24 hours of the service starting.</p>}
      {view.kind === "error" && (
        <div className={hire.disputeBox}>
          <p role="alert" className={hire.error}>
            Could not reach the card service, so the report cannot be shown right now.
          </p>
          <button type="button" className={hire.secondary} onClick={reload}>
            Try again
          </button>
        </div>
      )}

      {r && (
        <>
          <section aria-label="Result" className={styles.head}>
            <span data-testid="reserves-status" className={`${styles.badge} ${r.ok ? styles.badgeOk : styles.badgeBad}`}>
              {r.ok ? "Books balance" : `${issueCount(r)} ${issueCount(r) === 1 ? "issue" : "issues"} found`}
            </span>
            <p className={hire.muted}>
              Written {ago(r.at, nowSec)} ({new Date(r.at * 1000).toLocaleString()}) · {r.jobs.length} captured {r.jobs.length === 1 ? "job" : "jobs"} checked · settlements read from {r.settlementSource === "chain" ? "the chain" : "the job records"}
            </p>
          </section>

          <section className={styles.tiles} aria-label="Balances">
            <Tile label="Lenders are owed" value={usdc(r.obligations.lendersOwedUsdc)} note={`${r.obligations.openJobs} open ${r.obligations.openJobs === 1 ? "job" : "jobs"}`} />
            {r.stake && <Tile label="Operator stake in the vault" value={usdc(r.stake.vaultBalanceUsdc)} note={`of which ${usdc(r.stake.reserveUsdc)} reserve`} />}
            {r.float && <Tile label="Settlement float available" value={usdc(r.float.availableUsdc)} note={`${usdc(r.float.outstandingUsdc)} outstanding`} />}
            {r.holds && <Tile label="Open card holds" value={usdc(r.holds.openTotalUsdc)} note="held on cards, not charged" />}
          </section>
          {r.absent.length > 0 && <p className={hire.hint}>Not part of this deployment: {r.absent.map((p) => PART_WORDS[p] ?? p).join(", ")}.</p>}

          {issueCount(r) > 0 && (
            <section className={hire.panel} aria-label="Issues">
              <h2 className={hire.panelTitle}>What the check caught</h2>
              <ul className={styles.issues}>
                {r.mismatches.map((m: Mismatch, i) => (
                  <li key={`m-${i}`} className={styles.issue}>
                    <span className={styles.issueTitle}>{MISMATCH_WORDS[m.kind] ?? m.kind}</span>
                    <br />
                    <JobLink id={m.jobId} /> <span className={hire.muted}>· {m.detail}</span>
                  </li>
                ))}
                {r.capturedThenFailed.map((c, i) => (
                  <li key={`cf-${i}`} className={styles.issue}>
                    <span className={styles.issueTitle}>A card was charged {usdc(c.capturedUsdc)} for a job that failed: the customer needs a refund.</span>
                    <br />
                    <JobLink id={c.jobId} /> <span className={hire.muted}>· {c.reason}</span>
                  </li>
                ))}
                {r.coveredThenCaptured.map((c, i) => (
                  <li key={`cc-${i}`} className={styles.issue}>
                    <span className={styles.issueTitle}>The lenders were covered from stake, and then the card was also charged {usdc(c.capturedUsdc)}.</span>
                    <br />
                    <JobLink id={c.jobId} />
                  </li>
                ))}
                {r.errors.map((e, i) => (
                  <li key={`e-${i}`} className={`${styles.issue} ${styles.issueWarn}`}>
                    <span className={styles.issueTitle}>
                      Could not read {PART_WORDS[e.part] ?? e.part}
                      {e.code === "NOT_FOUND" ? " (not found)" : ""}.
                    </span>
                    {e.jobId && (
                      <>
                        <br />
                        <JobLink id={e.jobId} />
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {r.jobs.length > 0 && (
            <section aria-label="Captured jobs" className={hire.hero}>
              <h2 className={hire.panelTitle}>Card payments against settlements</h2>
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Job</th>
                      <th>Captured</th>
                      <th className={styles.num}>Card paid</th>
                      <th className={styles.num}>Settled on chain</th>
                      <th>Match</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.jobs.map((j) => {
                      const matched = j.stripeReceivedUsdc !== undefined && j.settledUsdc !== undefined && j.stripeReceivedUsdc === j.settledUsdc;
                      return (
                        <tr key={j.jobId}>
                          <td>
                            <JobLink id={j.jobId} />
                          </td>
                          <td>{new Date(j.capturedAt * 1000).toLocaleString()}</td>
                          <td className={styles.num}>{j.stripeReceivedUsdc !== undefined ? usdc(j.stripeReceivedUsdc) : "unknown"}</td>
                          <td className={styles.num}>
                            {j.settledUsdc !== undefined ? usdc(j.settledUsdc) : "none"}
                            {j.settleTx && (
                              <>
                                {" "}
                                <a href={hashscanTx(j.settleTx)} target="_blank" rel="noopener noreferrer" className={hire.txLink}>
                                  tx
                                </a>
                              </>
                            )}
                          </td>
                          <td className={matched ? hire.ok : hire.bad}>{matched ? "Yes" : "No"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section className={hire.panel} aria-label="Fingerprint">
            <h2 className={hire.panelTitle}>Fingerprint of this report</h2>
            <p className={hire.muted}>A hash of the whole report. Anyone can recompute it from the same data, so a report cannot be changed after the fact without the hash changing.</p>
            <p className={`${hire.addr}`} data-testid="digest">
              {r.digest}
            </p>
            {r.hcs ? (
              <p>
                Published on the Hedera Consensus Service:{" "}
                {CARD_HCS_TOPIC ? (
                  <a href={hashscanTopic(CARD_HCS_TOPIC, r.hcs.sequenceNumber)} target="_blank" rel="noopener noreferrer" className={hire.txLink}>
                    message #{r.hcs.sequenceNumber}
                  </a>
                ) : (
                  <a href={hashscanTx(r.hcs.txId)} target="_blank" rel="noopener noreferrer" className={hire.txLink}>
                    message #{r.hcs.sequenceNumber}
                  </a>
                )}
              </p>
            ) : (
              <p className={hire.hint}>Not yet published to the Hedera topic.</p>
            )}
          </section>
        </>
      )}
      <p className={hire.hint}>Hedera testnet and Stripe test mode: no real money moves. Lenders are protected by operator stake and a capped reserve, not guaranteed.</p>
    </HireChrome>
  );
}

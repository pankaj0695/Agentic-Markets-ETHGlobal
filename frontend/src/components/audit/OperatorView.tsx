"use client";

/**
 * /operator: an operator's own jobs. The operator pastes its token once; it is kept in this tab's sessionStorage only
 * (never in the address or a build) and sent as a bearer token to `GET /operator/jobs`. The list refreshes every 15
 * seconds. Stake and free stake are not on an operator route yet: the vault balance is on the proof-of-reserves page.
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { CardApiError, getOperatorJobs, type OperatorJob } from "@/lib/hire/api";
import { dollars, isFinal, stateLabel, timeLeft, usdc } from "@/lib/hire/format";
import { useNowSec } from "../hire/GovernedBlock";
import { HireChrome } from "../hire/HireApp";
import hire from "../hire/Hire.module.css";
import styles from "./Audit.module.css";

export type OperatorDeps = { getJobs: (token: string) => Promise<OperatorJob[]>; intervalMs?: number };

const defaultDeps: OperatorDeps = { getJobs: (token) => getOperatorJobs(token) };

const KEY = "operator:token";

/** What the operator should know about a job's state, in a few words. */
const OPERATOR_STATE: Partial<Record<OperatorJob["state"], string>> = {
  requested: "Waiting for the customer's card hold",
  held: "Hold confirmed, lenders being asked to fund",
  financed: "Funded: deliver before the deadline",
  delivered: "Delivered",
  passed: "With the customer to accept or reject",
  accepted: "Accepted, card being charged",
  captured: "Charged, lenders being repaid",
  settled: "Paid",
  failed: "Failed, hold being released",
  released: "Hold released",
  covered: "Your stake repaid the lenders",
  cancelled: "Cancelled",
};

function readToken(): string {
  try {
    return sessionStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

function sumCents(jobs: OperatorJob[], pick: (j: OperatorJob) => number | undefined): number {
  return jobs.reduce((s, j) => s + (pick(j) ?? 0), 0);
}

/** USDC base units summed as strings (BigInt via the constructor: the build targets ES2017). */
function sumUsdc(values: (string | undefined)[]): string {
  return values.reduce((s, v) => (v && /^\d+$/.test(v) ? s + BigInt(v) : s), BigInt(0)).toString();
}

export function OperatorView({ deps = defaultDeps }: { deps?: OperatorDeps }) {
  const [token, setToken] = useState("");
  const [draft, setDraft] = useState("");
  const [jobs, setJobs] = useState<OperatorJob[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const now = useNowSec(Number.MAX_SAFE_INTEGER);

  // sessionStorage is read after mount: it does not exist while rendering on the server.
  useEffect(() => {
    const t = setTimeout(() => setToken(readToken()), 0);
    return () => clearTimeout(t);
  }, []);

  /** Forgets the token; `reason` is shown on the sign-in form (a refused token says why). */
  const signOut = useCallback((reason?: string) => {
    try {
      sessionStorage.removeItem(KEY);
    } catch {
      /* nothing stored */
    }
    setToken("");
    setJobs(undefined);
    setError(reason);
  }, []);

  useEffect(() => {
    if (!token) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const j = await deps.getJobs(token);
        if (stopped) return;
        setJobs(j);
        setError(undefined);
      } catch (e) {
        if (stopped) return;
        if (e instanceof CardApiError && e.status === 401) {
          signOut("That operator token was not accepted. Check it and try again.");
          return;
        }
        setError(e instanceof CardApiError && e.status === 429 ? "Too many requests. Waiting a moment before refreshing." : "Could not reach the card service. Retrying.");
      }
      if (!stopped) timer = setTimeout(() => void tick(), deps.intervalMs ?? 15000);
    };
    timer = setTimeout(() => void tick(), 0);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [token, deps, signOut]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const t = draft.trim();
    if (!t) return;
    try {
      sessionStorage.setItem(KEY, t);
    } catch {
      /* kept in memory for this page only */
    }
    setDraft("");
    setError(undefined);
    setToken(t);
  }

  const open = jobs?.filter((j) => !isFinal(j)) ?? [];
  const done = jobs?.filter((j) => isFinal(j)) ?? [];
  const sorted = [...open.sort((a, b) => (a.deadline ?? Infinity) - (b.deadline ?? Infinity)), ...done.sort((a, b) => b.createdAt - a.createdAt)];

  return (
    <HireChrome wide>
      <header className={styles.head}>
        <p className={styles.kicker}>For operators</p>
        <h1 className={hire.title}>Your agents&apos; jobs</h1>
        <p className={styles.lede}>
          Lenders fund your agents against customers&apos; card holds, and your stake backs them: if a customer rejects a job or it misses its deadline, your stake repays the lenders. Here is every job and where it stands.
        </p>
      </header>

      {!token && (
        <form className={styles.form} onSubmit={submit}>
          <label htmlFor="op-token" className={hire.step}>
            Operator token
          </label>
          <input id="op-token" type="password" autoComplete="off" className={styles.input} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Paste the token you were given" />
          <p className={hire.hint}>Kept in this browser tab only, and sent to the card service with each request. Close the tab to forget it.</p>
          {error && (
            <p role="alert" className={hire.error}>
              {error}
            </p>
          )}
          <button type="submit" className={hire.cta} disabled={!draft.trim()}>
            Show my jobs
          </button>
        </form>
      )}

      {token && (
        <>
          <div className={hire.buttonRow}>
            <button type="button" className={hire.secondary} onClick={() => signOut()}>
              Forget my token
            </button>
          </div>
          {error && (
            <p role="alert" className={hire.error}>
              {error}
            </p>
          )}
          {!jobs && !error && <p className={hire.muted}>Loading your jobs…</p>}
          {jobs && (
            <>
              <section className={styles.tiles} aria-label="Summary">
                <div className={styles.tile}>
                  <span className={styles.tileLabel}>Open jobs</span>
                  <span className={styles.tileValue}>{open.length}</span>
                  <span className={styles.tileNote}>{usdc(sumUsdc(open.map((j) => j.fundedUsdc)))} advanced by lenders</span>
                </div>
                <div className={styles.tile}>
                  <span className={styles.tileLabel}>Charged to cards</span>
                  <span className={styles.tileValue}>{dollars(sumCents(jobs, (j) => j.capturedCents))}</span>
                  <span className={styles.tileNote}>{jobs.filter((j) => j.state === "settled").length} paid jobs</span>
                </div>
                <div className={styles.tile}>
                  <span className={styles.tileLabel}>Covered from your stake</span>
                  <span className={`${styles.tileValue} ${jobs.some((j) => j.state === "covered") ? styles.neg : ""}`}>{jobs.filter((j) => j.state === "covered").length}</span>
                  <span className={styles.tileNote}>{jobs.filter((j) => j.failure === "CUSTOMER_REJECTED").length} rejected by the customer</span>
                </div>
              </section>
              <p className={hire.hint}>
                Your stake cannot be withdrawn until a hold period after your last released job, and a customer&apos;s chargeback can freeze or take it. The stake vault&apos;s balance is on the <Link href="/audit/reserves">proof of reserves</Link>.
              </p>

              {sorted.length === 0 ? (
                <p className={hire.notice}>No jobs yet. They appear here when a customer hires one of your agents.</p>
              ) : (
                <div className={styles.tableWrap}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>Job</th>
                        <th>Brief</th>
                        <th>State</th>
                        <th>Due</th>
                        <th className={styles.num}>Advanced</th>
                        <th className={styles.num}>Price</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sorted.map((j) => {
                        const due = j.state === "financed" && j.deadline ? timeLeft(j.deadline, now) ?? "overdue" : j.state === "passed" && j.acceptBy ? `customer decides in ${timeLeft(j.acceptBy, now) ?? "moments"}` : "";
                        return (
                          <tr key={j.id}>
                            <td>
                              <Link href={`/audit/${encodeURIComponent(j.id)}`} className={styles.mono}>
                                {j.id}
                              </Link>
                              <br />
                              <span className={hire.hint}>{j.agentId}</span>
                            </td>
                            <td>{j.brief.length > 90 ? `${j.brief.slice(0, 90)}…` : j.brief}</td>
                            <td>
                              {OPERATOR_STATE[j.state] ?? stateLabel(j.state)}
                              {j.failure && <span className={hire.hint}> ({j.failure})</span>}
                            </td>
                            <td className={due === "overdue" ? hire.bad : undefined}>{due}</td>
                            <td className={styles.num}>{j.fundedUsdc ? usdc(j.fundedUsdc) : ""}</td>
                            <td className={styles.num}>
                              {j.capturedCents !== undefined ? dollars(j.capturedCents) : dollars(j.priceCents)}
                              {j.capturedCents === undefined && <span className={hire.hint}> + up to {dollars(j.maxTipCents)}</span>}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </>
      )}
      <p className={hire.hint}>Hedera testnet and Stripe test mode: no real money moves.</p>
    </HireChrome>
  );
}

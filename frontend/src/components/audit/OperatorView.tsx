"use client";

/**
 * /operator: an operator's own stake and jobs. The operator pastes its token once; it is kept in this tab's
 * sessionStorage only (never in the address or a build) and sent as a bearer token to `GET /operator/stake` and
 * `GET /operator/jobs`. Both refresh every 15 seconds. The stake panel says whether each agent can take a new job,
 * the rules panel sets which cards each agent works for (by the card's record), and each job shows its card's record.
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { CardApiError, getOperatorAgents, getOperatorJobs, getOperatorStake, setAgentRules, type CardRecord, type CustomerRules, type OperatorAgent, type OperatorJob, type OperatorStake, type StakeRefusal } from "@/lib/hire/api";
import { dollars, hashscanAccount, isFinal, stateLabel, timeLeft, usdc } from "@/lib/hire/format";
import { useNowSec } from "../hire/GovernedBlock";
import { HireChrome } from "../hire/HireApp";
import { RulesPanel } from "./RulesPanel";
import hire from "../hire/Hire.module.css";
import styles from "./Audit.module.css";

/**
 * `getStake` resolves null when the service has no stake vault; without it the stake panel is not shown. Without
 * `getAgents` and `saveRules` the rules panel is not shown.
 */
export type OperatorDeps = {
  getJobs: (token: string) => Promise<OperatorJob[]>;
  getStake?: (token: string) => Promise<OperatorStake | null>;
  getAgents?: (token: string) => Promise<OperatorAgent[]>;
  saveRules?: (token: string, agentId: string, rules: CustomerRules) => Promise<CustomerRules>;
  intervalMs?: number;
};

const defaultDeps: OperatorDeps = {
  getJobs: (token) => getOperatorJobs(token),
  getStake: (token) => getOperatorStake(token),
  getAgents: (token) => getOperatorAgents(token),
  saveRules: async (token, agentId, rules) => (await setAgentRules(token, agentId, rules)).rules,
};

/** A card's record in a few words for the jobs table. */
export function cardRecordText(r: CardRecord | undefined): string {
  if (!r) return "";
  if (r.decided === 0 && r.chargebacks === 0) return "new card";
  return `${r.accepted} accepted, ${r.rejected} rejected${r.chargebacks > 0 ? `, ${r.chargebacks} chargebacks` : ""}`;
}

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

/** a - b in USDC base units, never below zero. */
function minusUsdc(a: string, b: string): string {
  const d = BigInt(a) - BigInt(b);
  return (d > BigInt(0) ? d : BigInt(0)).toString();
}

const positive = (base: string | undefined) => base !== undefined && /^\d+$/.test(base) && BigInt(base) > BigInt(0);

/** Why an agent cannot take a new job, in the operator's terms. */
export function refusalText(r: StakeRefusal, need?: string): string {
  switch (r) {
    case "OPERATOR_HAS_DEBT":
      return "Paused: your stake owes a debt. Repay it before the agent takes new jobs.";
    case "OPERATOR_NO_FREE_STAKE":
      return "Paused: no free stake is left above the vault's smallest lock. Add stake or wait for open jobs to finish.";
    case "OPERATOR_LOCK_LIMIT":
      return "Paused: the vault's limit on open jobs at once is reached. New jobs resume as open ones finish.";
    case "OPERATOR_RECAPTURE_NOT_APPROVED":
      return "Paused: your USDC allowance to the stake vault is too low to cover your open advances. Approve more.";
    case "OPERATOR_UNDER_STAKED":
      return need ? `Paused: free stake is below the ${usdc(need)} one job needs. Add stake or wait for open jobs to finish.` : "Paused: free stake is too low to back one more job.";
    default:
      return `Paused: ${String(r)}.`;
  }
}

type StakeState = { kind: "loading" } | { kind: "none" } | { kind: "error" } | { kind: "ok"; stake: OperatorStake };

function StakePanel({ state, now }: { state: StakeState; now: number }) {
  if (state.kind === "loading" || state.kind === "none") return null;
  if (state.kind === "error") {
    return (
      <p className={hire.hint} role="status">
        The stake vault cannot be read right now. Retrying.
      </p>
    );
  }
  const s = state.stake;
  const frozen = s.frozenUsdc ?? "0";
  const locked = minusUsdc(minusUsdc(s.stakeUsdc, s.freeUsdc), frozen);
  const w = s.withdrawRequest;
  const wLeft = w ? timeLeft(w.availableAt, now) : null;
  return (
    <section aria-label="Your stake" className={hire.panel}>
      <h2 className={hire.panelTitle}>Your stake</h2>
      <div className={styles.tiles}>
        <div className={styles.tile}>
          <span className={styles.tileLabel}>Staked in the vault</span>
          <span className={styles.tileValue} data-testid="stake">
            {usdc(s.stakeUsdc)}
          </span>
          <span className={styles.tileNote}>
            <a href={hashscanAccount(s.operator)} target="_blank" rel="noopener noreferrer" className={hire.txLink}>
              your seller address
            </a>
          </span>
        </div>
        <div className={styles.tile}>
          <span className={styles.tileLabel}>Free to back new jobs</span>
          <span className={styles.tileValue} data-testid="free-stake">
            {usdc(s.freeUsdc)}
          </span>
          <span className={styles.tileNote}>{s.agents.length === 1 && s.agents[0].requiredFreeUsdc ? `one job needs ${usdc(s.agents[0].requiredFreeUsdc)}` : `smallest lock ${usdc(s.minLockUsdc)}`}</span>
        </div>
        <div className={styles.tile}>
          <span className={styles.tileLabel}>Locked for open jobs</span>
          <span className={styles.tileValue}>{usdc(locked)}</span>
          <span className={styles.tileNote}>
            {s.locks} open {s.locks === 1 ? "lock" : "locks"}
          </span>
        </div>
        {positive(frozen) && (
          <div className={styles.tile}>
            <span className={styles.tileLabel}>Frozen by chargebacks</span>
            <span className={`${styles.tileValue} ${styles.neg}`}>{usdc(frozen)}</span>
            <span className={styles.tileNote}>until the card disputes resolve</span>
          </div>
        )}
        {positive(s.debtUsdc) && (
          <div className={styles.tile}>
            <span className={styles.tileLabel}>Debt to the vault</span>
            <span className={`${styles.tileValue} ${styles.neg}`} data-testid="debt">
              {usdc(s.debtUsdc)}
            </span>
            <span className={styles.tileNote}>repay it before new jobs</span>
          </div>
        )}
      </div>
      <ul className={styles.issues} aria-label="Agents">
        {s.agents.map((a) => (
          <li key={a.agentId} className={`${styles.issue} ${a.refusal ? styles.issueWarn : styles.issueOk}`} data-testid={`agent-${a.agentId}`}>
            <span className={styles.mono}>{a.agentId}</span> · {dollars(a.priceCents)} a job ·{" "}
            {a.refusal ? <span className={hire.bad}>{refusalText(a.refusal, a.requiredFreeUsdc)}</span> : <span className={hire.ok}>Can take a new job now.</span>}
          </li>
        ))}
      </ul>
      {w && (
        <p className={hire.hint} data-testid="withdraw">
          You asked to withdraw {usdc(w.amountUsdc)}: {wLeft ? `it can be taken in ${wLeft} (${new Date(w.availableAt * 1000).toLocaleString()})` : "it can be taken now"}. Until it is taken it still backs jobs, but new jobs do not count on it.
        </p>
      )}
      <p className={hire.hint}>
        {s.withdrawHoldSec ? `Stake can be withdrawn only ${Math.round(s.withdrawHoldSec / 86400)} days after your last released job` : "Stake locked for an open job cannot be withdrawn"}, and a customer&apos;s chargeback can freeze or take it. If a customer rejects a job or it misses its deadline, the job&apos;s lock repays the lenders.
      </p>
    </section>
  );
}

export function OperatorView({ deps = defaultDeps }: { deps?: OperatorDeps }) {
  const [token, setToken] = useState("");
  const [draft, setDraft] = useState("");
  const [jobs, setJobs] = useState<OperatorJob[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [stake, setStake] = useState<StakeState>({ kind: "loading" });
  const [agents, setAgents] = useState<OperatorAgent[] | undefined>();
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
    setStake({ kind: "loading" });
    setAgents(undefined);
    setError(reason);
  }, []);

  // The agents and their rules are read once per token: the operator changes them here, and the form keeps its own state.
  useEffect(() => {
    if (!token || !deps.getAgents) return;
    let stopped = false;
    deps.getAgents(token).then(
      (a) => !stopped && setAgents(a),
      () => undefined, // a refused token is handled by the jobs read; the panel stays hidden otherwise
    );
    return () => {
      stopped = true;
    };
  }, [token, deps]);

  useEffect(() => {
    if (!token) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const readStake = async () => {
      if (!deps.getStake) return setStake({ kind: "none" });
      try {
        const s = await deps.getStake(token);
        if (!stopped) setStake(s ? { kind: "ok", stake: s } : { kind: "none" });
      } catch (e) {
        // A refused token is handled once, by the jobs read; any other failure keeps the last figures shown.
        if (!stopped && !(e instanceof CardApiError && e.status === 401)) setStake((cur) => (cur.kind === "ok" ? cur : { kind: "error" }));
      }
    };
    const tick = async () => {
      void readStake();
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
        <h1 className={hire.title}>Operator console</h1>
        <p className={styles.lede}>
          Your stake backs your agents&apos; jobs. If one is rejected or late, it repays the lenders.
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
          {jobs && <StakePanel state={stake} now={now} />}
          {jobs && agents && deps.saveRules && <RulesPanel agents={agents} save={(agentId, rules) => deps.saveRules!(token, agentId, rules)} />}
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
              {stake.kind === "none" && (
                <p className={hire.hint}>
                  This service has no stake position for you. The stake vault&apos;s balance is on the <Link href="/audit/reserves">proof of reserves</Link>.
                </p>
              )}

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
                        <th>Customer</th>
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
                            <td data-testid={`customer-${j.id}`}>{cardRecordText(j.customer)}</td>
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

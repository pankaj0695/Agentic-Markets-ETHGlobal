"use client";

/**
 * The Credit Officer's decision feed: for every cycle, what it saw, what it proposed, what the policy allowed or
 * rejected and why, what it did (HashScan / BaseScan links) and the decision's HCS message; plus the facilities it or a
 * lender paused. Wording for the owner: a strategy is a "lending offer", docking is "withdraw", a slab is a "risk level".
 */
import { useCallback, useEffect, useState } from "react";
import { HCS_TOPIC_ID } from "@/lib/admin/api";
import { fetchDecisions, fetchHolds, unitsToDecimal, usd, type Decision, type Executed, type Hold } from "@/lib/treasury/api";
import { OwnerChrome } from "./OwnerChrome";
import styles from "./Owner.module.css";

export type OfficerDeps = { decisions: () => Promise<Decision[]>; holds: () => Promise<Hold[]>; intervalMs?: number };

const defaultDeps: OfficerDeps = { decisions: () => fetchDecisions(), holds: () => fetchHolds() };

const short = (h: unknown) => {
  const s = String(h ?? "");
  return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
};
const dollars = (units: unknown) => (typeof units === "string" && /^\d+$/.test(units) ? usd(unitsToDecimal(units)) : "an amount");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A proposal or executed action in plain words. */
export function describeAction(a: { kind: string; [k: string]: unknown }): string {
  switch (a.kind) {
    case "ship_credit": {
      const levels = Array.isArray(a.slabs) ? a.slabs.map(String) : [];
      return `Open a lending offer of ${dollars(a.creditUsdc)} for risk level${levels.length === 1 ? "" : "s"} ${levels.join(", ")}`;
    }
    case "dock_strategy":
      return `Withdraw lending offer ${short(a.strategyHash)}`;
    case "place_hold":
      return `Pause facility ${short(a.facilityId)}${a.reason ? `: ${String(a.reason)}` : ""}`;
    case "release_hold":
      return `Lift the pause on facility ${short(a.facilityId)}`;
    case "mark_overdue":
      return `Mark invoice ${short(a.receivableId)} overdue`;
    case "request_topup":
      return `Ask for ${dollars(a.amountUsdc)} from your reserve`;
    case "buy_data":
      return "Buy current market prices";
    case "no_op":
      return "Do nothing this time";
    default:
      return a.kind.replace(/_/g, " ");
  }
}

const EXECUTED_LABEL: Record<string, string> = {
  ship_credit: "Lending offer opened",
  dock_strategy: "Lending offer withdrawn",
  place_hold: "Facility paused",
  release_hold: "Pause lifted",
  mark_overdue: "Invoice marked overdue",
  request_topup: "Reserve request sent",
  buy_data: "Market prices bought",
};

function proofLink(e: Executed): { href: string; label: string } | undefined {
  if (!e.hashscan) return undefined;
  return { href: e.hashscan, label: e.hashscan.includes("basescan") ? "BaseScan" : "HashScan" };
}

function routeNote(route?: string) {
  if (route === "instant") return "sent without asking you";
  if (route === "reviewed") return "waits for your approval";
  return undefined;
}

function DecisionCard({ d }: { d: Decision }) {
  return (
    <li className={styles.item}>
      <div className={styles.row}>
        <strong>{new Date(d.at).toLocaleString()}</strong>
        <span className={styles.spacer} />
        {d.hcsSequence !== null && d.hcsSequence !== undefined ? (
          <a className={styles.link} href={`https://hashscan.io/testnet/topic/${HCS_TOPIC_ID}/message/${d.hcsSequence}`} target="_blank" rel="noreferrer">
            HCS message #{d.hcsSequence}
          </a>
        ) : (
          <span className={styles.muted}>not on HCS yet</span>
        )}
      </div>

      {d.rationale && <p className={styles.quote}>{d.rationale}</p>}

      <div className={styles.section}>
        <span className={styles.sectionLabel}>What it saw</span>
        {d.signals.length === 0 ? (
          <p className={styles.muted}>Nothing unusual.</p>
        ) : (
          <ul className={styles.timeline}>
            {d.signals.map((s, i) => (
              <li key={i}>{typeof s.detail === "string" ? s.detail : s.kind}</li>
            ))}
          </ul>
        )}
      </div>

      <div className={styles.section}>
        <span className={styles.sectionLabel}>What it proposed</span>
        {d.proposals.length === 0 ? (
          <p className={styles.muted}>Nothing.</p>
        ) : (
          <ul className={styles.timeline}>
            {d.proposals.map((p, i) => {
              const v = d.verdicts[i] && d.verdicts[i].kind === p.kind ? d.verdicts[i] : undefined;
              const note = v?.ok ? routeNote(v.route) : undefined;
              return (
                <li key={i}>
                  <div className={styles.row}>
                    <span>{describeAction(p)}</span>
                    {v && <span className={`${styles.chip} ${v.ok ? styles.chipOk : styles.chipBad}`}>{v.ok ? "Allowed" : "Rejected"}</span>}
                    {note && <span className={styles.muted}>{note}</span>}
                  </div>
                  {v && !v.ok && v.reason && <p className={styles.small}>Why: {v.reason}</p>}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {d.executed.length > 0 && (
        <div className={styles.section}>
          <span className={styles.sectionLabel}>What it did</span>
          <ul className={styles.timeline}>
            {d.executed.map((e, i) => {
              const link = proofLink(e);
              return (
                <li key={i} className={styles.row}>
                  <span>{e.error ? `${describeAction(e)} failed` : (EXECUTED_LABEL[e.kind] ?? describeAction(e))}</span>
                  {e.amount && /^\d+$/.test(e.amount) && <span className={styles.muted}>{dollars(e.amount)}</span>}
                  {e.error && <span className={`${styles.small} ${styles.muted}`}>{e.error}</span>}
                  {link && (
                    <a className={styles.link} href={link.href} target="_blank" rel="noreferrer">
                      {link.label}
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </li>
  );
}

export function OfficerApp({ deps = defaultDeps }: { deps?: OfficerDeps }) {
  const [decisions, setDecisions] = useState<Decision[] | undefined>();
  const [holds, setHolds] = useState<Hold[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [failed, setFailed] = useState({ decisions: false, holds: false });

  const load = useCallback(async () => {
    const [d, h] = await Promise.allSettled([deps.decisions(), deps.holds()]);
    if (d.status === "fulfilled") setDecisions(d.value);
    if (h.status === "fulfilled") setHolds(h.value);
    setFailed({ decisions: d.status === "rejected", holds: h.status === "rejected" });
    const failed = [d, h].find((r): r is PromiseRejectedResult => r.status === "rejected");
    setError(failed ? message(failed.reason) : undefined);
  }, [deps]);

  useEffect(() => {
    let first: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      first = undefined;
      void load();
    }, 0);
    const timer = setInterval(() => void load(), deps.intervalMs ?? 5000);
    return () => {
      if (first) clearTimeout(first);
      clearInterval(timer);
    };
  }, [load, deps.intervalMs]);

  return (
    <OwnerChrome active="officer">
      <h1 className={styles.title}>Credit Officer</h1>
      <p className={styles.lede}>
        Every few minutes your Credit Officer looks at repayments, idle cash and market prices, proposes what to do, and a fixed policy decides
        what it may actually do. Every decision is written to Hedera.
      </p>

      {error && <p className={styles.error}>Could not load everything: {error}</p>}

      <section className={styles.card} aria-label="Paused facilities">
        <h2 className={styles.cardTitle}>Paused facilities</h2>
        {holds === undefined ? (
          <p className={styles.muted}>{failed.holds ? "Unavailable" : "Loading…"}</p>
        ) : holds.length === 0 ? (
          <p className={styles.muted}>No facility is paused.</p>
        ) : (
          <ul className={styles.list}>
            {holds.map((h) => (
              <li key={`${h.facilityId}:${h.placedBy}`} className={styles.item}>
                <div className={styles.row}>
                  <span className={styles.mono}>{short(h.facilityId)}</span>
                  <span>{h.reason}</span>
                  <span className={styles.spacer} />
                  <span className={styles.muted}>
                    by <span className={styles.mono}>{short(h.placedBy)}</span>, {new Date(h.placedAt * 1000).toLocaleString()}
                    {h.expiresAt ? `, until ${new Date(h.expiresAt * 1000).toLocaleString()}` : ""}
                  </span>
                </div>
                {h.evidence.length > 0 && (
                  <ul className={styles.timeline}>
                    {h.evidence.map((e, i) => (
                      <li key={i} className={`${styles.mono} ${styles.small}`}>
                        {e}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={styles.card} aria-label="Decisions">
        <h2 className={styles.cardTitle}>Decisions</h2>
        {decisions === undefined ? (
          <p className={styles.muted}>{failed.decisions ? "Unavailable" : "Loading…"}</p>
        ) : decisions.length === 0 ? (
          <p className={styles.muted}>Your Credit Officer has not made any decisions yet.</p>
        ) : (
          <ul className={styles.list}>
            {decisions.map((d) => (
              <DecisionCard key={d.cycleId} d={d} />
            ))}
          </ul>
        )}
      </section>
    </OwnerChrome>
  );
}

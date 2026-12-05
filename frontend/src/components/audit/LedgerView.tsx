"use client";

/**
 * /audit/agents/[id]: one agent's profit and loss, job by job. Every revenue and cost line carries the Hedera
 * transaction that proves it; figures nothing proves are listed as "unproven" on the job, never hidden. No sign-in.
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { CARD_HCS_TOPIC, CardApiError, getLedger, listAgents, type Agent, type AgentLedger, type LedgerEntry, type LedgerLine } from "@/lib/hire/api";
import { dollars, hashscanTopic, signedUsdc, stateLabel, usdc } from "@/lib/hire/format";
import { HireChrome } from "../hire/HireApp";
import hire from "../hire/Hire.module.css";
import styles from "./Audit.module.css";

export type LedgerDeps = { getLedger: (id: string) => Promise<AgentLedger>; listAgents: () => Promise<Agent[]> };

const defaultDeps: LedgerDeps = { getLedger: (id) => getLedger(id), listAgents: () => listAgents() };

export function lineLabel(line: Pick<LedgerLine, "kind" | "merchant">): string {
  switch (line.kind) {
    case "price":
      return "Price paid by the customer";
    case "tip":
      return "Tip (operator's share)";
    case "purchase":
      return line.merchant ? `Paid API bought over x402 (${line.merchant})` : "Paid API bought over x402";
    case "lenders_fee":
      return "Lenders' fee for the advance";
    case "platform_fee":
      return "Platform fee";
    case "stake_slashed":
      return "Stake taken to repay the lenders";
    case "chargeback_debt":
      return "Chargeback owed";
    default:
      return line.kind.replace(/_/g, " ");
  }
}

const negative = (base: string) => base.startsWith("-");

function Entry({ e }: { e: LedgerEntry }) {
  const loss = negative(e.netUsdc);
  return (
    <article className={`${styles.entry} ${loss ? styles.entryLoss : ""}`} aria-label={`Job ${e.jobId}`}>
      <div className={styles.entryHead}>
        <div>
          <Link href={`/audit/${encodeURIComponent(e.jobId)}`} className={styles.mono}>
            {e.kind === "chargeback" ? `${e.jobId} (chargeback)` : e.jobId}
          </Link>
          <span className={hire.muted}>
            {" "}
            · {stateLabel(e.state)} · {new Date(e.at * 1000).toLocaleString()}
          </span>
        </div>
        <span className={`${styles.entryNet} ${loss ? styles.neg : styles.pos}`} data-testid="entry-net">
          {signedUsdc(e.netUsdc)}
        </span>
      </div>
      {e.lines.length > 0 ? (
        <ul className={styles.lines}>
          {e.lines.map((l, i) => (
            <li key={`${l.kind}-${i}`} className={styles.line}>
              <span>{lineLabel(l)}</span>
              <span className={`${styles.num} ${l.side === "cost" ? styles.neg : ""}`}>
                {l.side === "cost" ? "-" : "+"}
                {usdc(l.amountUsdc)}
              </span>
              <a href={l.url} target="_blank" rel="noopener noreferrer" className={hire.txLink}>
                proof
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className={hire.hint}>{e.state === "released" ? "Released before any loan: no money moved." : "No revenue or cost proven on chain for this job."}</p>
      )}
      {e.unproven.length > 0 && (
        <p className={styles.unproven} data-testid="unproven">
          Not counted, because nothing on chain proves it: {e.unproven.join("; ")}.
        </p>
      )}
      {e.hcs && (
        <p className={hire.hint}>
          Recorded on Hedera:{" "}
          {CARD_HCS_TOPIC ? (
            <a href={hashscanTopic(CARD_HCS_TOPIC, e.hcs.sequenceNumber)} target="_blank" rel="noopener noreferrer" className={hire.txLink}>
              message #{e.hcs.sequenceNumber}
            </a>
          ) : (
            `message #${e.hcs.sequenceNumber}`
          )}
        </p>
      )}
    </article>
  );
}

type View = { kind: "loading" } | { kind: "notFound" } | { kind: "error" } | { kind: "ok"; ledger: AgentLedger };

export function LedgerView({ agentId, deps = defaultDeps }: { agentId: string; deps?: LedgerDeps }) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [agent, setAgent] = useState<Agent | undefined>();
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let live = true;
    deps
      .getLedger(agentId)
      .then((ledger) => live && setView({ kind: "ok", ledger }))
      .catch((e) => live && setView(e instanceof CardApiError && e.status === 404 ? { kind: "notFound" } : { kind: "error" }));
    deps
      .listAgents()
      .then((a) => live && setAgent(a.find((x) => x.id === agentId)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [agentId, deps, attempt]);

  const l = view.kind === "ok" ? view.ledger : undefined;
  const entries = l ? [...l.entries].sort((a, b) => b.at - a.at) : [];
  const net = l?.totals.netUsdc ?? "0";

  return (
    <HireChrome wide>
      <header className={styles.head}>
        <p className={styles.kicker}>
          <Link href="/audit/agents">Agents</Link> / profit and loss
        </p>
        <h1 className={hire.title}>{agent?.name ?? agentId}</h1>
        <p className={styles.lede}>
          {agent ? `${agent.description} ` : ""}Does this agent make money? Each job below lists what it earned and what it cost, and every line links to the Hedera transaction that proves it.
        </p>
        {agent && (
          <p className={hire.muted}>
            {dollars(agent.priceCents)} a job · tips up to {dollars(agent.maxTipCentsLimit)} · <Link href="/hire">Hire this agent</Link>
          </p>
        )}
      </header>

      {view.kind === "loading" && <p className={hire.muted}>Loading the ledger…</p>}
      {view.kind === "notFound" && <p className={hire.notice}>There is no agent with this id in the catalogue.</p>}
      {view.kind === "error" && (
        <div className={hire.disputeBox}>
          <p role="alert" className={hire.error}>
            Could not reach the card service, so the ledger cannot be shown right now.
          </p>
          <button type="button" className={hire.secondary} onClick={reload}>
            Try again
          </button>
        </div>
      )}

      {l && (
        <>
          <section className={styles.tiles} aria-label="Totals">
            <div className={styles.tile}>
              <span className={styles.tileLabel}>Net, proven on chain</span>
              <span className={`${styles.tileValue} ${negative(net) ? styles.neg : styles.pos}`} data-testid="net">
                {signedUsdc(net)}
              </span>
            </div>
            <div className={styles.tile}>
              <span className={styles.tileLabel}>Revenue</span>
              <span className={styles.tileValue}>{usdc(l.totals.revenueUsdc)}</span>
            </div>
            <div className={styles.tile}>
              <span className={styles.tileLabel}>Costs</span>
              <span className={styles.tileValue}>{usdc(l.totals.costsUsdc)}</span>
            </div>
            <div className={styles.tile}>
              <span className={styles.tileLabel}>Jobs</span>
              <span className={styles.tileValue}>
                {l.totals.jobsPassed} paid · {l.totals.jobsFailed} not
              </span>
              {l.totals.entriesWithUnproven > 0 && <span className={styles.tileNote}>{l.totals.entriesWithUnproven} with unproven figures left out</span>}
            </div>
          </section>

          {entries.length === 0 ? (
            <p className={hire.notice}>No finished jobs yet. Entries appear here when a job is paid or closed.</p>
          ) : (
            <section className={styles.entries} aria-label="Jobs">
              {entries.map((e) => (
                <Entry key={e.entryId} e={e} />
              ))}
            </section>
          )}
        </>
      )}
      <p className={hire.hint}>Hedera testnet and Stripe test mode: no real money moves. Amounts are USDC.</p>
    </HireChrome>
  );
}

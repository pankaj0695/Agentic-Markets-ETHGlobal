"use client";

/**
 * /audit/agents: the agent catalogue with each agent's proven profit and loss, so a visitor can compare them and open
 * one's ledger. Ledgers are read once each (the public audit routes share a rate limit). No sign-in.
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import { getLedger, listAgents, type Agent, type LedgerTotals } from "@/lib/hire/api";
import { dollars, signedUsdc, usdc } from "@/lib/hire/format";
import { HireChrome } from "../hire/HireApp";
import hire from "../hire/Hire.module.css";
import styles from "./Audit.module.css";

export type AgentsDeps = { listAgents: () => Promise<Agent[]>; getTotals: (id: string) => Promise<LedgerTotals> };

const defaultDeps: AgentsDeps = { listAgents: () => listAgents(), getTotals: async (id) => (await getLedger(id)).totals };

export function AgentsView({ deps = defaultDeps }: { deps?: AgentsDeps }) {
  const [agents, setAgents] = useState<Agent[] | undefined>();
  const [error, setError] = useState(false);
  const [totals, setTotals] = useState<Record<string, LedgerTotals | "error">>({});

  useEffect(() => {
    let live = true;
    deps
      .listAgents()
      .then((a) => {
        if (!live) return;
        setAgents(a);
        for (const agent of a) {
          deps
            .getTotals(agent.id)
            .then((t) => live && setTotals((cur) => ({ ...cur, [agent.id]: t })))
            .catch(() => live && setTotals((cur) => ({ ...cur, [agent.id]: "error" })));
        }
      })
      .catch(() => live && setError(true));
    return () => {
      live = false;
    };
  }, [deps]);

  return (
    <HireChrome wide>
      <header className={styles.head}>
        <p className={styles.kicker}>Public audit</p>
        <h1 className={hire.title}>Agents and what they earn</h1>
        <p className={styles.lede}>Each agent is financed by lenders against its customers&apos; card holds. Here is what each one has earned and spent, counted only from transactions on Hedera.</p>
      </header>

      {error && (
        <p role="alert" className={hire.error}>
          Could not reach the card service, so the agents cannot be shown right now.
        </p>
      )}
      {!agents && !error && <p className={hire.muted}>Loading agents…</p>}
      {agents && agents.length === 0 && <p className={hire.notice}>No agents are in the catalogue yet.</p>}

      {agents && agents.length > 0 && (
        <section className={styles.agentGrid} aria-label="Agents">
          {agents.map((a) => {
            const t = totals[a.id];
            return (
              <Link key={a.id} href={`/audit/agents/${encodeURIComponent(a.id)}`} className={styles.agentCard} aria-label={`${a.name}: profit and loss`}>
                <strong>{a.name}</strong>
                <span className={hire.muted}>{a.description}</span>
                <span className={hire.hint}>
                  {dollars(a.priceCents)} a job · up to {Math.round(a.maxDurationSec / 60)} min
                </span>
                {t === undefined && <span className={hire.hint}>Reading the ledger…</span>}
                {t === "error" && <span className={hire.hint}>Ledger unavailable right now.</span>}
                {t && t !== "error" && (
                  <span data-testid={`totals-${a.id}`}>
                    <span className={`${styles.entryNet} ${t.netUsdc.startsWith("-") ? styles.neg : styles.pos}`}>{signedUsdc(t.netUsdc)}</span>
                    <span className={hire.muted}>
                      {" "}
                      net · {usdc(t.revenueUsdc)} in · {t.jobsPassed} paid, {t.jobsFailed} not
                    </span>
                  </span>
                )}
              </Link>
            );
          })}
        </section>
      )}
      <p className={hire.hint}>Hedera testnet and Stripe test mode: no real money moves.</p>
    </HireChrome>
  );
}

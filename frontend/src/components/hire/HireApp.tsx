"use client";

/**
 * /hire: choose an agent, describe the job, pick an optional tip and continue to the card checkout. The card is only
 * held; it is charged when the work is delivered, passes the evaluator and the customer accepts.
 */
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { createJob, listAgents, type Agent, type CreatedJob } from "@/lib/hire/api";
import { dollars, tipOptions } from "@/lib/hire/format";
import styles from "./Hire.module.css";

export type HireDeps = {
  agents: () => Promise<Agent[]>;
  create: (i: { agentId: string; brief: string; maxTipCents: number }) => Promise<CreatedJob>;
  navigate: (url: string) => void;
};

const defaultDeps: HireDeps = {
  agents: () => listAgents(),
  create: (i) => createJob(i),
  navigate: (url) => window.location.assign(url),
};

export const BRIEF_MIN = 10;
export const BRIEF_MAX = 2000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Header shared by the customer pages. */
export function HireChrome({ children }: { children: ReactNode }) {
  return (
    <div className={styles.app}>
      <header className={styles.bar}>
        <Link href="/" className={styles.brand}>
          Cash2ETH
        </Link>
        <span className={styles.barNote}>Hire an agent</span>
      </header>
      <main className={styles.main}>{children}</main>
    </div>
  );
}

export function PromiseBanner() {
  return (
    <p className={styles.promise}>
      <span className={styles.promiseMark} aria-hidden="true">
        ✓
      </span>
      <span>
        <strong>Nothing is charged unless the work is delivered and accepted.</strong> Your card is only held while the agent works; if the work does not arrive or does not pass the checks, the hold is released.
      </span>
    </p>
  );
}

export function HireApp({ deps = defaultDeps }: { deps?: HireDeps }) {
  const [agents, setAgents] = useState<Agent[] | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [agentId, setAgentId] = useState<string | undefined>();
  const [brief, setBrief] = useState("");
  const [tip, setTip] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    let live = true;
    deps
      .agents()
      .then((a) => {
        if (!live) return;
        setAgents(a);
        setAgentId((cur) => cur ?? a[0]?.id);
      })
      .catch((e) => live && setLoadError(message(e)));
    return () => {
      live = false;
    };
  }, [deps]);

  const agent = agents?.find((a) => a.id === agentId);
  const tips = agent ? tipOptions(agent.priceCents) : [0];
  const trimmed = brief.trim().length;
  const briefError = brief.length === 0 ? undefined : trimmed < BRIEF_MIN ? `Write at least ${BRIEF_MIN} characters (${trimmed} so far).` : brief.length > BRIEF_MAX ? `Keep it to at most ${BRIEF_MAX} characters (${brief.length} now).` : undefined;
  const valid = !!agent && trimmed >= BRIEF_MIN && brief.length <= BRIEF_MAX;
  const maxHold = agent ? agent.priceCents + tip : 0;

  function pickAgent(id: string) {
    setAgentId(id);
    setTip(0);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!agent || !valid || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const created = await deps.create({ agentId: agent.id, brief: brief.trim(), maxTipCents: tip });
      sessionStorage.setItem(`hire:${created.jobId}`, JSON.stringify({ jobId: created.jobId, token: created.token }));
      deps.navigate(created.checkoutUrl);
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }

  return (
    <HireChrome>
      <section className={styles.hero}>
        <h1 className={styles.title}>Hire an agent, pay only for work you accept</h1>
        <PromiseBanner />
      </section>

      {loadError && (
        <p role="alert" className={styles.error}>
          Could not load the agents: {loadError}
        </p>
      )}
      {!agents && !loadError && <p className={styles.muted}>Loading agents…</p>}

      {agents && (
        <form className={styles.form} onSubmit={submit} noValidate>
          <fieldset className={styles.fieldset}>
            <legend className={styles.step}>1. Choose an agent</legend>
            <div className={styles.agents}>
              {agents.map((a) => (
                <label key={a.id} className={`${styles.agent} ${a.id === agentId ? styles.selected : ""}`}>
                  <input type="radio" name="agent" value={a.id} checked={a.id === agentId} onChange={() => pickAgent(a.id)} className={styles.radio} />
                  <span className={styles.agentName}>{a.name}</span>
                  <span className={styles.price}>{dollars(a.priceCents)}</span>
                  <span className={styles.agentDesc}>{a.description}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className={styles.fieldset}>
            <label htmlFor="brief" className={styles.step}>
              2. What do you need done?
            </label>
            <textarea
              id="brief"
              className={styles.textarea}
              rows={6}
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
              aria-invalid={briefError ? true : undefined}
              aria-describedby="brief-help"
              placeholder="Describe the work, the audience and anything it must include."
            />
            <p id="brief-help" className={briefError ? styles.fieldError : styles.hint}>
              {briefError ?? `${BRIEF_MIN} to ${BRIEF_MAX} characters.`}
            </p>
          </div>

          <fieldset className={styles.fieldset}>
            <legend className={styles.step}>3. Add a tip (optional)</legend>
            <p className={styles.hint}>A tip is only paid if you accept the work.</p>
            <div className={styles.tips}>
              {tips.map((cents, i) => (
                <label key={cents} className={`${styles.tip} ${cents === tip ? styles.selected : ""}`}>
                  <input type="radio" name="tip" checked={cents === tip} onChange={() => setTip(cents)} className={styles.radio} />
                  <span>{i === 0 ? "No tip" : `${i * 10}%`}</span>
                  {i > 0 && <span className={styles.tipAmount}>{dollars(cents)}</span>}
                </label>
              ))}
            </div>
          </fieldset>

          <div className={styles.summary} data-testid="summary">
            <p className={styles.summaryLine}>
              Maximum hold on your card: <strong className={styles.amount}>{dollars(maxHold)}</strong>
              {agent && (
                <span className={styles.muted}>
                  {" "}
                  ({dollars(agent.priceCents)} price{tip > 0 ? ` + ${dollars(tip)} tip` : ""})
                </span>
              )}
            </p>
            <p className={styles.summaryNote}>Nothing is charged unless the work is delivered and accepted.</p>
          </div>

          {error && (
            <p role="alert" className={styles.error}>
              {error}
            </p>
          )}

          <button type="submit" className={styles.cta} disabled={!valid || busy}>
            {busy ? "Opening checkout…" : "Continue to card"}
          </button>
        </form>
      )}
    </HireChrome>
  );
}

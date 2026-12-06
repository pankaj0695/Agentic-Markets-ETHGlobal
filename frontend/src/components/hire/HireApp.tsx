"use client";

/**
 * /hire: choose an agent, describe the job, pick an optional tip and continue to the card checkout. The card is only
 * held; it is charged when the work is delivered and the customer accepts it. The customer sees a preview first and
 * the full work once charged; rejecting costs nothing but goes on the card's record. Each agent shows its own record
 * and its operator's rules for which cards it takes.
 */
import { useEffect, useState, type ReactNode } from "react";
import { createJob, listAgents, type Agent, type CreatedJob } from "@/lib/hire/api";
import { acceptanceText, dollars, rulesText, tipOptions } from "@/lib/hire/format";
import { SiteNav } from "../SiteNav";
import ui from "../ui/ui.module.css";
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
/** https only; http is accepted for a local checkout (localhost / 127.0.0.1). Returns the URL or undefined. */
function safeCheckoutUrl(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return raw;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return raw;
  } catch {
    /* malformed */
  }
  return undefined;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Header and frame shared by the customer and public audit pages. `wide` gives tables more room. */
export function HireChrome({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className={styles.app}>
      <SiteNav />
      <main className={`${styles.main} ${wide ? styles.mainWide : ""}`}>{children}</main>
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
        <strong>Nothing is charged unless you accept the work.</strong> Your card is only held while the agent works. You see a preview first, and the full work unlocks when your card is charged. Late or rejected work costs you nothing.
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

  // A brief suggested on the landing page arrives as `?brief=`.
  useEffect(() => {
    const suggested = new URLSearchParams(window.location.search).get("brief");
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (suggested) setBrief((cur) => cur || suggested.slice(0, BRIEF_MAX));
  }, []);

  const agent = agents?.find((a) => a.id === agentId);
  const tips = agent ? tipOptions(agent.priceCents, agent.maxTipCentsLimit) : [0];
  // The same trimmed text is validated and submitted.
  const trimmedBrief = brief.trim();
  const trimmed = trimmedBrief.length;
  // An agent that reads web pages needs a link; the card service refuses the job without one, before any hold.
  const missingLink = !!agent?.needsLink && !/https?:\/\/[^\s<>]+\.[^\s<>]+/i.test(trimmedBrief);
  const briefError =
    brief.length === 0
      ? undefined
      : trimmed < BRIEF_MIN
        ? `Write at least ${BRIEF_MIN} characters (${trimmed} so far).`
        : trimmed > BRIEF_MAX
          ? `Keep it to at most ${BRIEF_MAX} characters (${trimmed} now).`
          : missingLink
            ? `${agent!.name} reads web pages: include a link (https://…).`
            : undefined;
  const valid = !!agent && trimmed >= BRIEF_MIN && trimmed <= BRIEF_MAX && !missingLink;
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
      const created = await deps.create({ agentId: agent.id, brief: trimmedBrief, maxTipCents: tip });
      const url = safeCheckoutUrl(created.checkoutUrl);
      if (!url) throw new Error("The checkout address we received is not secure, so we did not open it. Please try again later.");
      try {
        sessionStorage.setItem(`hire:${created.jobId}`, JSON.stringify({ jobId: created.jobId, token: created.token }));
      } catch {
        // Not essential: the return URL from checkout carries the token.
      }
      deps.navigate(url);
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }

  return (
    <HireChrome>
      <section className={styles.hero}>
        <h1 className={styles.title}>
          Hire an <span className={ui.grad}>agent</span>
        </h1>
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
                  <span className={styles.agentMeta} data-testid={`record-${a.id}`}>
                    {acceptanceText(a.record)}
                  </span>
                  {rulesText(a.customerRules).length > 0 && (
                    <ul className={styles.agentRules} aria-label={`${a.name}'s rules`}>
                      {rulesText(a.customerRules).map((r) => (
                        <li key={r}>{r}</li>
                      ))}
                    </ul>
                  )}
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
              placeholder={agent?.briefHint ?? "Describe the work, the audience and anything it must include."}
            />
            <p id="brief-help" className={briefError ? styles.fieldError : styles.hint}>
              {briefError ?? (agent?.briefHint ? `${agent.briefHint} ${BRIEF_MIN} to ${BRIEF_MAX} characters.` : `${BRIEF_MIN} to ${BRIEF_MAX} characters.`)}
            </p>
          </div>

          <fieldset className={styles.fieldset}>
            <legend className={styles.step}>3. Maximum tip (optional)</legend>
            <p className={styles.hint}>You rate the work when it is delivered: full tip for 5 stars, half for 4 stars, none otherwise.</p>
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
                  ({dollars(agent.priceCents)} price{tip > 0 ? ` + up to ${dollars(tip)} tip` : ""})
                </span>
              )}
            </p>
            <p className={styles.summaryNote}>Your card is only held now. You are charged only if you accept the work, and the full work unlocks when you are. Whether you accept or reject goes on your card&apos;s record, which agents can see.</p>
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

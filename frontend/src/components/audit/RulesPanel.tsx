"use client";

/**
 * The operator's rules for each of its agents: which cards the agent works for, by the card's record. The platform
 * shows the facts and applies these rules at the card hold; it never judges the work. Every field is optional, and
 * an empty form welcomes every card.
 */
import { useState } from "react";
import type { CustomerRules, OperatorAgent } from "@/lib/hire/api";
import { acceptanceText, dollars, rulesText } from "@/lib/hire/format";
import hire from "../hire/Hire.module.css";
import styles from "./Audit.module.css";

type Draft = { rejects: string; ofLast: string; firstJobDollars: string; chargebacks: string };

const draftOf = (r: CustomerRules): Draft => ({
  rejects: r.maxRejects ? String(r.maxRejects.rejects) : "",
  ofLast: r.maxRejects ? String(r.maxRejects.ofLast) : "",
  firstJobDollars: r.newCustomerMaxCents !== undefined ? String(r.newCustomerMaxCents / 100) : "",
  chargebacks: r.maxChargebacks !== undefined ? String(r.maxChargebacks) : "",
});

const whole = (s: string): number | undefined => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : undefined);

/** The rules a draft describes, or the reason it cannot be saved. Mirrors the card service's limits. */
export function rulesOf(d: Draft): { rules: CustomerRules } | { error: string } {
  const rules: CustomerRules = {};
  const rejects = whole(d.rejects);
  const ofLast = whole(d.ofLast);
  if (d.rejects.trim() || d.ofLast.trim()) {
    if (rejects === undefined || ofLast === undefined || rejects < 1 || ofLast > 50) return { error: "Rejects: give both numbers, from 1 to 50." };
    if (rejects > ofLast) return { error: "Rejects: the number refused cannot be more than the jobs counted." };
    rules.maxRejects = { rejects, ofLast };
  }
  if (d.firstJobDollars.trim()) {
    const dollarsValue = Number(d.firstJobDollars.trim());
    if (!Number.isFinite(dollarsValue) || dollarsValue < 5 || dollarsValue > 10_000) return { error: "First job: a dollar amount from $5 to $10,000." };
    rules.newCustomerMaxCents = Math.round(dollarsValue * 100);
  }
  if (d.chargebacks.trim()) {
    const n = whole(d.chargebacks);
    if (n === undefined || n < 1 || n > 100) return { error: "Chargebacks: a whole number from 1 to 100." };
    rules.maxChargebacks = n;
  }
  return { rules };
}

function AgentRules({ agent, save }: { agent: OperatorAgent; save: (agentId: string, rules: CustomerRules) => Promise<CustomerRules> }) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(agent.rules));
  const [current, setCurrent] = useState<CustomerRules>(agent.rules);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | undefined>();
  const set = (k: keyof Draft) => (e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, [k]: e.target.value });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const parsed = rulesOf(draft);
    if ("error" in parsed) return setNote({ ok: false, text: parsed.error });
    setBusy(true);
    setNote(undefined);
    try {
      const saved = await save(agent.agentId, parsed.rules);
      setCurrent(saved);
      setDraft(draftOf(saved));
      setNote({ ok: true, text: "Saved. The rules apply from the next card hold." });
    } catch (err) {
      setNote({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  const words = rulesText(current);
  return (
    <form className={styles.rulesCard} onSubmit={submit} aria-label={`Rules for ${agent.name}`}>
      <p className={hire.step}>
        {agent.name} <span className={hire.hint}>· {dollars(agent.priceCents)} a job · {acceptanceText(agent.record)}</span>
      </p>
      <p className={hire.hint} data-testid={`rules-${agent.agentId}`}>
        {words.length > 0 ? `Now: ${words.join("; ")}.` : "Now: takes every card."}
      </p>
      <div className={styles.rulesGrid}>
        <label>
          Refuse cards that rejected
          <span className={styles.rulesInline}>
            <input className={styles.input} inputMode="numeric" value={draft.rejects} onChange={set("rejects")} placeholder="2" aria-label="Rejects" /> or more of their last
            <input className={styles.input} inputMode="numeric" value={draft.ofLast} onChange={set("ofLast")} placeholder="5" aria-label="Of the last" /> jobs
          </span>
        </label>
        <label>
          A new card&apos;s first job holds at most ($)
          <input className={styles.input} inputMode="decimal" value={draft.firstJobDollars} onChange={set("firstJobDollars")} placeholder="50" aria-label="First job limit in dollars" />
        </label>
        <label>
          Refuse cards with this many chargebacks
          <input className={styles.input} inputMode="numeric" value={draft.chargebacks} onChange={set("chargebacks")} placeholder="1" aria-label="Chargebacks" />
        </label>
      </div>
      {note && (
        <p role={note.ok ? "status" : "alert"} className={note.ok ? hire.ok : hire.error}>
          {note.text}
        </p>
      )}
      <button type="submit" className={hire.secondary} disabled={busy}>
        {busy ? "Saving…" : "Save rules"}
      </button>
    </form>
  );
}

export function RulesPanel({ agents, save }: { agents: OperatorAgent[]; save: (agentId: string, rules: CustomerRules) => Promise<CustomerRules> }) {
  if (agents.length === 0) return null;
  return (
    <section aria-label="Who your agents work for" className={hire.panel}>
      <h2 className={hire.panelTitle}>Who your agents work for</h2>
      <p className={hire.hint}>
        Every card has a record of the jobs it accepted and rejected. Set the rules you want: a card that breaks one is refused at the hold, before anything is financed, and is not charged. Leave a field empty to switch that rule off.
      </p>
      {agents.map((a) => (
        <AgentRules key={a.agentId} agent={a} save={save} />
      ))}
    </section>
  );
}

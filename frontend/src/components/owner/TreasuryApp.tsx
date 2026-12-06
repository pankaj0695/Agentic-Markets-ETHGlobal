"use client";

/**
 * The owner's treasury page: the reserve on Base Sepolia, what was sent to the Credit Officer on Hedera, and the
 * reviewed top-ups waiting for the owner. Approve / Cancel unlock the passkey vault, sign the bridge-built
 * meta-transaction's digest in the browser and hand it to the bridge, which only broadcasts it.
 */
import { useCallback, useEffect, useState } from "react";
import { unlock as unlockVault } from "@/lib/passkey/vault";
import { BASE_SEPOLIA_CHAIN_ID } from "@/lib/treasury/metatx";
import {
  buildMeta,
  fetchDecisions,
  fetchTreasury,
  rationaleFor,
  signMeta,
  submitMeta,
  unitsToDecimal,
  usd,
  type Decision,
  type DigestSigner,
  type PendingTopUp,
  type Submitted,
  type TreasuryView,
} from "@/lib/treasury/api";
import { OwnerChrome } from "./OwnerChrome";
import { VaultPanel, type VaultApi } from "./VaultPanel";
import styles from "./Owner.module.css";

export type TreasuryDeps = {
  treasury: () => Promise<TreasuryView>;
  decisions: () => Promise<Decision[]>;
  build: typeof buildMeta;
  submit: typeof submitMeta;
  unlock: () => Promise<DigestSigner>;
  vault?: VaultApi;
  intervalMs?: number;
};

const defaultDeps: TreasuryDeps = {
  treasury: () => fetchTreasury(),
  decisions: () => fetchDecisions(),
  build: (req) => buildMeta(req),
  submit: (m) => submitMeta(m),
  unlock: () => unlockVault(),
};

type Done = { kind: "approve" | "cancel"; amountUsdc: string; ref: string; result: Submitted };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const when = (unixSec: string) => new Date(Number(unixSec) * 1000).toLocaleString();

export function TreasuryApp({ deps = defaultDeps }: { deps?: TreasuryDeps }) {
  const [view, setView] = useState<TreasuryView | undefined>();
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  const [done, setDone] = useState<Done[]>([]);

  const load = useCallback(async () => {
    try {
      const [t, d] = await Promise.all([deps.treasury(), deps.decisions().catch(() => undefined)]);
      setView(t);
      if (d) setDecisions(d);
      setLoadError(undefined);
    } catch (e) {
      setLoadError(message(e));
    }
  }, [deps]);

  useEffect(() => {
    // The first load is deferred like every poll, so no state is set synchronously inside the effect.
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

  async function act(kind: "approve" | "cancel", p: PendingTopUp, t: { account: string; topUp: string }) {
    setBusy(`${kind}:${p.txId}`);
    setActionError(undefined);
    try {
      const account = await deps.unlock();
      const built = await deps.build({ kind, txId: p.txId });
      const signed = await signMeta(account, built, { kind, txId: p.txId, account: t.account, topUp: t.topUp, chainId: BASE_SEPOLIA_CHAIN_ID });
      const result = await deps.submit(signed);
      setDone((d) => [{ kind, amountUsdc: p.amountUsdc, ref: p.ref, result }, ...d]);
      await load();
    } catch (e) {
      setActionError(message(e));
    } finally {
      setBusy(undefined);
    }
  }

  const live = view?.available ? view : undefined;
  const hashscanFor = (ref: string) => live?.bridged.find((b) => b.ref.toLowerCase() === ref.toLowerCase())?.hashscan;

  return (
    <OwnerChrome active="treasury">
      <h1 className={styles.title}>Treasury</h1>
      <p className={styles.lede}>
        Your reserve sits on Base. Small transfers to Hedera go out on their own; larger ones wait for you.
      </p>

      <VaultPanel api={deps.vault} />

      {loadError && <p className={styles.error}>Could not load the treasury: {loadError}</p>}
      {view && !view.available && <p className={styles.notice}>The treasury is not reachable right now. Is the bridge running?</p>}

      {live && (
        <section className={styles.card} aria-label="Your reserve">
          <h2 className={styles.cardTitle}>Your reserve</h2>
          <div className={styles.stats}>
            <div className={styles.stat}>
              <span className={styles.statLabel}>Balance</span>
              <span className={styles.statValue}>{usd(live.usdcBalance)}</span>
              <span className={styles.statNote}>USDC on Base Sepolia</span>
            </div>
            <div className={styles.stat}>
              <span className={styles.statLabel}>Credit Officer can still send</span>
              <span className={styles.statValue}>{usd(live.allowance)}</span>
              <span className={styles.statNote}>the limit you set</span>
            </div>
            <div className={styles.stat}>
              <span className={styles.statLabel}>Without asking you</span>
              <span className={styles.statValue}>{usd(live.caps.small)}</span>
              <span className={styles.statNote}>
                each, up to {usd(live.caps.daily)} a day ({usd(live.caps.instantSpentToday)} used today)
              </span>
            </div>
          </div>
          {!live.open && <p className={styles.notice}>The Credit Officer cannot send money yet: the treasury is not fully set up.</p>}
        </section>
      )}

      {live && (
        <section className={styles.card} aria-label="Waiting for your approval">
          <h2 className={styles.cardTitle}>Waiting for your approval</h2>
          {actionError && <p className={styles.error}>{actionError}</p>}
          {live.pending.length === 0 ? (
            <p className={styles.muted}>Nothing is waiting for you.</p>
          ) : (
            <ul className={styles.list}>
              {live.pending.map((p) => {
                const why = rationaleFor(p.ref, decisions);
                return (
                  <li key={p.txId} className={styles.item}>
                    <div className={styles.row}>
                      <span className={styles.amount}>{usd(p.amountUsdc)}</span>
                      <span className={styles.muted}>requested by your Credit Officer</span>
                      <span className={styles.spacer} />
                      <button className={`${styles.button} ${styles.primary}`} disabled={!!busy} onClick={() => void act("approve", p, live)}>
                        {busy === `approve:${p.txId}` ? "Approving…" : "Approve"}
                      </button>
                      <button className={`${styles.button} ${styles.danger}`} disabled={!!busy} onClick={() => void act("cancel", p, live)}>
                        {busy === `cancel:${p.txId}` ? "Cancelling…" : "Cancel"}
                      </button>
                    </div>
                    <p className={styles.quote}>{why ?? "The Credit Officer's reasoning for this request was not found."}</p>
                    <p className={styles.small}>
                      Request #{p.txId}. If you do nothing, it waits; the time lock ends {when(p.releaseTime)}.
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
          {done.length > 0 && (
            <ul className={styles.list} aria-label="Your decisions">
              {done.map((d) => {
                const hashscan = d.kind === "approve" ? hashscanFor(d.ref) : undefined;
                return (
                  <li key={d.result.txHash} className={styles.item}>
                    <div className={styles.row}>
                      <span className={`${styles.chip} ${d.kind === "approve" ? styles.chipOk : styles.chipBad}`}>{d.kind === "approve" ? "Approved" : "Cancelled"}</span>
                      <span className={styles.amount}>{usd(d.amountUsdc)}</span>
                      <span className={styles.spacer} />
                      <a className={styles.link} href={d.result.explorer} target="_blank" rel="noreferrer">
                        Base transaction
                      </a>
                      {hashscan ? (
                        <a className={styles.link} href={hashscan} target="_blank" rel="noreferrer">
                          Hedera payment
                        </a>
                      ) : (
                        d.kind === "approve" && <span className={styles.muted}>Hedera payment on its way…</span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {live && (
        <section className={styles.card} aria-label="Sent to your Credit Officer">
          <h2 className={styles.cardTitle}>Sent to your Credit Officer</h2>
          {live.bridged.length === 0 ? (
            <p className={styles.muted}>Nothing sent yet.</p>
          ) : (
            <ul className={styles.list}>
              {live.bridged.map((b) => (
                <li key={b.key} className={styles.item}>
                  <div className={styles.row}>
                    <span className={styles.amount}>{usd(unitsToDecimal(b.amount))}</span>
                    <span className={`${styles.chip} ${b.reviewed ? styles.chipWarn : styles.chipOk}`}>{b.reviewed ? "approved by you" : "automatic"}</span>
                    <span className={styles.spacer} />
                    <a className={styles.link} href={b.baseExplorer} target="_blank" rel="noreferrer">
                      Base transaction
                    </a>
                    {b.hashscan ? (
                      <a className={styles.link} href={b.hashscan} target="_blank" rel="noreferrer">
                        Hedera payment
                      </a>
                    ) : (
                      <span className={styles.muted}>on its way…</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </OwnerChrome>
  );
}

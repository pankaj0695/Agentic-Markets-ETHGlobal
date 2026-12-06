"use client";

/**
 * /hire/[id]: the customer's view of one job. Polls the card service every 3 seconds until the job is final (every
 * 15 seconds while the customer must decide), shows progress, the deadlines and, once the work is ready, a preview
 * of it with a rating, "Accept and pay" and "Reject and release my card". Pay to unlock: the full work and its hash
 * check appear once the card is charged, so a rejected job never hands over the work. In financing-only mode (the
 * default) nobody judges the work: the customer decides. The deliverable is agent-written text: rendered as plain text.
 */
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { keccak256, toHex } from "viem";
import { acceptJob, CardApiError, DisputeError, disputeJob, getJob, rejectJob, type Deliverable, type PublicJob } from "@/lib/hire/api";
import { chargeFor, dollars, failureText, isFinal, stateLabel, timeLeft } from "@/lib/hire/format";
import { GovernedBlock, isGoverned, useNowSec } from "./GovernedBlock";
import { HireChrome, PromiseBanner } from "./HireApp";
import styles from "./Hire.module.css";

export type JobStatusDeps = {
  get: (id: string, token: string) => Promise<PublicJob>;
  accept: (id: string, token: string, rating: number | null) => Promise<PublicJob>;
  dispute: (id: string, token: string) => Promise<PublicJob>;
  reject: (id: string, token: string) => Promise<PublicJob>;
  intervalMs?: number;
};

const defaultDeps: JobStatusDeps = {
  get: (id, token) => getJob(id, token),
  accept: (id, token, rating) => acceptJob(id, token, rating),
  dispute: (id, token) => disputeJob(id, token),
  reject: (id, token) => rejectJob(id, token),
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Progress steps and the history event that completes each. `evaluatedPass` is "checked" only when someone checks. */
function stepsFor(financingOnly: boolean): { event: string; label: string }[] {
  return [
    { event: "holdConfirmed", label: "Card hold placed" },
    { event: "financed", label: "Lenders funded the agent" },
    { event: "delivered", label: "Work delivered" },
    { event: "evaluatedPass", label: financingOnly ? "Preview ready for you" : "Work checked" },
    { event: "accepted", label: "You accepted" },
    { event: "repaid", label: "Paid, lenders repaid" },
  ];
}

function storedToken(jobId: string): string | undefined {
  try {
    const raw = sessionStorage.getItem(`hire:${jobId}`);
    const t = raw ? (JSON.parse(raw) as { token?: unknown }).token : undefined;
    return typeof t === "string" && t ? t : undefined;
  } catch {
    return undefined;
  }
}

const NO_CHARGE: ReadonlySet<PublicJob["state"]> = new Set(["failed", "released", "covered", "cancelled"]);

const shortHash = (h: string) => `${h.slice(0, 10)}…${h.slice(-8)}`;

/** Pay to unlock: the preview and the hash until the card is charged, then the full text checked against that hash. */
function DeliverablePanel({ d, rejected }: { d: Deliverable; rejected: boolean }) {
  if (d.unlocked && d.text !== undefined) {
    const matches = keccak256(toHex(d.text)) === d.hash.toLowerCase();
    return (
      <section className={styles.panel} aria-label="Delivered work">
        <h2 className={styles.panelTitle}>The delivered work</h2>
        <pre className={styles.deliverable} data-testid="deliverable">
          {d.text}
        </pre>
        <p className={matches ? styles.ok : styles.bad} data-testid="hash-check">
          {matches
            ? `Matches the fingerprint the agent committed when it delivered (${shortHash(d.hash)}): this is the work you saw the preview of.`
            : `Does not match the fingerprint committed at delivery (${shortHash(d.hash)}). Contact the operator.`}
        </p>
      </section>
    );
  }
  return (
    <section className={styles.panel} aria-label="Preview of the delivered work">
      <h2 className={styles.panelTitle}>Preview of the delivered work</h2>
      <pre className={styles.deliverable} data-testid="preview">
        {d.preview}
      </pre>
      <p className={styles.lockLine} data-testid="locked">
        <span aria-hidden="true">🔒 </span>
        {rejected
          ? `You rejected this job, so the full work (${d.chars.toLocaleString()} characters) stays locked.`
          : `The full work (${d.chars.toLocaleString()} characters) unlocks when your card is charged: accept it, or let the decision window run out.`}
      </p>
      <p className={styles.hint}>
        Fingerprint of the full work: <code className={styles.mono}>{shortHash(d.hash)}</code>. It was fixed when the agent delivered, so the work cannot be swapped after you pay.
      </p>
    </section>
  );
}

export function JobStatus({ jobId, token: tokenProp, deps = defaultDeps }: { jobId: string; token?: string; deps?: JobStatusDeps }) {
  const [token, setToken] = useState<string | undefined>(tokenProp);
  const [checked, setChecked] = useState(!!tokenProp);
  const [job, setJob] = useState<PublicJob | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [rating, setRating] = useState<number | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState<string | undefined>();
  const [confirmingDispute, setConfirmingDispute] = useState(false);
  const [disputing, setDisputing] = useState(false);
  const [disputeError, setDisputeError] = useState<string | undefined>();
  const [confirmingReject, setConfirmingReject] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [rejectError, setRejectError] = useState<string | undefined>();
  // The clock ticks while a deadline is on screen: the dispute window, the agent's deadline or the accept-by time.
  const nowSec = useNowSec(job?.verdict?.finalAt ?? (job?.state === "financed" ? job.deadline : job?.state === "passed" ? job.acceptBy : undefined));
  // Bumped when an accept resolves, so a poll that began earlier cannot overwrite the newer job.
  const generation = useRef(0);
  const lastState = useRef<PublicJob["state"] | undefined>(undefined);

  // A token from the checkout return URL is saved for reloads, then taken out of the address bar (history, screen
  // shares). If it cannot be saved it stays in the address, so a reload still works.
  useEffect(() => {
    if (!tokenProp) return;
    try {
      sessionStorage.setItem(`hire:${jobId}`, JSON.stringify({ jobId, token: tokenProp }));
    } catch {
      return;
    }
    const url = new URL(window.location.href);
    if (!url.searchParams.has("token")) return;
    url.searchParams.delete("token");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, [jobId, tokenProp]);

  // sessionStorage is not available while rendering on the server, so the fallback is read after mount.
  useEffect(() => {
    if (tokenProp) return;
    const t = setTimeout(() => {
      setToken(storedToken(jobId));
      setChecked(true);
    }, 0);
    return () => clearTimeout(t);
  }, [jobId, tokenProp]);

  useEffect(() => {
    if (!token) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const base = deps.intervalMs ?? 3000;
    let failures = 0;
    const tick = async () => {
      let again = true;
      const started = generation.current;
      try {
        const j = await deps.get(jobId, token);
        if (stopped) return;
        failures = 0;
        if (started === generation.current) {
          setJob(j);
          lastState.current = j.state;
          setLoadError(undefined);
          again = !isFinal(j);
        }
      } catch (e) {
        if (stopped) return;
        setLoadError(message(e));
        failures += 1;
        // A wrong token or an unknown job will not fix itself; anything else may be a blip.
        again = !(e instanceof CardApiError && (e.status === 401 || e.status === 404));
      }
      // While the customer must decide nothing moves on its own for a day, so the page asks less often.
      const waiting = lastState.current === "passed" ? base * 5 : base;
      if (again && !stopped) timer = setTimeout(() => void tick(), failures > 0 ? Math.min(base * 2 ** (failures - 1), Math.max(30_000, base)) : waiting);
    };
    timer = setTimeout(() => void tick(), 0);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, token, deps]);

  async function accept() {
    if (!token || accepting) return;
    setAccepting(true);
    setAcceptError(undefined);
    try {
      const updated = await deps.accept(jobId, token, rating);
      generation.current += 1;
      setJob(updated);
    } catch (e) {
      setAcceptError(message(e));
    } finally {
      setAccepting(false);
    }
  }

  async function dispute() {
    if (!token || disputing) return;
    setDisputing(true);
    setDisputeError(undefined);
    try {
      const updated = await deps.dispute(jobId, token);
      generation.current += 1;
      setJob(updated);
      setConfirmingDispute(false);
    } catch (e) {
      setDisputeError(message(e));
      // The job has moved on (the window closed, or a dispute exists): drop the confirmation and show the truth.
      if (e instanceof DisputeError && (e.kind === "window_closed" || e.kind === "already_disputed")) {
        setConfirmingDispute(false);
        try {
          const fresh = await deps.get(jobId, token);
          generation.current += 1;
          setJob(fresh);
        } catch {
          /* the next poll will refresh it */
        }
      }
    } finally {
      setDisputing(false);
    }
  }

  async function reject() {
    if (!token || rejecting) return;
    setRejecting(true);
    setRejectError(undefined);
    try {
      const updated = await deps.reject(jobId, token);
      generation.current += 1;
      setJob(updated);
      setConfirmingReject(false);
    } catch (e) {
      setRejectError(message(e));
      setConfirmingReject(false);
    } finally {
      setRejecting(false);
    }
  }

  if (!token) {
    return (
      <HireChrome>
        <h1 className={styles.title}>Your job</h1>
        {checked && (
          <p className={styles.notice}>
            This link is missing its access token, so the job cannot be shown. Open the link you were sent after checkout, or start a new job from the <Link href="/hire">hire page</Link> in the same browser.
          </p>
        )}
      </HireChrome>
    );
  }

  const done = new Set(job?.history.map((h) => h.event));
  if (job?.state === "settled") done.add("repaid");
  const stopped = !!job && NO_CHARGE.has(job.state);
  // Financing-only mode: nobody judges the work, so the job carries neither a verdict nor a dispute.
  const financingOnly = !!job && !job.verdict && !job.dispute && !job.evaluation;
  const STEPS = stepsFor(financingOnly);
  const currentIdx = stopped ? -1 : STEPS.findIndex((s) => !done.has(s.event));
  const tone = !job ? "" : job.state === "settled" ? styles.toneOk : NO_CHARGE.has(job.state) ? styles.toneMuted : styles.toneLive;
  const charge = job ? chargeFor(job.priceCents, job.maxTipCents, rating) : undefined;
  const disputeOpen = job?.dispute?.status === "open";
  const canDispute = !!job && job.state === "passed" && !!job.verdict && !job.dispute && nowSec < job.verdict.finalAt;
  const canReject = financingOnly && job.state === "passed";
  const tip = job && job.capturedCents !== undefined ? Math.max(0, job.capturedCents - job.priceCents) : 0;
  const failure = job?.failure ? failureText(job.failure) : undefined;
  const deadlineLeft = job?.state === "financed" && job.deadline !== undefined ? timeLeft(job.deadline, nowSec) : null;
  const acceptLeft = job?.state === "passed" && job.acceptBy !== undefined ? timeLeft(job.acceptBy, nowSec) : null;
  const coverPending = !!job && job.state === "released" && !isFinal(job);

  return (
    <HireChrome>
      <h1 className={styles.title}>Your job</h1>
      <PromiseBanner />

      {loadError && (
        <p role="alert" className={styles.error}>
          {job ? `Could not refresh the job: ${loadError}` : `Could not load the job: ${loadError}`}
        </p>
      )}

      <section className={`${styles.statusCard} ${tone}`} aria-label="Status">
        <div aria-live="polite" className={styles.liveRegion}>
          {job ? <p className={styles.stateLabel}>{stateLabel(job.state)}</p> : !loadError && <p className={styles.stateLabel}>Loading…</p>}
          {job && job.state === "requested" && <p className={styles.muted}>Confirming your card with the bank. This usually takes a few seconds; this page updates by itself.</p>}
          {job && job.state === "held" && <p className={styles.muted}>Card hold confirmed, arranging the advance from lenders. No money has left your card.</p>}
          {job && job.state === "financed" && (
            <p className={styles.muted} data-testid="deadline">
              Lenders advanced the money the agent needs, and it is working now.
              {deadlineLeft ? ` Due in ${deadlineLeft}.` : job.deadline !== undefined ? " The deadline has passed; if nothing arrives, your hold is released." : ""}
            </p>
          )}
          {job && job.state === "captured" && <p className={styles.muted}>Your card was charged. The lenders who advanced the money are being repaid first.</p>}
          {failure && (
            <p data-testid="failure">
              {failure.text}
              {!failure.known && <span className={styles.hint}> ({job!.failure})</span>}
            </p>
          )}
          {job && !failure && job.state === "failed" && <p>The hold is being released and nothing is charged.</p>}
          {job && !failure && (job.state === "released" || job.state === "covered" || job.state === "cancelled") && <p>Your card was not charged.</p>}
          {coverPending && <p className={styles.muted}>The operator&apos;s stake is now repaying the lenders who funded this job.</p>}
          {job && job.state === "covered" && <p className={styles.muted}>The operator&apos;s stake repaid the lenders.</p>}
          {job && job.state === "settled" && job.capturedCents !== undefined && (
            <p data-testid="charged">
              Charged <strong className={styles.amount}>{dollars(job.capturedCents)}</strong>
              {tip > 0 ? ` (price ${dollars(job.priceCents)}, tip ${dollars(tip)})` : ` (price ${dollars(job.priceCents)}, no tip)`}
            </p>
          )}
        </div>

        {job && (
          <ol className={styles.steps} aria-label="Progress">
            {STEPS.map((s, i) => {
              const isDone = done.has(s.event);
              return (
                <li key={s.event} className={`${styles.stepItem} ${isDone ? styles.stepDone : i === currentIdx ? styles.stepNow : ""}`} aria-current={i === currentIdx ? "step" : undefined}>
                  <span className={styles.stepDot} aria-hidden="true" />
                  {s.label}
                  <span className={styles.srOnly}>{isDone ? " (done)" : i === currentIdx ? " (in progress)" : ""}</span>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {job && <GovernedBlock job={job} viewer="customer" />}

      {job?.evaluation && (
        <section className={styles.panel} aria-label="Checks">
          <h2 className={styles.panelTitle}>Checks on the work</h2>
          <ul className={styles.checks}>
            {job.evaluation.checks.map((c) => (
              <li key={c.name} className={styles.check}>
                <span className={c.ok ? styles.ok : styles.bad}>{c.ok ? "Passed" : "Failed"}</span>
                <span className={styles.checkName}>{c.name}</span>
                <span className={styles.muted}>{c.detail}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {job?.deliverable && <DeliverablePanel d={job.deliverable} rejected={!!job.rejected} />}

      {job?.state === "passed" && (
        <section className={styles.panel} aria-label="Accept">
          <h2 className={styles.panelTitle}>Happy with the preview?</h2>
          {job.acceptBy !== undefined && financingOnly && (
            <p className={styles.muted} data-testid="auto-accept">
              {acceptLeft ? `You have ${acceptLeft} to decide. ` : ""}If you do nothing, the job is accepted for you at {new Date(job.acceptBy * 1000).toLocaleString()} with no rating, so the price ({dollars(job.priceCents)}) is charged with no tip.
            </p>
          )}
          {job.acceptBy !== undefined && !financingOnly && (
            <p className={styles.muted} data-testid="auto-accept">
              If you do nothing by {new Date(job.acceptBy * 1000).toLocaleString()}, the work is accepted automatically and the price ({dollars(job.priceCents)}) is charged with no tip.
            </p>
          )}
          <fieldset className={styles.rating}>
            <legend className={styles.hint}>
              Your rating sets the tip{job.maxTipCents > 0 ? `: full (${dollars(job.maxTipCents)}) for 5 stars, half for 4 stars, none otherwise` : ""}. Rating is optional.
            </legend>
            <div className={styles.stars}>
              {[1, 2, 3, 4, 5].map((n) => (
                <label key={n} className={`${styles.star} ${rating !== null && n <= rating ? styles.starOn : ""}`}>
                  <input type="radio" name="rating" className={styles.radio} checked={rating === n} onChange={() => setRating(n)} aria-label={`${n} ${n === 1 ? "star" : "stars"}`} />
                  <span aria-hidden="true">★</span>
                </label>
              ))}
            </div>
          </fieldset>
          {acceptError && (
            <p role="alert" className={styles.error}>
              {acceptError}
            </p>
          )}
          <p data-testid="charge" className={styles.summaryLine}>
            Your card will be charged <strong className={styles.amount}>{dollars(charge!.totalCents)}</strong>
            {charge!.tipCents > 0 ? ` (price ${dollars(job.priceCents)} + tip ${dollars(charge!.tipCents)})` : " (price only, no tip)"}.
          </p>
          {disputeOpen && <p className={styles.muted}>While the dispute is open you cannot accept: the charge waits until the arbiters rule.</p>}
          <button type="button" className={styles.cta} onClick={() => void accept()} disabled={accepting || disputeOpen}>
            {accepting ? "Accepting…" : `Accept, pay ${dollars(charge!.totalCents)} and unlock the work`}
          </button>
          {canDispute && (
            <div className={styles.disputeBox}>
              <p className={styles.muted}>Accepting ends your chance to dispute this result.</p>
              {!confirmingDispute ? (
                <button type="button" className={styles.secondary} onClick={() => setConfirmingDispute(true)}>
                  Dispute this result
                </button>
              ) : (
                <>
                  <p>Independent arbiters re-check the work, and the charge waits until they rule.</p>
                  <div className={styles.buttonRow}>
                    <button type="button" className={styles.secondary} onClick={() => void dispute()} disabled={disputing}>
                      {disputing ? "Disputing…" : "Yes, dispute this result"}
                    </button>
                    <button type="button" className={styles.secondary} onClick={() => { setConfirmingDispute(false); setDisputeError(undefined); }} disabled={disputing}>
                      Cancel
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
          {canReject && (
            <div className={styles.disputeBox}>
              <p className={styles.muted}>
                Not happy? If you reject, your card is not charged and the full work stays locked. Rejections go on your card&apos;s record, which agents can see before they take a job; some refuse cards that reject often.
              </p>
              {job.customerRecord && job.customerRecord.decided > 0 && (
                <p className={styles.hint} data-testid="card-record">
                  Your card so far: {job.customerRecord.accepted} accepted, {job.customerRecord.rejected} rejected.
                </p>
              )}
              {!confirmingReject ? (
                <button type="button" className={styles.secondary} onClick={() => setConfirmingReject(true)} disabled={accepting}>
                  Reject and release my card
                </button>
              ) : (
                <>
                  <p>Reject this result? This cannot be undone.</p>
                  <div className={styles.buttonRow}>
                    <button type="button" className={styles.secondary} onClick={() => void reject()} disabled={rejecting}>
                      {rejecting ? "Rejecting…" : "Yes, reject and release my card"}
                    </button>
                    <button type="button" className={styles.secondary} onClick={() => setConfirmingReject(false)} disabled={rejecting}>
                      Cancel
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
          {rejectError && (
            <p role="alert" className={styles.error}>
              {rejectError}
            </p>
          )}
          {disputeError && (
            <p role="alert" className={styles.error}>
              {disputeError}
            </p>
          )}
        </section>
      )}

      {job && (
        <p className={styles.hint}>
          <Link href={`/audit/${encodeURIComponent(jobId)}`}>Public record of this job</Link>
          {isGoverned(job) ? ": who attested the hold and where the money went, with every transaction on HashScan." : ""}
        </p>
      )}
      <p className={styles.hint}>Hedera testnet and Stripe test mode: no real money moves.</p>
    </HireChrome>
  );
}

"use client";

/**
 * /hire/[id]: the customer's view of one job. Polls the card service every 3 seconds until the job is final, shows
 * progress, the evaluator's checks and, once the work passed, the deliverable with a rating and "Accept and pay".
 * The deliverable is agent-written text: it is rendered as plain text only.
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import { acceptJob, CardApiError, getJob, type PublicJob } from "@/lib/hire/api";
import { dollars, isTerminal, stateLabel } from "@/lib/hire/format";
import { HireChrome, PromiseBanner } from "./HireApp";
import styles from "./Hire.module.css";

export type JobStatusDeps = {
  get: (id: string, token: string) => Promise<PublicJob>;
  accept: (id: string, token: string, rating: number | null) => Promise<PublicJob>;
  intervalMs?: number;
};

const defaultDeps: JobStatusDeps = {
  get: (id, token) => getJob(id, token),
  accept: (id, token, rating) => acceptJob(id, token, rating),
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Progress steps and the history event that completes each. */
const STEPS: { event: string; label: string }[] = [
  { event: "holdConfirmed", label: "Card hold placed" },
  { event: "financed", label: "Agent started the work" },
  { event: "delivered", label: "Work delivered" },
  { event: "evaluatedPass", label: "Work checked" },
  { event: "accepted", label: "You accepted" },
  { event: "repaid", label: "Payment complete" },
];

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

export function JobStatus({ jobId, token: tokenProp, deps = defaultDeps }: { jobId: string; token?: string; deps?: JobStatusDeps }) {
  const [token, setToken] = useState<string | undefined>(tokenProp);
  const [checked, setChecked] = useState(!!tokenProp);
  const [job, setJob] = useState<PublicJob | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [rating, setRating] = useState<number | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState<string | undefined>();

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
    const tick = async () => {
      let again = true;
      try {
        const j = await deps.get(jobId, token);
        if (stopped) return;
        setJob(j);
        setLoadError(undefined);
        again = !isTerminal(j.state);
      } catch (e) {
        if (stopped) return;
        setLoadError(message(e));
        // A wrong token or an unknown job will not fix itself; anything else may be a blip.
        again = !(e instanceof CardApiError && (e.status === 401 || e.status === 404));
      }
      if (again && !stopped) timer = setTimeout(() => void tick(), deps.intervalMs ?? 3000);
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
      setJob(await deps.accept(jobId, token, rating));
    } catch (e) {
      setAcceptError(message(e));
    } finally {
      setAccepting(false);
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
  const currentIdx = stopped ? -1 : STEPS.findIndex((s) => !done.has(s.event));
  const tone = !job ? "" : job.state === "settled" ? styles.toneOk : NO_CHARGE.has(job.state) ? styles.toneMuted : styles.toneLive;
  const tip = job && job.capturedCents !== undefined ? Math.max(0, job.capturedCents - job.priceCents) : 0;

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
          {job && job.state === "failed" && <p>The hold was released and nothing was charged.</p>}
          {job && (job.state === "released" || job.state === "covered" || job.state === "cancelled") && <p>The hold was released and nothing was charged.</p>}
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

      {job?.deliverable && (
        <section className={styles.panel} aria-label="Delivered work">
          <h2 className={styles.panelTitle}>The delivered work</h2>
          <pre className={styles.deliverable} data-testid="deliverable">
            {job.deliverable.text}
          </pre>
        </section>
      )}

      {job?.state === "passed" && (
        <section className={styles.panel} aria-label="Accept">
          <h2 className={styles.panelTitle}>Happy with it?</h2>
          <p className={styles.muted}>
            Accepting charges <strong>{dollars(job.priceCents)}</strong>
            {job.maxTipCents > 0 ? ` plus any tip you chose (up to ${dollars(job.maxTipCents)})` : ""} to your card.
          </p>
          <fieldset className={styles.rating}>
            <legend className={styles.hint}>Rate the work (optional)</legend>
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
          <button type="button" className={styles.cta} onClick={() => void accept()} disabled={accepting}>
            {accepting ? "Accepting…" : "Accept and pay"}
          </button>
        </section>
      )}
    </HireChrome>
  );
}

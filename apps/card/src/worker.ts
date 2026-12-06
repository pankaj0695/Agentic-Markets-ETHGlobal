/**
 * The research worker: once a job is financed it gives the worker agent a budget of the whole funded amount on the
 * job's receivable, buys the `research` service for the brief over x402, and delivers what it bought as a plain-text
 * report through `JobService.deliver`. The report only renders the purchased body: it never adds sources.
 *
 * Each catalogue agent names a worker identity, and each worker identity has one spend wallet, which holds at most one
 * open reservation (`WALLET_BUSY`). So every worker identity has its own lane: a purchase queue and a pending list.
 * Jobs whose agents use different workers buy in parallel; jobs sharing a worker run their budget and purchase one at
 * a time. Delivery runs outside the queue. The budget is set by the seller agent of the job's operator, which owns the
 * receivable. A job whose deadline passed while it waited is refused before anything is budgeted or bought.
 * A reservation a failed purchase may have left open is kept as pending on its lane and cleared before that lane's
 * next purchase: released (refused until it expires, 600 s + 180 s after a co-signature) or, when it was paid,
 * committed by replaying the buy.
 */
import { PurchaseError, ToolCallError, type Log, type PurchaseOutcome, type PurchaseRequest, type SellerAgent, type WorkerAgent } from "@credeth/agents";
import type { Address, Hex } from "viem";
import type { WorkerPort } from "./service.js";
import type { Job } from "./store.js";

/** `buy` attempts in total for a payment whose commit failed (each replays, retrying only the commit). */
export const COMMIT_ATTEMPTS = 3;

/** How often, and for how long at most, a purchase waits for pending reservations to clear before buying anyway. */
export const DRAIN_EVERY_MS = 30_000;
export const DRAIN_MAX_WAIT_MS = 15 * 60_000;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A reservation that may still hold the spend wallet: `release` frees an unpaid one, `commit` replays a paid purchase. */
type Pending = { spendId: Hex; jobId: string; request: PurchaseRequest; action: "release" | "commit" };

/** A worker identity: `key` names its lane (its identity prefix), `address` gets the budget, `agent` buys. */
export type WorkerIdentity = { key: string; address: Address; agent: Pick<WorkerAgent, "buy" | "release"> };

/** One worker identity's purchase queue and pending reservations. */
type Lane = { worker: WorkerIdentity; tail: Promise<unknown>; pending: Pending[] };

export function researchWorker(o: {
  /** The seller agent of the job's operator: it owns the receivable, so it sets the worker's budget on it. */
  sellerFor(job: Job): Promise<Pick<SellerAgent, "setBudgets">>;
  /** The worker identity that buys for the job's agent. */
  workerFor(job: Job): Promise<WorkerIdentity>;
  /** The catalogue service bought for the job's agent (default `research`). */
  serviceFor?(job: Job): string;
  merchants: Address[];
  /** `JobService.deliver`. */
  deliver(jobId: string, text: string): Promise<unknown>;
  /** `JobService.recordPurchase`: each purchase the merchant was paid for, for the agent ledger (a failure is logged only). */
  onPurchase?(jobId: string, p: { spendId: Hex; txId: string; merchant?: string; amountUsdc?: string }): Promise<void>;
  log?: Log;
  /** Unix seconds, the clock of the job's `deadline` (default the system clock). */
  now?: () => number;
  /** Pending-reservation retries: interval and maximum wait (defaults 30 s, 15 min); `sleep` is injectable for tests. */
  drain?: { everyMs?: number; maxWaitMs?: number; sleep?: (ms: number) => Promise<void> };
}): WorkerPort {
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const requested = o.drain?.everyMs ?? DRAIN_EVERY_MS;
  const everyMs = requested >= 1 ? requested : 1; // a zero (or NaN) interval would never reach the maximum wait
  const maxWaitMs = o.drain?.maxWaitMs ?? DRAIN_MAX_WAIT_MS;
  const sleep = o.drain?.sleep ?? sleepMs;

  const lanes = new Map<string, Lane>();
  const laneOf = (worker: WorkerIdentity): Lane => {
    let lane = lanes.get(worker.key);
    if (!lane) {
      lane = { worker, tail: Promise.resolve(), pending: [] };
      lanes.set(worker.key, lane);
    }
    return lane;
  };

  /** Runs `fn` after the lane's queued purchases; a failed purchase does not block the next. */
  const serial = <T>(lane: Lane, fn: () => Promise<T>): Promise<T> => {
    const run = lane.tail.then(fn);
    lane.tail = run.catch(() => undefined);
    return run;
  };

  const keep = (lane: Lane, p: Pending) => {
    if (!lane.pending.some((q) => q.spendId.toLowerCase() === p.spendId.toLowerCase())) lane.pending.push(p);
  };

  /** One attempt to clear a pending reservation; `cleared` when it no longer holds the wallet. Never throws. */
  async function settle(lane: Lane, p: Pending): Promise<{ cleared: boolean; fields: Record<string, unknown> }> {
    if (p.action === "commit") {
      try {
        const replay = await lane.worker.agent.buy(p.request);
        if (replay.status === "committed") {
          await report(p.jobId, replay);
          return { cleared: true, fields: { transactionId: replay.transactionId } };
        }
        return { cleared: false, fields: replay.status === "rejected" ? { stage: replay.stage, code: replay.code } : { reason: replay.reason } };
      } catch (err) {
        return { cleared: false, fields: { error: messageOf(err) } };
      }
    }
    try {
      const { txHash } = await lane.worker.agent.release(p.spendId);
      return { cleared: true, fields: { txHash } };
    } catch (err) {
      if (err instanceof ToolCallError && err.code === "RESERVATION_NOT_OPEN") return { cleared: true, fields: { code: err.code } };
      if (err instanceof ToolCallError && err.code === "RESERVATION_PAID") {
        p.action = "commit"; // paid after all: only the commit frees the wallet
        return { cleared: false, fields: { code: err.code, next: "commit" } };
      }
      return { cleared: false, fields: { error: messageOf(err) } };
    }
  }

  /**
   * Retries every pending reservation, then every `everyMs` while any remains, for at most `maxWaitMs`; then the
   * purchase goes ahead and the leftovers stay for the next job. Never throws.
   */
  async function drain(lane: Lane): Promise<void> {
    const { pending } = lane;
    let waited = 0;
    for (;;) {
      for (const p of [...pending]) {
        const { cleared, fields } = await settle(lane, p);
        if (cleared) pending.splice(pending.indexOf(p), 1);
        log(cleared ? "card worker: pending reservation cleared" : "card worker: pending reservation still open", { jobId: p.jobId, spendId: p.spendId, action: p.action, ...fields });
      }
      if (pending.length === 0) return;
      if (waited >= maxWaitMs) {
        log("card worker: reservations still open after waiting; buying anyway", { spendIds: pending.map((p) => p.spendId), waitedMs: waited });
        return;
      }
      try {
        await sleep(everyMs);
      } catch (err) {
        log("card worker: waiting for pending reservations failed; buying anyway", { error: messageOf(err) });
        return;
      }
      waited += everyMs;
    }
  }

  /** Reports a paid purchase for the ledger; never throws. */
  async function report(jobId: string, outcome: Extract<PurchaseOutcome, { status: "committed" | "paid_uncommitted" }>): Promise<void> {
    if (!o.onPurchase) return;
    const p = outcome.status === "committed" ? { spendId: outcome.spendId, txId: outcome.transactionId, merchant: outcome.merchant, amountUsdc: outcome.price.toString() } : { spendId: outcome.spendId, txId: outcome.transactionId };
    try {
      await o.onPurchase(jobId, p);
    } catch (err) {
      log("card worker: recording the purchase failed", { jobId, spendId: outcome.spendId, error: messageOf(err) });
    }
  }

  /** Budget, then buy; resolves with the purchased body. */
  async function purchase(lane: Lane, job: Job, id: Hex, funded: bigint): Promise<unknown> {
    const worker = lane.worker.agent;
    try {
      await drain(lane);
    } catch (err) {
      log("card worker: draining pending reservations failed", { jobId: job.id, error: messageOf(err) });
    }
    // The queue and the drain may have taken longer than the job had: spend nothing on a job that has already failed.
    if (job.deadline !== undefined && now() > job.deadline) {
      throw new Error(`job ${job.id} passed its deadline while waiting to buy; nothing was bought`);
    }
    const seller = await o.sellerFor(job);
    await seller.setBudgets(id, [{ worker: lane.worker.address, alloc: funded, maxPerTx: funded, maxDaily: funded, merchants: [...o.merchants] }]);
    const request: PurchaseRequest = { id, service: o.serviceFor?.(job) ?? "research", budgetHint: funded, purchaseId: job.id, query: job.brief };
    let outcome: PurchaseOutcome;
    try {
      outcome = await worker.buy(request);
    } catch (err) {
      if (err instanceof PurchaseError) {
        // One immediate attempt (usually refused before expiry); otherwise it stays pending for the next purchase.
        const entry: Pending = { spendId: err.spendId, jobId: job.id, request, action: "release" };
        const { cleared, fields } = await settle(lane, entry);
        const message = !cleared ? "card worker: could not release the reservation; keeping it pending" : fields.txHash ? "card worker: released the reservation" : "card worker: the reservation is no longer open";
        log(message, { jobId: job.id, spendId: err.spendId, ...fields });
        if (!cleared) keep(lane, entry);
      }
      throw err;
    }
    if (outcome.status === "rejected") {
      if (outcome.spendId) {
        keep(lane, { spendId: outcome.spendId, jobId: job.id, request, action: "release" });
        log("card worker: payment refused; the reservation is pending release", { jobId: job.id, spendId: outcome.spendId, code: outcome.code });
      } else if (outcome.stage === "pay") {
        log("card worker: payment refused; the reservation may be left open until it expires", { jobId: job.id, code: outcome.code });
      }
      throw new Error(`${request.service} purchase rejected at ${outcome.stage}: ${outcome.code}`);
    }
    await report(job.id, outcome);
    if (outcome.status === "committed") return outcome.body;

    // Paid but not committed: the body is in hand. Replay the same purchase to retry only the commit.
    let paid = outcome;
    for (let attempt = 2; attempt <= COMMIT_ATTEMPTS; attempt++) {
      let retry: PurchaseOutcome;
      try {
        retry = await worker.buy(request);
      } catch (err) {
        log("card worker: commit retry failed", { jobId: job.id, spendId: paid.spendId, attempt, error: messageOf(err) });
        break;
      }
      if (retry.status === "committed") {
        await report(job.id, retry);
        return retry.body;
      }
      if (retry.status === "rejected") {
        log("card worker: commit retry rejected", { jobId: job.id, spendId: paid.spendId, attempt, stage: retry.stage, code: retry.code });
        break;
      }
      paid = retry;
    }
    log("card worker: research paid but not committed; delivering anyway", { jobId: job.id, spendId: paid.spendId, transactionId: paid.transactionId, reason: paid.reason });
    keep(lane, { spendId: paid.spendId, jobId: job.id, request, action: "commit" });
    return paid.body;
  }

  return {
    async start(job: Job): Promise<void> {
      const id = job.receivableId;
      if (!id) throw new Error(`job ${job.id} has no receivable`);
      if (job.fundedUsdc === undefined) throw new Error(`job ${job.id} has no funded amount`);
      const funded = BigInt(job.fundedUsdc);
      if (funded <= 0n) throw new Error(`job ${job.id} has no funded amount (${job.fundedUsdc})`);
      const lane = laneOf(await o.workerFor(job));
      const body = await serial(lane, () => purchase(lane, job, id, funded));
      await o.deliver(job.id, composeReport(job.brief, body, REPORT_TITLES[o.serviceFor?.(job) ?? "research"]));
    },
  };
}

// Same URL rules as the evaluator (evaluate.ts), so every source listed here is one it counts.
const URL_RE = /https?:\/\/[^\s<>]+/gi;
const TRAILING = new Set([".", ",", ";", ":", ")", "]", "}", "'", '"']);
const URL_ONLY = /^https?:\/\/\S+$/i;

function stripTrailing(s: string): string {
  let end = s.length;
  while (end > 0 && TRAILING.has(s[end - 1]!)) end--;
  return s.slice(0, end);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
};

/** Every http(s) URL in any string anywhere in `value`, normalised and deduplicated, in order of first appearance. */
function urlsIn(value: unknown): string[] {
  const out = new Set<string>();
  const seen = new WeakSet<object>();
  // An explicit stack: a deeply nested body cannot overflow the call stack.
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") {
      for (const m of v.match(URL_RE) ?? []) {
        try {
          const u = new URL(stripTrailing(m));
          if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname) out.add(u.href);
        } catch {
          // not a URL
        }
      }
    } else if (v !== null && typeof v === "object" && !seen.has(v)) {
      seen.add(v);
      const children = Array.isArray(v) ? v : Object.values(v);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return [...out];
}

/** Indented JSON that survives bigints and cycles; `undefined` and anything unserialisable fall back to a string. */
function toJson(value: unknown): string {
  const ancestors: object[] = [];
  try {
    const json = JSON.stringify(
      value,
      function (this: unknown, _key, v: unknown) {
        if (typeof v === "bigint") return v.toString();
        if (v === null || typeof v !== "object") return v;
        while (ancestors.length > 0 && ancestors.at(-1) !== this) ancestors.pop();
        if (ancestors.includes(v)) return "[Circular]";
        ancestors.push(v);
        return v;
      },
      2,
    ) as string | undefined;
    return json ?? "(no content)";
  } catch {
    return String(value);
  }
}

/**
 * The body's top-level prose (non-empty string fields that are not just a URL: those go to Sources) and its
 * non-string fields, which may hold nested prose and are kept as JSON.
 */
function splitFields(body: Record<string, unknown>): { lines: string[]; rest: Record<string, unknown> } {
  const lines: string[] = [];
  const rest: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(body)) {
    if (typeof v !== "string") {
      rest[key] = v;
      continue;
    }
    const text = v.trim();
    if (!text || URL_ONLY.test(text)) continue;
    lines.push(`${key.charAt(0).toUpperCase()}${key.slice(1)}: ${text}`);
  }
  return { lines, rest };
}

/** The report's title line for each catalogue service; unknown services read "Research report". */
export const REPORT_TITLES: Record<string, string> = {
  research: "Research report",
  "page-digest": "Page digest",
  "seo-audit": "SEO audit",
  "site-compare": "Site comparison",
  "token-prices": "Price snapshot",
};

/**
 * The purchased body as a plain-text report: a title line with the brief, then the body. A body with a `report` string
 * is that text; otherwise the body's text fields followed by its other fields as JSON under "Details" (a string body is
 * its own text; any other shape is indented JSON). Then every URL found anywhere in the body under "Sources".
 */
export function composeReport(brief: string, purchased: unknown, title = "Research report"): string {
  let body: string;
  const fields = isPlainObject(purchased) ? splitFields(purchased) : undefined;
  if (isPlainObject(purchased) && typeof purchased.report === "string" && purchased.report.trim()) {
    body = purchased.report.trim();
  } else if (typeof purchased === "string") {
    body = purchased.trim() || "(no content)";
  } else if (fields && fields.lines.length > 0) {
    body = fields.lines.join("\n\n");
    if (Object.keys(fields.rest).length > 0) body += `\n\nDetails:\n${toJson(fields.rest)}`;
  } else {
    body = toJson(purchased);
  }
  const urls = urlsIn(purchased);
  const sources = urls.length > 0 ? urls.map((u) => `- ${u}`).join("\n") : "(none found)";
  return [`${title}: ${brief.replace(/\s+/g, " ").trim()}`, "", body, "", `Sources:\n${sources}`].join("\n");
}

/**
 * The research worker: once a job is financed it gives the worker agent a budget of the whole funded amount on the
 * job's receivable, buys the `research` service for the brief over x402, and delivers what it bought as a plain-text
 * report through `JobService.deliver`. The report only renders the purchased body: it never adds sources.
 *
 * Every job shares one worker identity and one spend wallet, which holds at most one open reservation
 * (`WALLET_BUSY`): budgets and purchases therefore run one job at a time; delivery runs outside that queue.
 */
import { PurchaseError, type Log, type PurchaseOutcome, type PurchaseRequest, type SellerAgent, type WorkerAgent } from "@casheth/agents";
import type { Address, Hex } from "viem";
import type { WorkerPort } from "./service.js";
import type { Job } from "./store.js";

/** `buy` attempts in total for a payment whose commit failed (each replays, retrying only the commit). */
export const COMMIT_ATTEMPTS = 3;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function researchWorker(o: {
  seller: Pick<SellerAgent, "setBudgets">;
  worker: Pick<WorkerAgent, "buy" | "release">;
  workerAddress: Address;
  merchants: Address[];
  /** `JobService.deliver`. */
  deliver(jobId: string, text: string): Promise<unknown>;
  log?: Log;
}): WorkerPort {
  const log = o.log ?? (() => {});

  /** The tail of the purchase queue; a failed purchase does not block the next. */
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn);
    tail = run.catch(() => undefined);
    return run;
  };

  /** One attempt to free the spend wallet; it may legitimately fail before the reservation expires. Never throws. */
  async function release(jobId: string, spendId: Hex): Promise<void> {
    try {
      const { txHash } = await o.worker.release(spendId);
      log("card worker: released the reservation", { jobId, spendId, txHash });
    } catch (err) {
      log("card worker: could not release the reservation", { jobId, spendId, error: messageOf(err) });
    }
  }

  /** Budget, then buy; resolves with the purchased body. */
  async function purchase(job: Job, id: Hex, funded: bigint): Promise<unknown> {
    await o.seller.setBudgets(id, [{ worker: o.workerAddress, alloc: funded, maxPerTx: funded, maxDaily: funded, merchants: [...o.merchants] }]);
    const request: PurchaseRequest = { id, service: "research", budgetHint: funded, purchaseId: job.id, query: job.brief };
    let outcome: PurchaseOutcome;
    try {
      outcome = await o.worker.buy(request);
    } catch (err) {
      if (err instanceof PurchaseError) await release(job.id, err.spendId);
      throw err;
    }
    if (outcome.status === "rejected") {
      // After a pay-stage refusal the reservation exists, but the outcome does not name it: it cannot be released here.
      if (outcome.stage === "pay") log("card worker: payment refused; the reservation may be left open until it expires", { jobId: job.id, code: outcome.code });
      throw new Error(`research purchase rejected at ${outcome.stage}: ${outcome.code}`);
    }
    if (outcome.status === "committed") return outcome.body;

    // Paid but not committed: the body is in hand. Replay the same purchase to retry only the commit.
    let paid = outcome;
    for (let attempt = 2; attempt <= COMMIT_ATTEMPTS; attempt++) {
      let retry: PurchaseOutcome;
      try {
        retry = await o.worker.buy(request);
      } catch (err) {
        log("card worker: commit retry failed", { jobId: job.id, spendId: paid.spendId, attempt, error: messageOf(err) });
        break;
      }
      if (retry.status === "committed") return retry.body;
      if (retry.status === "rejected") {
        log("card worker: commit retry rejected", { jobId: job.id, spendId: paid.spendId, attempt, stage: retry.stage, code: retry.code });
        break;
      }
      paid = retry;
    }
    log("card worker: research paid but not committed; delivering anyway", { jobId: job.id, spendId: paid.spendId, transactionId: paid.transactionId, reason: paid.reason });
    return paid.body;
  }

  return {
    async start(job: Job): Promise<void> {
      const id = job.receivableId;
      if (!id) throw new Error(`job ${job.id} has no receivable`);
      if (job.fundedUsdc === undefined) throw new Error(`job ${job.id} has no funded amount`);
      const funded = BigInt(job.fundedUsdc);
      if (funded <= 0n) throw new Error(`job ${job.id} has no funded amount (${job.fundedUsdc})`);
      const body = await serial(() => purchase(job, id, funded));
      await o.deliver(job.id, composeReport(job.brief, body));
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

/**
 * The purchased body as a plain-text report: a title line with the brief, the body's text fields followed by its
 * other fields as JSON under "Details" (a string body is its own text; any other shape is indented JSON), then every
 * URL found anywhere in the body under "Sources".
 */
export function composeReport(brief: string, purchased: unknown): string {
  let body: string;
  const fields = isPlainObject(purchased) ? splitFields(purchased) : undefined;
  if (typeof purchased === "string") {
    body = purchased.trim() || "(no content)";
  } else if (fields && fields.lines.length > 0) {
    body = fields.lines.join("\n\n");
    if (Object.keys(fields.rest).length > 0) body += `\n\nDetails:\n${toJson(fields.rest)}`;
  } else {
    body = toJson(purchased);
  }
  const urls = urlsIn(purchased);
  const sources = urls.length > 0 ? urls.map((u) => `- ${u}`).join("\n") : "(none found)";
  return [`Research report: ${brief.replace(/\s+/g, " ").trim()}`, "", body, "", `Sources:\n${sources}`].join("\n");
}

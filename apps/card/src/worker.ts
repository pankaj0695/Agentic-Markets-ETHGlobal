/**
 * The research worker: once a job is financed it gives the worker agent a budget of the whole funded amount on the
 * job's receivable, buys the `research` service for the brief over x402, and delivers what it bought as a plain-text
 * report through `JobService.deliver`. The report only renders the purchased body: it never adds sources.
 */
import type { Log, SellerAgent, WorkerAgent } from "@casheth/agents";
import type { Address } from "viem";
import type { WorkerPort } from "./service.js";
import type { Job } from "./store.js";

export function researchWorker(o: {
  seller: Pick<SellerAgent, "setBudgets">;
  worker: Pick<WorkerAgent, "buy">;
  workerAddress: Address;
  merchants: Address[];
  /** `JobService.deliver`. */
  deliver(jobId: string, text: string): Promise<unknown>;
  log?: Log;
}): WorkerPort {
  const log = o.log ?? (() => {});
  return {
    async start(job: Job): Promise<void> {
      const id = job.receivableId;
      if (!id) throw new Error(`job ${job.id} has no receivable`);
      if (job.fundedUsdc === undefined) throw new Error(`job ${job.id} has no funded amount`);
      const funded = BigInt(job.fundedUsdc);
      if (funded <= 0n) throw new Error(`job ${job.id} has no funded amount (${job.fundedUsdc})`);

      await o.seller.setBudgets(id, [{ worker: o.workerAddress, alloc: funded, maxPerTx: funded, maxDaily: funded, merchants: [...o.merchants] }]);
      const outcome = await o.worker.buy({ id, service: "research", budgetHint: funded, purchaseId: job.id, query: job.brief });
      if (outcome.status === "rejected") throw new Error(`research purchase rejected at ${outcome.stage}: ${outcome.code}`);
      if (outcome.status === "paid_uncommitted") {
        log("card worker: research paid but not committed; delivering anyway", { jobId: job.id, spendId: outcome.spendId, transactionId: outcome.transactionId, reason: outcome.reason });
      }
      await o.deliver(job.id, composeReport(job.brief, outcome.body));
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

/** The body's top-level prose: non-empty string fields that are not just a URL (those go to Sources). */
function textFields(body: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const [key, v] of Object.entries(body)) {
    if (typeof v !== "string") continue;
    const text = v.trim();
    if (!text || URL_ONLY.test(text)) continue;
    lines.push(`${key.charAt(0).toUpperCase()}${key.slice(1)}: ${text}`);
  }
  return lines;
}

/**
 * The purchased body as a plain-text report: a title line with the brief, the body's text fields (a string body is
 * its own text; any other shape is indented JSON), then every URL found anywhere in the body under "Sources".
 */
export function composeReport(brief: string, purchased: unknown): string {
  let body: string;
  if (typeof purchased === "string") {
    body = purchased.trim() || "(no content)";
  } else {
    const fields = isPlainObject(purchased) ? textFields(purchased) : [];
    body = fields.length > 0 ? fields.join("\n\n") : toJson(purchased);
  }
  const urls = urlsIn(purchased);
  const sources = urls.length > 0 ? urls.map((u) => `- ${u}`).join("\n") : "(none found)";
  return [`Research report: ${brief.replace(/\s+/g, " ").trim()}`, "", body, "", `Sources:\n${sources}`].join("\n");
}

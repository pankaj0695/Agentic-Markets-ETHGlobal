import { PurchaseError, ToolCallError, type PurchaseOutcome, type PurchaseRequest, type WorkerBudget } from "@credeth/agents";
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { evaluate } from "./evaluate.js";
import type { Job } from "./store.js";
import { DRAIN_EVERY_MS, DRAIN_MAX_WAIT_MS, composeReport, researchWorker } from "./worker.js";

const RECEIVABLE: Hex = `0x${"ab".repeat(32)}`;
const WORKER: Address = "0x3333333333333333333333333333333333333333";
const MERCHANT: Address = "0x0000000000000000000000000000000000ad0001";
const BRIEF = "Summarise USDC payments on Hedera";

/** The body `apps/merchant` returns for a paid `GET /research?topic=` (see `createMerchantApp`). */
const RESEARCH_BODY = {
  topic: BRIEF,
  summary:
    `Research note on "${BRIEF}": x402 turns HTTP 402 into a payment handshake. The server quotes ` +
    `PaymentRequirements, the client returns a signed Hedera TransferTransaction, and a facilitator ` +
    `pays the fee and settles it, so "${BRIEF}" was delivered against a settled USDC transfer.`,
  sources: [
    "https://docs.hedera.com/solutions/ai/x402",
    "https://github.com/coinbase/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md",
  ],
  paidWith: { transactionId: "0.0.5005@1800000000.000000001" },
};

const financedJob = (over: Partial<Job> = {}): Job => ({
  id: "job_0123456789abcdef",
  agentId: "research-bot",
  seller: "0x1111111111111111111111111111111111111111",
  brief: BRIEF,
  criteria: { minChars: 40, minSources: 1, mustInclude: ["hedera"] },
  priceCents: 2_000,
  maxTipCents: 0,
  state: "financed",
  tokenHash: "00".repeat(32),
  createdAt: 1_800_000_000,
  receivableId: RECEIVABLE,
  fundedUsdc: "19500000",
  history: [],
  ...over,
});

type Step = PurchaseOutcome | Error | (() => Promise<PurchaseOutcome>);

/** `script` answers each `buy` in turn (the last answer repeats); an Error is thrown, a function is awaited. */
function fakes(
  script: Step | Step[],
  o: {
    release?: (spendId: Hex, n: number) => Promise<{ txHash: Hex }>;
    everyMs?: number;
    maxWaitMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    purchaseFails?: boolean;
    serviceFor?: (job: Job) => string;
  } = {},
) {
  const purchases: { jobId: string; p: unknown }[] = [];
  const steps = Array.isArray(script) ? script : [script];
  const calls: string[] = [];
  const budgets: { id: Hex; budgets: WorkerBudget[] }[] = [];
  const buys: PurchaseRequest[] = [];
  const releases: Hex[] = [];
  const delivered: { jobId: string; text: string }[] = [];
  const logs: { message: string; fields?: Record<string, unknown> }[] = [];
  const sleeps: number[] = [];
  const seller = {
    async setBudgets(id: Hex, b: WorkerBudget[]) {
      calls.push(`setBudgets ${id.slice(0, 6)}`);
      budgets.push({ id, budgets: b });
      return { txHash: `0x${"01".repeat(32)}` as Hex };
    },
  };
  const worker = {
    async buy(r: PurchaseRequest) {
      calls.push(`buy ${r.purchaseId}`);
      buys.push(r);
      const step = steps[Math.min(buys.length - 1, steps.length - 1)]!;
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step() : step;
    },
    async release(spendId: Hex) {
      calls.push("release");
      releases.push(spendId);
      return o.release ? o.release(spendId, releases.length) : { txHash: `0x${"02".repeat(32)}` as Hex };
    },
  };
  const port = researchWorker({
    sellerFor: async () => seller,
    workerFor: async () => ({ key: "WORKER_RESEARCH", address: WORKER, agent: worker }),
    merchants: [MERCHANT],
    ...(o.serviceFor ? { serviceFor: o.serviceFor } : {}),
    deliver: async (jobId, text) => {
      calls.push(`deliver ${jobId}`);
      delivered.push({ jobId, text });
    },
    log: (message, fields) => logs.push({ message, ...(fields ? { fields } : {}) }),
    onPurchase: async (jobId, p) => {
      if (o.purchaseFails) throw new Error("store unavailable");
      purchases.push({ jobId, p });
    },
    ...(o.now ? { now: o.now } : {}),
    drain: {
      ...(o.everyMs !== undefined ? { everyMs: o.everyMs } : {}),
      ...(o.maxWaitMs !== undefined ? { maxWaitMs: o.maxWaitMs } : {}),
      sleep:
        o.sleep ??
        (async (ms: number) => {
          calls.push(`sleep ${ms}`);
          sleeps.push(ms);
        }),
    },
  });
  return { port, calls, budgets, buys, releases, delivered, logs, sleeps, purchases };
}

const JOB = "job_0123456789abcdef";
const SPEND: Hex = `0x${"cd".repeat(32)}`;
const COMMITTED: PurchaseOutcome = { status: "committed", spendId: SPEND, transactionId: "0.0.5005@1.1", price: 250_000n, merchant: "0.0.5005", body: RESEARCH_BODY };
const UNCOMMITTED = (reason: string, body: unknown = RESEARCH_BODY): PurchaseOutcome => ({ status: "paid_uncommitted", spendId: SPEND, transactionId: "0.0.5005@1.1", reason, body });

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("researchWorker: purchases reported for the agent ledger", () => {
  it("reports a committed purchase with its merchant, amount and transaction", async () => {
    const f = fakes(COMMITTED);
    await f.port.start(financedJob());
    expect(f.purchases).toEqual([{ jobId: JOB, p: { spendId: SPEND, txId: "0.0.5005@1.1", merchant: "0.0.5005", amountUsdc: "250000" } }]);
  });

  it("reports a paid, uncommitted purchase without an amount, then completes it when a replay commits", async () => {
    const f = fakes([UNCOMMITTED("COMMIT_FAILED"), COMMITTED]);
    await f.port.start(financedJob());
    expect(f.purchases).toEqual([
      { jobId: JOB, p: { spendId: SPEND, txId: "0.0.5005@1.1" } },
      { jobId: JOB, p: { spendId: SPEND, txId: "0.0.5005@1.1", merchant: "0.0.5005", amountUsdc: "250000" } },
    ]);
  });

  it("a report that fails is logged and never stops the delivery", async () => {
    const f = fakes(COMMITTED, { purchaseFails: true });
    await f.port.start(financedJob());
    expect(f.delivered).toHaveLength(1);
    expect(f.logs.some((l) => l.message.startsWith("card worker: recording the purchase failed"))).toBe(true);
  });
});

describe("researchWorker", () => {
  it("buys the agent's catalogue service and titles the report after it", async () => {
    const f = fakes(COMMITTED, { serviceFor: () => "seo-audit" });
    await f.port.start(financedJob());
    expect(f.buys.map((b) => b.service)).toEqual(["seo-audit"]);
    expect(f.delivered).toEqual([{ jobId: JOB, text: composeReport(BRIEF, RESEARCH_BODY, "SEO audit") }]);
    expect(f.delivered[0]!.text.startsWith(`SEO audit: ${BRIEF}`)).toBe(true);
  });

  it("sets the funded budget, buys research for the brief and delivers the composed report when committed", async () => {
    const f = fakes(COMMITTED);
    await f.port.start(financedJob());

    expect(f.calls).toEqual([`setBudgets 0xabab`, `buy ${JOB}`, `deliver ${JOB}`]);
    expect(f.budgets).toEqual([
      { id: RECEIVABLE, budgets: [{ worker: WORKER, alloc: 19_500_000n, maxPerTx: 19_500_000n, maxDaily: 19_500_000n, merchants: [MERCHANT] }] },
    ]);
    expect(f.buys).toEqual([{ id: RECEIVABLE, service: "research", budgetHint: 19_500_000n, purchaseId: JOB, query: BRIEF }]);
    expect(f.delivered).toEqual([{ jobId: JOB, text: composeReport(BRIEF, RESEARCH_BODY) }]);
    expect(f.releases).toEqual([]);
  });

  it("retries the commit with the same purchase id when paid but uncommitted, and delivers once committed", async () => {
    const f = fakes([UNCOMMITTED("TIMEOUT"), COMMITTED]);
    await f.port.start(financedJob());
    expect(f.calls).toEqual([`setBudgets 0xabab`, `buy ${JOB}`, `buy ${JOB}`, `deliver ${JOB}`]);
    expect(f.buys[1]).toEqual(f.buys[0]);
    expect(f.delivered).toEqual([{ jobId: JOB, text: composeReport(BRIEF, RESEARCH_BODY) }]);
    expect(f.logs.filter((l) => /not committed/.test(l.message))).toEqual([]);
  });

  it("stops after three attempts in total, delivers anyway and warns with the spend id and reason", async () => {
    const f = fakes([UNCOMMITTED("TIMEOUT"), UNCOMMITTED("TIMEOUT"), UNCOMMITTED("RELAY_DOWN")]);
    await f.port.start(financedJob());
    expect(f.calls).toEqual([`setBudgets 0xabab`, `buy ${JOB}`, `buy ${JOB}`, `buy ${JOB}`, `deliver ${JOB}`]);
    expect(f.delivered).toEqual([{ jobId: JOB, text: composeReport(BRIEF, RESEARCH_BODY) }]);
    const warning = f.logs.find((l) => /not committed/.test(l.message));
    expect(warning?.fields).toMatchObject({ jobId: JOB, spendId: SPEND, reason: "RELAY_DOWN" });
    expect(f.releases).toEqual([]);
  });

  it("delivers the paid body even when a commit retry throws or is rejected", async () => {
    const thrown = fakes([UNCOMMITTED("TIMEOUT"), new Error("mcp down")]);
    await thrown.port.start(financedJob());
    expect(thrown.calls).toEqual([`setBudgets 0xabab`, `buy ${JOB}`, `buy ${JOB}`, `deliver ${JOB}`]);
    expect(thrown.delivered).toEqual([{ jobId: JOB, text: composeReport(BRIEF, RESEARCH_BODY) }]);
    expect(thrown.logs.find((l) => /not committed/.test(l.message))?.fields).toMatchObject({ spendId: SPEND, reason: "TIMEOUT" });

    const rejected = fakes([UNCOMMITTED("TIMEOUT"), { status: "rejected", stage: "pay", code: "PAYMENT_IN_FLIGHT" }]);
    await rejected.port.start(financedJob());
    expect(rejected.delivered).toEqual([{ jobId: JOB, text: composeReport(BRIEF, RESEARCH_BODY) }]);
  });

  it("throws an error naming the stage and code when the purchase is rejected, and delivers nothing", async () => {
    const f = fakes({ status: "rejected", stage: "reserve", code: "BUDGET_EXCEEDED" });
    await expect(f.port.start(financedJob())).rejects.toThrow(/reserve.*BUDGET_EXCEEDED/);
    expect(f.calls).toEqual([`setBudgets 0xabab`, `buy ${JOB}`]);
    expect(f.delivered).toEqual([]);
  });

  it("cannot release after a pay-stage rejection that carries no spend id, and says so", async () => {
    const f = fakes({ status: "rejected", stage: "pay", code: "COSIGNER_REFUSED" });
    await expect(f.port.start(financedJob())).rejects.toThrow(/pay.*COSIGNER_REFUSED/);
    expect(f.releases).toEqual([]);
    expect(f.logs.find((l) => /reservation may be left open/.test(l.message))?.fields).toMatchObject({ jobId: JOB, code: "COSIGNER_REFUSED" });
  });

  it("releases the reservation once when a PurchaseError carries a spend id, then rethrows the original error", async () => {
    const original = new PurchaseError(SPEND, new Error("relay timeout"));
    const f = fakes(original);
    await expect(f.port.start(financedJob())).rejects.toBe(original);
    expect(f.releases).toEqual([SPEND]);
    expect(f.logs.find((l) => /released/.test(l.message))?.fields).toMatchObject({ jobId: JOB, spendId: SPEND, txHash: `0x${"02".repeat(32)}` });
    expect(f.delivered).toEqual([]);
  });

  it("logs a failed release and still rethrows the original error", async () => {
    const original = new PurchaseError(SPEND, new Error("relay timeout"));
    const f = fakes(original, { release: async () => Promise.reject(new Error("RESERVATION_NOT_EXPIRED")) });
    await expect(f.port.start(financedJob())).rejects.toBe(original);
    expect(f.releases).toEqual([SPEND]);
    expect(f.logs.find((l) => /could not release/.test(l.message))?.fields).toMatchObject({ jobId: JOB, spendId: SPEND, error: "RESERVATION_NOT_EXPIRED" });
  });

  it("does not try to release after an error that carries no spend id", async () => {
    const f = fakes(new Error("no offer for research"));
    await expect(f.port.start(financedJob())).rejects.toThrow("no offer for research");
    expect(f.releases).toEqual([]);
  });

  it("runs one job's budget and purchase at a time: the next starts only after the previous finishes", async () => {
    const first = deferred<PurchaseOutcome>();
    const f = fakes([() => first.promise, COMMITTED]);
    const a = f.port.start(financedJob());
    const b = f.port.start(financedJob({ id: "job_b", receivableId: `0x${"ef".repeat(32)}` }));
    await flush();
    expect(f.calls).toEqual([`setBudgets 0xabab`, `buy ${JOB}`]);

    first.resolve(COMMITTED);
    await Promise.all([a, b]);
    expect(f.calls).toHaveLength(6);
    expect(f.calls).toEqual(expect.arrayContaining([`deliver ${JOB}`, `setBudgets 0xefef`, `buy job_b`, `deliver job_b`]));
    expect(f.calls.indexOf(`setBudgets 0xefef`)).toBeGreaterThan(f.calls.indexOf(`buy ${JOB}`));
  });

  it("refuses, without budgeting or buying, a job whose deadline passed while it waited in the queue", async () => {
    let now = 1_800_000_000;
    const first = deferred<PurchaseOutcome>();
    const f = fakes([() => first.promise, COMMITTED], { now: () => now });
    const a = f.port.start(financedJob({ deadline: now + 3_600 }));
    const b = f.port.start(financedJob({ id: "job_b", receivableId: `0x${"ef".repeat(32)}`, deadline: now + 600 }));
    await flush();
    now += 601; // job_b's deadline passes while job_0123... holds the queue
    first.resolve(COMMITTED);
    await a;
    await expect(b).rejects.toThrow(/deadline/);
    expect(f.calls).toEqual([`setBudgets 0xabab`, `buy ${JOB}`, `deliver ${JOB}`]);
    expect(f.delivered.map((d) => d.jobId)).toEqual([JOB]);
  });

  it("buys for a job still inside its deadline (the deadline second itself included)", async () => {
    const now = 1_800_000_000;
    const f = fakes(COMMITTED, { now: () => now });
    await f.port.start(financedJob({ deadline: now }));
    expect(f.delivered.map((d) => d.jobId)).toEqual([JOB]);
  });

  it("does not let one job's failure block the next", async () => {
    const f = fakes([{ status: "rejected", stage: "reserve", code: "WALLET_BUSY" }, COMMITTED]);
    const a = f.port.start(financedJob());
    const b = f.port.start(financedJob({ id: "job_b" }));
    await expect(a).rejects.toThrow(/WALLET_BUSY/);
    await b;
    expect(f.delivered.map((d) => d.jobId)).toEqual(["job_b"]);
  });

  describe("pending reservations", () => {
    const NOT_EXPIRED = () => Promise.reject(new ToolCallError("release_spend", { code: "RESERVATION_NOT_EXPIRED" }));
    const OK = { txHash: `0x${"02".repeat(32)}` as Hex };
    const jobB = () => financedJob({ id: "job_b", receivableId: `0x${"ef".repeat(32)}` });
    const jobC = () => financedJob({ id: "job_c", receivableId: `0x${"fe".repeat(32)}` });

    it("keeps a refused release and retries it every 30 s before the next job's purchase", async () => {
      // Immediate release (1) refused; the next job's drain is refused twice more, then succeeds.
      const f = fakes([new PurchaseError(SPEND, new Error("relay timeout")), COMMITTED], { release: (_s, n) => (n <= 3 ? NOT_EXPIRED() : Promise.resolve(OK)) });
      await expect(f.port.start(financedJob())).rejects.toBeInstanceOf(PurchaseError);
      f.calls.length = 0;
      await f.port.start(jobB());
      expect(f.calls).toEqual(["release", "sleep 30000", "release", "sleep 30000", "release", "setBudgets 0xefef", "buy job_b", "deliver job_b"]);
      expect(f.releases).toEqual([SPEND, SPEND, SPEND, SPEND]);
      const attempts = f.logs.filter((l) => l.fields?.spendId === SPEND && /pending reservation/.test(l.message));
      expect(attempts.map((l) => l.message)).toEqual([
        "card worker: pending reservation still open",
        "card worker: pending reservation still open",
        "card worker: pending reservation cleared",
      ]);

      f.calls.length = 0;
      await f.port.start(jobC());
      expect(f.calls).toEqual(["setBudgets 0xfefe", "buy job_c", "deliver job_c"]);
    });

    it("puts a pay-stage rejection's spend id on the list and releases it before the next purchase", async () => {
      const f = fakes([{ status: "rejected", stage: "pay", code: "COSIGNER_REFUSED", spendId: SPEND }, COMMITTED]);
      await expect(f.port.start(financedJob())).rejects.toThrow(/pay.*COSIGNER_REFUSED/);
      expect(f.releases).toEqual([]);
      await f.port.start(jobB());
      expect(f.calls.slice(2)).toEqual(["release", "setBudgets 0xefef", "buy job_b", "deliver job_b"]);
      expect(f.releases).toEqual([SPEND]);
    });

    it("replays a still-uncommitted purchase before the next job's purchase, with the original request", async () => {
      const f = fakes([UNCOMMITTED("T"), UNCOMMITTED("T"), UNCOMMITTED("T"), COMMITTED]);
      await f.port.start(financedJob());
      f.calls.length = 0;
      await f.port.start(jobB());
      expect(f.calls).toEqual([`buy ${JOB}`, "setBudgets 0xefef", "buy job_b", "deliver job_b"]);
      expect(f.buys[3]).toEqual(f.buys[0]);
      expect(f.releases).toEqual([]);
    });

    it("goes ahead after the maximum wait, keeps the leftover for the next job, and never fails the job by itself", async () => {
      const f = fakes([new PurchaseError(SPEND, new Error("relay timeout")), COMMITTED], { everyMs: 1_000, maxWaitMs: 3_000, release: () => NOT_EXPIRED() });
      await expect(f.port.start(financedJob())).rejects.toBeInstanceOf(PurchaseError);
      f.calls.length = 0;
      await f.port.start(jobB());
      expect(f.calls).toEqual(["release", "sleep 1000", "release", "sleep 1000", "release", "sleep 1000", "release", "setBudgets 0xefef", "buy job_b", "deliver job_b"]);
      expect(f.logs.some((l) => /still open after waiting/.test(l.message) && (l.fields?.spendIds as Hex[]).includes(SPEND))).toBe(true);
      f.calls.length = 0;
      await f.port.start(jobC());
      expect(f.calls[0]).toBe("release");
    });

    it("defaults to retrying every 30 s for up to 15 minutes", async () => {
      const f = fakes([new PurchaseError(SPEND, new Error("x")), COMMITTED], { release: () => NOT_EXPIRED() });
      await expect(f.port.start(financedJob())).rejects.toBeInstanceOf(PurchaseError);
      await f.port.start(jobB());
      expect(DRAIN_EVERY_MS).toBe(30_000);
      expect(DRAIN_MAX_WAIT_MS).toBe(900_000);
      expect(f.sleeps).toHaveLength(30);
      expect(f.sleeps.every((ms) => ms === 30_000)).toBe(true);
    });

    it("drops a reservation that is no longer open without waiting", async () => {
      const f = fakes([new PurchaseError(SPEND, new Error("x")), COMMITTED], {
        release: (_s, n) => (n === 1 ? NOT_EXPIRED() : Promise.reject(new ToolCallError("release_spend", { code: "RESERVATION_NOT_OPEN" }))),
      });
      await expect(f.port.start(financedJob())).rejects.toBeInstanceOf(PurchaseError);
      f.calls.length = 0;
      await f.port.start(jobB());
      expect(f.calls).toEqual(["release", "setBudgets 0xefef", "buy job_b", "deliver job_b"]);
    });

    it("switches a reservation that turns out to be paid to a commit replay", async () => {
      const f = fakes([new PurchaseError(SPEND, new Error("x")), COMMITTED], {
        release: () => Promise.reject(new ToolCallError("release_spend", { code: "RESERVATION_PAID" })),
      });
      await expect(f.port.start(financedJob())).rejects.toBeInstanceOf(PurchaseError);
      expect(f.calls).toEqual(["setBudgets 0xabab", `buy ${JOB}`, "release"]);
      f.calls.length = 0;
      await f.port.start(jobB());
      expect(f.calls).toEqual([`buy ${JOB}`, "setBudgets 0xefef", "buy job_b", "deliver job_b"]);
    });

    it("treats an interval below 1 ms as 1 ms, so the maximum wait still ends the drain", async () => {
      const sleeps: number[] = [];
      const f = fakes([new PurchaseError(SPEND, new Error("x")), COMMITTED], {
        everyMs: 0,
        maxWaitMs: 3,
        release: () => NOT_EXPIRED(),
        sleep: async (ms) => {
          sleeps.push(ms);
          if (sleeps.length > 10) throw new Error("drain did not stop"); // keeps a broken guard from spinning forever
        },
      });
      await expect(f.port.start(financedJob())).rejects.toBeInstanceOf(PurchaseError);
      await f.port.start(jobB());
      expect(sleeps).toEqual([1, 1, 1]);
      expect(f.delivered.map((d) => d.jobId)).toEqual(["job_b"]);
    });

    it("survives a drain whose release and sleep both throw", async () => {
      const f = fakes([new PurchaseError(SPEND, new Error("x")), COMMITTED], {
        release: () => Promise.reject(new Error("socket hang up")),
        sleep: () => Promise.reject(new Error("timer broke")),
      });
      await expect(f.port.start(financedJob())).rejects.toBeInstanceOf(PurchaseError);
      await f.port.start(jobB());
      expect(f.delivered.map((d) => d.jobId)).toEqual(["job_b"]);
    });
  });

  it("refuses a job without a receivable or funded amount before touching the budget", async () => {
    const f = fakes({ status: "rejected", stage: "pay", code: "X" });
    const { receivableId: _r, ...noReceivable } = financedJob();
    await expect(f.port.start(noReceivable)).rejects.toThrow(/receivable/);
    const { fundedUsdc: _f, ...noFunds } = financedJob();
    await expect(f.port.start(noFunds)).rejects.toThrow(/funded/);
    expect(f.calls).toEqual([]);
  });
});

describe("researchWorker with several worker identities", () => {
  const WORKER_B: Address = "0x4444444444444444444444444444444444444444";

  /** Each identity's `buy` waits for the test to answer it; every step is logged in `trace`. */
  function lanes() {
    const trace: string[] = [];
    const answers = new Map<string, ReturnType<typeof deferred<PurchaseOutcome>>>();
    const agentOf = (name: string) => ({
      async buy(r: PurchaseRequest) {
        trace.push(`${name} buy ${r.purchaseId}`);
        const d = deferred<PurchaseOutcome>();
        answers.set(r.purchaseId, d);
        const out = await d.promise;
        trace.push(`${name} bought ${r.purchaseId}`);
        return out;
      },
      async release() {
        return { txHash: `0x${"02".repeat(32)}` as Hex };
      },
    });
    const identities = {
      WORKER_RESEARCH: { key: "WORKER_RESEARCH", address: WORKER, agent: agentOf("research") },
      WORKER_COMPUTE: { key: "WORKER_COMPUTE", address: WORKER_B, agent: agentOf("compute") },
    };
    const budgets: { operator: string; worker: Address }[] = [];
    const port = researchWorker({
      sellerFor: async (job) => ({
        async setBudgets(_id: Hex, b: WorkerBudget[]) {
          budgets.push({ operator: job.operatorId ?? "?", worker: b[0]!.worker });
          return { txHash: `0x${"01".repeat(32)}` as Hex };
        },
      }),
      workerFor: async (job) => (job.agentId === "compute-bot" ? identities.WORKER_COMPUTE : identities.WORKER_RESEARCH),
      merchants: [MERCHANT],
      deliver: async (jobId) => {
        trace.push(`deliver ${jobId}`);
      },
      drain: { sleep: async () => {} },
    });
    const answer = async (jobId: string) => {
      for (let i = 0; i < 20 && !answers.has(jobId); i++) await flush();
      answers.get(jobId)!.resolve(COMMITTED);
    };
    return { port, trace, budgets, answer };
  }

  it("two jobs on two workers buy in parallel: both purchases are open at once", async () => {
    const l = lanes();
    const a = l.port.start(financedJob({ id: "job_a", operatorId: "acme" }));
    const b = l.port.start(financedJob({ id: "job_b", agentId: "compute-bot", operatorId: "beta", receivableId: `0x${"ef".repeat(32)}` }));
    for (let i = 0; i < 5; i++) await flush();
    expect(l.trace).toEqual(["research buy job_a", "compute buy job_b"]);
    await l.answer("job_b");
    await l.answer("job_a");
    await Promise.all([a, b]);
    // job_b finished first although job_a started first: neither waited for the other.
    expect(l.trace.indexOf("compute bought job_b")).toBeLessThan(l.trace.indexOf("research bought job_a"));
    expect(l.trace).toEqual(expect.arrayContaining(["deliver job_a", "deliver job_b"]));
    // Each budget goes to the job's own worker, set by the job's own operator.
    expect(l.budgets).toEqual(expect.arrayContaining([{ operator: "acme", worker: WORKER }, { operator: "beta", worker: WORKER_B }]));
  });

  it("two jobs on one worker do not overlap: the second buys only after the first finished", async () => {
    const l = lanes();
    const a = l.port.start(financedJob({ id: "job_a" }));
    const b = l.port.start(financedJob({ id: "job_b", receivableId: `0x${"ef".repeat(32)}` }));
    for (let i = 0; i < 5; i++) await flush();
    expect(l.trace).toEqual(["research buy job_a"]);
    await l.answer("job_a");
    await l.answer("job_b");
    await Promise.all([a, b]);
    expect(l.trace.indexOf("research buy job_b")).toBeGreaterThan(l.trace.indexOf("research bought job_a"));
  });

  it("keeps a reservation pending on its own worker: another worker's purchase does not try to clear it", async () => {
    const releases: string[] = [];
    const failing = (name: string) => ({
      async buy(): Promise<PurchaseOutcome> {
        return { status: "rejected", stage: "pay", code: "COSIGNER_REFUSED", spendId: SPEND };
      },
      async release(spendId: Hex) {
        releases.push(`${name} ${spendId.slice(0, 6)}`);
        throw new ToolCallError("release_spend", { code: "RESERVATION_NOT_EXPIRED" });
      },
    });
    const ok = {
      async buy(): Promise<PurchaseOutcome> {
        return COMMITTED;
      },
      async release(spendId: Hex) {
        releases.push(`compute ${spendId.slice(0, 6)}`);
        return { txHash: `0x${"02".repeat(32)}` as Hex };
      },
    };
    const port = researchWorker({
      sellerFor: async () => ({ setBudgets: async () => ({ txHash: `0x${"01".repeat(32)}` as Hex }) }),
      workerFor: async (job) =>
        job.agentId === "compute-bot" ? { key: "WORKER_COMPUTE", address: WORKER_B, agent: ok } : { key: "WORKER_RESEARCH", address: WORKER, agent: failing("research") },
      merchants: [MERCHANT],
      deliver: async () => {},
      drain: { sleep: async () => {}, maxWaitMs: 0 },
    });
    await expect(port.start(financedJob({ id: "job_a" }))).rejects.toThrow(/rejected at pay/);
    await port.start(financedJob({ id: "job_b", agentId: "compute-bot", receivableId: `0x${"ef".repeat(32)}` }));
    expect(releases).toEqual([]);
    await expect(port.start(financedJob({ id: "job_c", receivableId: `0x${"12".repeat(32)}` }))).rejects.toThrow(/rejected at pay/);
    expect(releases).toEqual([`research ${SPEND.slice(0, 6)}`]);
  });
});

describe("composeReport", () => {
  it("uses a body's report text as the report, under the given title, with its sources", () => {
    const text = composeReport("Audit https://example.org", { service: "seo-audit", report: "  Score: 9 of 12 checks pass  ", sources: ["https://example.org/"] }, "SEO audit");
    expect(text).toBe("SEO audit: Audit https://example.org\n\nScore: 9 of 12 checks pass\n\nSources:\n- https://example.org/");
  });

  it("renders a typical research body as a title, its text and a Sources list that passes the evaluator", async () => {
    const report = composeReport(BRIEF, RESEARCH_BODY);
    expect(report.split("\n")[0]).toBe(`Research report: ${BRIEF}`);
    expect(report).toContain(RESEARCH_BODY.summary);
    expect(report).toContain(
      "Sources:\n- https://docs.hedera.com/solutions/ai/x402\n- https://github.com/coinbase/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md",
    );
    // Non-text fields are kept, as JSON after the text.
    expect(report).toContain(`Details:\n${JSON.stringify({ sources: RESEARCH_BODY.sources, paidWith: RESEARCH_BODY.paidWith }, null, 2)}`);
    const evaluation = await evaluate({ brief: BRIEF, criteria: { minChars: 200, minSources: 2, mustInclude: ["hedera", "USDC"] }, deliverable: report });
    expect(evaluation.verdict).toBe("pass");
  });

  it("collects every URL found anywhere in the body, deduplicated, in order of first appearance", () => {
    const body = {
      summary: "See https://a.example/one, and also https://b.example/two.",
      results: [
        { title: "first", link: "https://a.example/one" },
        { title: "second", meta: { refs: ["https://c.example/three", "https://b.example/two"] } },
      ],
      sources: ["https://c.example/three"],
    };
    const report = composeReport("Nested sources please", body);
    expect(report).toContain("See https://a.example/one, and also https://b.example/two.");
    expect(report.slice(report.indexOf("Sources:"))).toBe(
      "Sources:\n- https://a.example/one\n- https://b.example/two\n- https://c.example/three",
    );
  });

  it("renders a non-object body as indented JSON without throwing", () => {
    for (const body of [42, ["https://x.example/a", 1], null, undefined, true, 10n]) {
      expect(() => composeReport(BRIEF, body)).not.toThrow();
    }
    const report = composeReport(BRIEF, ["https://x.example/a", { n: 1 }]);
    expect(report).toContain(JSON.stringify(["https://x.example/a", { n: 1 }], null, 2));
    expect(report).toContain("Sources:\n- https://x.example/a");
    expect(composeReport(BRIEF, 42)).toContain("42");
  });

  it("keeps nested prose by appending the non-string fields as JSON after the text fields", () => {
    const body = { summary: "Top-level text.", results: [{ title: "first", snippet: "nested prose that must not be lost" }], count: 1 };
    const report = composeReport(BRIEF, body);
    expect(report).toContain("Summary: Top-level text.");
    expect(report).toContain(`Details:\n${JSON.stringify({ results: body.results, count: 1 }, null, 2)}`);
    expect(composeReport(BRIEF, { summary: "only text" })).not.toContain("Details:");
  });

  it("renders a plain string body as text", () => {
    const report = composeReport(BRIEF, "Plain text findings, source https://s.example/p.");
    expect(report).toContain("Plain text findings, source https://s.example/p.");
    expect(report).toContain("Sources:\n- https://s.example/p");
  });

  it("renders an object without text fields as indented JSON, and survives a cycle", () => {
    expect(composeReport(BRIEF, { score: 3, tags: ["a"] })).toContain(JSON.stringify({ score: 3, tags: ["a"] }, null, 2));
    const cyclic: Record<string, unknown> = { summary: "loop at https://loop.example/x" };
    cyclic.self = cyclic;
    expect(() => composeReport(BRIEF, cyclic)).not.toThrow();
    expect(composeReport(BRIEF, cyclic)).toContain("- https://loop.example/x");
    const loop: unknown[] = [1];
    loop.push(loop);
    expect(composeReport(BRIEF, loop)).toContain('"[Circular]"');
    const shared = { n: 1 };
    expect(composeReport(BRIEF, [shared, shared])).toContain(JSON.stringify([shared, shared], null, 2));
  });

  it("states when no sources were found", () => {
    expect(composeReport(BRIEF, { summary: "no links here" })).toContain("Sources:\n(none found)");
  });
});

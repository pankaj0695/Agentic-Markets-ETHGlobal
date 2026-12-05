import type { PurchaseOutcome, PurchaseRequest, WorkerBudget } from "@casheth/agents";
import type { Address, Hex } from "viem";
import { describe, expect, it } from "vitest";
import { evaluate } from "./evaluate.js";
import type { Job } from "./store.js";
import { composeReport, researchWorker } from "./worker.js";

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

function fakes(outcome: PurchaseOutcome) {
  const calls: string[] = [];
  const budgets: { id: Hex; budgets: WorkerBudget[] }[] = [];
  const buys: PurchaseRequest[] = [];
  const delivered: { jobId: string; text: string }[] = [];
  const seller = {
    async setBudgets(id: Hex, b: WorkerBudget[]) {
      calls.push("setBudgets");
      budgets.push({ id, budgets: b });
      return { txHash: `0x${"01".repeat(32)}` as Hex };
    },
  };
  const worker = {
    async buy(r: PurchaseRequest) {
      calls.push("buy");
      buys.push(r);
      return outcome;
    },
  };
  const port = researchWorker({
    seller,
    worker,
    workerAddress: WORKER,
    merchants: [MERCHANT],
    deliver: async (jobId, text) => {
      calls.push("deliver");
      delivered.push({ jobId, text });
    },
    log: () => {},
  });
  return { port, calls, budgets, buys, delivered };
}

describe("researchWorker", () => {
  it("sets the funded budget, buys research for the brief and delivers the composed report when committed", async () => {
    const f = fakes({ status: "committed", spendId: `0x${"cd".repeat(32)}`, transactionId: "0.0.5005@1.1", price: 250_000n, merchant: "0.0.5005", body: RESEARCH_BODY });
    await f.port.start(financedJob());

    expect(f.calls).toEqual(["setBudgets", "buy", "deliver"]);
    expect(f.budgets).toEqual([
      { id: RECEIVABLE, budgets: [{ worker: WORKER, alloc: 19_500_000n, maxPerTx: 19_500_000n, maxDaily: 19_500_000n, merchants: [MERCHANT] }] },
    ]);
    expect(f.buys).toEqual([{ id: RECEIVABLE, service: "research", budgetHint: 19_500_000n, purchaseId: "job_0123456789abcdef", query: BRIEF }]);
    expect(f.delivered).toEqual([{ jobId: "job_0123456789abcdef", text: composeReport(BRIEF, RESEARCH_BODY) }]);
  });

  it("delivers when the merchant was paid but the commit failed", async () => {
    const f = fakes({ status: "paid_uncommitted", spendId: `0x${"cd".repeat(32)}`, transactionId: "0.0.5005@1.1", reason: "TIMEOUT", body: RESEARCH_BODY });
    await f.port.start(financedJob());
    expect(f.calls).toEqual(["setBudgets", "buy", "deliver"]);
    expect(f.delivered).toEqual([{ jobId: "job_0123456789abcdef", text: composeReport(BRIEF, RESEARCH_BODY) }]);
  });

  it("throws an error naming the stage and code when the purchase is rejected, and delivers nothing", async () => {
    const f = fakes({ status: "rejected", stage: "reserve", code: "BUDGET_EXCEEDED" });
    await expect(f.port.start(financedJob())).rejects.toThrow(/reserve.*BUDGET_EXCEEDED/);
    expect(f.calls).toEqual(["setBudgets", "buy"]);
    expect(f.delivered).toEqual([]);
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

describe("composeReport", () => {
  it("renders a typical research body as a title, its text and a Sources list that passes the evaluator", async () => {
    const report = composeReport(BRIEF, RESEARCH_BODY);
    expect(report.split("\n")[0]).toBe(`Research report: ${BRIEF}`);
    expect(report).toContain(RESEARCH_BODY.summary);
    expect(report).toContain(
      "Sources:\n- https://docs.hedera.com/solutions/ai/x402\n- https://github.com/coinbase/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md",
    );
    // A settlement id is not prose.
    expect(report).not.toContain("0.0.5005@");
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

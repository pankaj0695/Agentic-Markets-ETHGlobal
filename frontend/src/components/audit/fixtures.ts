/** Test fixtures shaped like the live `/audit/reserves` and `/audit/agents/:id/ledger` answers in docs/FRONTEND_NOTES.md. */
import type { AgentLedger, OperatorJob, OperatorStake, ReservesReport } from "@/lib/hire/api";

export const reportWithIssue: ReservesReport = {
  at: 1796496768,
  mode: "governed",
  ok: false,
  version: 2,
  obligations: { openJobs: 0, lendersOwedUsdc: "0" },
  jobs: [
    { jobId: "job_428cfd4e06f4538e", receivableId: "0xaf5c", capturedAt: 1796491513, stripeReceivedUsdc: "6500000", settleTx: "0x1081", settledUsdc: "6500000" },
    { jobId: "job_599f5390967d2666", capturedAt: 1796466853, stripeReceivedUsdc: "6500000" },
  ],
  mismatches: [{ jobId: "job_599f5390967d2666", kind: "missing_settlement", detail: "captured 29915 s ago, no settlement on chain" }],
  coveredThenCaptured: [],
  capturedThenFailed: [],
  absent: [],
  settlementSource: "chain",
  errors: [],
  errorCount: 0,
  float: { availableUsdc: "8550000", outstandingUsdc: "3500000", revenueUsdc: "50000", maxOutstandingUsdc: "1000000000" },
  stake: { vaultBalanceUsdc: "7939151", reserveUsdc: "5200000" },
  holds: { openTotalUsdc: "0" },
  digest: "0x90cfd81cb1",
};

export const ledger: AgentLedger = {
  agentId: "research-bot",
  entries: [
    {
      entryId: "job_428cfd4e06f4538e",
      kind: "job",
      agentId: "research-bot",
      operatorId: "default",
      jobId: "job_428cfd4e06f4538e",
      at: 1796491534,
      outcome: "passed",
      state: "settled",
      lines: [
        { side: "revenue", kind: "price", amountUsdc: "5000000", tx: "0x1081", url: "https://hashscan.io/testnet/transaction/0x1081" },
        { side: "revenue", kind: "tip", amountUsdc: "1200000", tx: "0x1081", url: "https://hashscan.io/testnet/transaction/0x1081" },
        { side: "cost", kind: "lenders_fee", amountUsdc: "23671", tx: "0x1081", url: "https://hashscan.io/testnet/transaction/0x1081" },
        { side: "cost", kind: "platform_fee", amountUsdc: "100000", tx: "0x1081", url: "https://hashscan.io/testnet/transaction/0x1081" },
      ],
      revenueUsdc: "6200000",
      costsUsdc: "123671",
      netUsdc: "6076329",
      unproven: ["x402 purchases: none recorded for this job"],
      digest: "0xa7b3",
    },
    {
      entryId: "job_6c31741726b50b57",
      kind: "job",
      agentId: "research-bot",
      operatorId: "default",
      jobId: "job_6c31741726b50b57",
      at: 1796491600,
      outcome: "failed",
      state: "covered",
      lines: [{ side: "cost", kind: "lenders_fee", amountUsdc: "10849", tx: "0xfdaf", url: "https://hashscan.io/testnet/transaction/0xfdaf" }],
      revenueUsdc: "0",
      costsUsdc: "10849",
      netUsdc: "-10849",
      unproven: ["x402 purchases: none recorded for this job"],
      digest: "0xbeef",
      hcs: { sequenceNumber: 41, txId: "0.0.5@1796491601.000000001" },
    },
  ],
  totals: { revenueUsdc: "6200000", costsUsdc: "134520", netUsdc: "6065480", jobsPassed: 1, jobsFailed: 1, entriesWithUnproven: 2 },
};

export const operatorJobs: OperatorJob[] = [
  { id: "job_a", agentId: "research-bot", state: "financed", createdAt: 1796491278, priceCents: 500, maxTipCents: 150, brief: "Summarise three papers on agent credit", deadline: 1796494878, fundedUsdc: "4000000" },
  { id: "job_b", agentId: "research-bot", state: "settled", createdAt: 1796401278, priceCents: 500, maxTipCents: 150, brief: "Market map of x402 merchants", capturedCents: 650, fundedUsdc: "4000000" },
  { id: "job_c", agentId: "research-bot", state: "covered", createdAt: 1796301278, priceCents: 500, maxTipCents: 0, brief: "Compare two stablecoins", fundedUsdc: "2000000", failure: "CUSTOMER_REJECTED" },
];

export const operatorStake: OperatorStake = {
  operatorId: "acme",
  operator: "0x1111111111111111111111111111111111111111",
  minLockUsdc: "1000000",
  stakeUsdc: "40000000",
  freeUsdc: "31200000",
  debtUsdc: "0",
  locks: 1,
  frozenUsdc: "0",
  allowanceUsdc: "60000000",
  lockBufferBps: "1000",
  withdrawHoldSec: 7 * 86400,
  agents: [{ agentId: "research-bot", priceCents: 500, requiredFreeUsdc: "4400000" }],
};

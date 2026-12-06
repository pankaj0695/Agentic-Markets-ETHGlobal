/** Test fixtures shaped like the card service's governed-mode responses (two real jobs from the testnet run). */
import type { AuditJob, CardStack, PublicJob } from "@/lib/hire/api";

const A = "0x2707a57cf471539a00c72fc31aaa7f0216f01cce837d2a1c7c040c594ba11f8c";
const V = "0x5babaa96ba4eb93d1981bd6ce6557f1ea8c226e242adb982d9b70acc40c6c129";
const S = "0x10816bd1373f6d2e40ddc2640800de887160ec3d7992ea84b73759440c837d73";

export const tx = { attest: A, verdict: V, settle: S, voidHold: "0x7244904933d113a1f66a59a76934c400a28f7370400130e6bc4bd4799351ab4e", cover: "0xfdaf1ee7038e4d10dc02148045bf8d883afa8d694509db3fcbe38fc93f3e9d02" };

const signers2 = ["0x3288b1DFD3907Eb4BCA8bF30c3b2d450091D8d0c", "0x7a1e2A4cFD92F78A811A738ef1aC70536d164ceB"];

/** Passed, accepted and settled (job_428cfd4e06f4538e). */
export const settledJob: PublicJob = {
  id: "job_428cfd4e06f4538e",
  agentId: "research-bot",
  state: "settled",
  priceCents: 500,
  maxTipCents: 150,
  createdAt: 1796491278,
  capturedCents: 650,
  tipSplit: { operator: 120, lenders: 15, reserve: 15 },
  history: [
    { event: "created", at: 1796491278 },
    { event: "holdConfirmed", at: 1796491283 },
    { event: "hold_attested", at: 1796491292 },
    { event: "financed", at: 1796491408 },
    { event: "delivered", at: 1796491445 },
    { event: "evaluatedPass", at: 1796491454 },
    { event: "accepted", at: 1796491512 },
    { event: "settled_on_chain", at: 1796491520 },
    { event: "repaid", at: 1796491527 },
  ],
  evaluation: { verdict: "pass", checks: [{ name: "not_empty", ok: true, detail: "" }] },
  attestation: { tx: A, signers: signers2 },
  verdict: { outcome: "pass", tx: V, signers: ["0x78bC9e2b5A4EEF057121E4Ce8bD8611c0Bf55142", "0xa439Cbbf8A73ba6ae4816f126A6E99B7610fc4DD"], finalAt: 1796491749 },
  settlement: { tx: S, split: { priceUsdc: "5000000", tipUsdc: "1500000", toLenders: "4023671", feeKept: "100000", lenderTip: "150000", reserveIn: "200000" } },
};

/** Failed, hold voided, lenders covered from the stake (job_6c31741726b50b57). */
export const coveredJob: PublicJob = {
  id: "job_6c31741726b50b57",
  agentId: "research-bot",
  state: "covered",
  priceCents: 500,
  maxTipCents: 0,
  createdAt: 1796491605,
  failure: "EVALUATION_FAILED",
  history: [
    { event: "created", at: 1796491605 },
    { event: "holdConfirmed", at: 1796491608 },
    { event: "hold_attested", at: 1796491617 },
    { event: "financed", at: 1796491651 },
    { event: "delivered", at: 1796491679 },
    { event: "evaluatedFail", at: 1796491993 },
    { event: "released", at: 1796491994 },
    { event: "hold_voided", at: 1796492002 },
    { event: "covered", at: 1796492008 },
  ],
  evaluation: { verdict: "fail", checks: [{ name: "must_include", ok: false, detail: "" }] },
  attestation: { tx: A, signers: signers2 },
  verdict: { outcome: "fail", tx: "0x8cb7c2b9cb2fd8de07334ebfd238aaef203ebbe3127fedfd07b2d14ef510b9d7", signers: ["0x78bC9e2b5A4EEF057121E4Ce8bD8611c0Bf55142", "0xa439Cbbf8A73ba6ae4816f126A6E99B7610fc4DD"], finalAt: 1796491981 },
  holdVoided: { tx: tx.voidHold },
  cover: { owedUsdc: "2010849", fromStake: "2010849", fromReserve: "0", lenderLoss: "0", tx: tx.cover },
};

/** A passed job whose verdict is still open to dispute, and one with an open customer dispute. */
export const pendingJob: PublicJob = {
  ...settledJob,
  state: "passed",
  capturedCents: undefined,
  tipSplit: undefined,
  settlement: undefined,
  acceptBy: 1796491900,
  deliverable: { preview: "the…", hash: "0x2d0c2bb7a7a4b6b9c9e9b8b2c7c3d1c7b0b5e2b1d7f2a7c1e9b3c8d6f4a2e1b0", chars: 8, unlocked: false },
  history: settledJob.history.slice(0, 6),
  verdict: { ...settledJob.verdict!, finalAt: 1796491749 },
};

export const disputedJob: PublicJob = {
  ...pendingJob,
  dispute: { by: "customer", status: "open", txs: { dispute: "0xdddd", approve: "0xaaaa" } },
};

export const stack: CardStack = {
  chainId: 296,
  council: "0xD5d977E6703f76AC8387f8Ea863797CFf8F2f7e9",
  timelock: "0xEc0B4735267D97EbB09B08EFbc0F1dD2205E59F9",
  attestors: "0xee17EF95A5959F00A73d59Da3D99a62F26CDD82C",
  evaluators: "0x44C4d6718EcE3D1cC888e6Eb0020BCc6fd247C59",
  arbiters: "0xc5b12967Ff468897f090e51311D084ac38f40Ad7",
  holdAttestor: "0xfb172aE6537caec7558414c8edfba03ee6936224",
  verdictRegistry: "0xe11Ba28e6c81Cd53aea1bC701307a07F0Aea9f6b",
  settlementVault: "0xb86Ca7Be3B9d16229f46bf24B693Ec9A251977d8",
  stakeVaultV2: "0xB308a3dEC6AEb21453dCCA5956d912dFD6564EB4",
};

export const auditSettled: AuditJob = { ...settledJob, txs: { finance: "0x42077d", repay: S } };

/** Financing-only mode: no verdict, no dispute. Delivered and awaiting the customer's decision. */
export const foPendingJob: PublicJob = {
  ...pendingJob,
  evaluation: undefined,
  verdict: undefined,
  history: settledJob.history.slice(0, 5).filter((h) => h.event !== "evaluatedPass"),
};

export const foSettledJob: PublicJob = { ...settledJob, evaluation: undefined, verdict: undefined, history: fo(settledJob.history) };

export const foRejectedJob: PublicJob = {
  ...coveredJob,
  evaluation: undefined,
  verdict: undefined,
  failure: "CUSTOMER_REJECTED",
  rejected: { at: 1796491990 },
  history: fo(coveredJob.history),
};

function fo(h: { event: string; at: number }[]) {
  return h.filter((x) => !x.event.startsWith("evaluated"));
}

export const auditFoRejected: AuditJob = { ...foRejectedJob, txs: {} };
export const auditFoSettled: AuditJob = { ...foSettledJob, txs: {} };

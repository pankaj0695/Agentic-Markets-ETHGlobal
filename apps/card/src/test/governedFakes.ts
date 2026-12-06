/**
 * Governed mode in memory: HoldAttestor, VerdictRegistry, SettlementVault and the signer quorums behind the same port
 * rules as the viem ports (a write already done is success; contract refusals are `ContractRefused` by name), wired to
 * `FakeCredit` (receivables and what the lenders are due), `FakeStake` (version 2: the cover's grounds and the Pass
 * shield read the verdicts and holds here) and `FakeStripe` (the holds and captures the attestors read).
 */
import { computeReceivableId, type Capture, type Hold, type Verdict } from "@credeth/shared";
import { getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { holdRef, jobCommitment } from "../commitment.js";
import { ContractRefused } from "../governed/chain.js";
import type { DeliverySigner, GovernedDeps } from "../governed/flow.js";
import type { HoldPort, HoldRecord } from "../governed/holds.js";
import type { SettledSplit, SettlementPort } from "../governed/settlement.js";
import type { GovQuorum, QuorumPort, SignerRole } from "../governed/signers.js";
import { VERDICT_STATUS, type VerdictPort, type VerdictState } from "../governed/verdicts.js";
import { QuorumError } from "../signers/client.js";
import type { Job } from "../store.js";
import type { FakeCredit, FakeStake, FakeStripe } from "./fakes.js";

export const STACK = {
  chainId: 296,
  holdAttestor: getAddress("0x00000000000000000000000000000000000a0001"),
  verdictRegistry: getAddress("0x00000000000000000000000000000000000a0002"),
  settlementVault: getAddress("0x00000000000000000000000000000000000a0003"),
  stakeVaultV2: getAddress("0x00000000000000000000000000000000000a0004"),
};
export const RELAYER: Address = getAddress("0x00000000000000000000000000000000000000e0");
export const USDC: Address = getAddress("0x00000000000000000000000000000000000a0005");
export const SIGNERS: Address[] = [getAddress("0x000000000000000000000000000000000000a001"), getAddress("0x000000000000000000000000000000000000a002")];
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const ZERO32: Hex = `0x${"00".repeat(32)}`;
export const WINDOW = 86_400;
export const TIMEOUT = 259_200;
export const BOND = 1_000_000n;

type VerdictRow = { outcome: number; specHash: Hex; deliverableHash: Hex; issuedAt: number; submittedAt: number; challenger: Address; disputedAt: number; resolved: boolean };

export class FakeGoverned {
  private txs = 0;
  readonly holdRows = new Map<string, HoldRecord>();
  readonly verdictRows = new Map<string, VerdictRow>();
  readonly settledRows = new Map<string, { txHash: Hex; split: SettledSplit }>();
  /** Financing-only SettlementVault: captures noted without moving money (`noteCapture`), by receivable. */
  readonly notedRows = new Map<string, number>();
  readonly claimableOf = new Map<string, bigint>();
  /** Every write sent, in order: `contract.fn`. */
  readonly writes: string[] = [];
  /** Every collection asked: role, path and body. */
  readonly asked: { role: SignerRole; path: string; body: Record<string, unknown> }[] = [];
  /** HoldAttestor refuses the next attestations with this cap. */
  capRefusal: string | undefined;
  /** The next this many collections on a path fail to reach a quorum. */
  readonly quorumFails: Record<string, number> = {};
  /** The next this many capture collections come back split across a minute boundary (`DISAGREE`). */
  captureDisagree = 0;
  /** The next this many writes of `contract.fn` are refused with that reason. */
  readonly refuse: Record<string, { reason: string; times: number }> = {};
  /** The evaluators' outcome for a deliverable (1 Pass, 2 Fail), and the arbiters'. */
  evaluatorOutcome: (deliverable: string) => number = () => 1;
  rulingOutcome = 1;
  /** Changes a struct the signers return (a signer answering about another job). */
  tamper: ((path: string, struct: Record<string, unknown>) => Record<string, unknown>) | undefined;
  /** Runs after each successful attestation (a test can change the hold on chain before financing). */
  afterAttest: ((id: Hex) => void) | undefined;
  refreshed: SignerRole[] = [];
  /** The next this many asks of signer `i` on a path (`"<path>#<i>"`) find it down (not answering). */
  readonly signerDown: Record<string, number> = {};
  /**
   * Attestors that serve their stored Hold / VoidHold while it is fresh, whatever timestamp is requested (the attestor
   * before it re-signed for a requested time): with it, only a caller that resends one timestamp reaches a quorum
   * after one attestor was down. Off: every signer re-signs for the requested timestamp, as the services do now.
   */
  serveStored = false;
  private readonly storedAnswers = new Map<string, Record<string, unknown>>();
  /** The next this many settlements land on chain, but the response is lost (a transport error after the broadcast). */
  loseSettleResponse = 0;
  readonly deliveries: { jobId: string; receivableId: Hex; deliverableHash: Hex }[] = [];

  constructor(
    private readonly o: { now: () => number; credit: FakeCredit; stake: FakeStake; stripe: FakeStripe },
  ) {
    o.stake.version = 2;
    o.stake.coverGround = (id) => this.coverGround(id);
    o.stake.passed = (id) => this.status(id).finalOutcome === 1;
  }

  private tx(): Hex {
    return keccak256(toHex(`fake-governed-tx-${++this.txs}`));
  }

  private gate(key: string): void {
    this.writes.push(key);
    const r = this.refuse[key];
    if (r && r.times > 0) {
      r.times--;
      const [contract, fn] = key.split(".");
      throw new ContractRefused(contract!, fn!, r.reason);
    }
  }

  /** StakeVaultV2's cover grounds: Overdue/due date + grace, a final Fail, or a void hold once the verdict is not Pending/Disputed. */
  coverGround(id: Hex): string | undefined {
    const s = this.status(id);
    if (s.finalOutcome === 2) return undefined;
    const r = this.o.credit.receivables.get(id);
    if (r && this.o.now() > Number(r.dueDate) + 86_400) return undefined;
    if (!this.holdRows.get(id.toLowerCase())?.void) return "NOT_COVERABLE";
    if (s.status === "pending" || s.status === "disputed") return "VERDICT_NOT_FINAL";
    return undefined;
  }

  status(id: Hex): VerdictState {
    const r = this.verdictRows.get(id.toLowerCase());
    const now = this.o.now();
    let status: (typeof VERDICT_STATUS)[number] = "none";
    if (r) {
      if (r.challenger !== ZERO) status = r.resolved || now > r.disputedAt + TIMEOUT ? "final" : "disputed";
      else status = now > r.submittedAt + WINDOW ? "final" : "pending";
    }
    return {
      status,
      outcome: r?.outcome ?? 0,
      finalOutcome: status === "final" ? r!.outcome : 0,
      specHash: r?.specHash ?? ZERO32,
      deliverableHash: r?.deliverableHash ?? ZERO32,
      issuedAt: r?.issuedAt ?? 0,
      submittedAt: r?.submittedAt ?? 0,
      challenger: r?.challenger ?? ZERO,
      disputedAt: r?.disputedAt ?? 0,
      resolved: r?.resolved ?? false,
      window: WINDOW,
      timeout: TIMEOUT,
    };
  }

  /** The operator disputes on chain itself (with its own bond). */
  operatorDisputes(id: Hex, seller: Address): void {
    const r = this.verdictRows.get(id.toLowerCase())!;
    Object.assign(r, { challenger: seller, disputedAt: this.o.now() });
  }

  /** The guardian paused HoldAttestor. */
  holdsPaused = false;

  readonly holds: HoldPort = {
    address: STACK.holdAttestor,
    paused: async () => this.holdsPaused,
    holdOf: async (id) =>
      structuredClone(this.holdRows.get(id.toLowerCase())) ?? { attested: false, operator: ZERO, cardHash: ZERO32, holdHash: ZERO32, amount: 0n, holdExpiry: 0, open: false, void: false },
    attest: async (h: Hold) => {
      const prior = this.holdRows.get(h.id.toLowerCase());
      if (prior) return {};
      this.gate("HoldAttestor.attest");
      if (this.capRefusal) throw new ContractRefused("HoldAttestor", "attest", this.capRefusal);
      this.holdRows.set(h.id.toLowerCase(), { attested: true, operator: h.operator, cardHash: h.cardHash, holdHash: h.holdHash, amount: h.amount, holdExpiry: Number(h.holdExpiry), open: true, void: false });
      this.afterAttest?.(h.id);
      return { txHash: this.tx() };
    },
    voidHold: async (id) => {
      const h = this.holdRows.get(id.toLowerCase());
      if (h?.void) return {};
      this.gate("HoldAttestor.voidHold");
      if (!h) throw new ContractRefused("HoldAttestor", "voidHold", "NOT_ATTESTED");
      Object.assign(h, { void: true, open: false });
      return { txHash: this.tx() };
    },
    close: async (id) => {
      const h = this.holdRows.get(id.toLowerCase());
      if (h && !h.open) return {};
      this.gate("HoldAttestor.close");
      if (!h) throw new ContractRefused("HoldAttestor", "close", "NOT_OPEN");
      h.open = false;
      return { txHash: this.tx() };
    },
  };

  readonly verdicts: VerdictPort = {
    address: STACK.verdictRegistry,
    params: async () => ({ window: WINDOW, timeout: TIMEOUT, bond: BOND, usdc: USDC }),
    status: async (id) => this.status(id),
    submit: async (v: Verdict) => {
      if (this.verdictRows.has(v.id.toLowerCase())) return {};
      this.gate("VerdictRegistry.submit");
      this.verdictRows.set(v.id.toLowerCase(), { outcome: v.outcome, specHash: v.specHash, deliverableHash: v.deliverableHash, issuedAt: Number(v.issuedAt), submittedAt: this.o.now(), challenger: ZERO, disputedAt: 0, resolved: false });
      return { txHash: this.tx() };
    },
    dispute: async (id) => {
      const r = this.verdictRows.get(id.toLowerCase());
      if (r && r.challenger !== ZERO) return {};
      this.gate("VerdictRegistry.dispute");
      if (!r) throw new ContractRefused("VerdictRegistry", "dispute", "NO_VERDICT");
      if (this.o.now() > r.submittedAt + WINDOW) throw new ContractRefused("VerdictRegistry", "dispute", "WINDOW_CLOSED");
      Object.assign(r, { challenger: RELAYER, disputedAt: this.o.now() });
      return { txHash: this.tx(), approveTx: this.tx() };
    },
    resolve: async (id, outcome) => {
      const r = this.verdictRows.get(id.toLowerCase())!;
      if (r.resolved) return {};
      this.gate("VerdictRegistry.resolve");
      if (this.o.now() > r.disputedAt + TIMEOUT) throw new ContractRefused("VerdictRegistry", "resolve", "RULING_TOO_LATE");
      const overturned = outcome !== r.outcome;
      Object.assign(r, { outcome, resolved: true });
      if (overturned) this.claimableOf.set(r.challenger.toLowerCase(), (this.claimableOf.get(r.challenger.toLowerCase()) ?? 0n) + BOND);
      return { txHash: this.tx() };
    },
    expire: async (id) => {
      const r = this.verdictRows.get(id.toLowerCase())!;
      if (r.resolved) return {};
      this.gate("VerdictRegistry.expireDispute");
      if (this.o.now() <= r.disputedAt + TIMEOUT) throw new ContractRefused("VerdictRegistry", "expireDispute", "TOO_EARLY");
      r.resolved = true;
      this.claimableOf.set(r.challenger.toLowerCase(), (this.claimableOf.get(r.challenger.toLowerCase()) ?? 0n) + BOND);
      return { txHash: this.tx() };
    },
    claimable: async () => this.claimableOf.get(RELAYER.toLowerCase()) ?? 0n,
    claim: async () => {
      const amount = this.claimableOf.get(RELAYER.toLowerCase()) ?? 0n;
      if (amount === 0n) return { amount };
      this.gate("VerdictRegistry.claim");
      this.claimableOf.set(RELAYER.toLowerCase(), 0n);
      return { txHash: this.tx(), amount };
    },
  };

  readonly settlement: SettlementPort = {
    address: STACK.settlementVault,
    isSettled: async (id) => this.settledRows.has(id.toLowerCase()),
    settle: async (c: Capture, _sigs, opts = {}) => {
      if (this.settledRows.has(c.id.toLowerCase())) return {};
      this.gate("SettlementVault.settle");
      if (this.o.stake.covered.has(c.id.toLowerCase())) throw new ContractRefused("SettlementVault", "settle", "ALREADY_COVERED");
      const txHash = this.tx();
      await opts.onSigned?.(txHash);
      const due = this.o.credit.due(c.id);
      const fee = (c.priceUsdc * 200n) / 10_000n;
      const repay = c.priceUsdc - fee > due ? c.priceUsdc - fee : due < c.priceUsdc ? due : c.priceUsdc;
      this.o.credit.payLenders(c.id, repay);
      const lenderTip = (c.tipUsdc * 1_000n) / 10_000n;
      const split: SettledSplit = { priceUsdc: c.priceUsdc, tipUsdc: c.tipUsdc, toLenders: due < repay ? due : repay, feeKept: c.priceUsdc - repay, lenderTip, reserveIn: lenderTip + (c.priceUsdc - repay) / 2n };
      this.settledRows.set(c.id.toLowerCase(), { txHash, split });
      if (this.loseSettleResponse > 0) {
        this.loseSettleResponse--;
        throw new Error("settle: response lost");
      }
      return { txHash, split };
    },
    settledIn: async (txHash) => [...this.settledRows.values()].find((r) => r.txHash === txHash)?.split,
    noteCapture: async (c: Capture) => {
      if (this.notedRows.has(c.id.toLowerCase())) return {};
      this.gate("SettlementVault.noteCapture");
      this.notedRows.set(c.id.toLowerCase(), Number(c.capturedAt));
      return { txHash: this.tx() };
    },
    capturedAt: async (id: Hex) => this.notedRows.get(id.toLowerCase()) ?? 0,
    summary: async () => ({ available: 100_000_000n, outstanding: 0n, revenue: 0n, feeBps: 200n, maxPerSettle: 50_000_000n, maxOutstanding: 1_000_000_000n }),
  };

  readonly quorums: QuorumPort = {
    set: async () => ({ members: SIGNERS, threshold: 2 }),
    refresh: async (role) => {
      this.refreshed.push(role);
    },
    collect: async <T,>(role: SignerRole, path: string, body: unknown): Promise<GovQuorum<T>> => {
      const b = body as Record<string, unknown>;
      this.asked.push({ role, path, body: structuredClone(b) });
      if ((this.quorumFails[path] ?? 0) > 0) {
        this.quorumFails[path]!--;
        throw new QuorumError(2, 0, [{ url: "http://signer", code: "UNREACHABLE" }]);
      }
      if (path === "/attest/capture" && this.captureDisagree > 0) {
        this.captureDisagree--;
        throw new QuorumError(2, 1, [{ url: "http://signer", code: "DISAGREE" }]);
      }
      // Two signers, both needed: each keeps its first answer per question (see `serveStored`) and may be down.
      const answers: Record<string, unknown>[] = [];
      for (let i = 0; i < 2; i++) {
        const down = `${path}#${i}`;
        if ((this.signerDown[down] ?? 0) > 0) {
          this.signerDown[down]!--;
          continue;
        }
        const built = this.structFor(path, b);
        const key = `${path}:${String(built.id)}:${i}`;
        const prior = this.storedAnswers.get(key);
        if (prior && this.serveStored && (path === "/attest/hold" || path === "/attest/void") && this.stillFresh(path, prior)) answers.push(prior);
        else {
          this.storedAnswers.set(key, built);
          answers.push(built);
        }
      }
      if (answers.length < 2) throw new QuorumError(2, answers.length, [{ url: "http://signer", code: "UNREACHABLE" }]);
      if (JSON.stringify(answers[0], (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)) !== JSON.stringify(answers[1], (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) {
        throw new QuorumError(2, 1, [{ url: "http://signer", code: "DISAGREE" }]);
      }
      let struct = answers[0]!;
      if (this.tamper) struct = this.tamper(path, struct);
      return { struct: struct as T, typedData: {} as never, signatures: [`0x${"aa".repeat(65)}`, `0x${"bb".repeat(65)}`], signers: SIGNERS, bodies: [{ checks: [{ name: "judge", ok: struct.outcome !== 2, detail: "evaluator's own judgement" }] }, {}] };
    },
  };

  private stillFresh(path: string, signed: Record<string, unknown>): boolean {
    const now = this.o.now();
    if (path === "/attest/hold") return now < Number(signed.deadline) - 60;
    return now < Number(signed.issuedAt) + 23 * 3_600;
  }

  private structFor(path: string, b: Record<string, unknown>): Record<string, unknown> {
    const pi = b.paymentIntentId as string | undefined;
    const holdHash = pi ? holdRef(pi) : ZERO32;
    const id = pi ? computeReceivableId(this.o.credit.guarantor, holdHash) : (b.receivableId as Hex);
    switch (path) {
      case "/attest/hold": {
        const hold = this.o.stripe.holds.get(pi!)!;
        return { id, holdHash, cardHash: keccak256(toHex(hold.fingerprint)), operator: b.operator, amount: BigInt(b.amountUsdc as string), holdExpiry: BigInt(hold.captureBefore), deadline: BigInt((b.issuedAt as number) + 600) };
      }
      case "/attest/void":
        return { id, holdHash, issuedAt: BigInt(b.issuedAt as number) };
      case "/attest/capture": {
        const hold = this.o.stripe.holds.get(pi!)!;
        const price = this.o.credit.receivable(id).amountUsdc;
        return { id, chargeHash: holdHash, priceUsdc: price, tipUsdc: BigInt(hold.capturedCents!) * 10_000n - price, capturedAt: BigInt(b.capturedAt as number), vault: STACK.settlementVault };
      }
      case "/evaluate": {
        const outcome = this.evaluatorOutcome(b.deliverable as string);
        return { id, specHash: jobCommitment(b.spec as Parameters<typeof jobCommitment>[0]), deliverableHash: keccak256(toHex(b.deliverable as string)), outcome, reason: outcome === 2 ? 1 : 0, issuedAt: BigInt(b.issuedAt as number) };
      }
      case "/attest/chargeback": {
        const d = this.o.stripe.holds.get(pi!)?.dispute;
        if (!d) throw new QuorumError(2, 0, [{ url: "http://signer", code: "NO_DISPUTE" }]);
        const status = d.status === "won" ? 2 : d.status === "lost" ? 3 : 1;
        return { id, status, amount: BigInt(d.amountCents) * 10_000n, issuedAt: BigInt(b.issuedAt as number), vault: STACK.stakeVaultV2 };
      }
      case "/rule":
        return { id, outcome: this.rulingOutcome, disputedAt: BigInt(this.status(id).disputedAt) };
      default:
        throw new Error(`unexpected signer path ${path}`);
    }
  }

  readonly delivery: DeliverySigner = {
    sign: async (job: Job, receivableId: Hex, deliverableHash: Hex) => {
      this.deliveries.push({ jobId: job.id, receivableId, deliverableHash });
      return `0x${"cd".repeat(65)}`;
    },
  };

  /** Financing-only mode (`VERDICTS()` zero): no evaluator or arbiter, the lock buffer and withdrawal hold of the vault. */
  financingOnly: { lockBufferBps: bigint; withdrawHoldSec: number } | undefined;

  deps(): GovernedDeps {
    return {
      holds: this.holds,
      verdicts: this.verdicts,
      settlement: this.settlement,
      quorums: this.quorums,
      delivery: this.delivery,
      stack: STACK,
      ...(this.financingOnly ? { financingOnly: this.financingOnly } : {}),
    };
  }
}

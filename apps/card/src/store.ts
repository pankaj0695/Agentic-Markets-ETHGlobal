/** The card service's persistent state (`data/card.json`): every job and the webhook event ids already handled. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isJobOpen, type JobState } from "@casheth/engine";
import type { Address, Hex } from "viem";
import type { AgentOffer } from "./config.js";

export type Job = {
  id: string;
  agentId: string;
  seller: Address;
  brief: string;
  criteria: AgentOffer["criteria"];
  priceCents: number;
  maxTipCents: number;
  state: JobState;
  tokenHash: string;
  createdAt: number;
  checkoutSessionId?: string;
  paymentIntentId?: string;
  cardFingerprint?: string;
  captureBefore?: number;
  deadline?: number;
  acceptBy?: number;
  receivableId?: Hex;
  fundedUsdc?: string;
  financeTx?: Hex;
  /**
   * Written before every finance call and cleared once the outcome is known (financed, declined, or a lookup that found
   * a funded receivable or none): while set, the receivable may exist on chain.
   */
  financeUnconfirmed?: boolean;
  /** When the worker was last started; it is started at most once per process. */
  workerStartedAt?: number;
  deliverable?: { text: string; hash: Hex; deliveredAt: number };
  evaluation?: {
    verdict: "pass" | "fail";
    checks: { name: string; ok: boolean; detail: string }[];
    judge?: { pass: boolean; score: number; reason: string };
  };
  rating?: number | null;
  capturedCents?: number;
  tip?: { operator: number; lenders: number; reserve: number };
  repayTx?: Hex;
  tipTx?: string;
  /**
   * Vault mode only: the operator stake locked in the `StakeVault` for this job's receivable (`tx` is absent when the
   * lock was found on chain rather than sent by this record), and its release once the lenders were repaid.
   */
  stakeLock?: { amountUsdc: string; tx?: Hex; released?: boolean; releaseTx?: Hex };
  /**
   * How the lenders were covered. Ledger mode: stake and reserve from the ledger, paid by the guarantor (`repayTx`).
   * Vault mode: the vault's `Covered` split (`repayTx` is the cover transaction), or, for a job that never got a lock,
   * the guarantor's repayment of everything owed (`fromGuarantor`).
   */
  cover?: { owedUsdc: string; fromStake: string; fromReserve: string; lenderLoss: string; fromGuarantor?: string; repayTx?: Hex };
  /**
   * Vault mode, write-ahead: the signed cover transaction, stored before it is broadcast and cleared once its outcome
   * is known; `broadcastEndedAt` when the broadcast call returned or threw, `rejected` when the relay refused it. While
   * set, a retry reads that transaction's receipt instead of covering again.
   */
  coverPending?: { txHash: Hex; signedAt: number; broadcastEndedAt?: number; rejected?: string };
  /**
   * Vault mode: covers of this job that expired unseen or were rejected by the relay (with their expiry); one may still
   * prove it landed, so no new cover and no preview-based outcome is recorded while one is unresolved.
   */
  coverEarlier?: { txHash: Hex; expiredAt: number }[];
  /** Vault mode: cover transactions of this job that were mined reverted, or rejected by the relay and expired. */
  coverReverts?: number;
  /**
   * Vault mode: set after the third failed cover (the last reason): no cover is sent again until an operator clears it,
   * or an earlier cover is found to have landed (the sweep keeps reading their receipts).
   */
  coverHalted?: string;
  /** Vault mode: the one `cover_waiting` audit line (the job first waited on an unresolved earlier cover) was written. */
  coverWaitingAudited?: boolean;
  /** Vault mode: the one `cover_unconfirmed` audit line was written. */
  coverUnconfirmedAudited?: boolean;
  disputed?: boolean;
  failure?: string;
  /** `count` is set on an `error` entry that repeated: consecutive errors of one stage are kept as one entry (latest message). */
  history: { at: number; event: string; detail?: string; count?: number }[];
};

type State = { jobs: Record<string, Job>; events: string[] };

const copy = <T>(v: T): T => structuredClone(v);

export class JobStore {
  private state: State;
  private readonly events: Set<string>;

  constructor(private readonly file?: string) {
    this.state = file && existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as State) : { jobs: {}, events: [] };
    this.state.jobs ??= {};
    this.state.events ??= [];
    this.events = new Set(this.state.events);
  }

  get(id: string): Job | undefined {
    const j = this.state.jobs[id];
    return j && copy(j);
  }

  put(job: Job): void {
    this.state.jobs[job.id] = copy(job);
    this.save();
  }

  list(): Job[] {
    return Object.values(this.state.jobs).map(copy);
  }

  byPaymentIntent(id: string): Job | undefined {
    return this.list().find((j) => j.paymentIntentId === id);
  }

  openByFingerprint(fingerprint: string): Job[] {
    return this.list().filter((j) => j.cardFingerprint === fingerprint && isJobOpen(j.state));
  }

  seenEvent(eventId: string): boolean {
    return this.events.has(eventId);
  }

  markEvent(eventId: string): void {
    if (this.events.has(eventId)) return;
    this.events.add(eventId);
    this.state.events.push(eventId);
    this.save();
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`);
    renameSync(tmp, this.file);
  }
}

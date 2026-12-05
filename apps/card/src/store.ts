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
  /** A finance attempt ended in an error other than a decline: the receivable may exist on chain. Cleared on success. */
  financeUnconfirmed?: boolean;
  /** When the worker was started; it is started at most once. */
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
  cover?: { owedUsdc: string; fromStake: string; fromReserve: string; lenderLoss: string; repayTx?: Hex };
  disputed?: boolean;
  failure?: string;
  history: { at: number; event: string; detail?: string }[];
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

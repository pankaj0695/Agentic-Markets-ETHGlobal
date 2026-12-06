/**
 * Base Sepolia -> Hedera relayer: polls `CredEthTopUp.TopUp` logs and pays the same USDC amount on Hedera from the
 * bridge reserve, exactly once per event (`baseTxHash:logIndex`).
 *
 * Never double-pay (AGENTS.md): every payout carries the memo `c2e:${ref}` (`ref` is single-use on the contract), and
 * before any payout, first or retry, the mirror node is asked for a reserve transfer with that memo. A payout whose
 * outcome is unknown is retried only after `retryAfterMs` (past the Hedera transaction validity window, so the earlier
 * attempt can no longer land unseen) and only if the mirror still shows no such transfer.
 */
import type { Hex } from "viem";
import { basescanTx, hashscanTx } from "./links.js";
import type { BridgeStore, Relay, TopUpEvent } from "./store.js";

export type TopUpLog = Omit<TopUpEvent, "key">;

export type BridgedEvent = {
  type: "TreasuryTopUpBridged";
  key: string;
  ref: Hex;
  amount: string;
  reviewed: boolean;
  baseTx: Hex;
  baseExplorer: string;
  hederaRecipient: string;
  txId: string;
  hashscan: string;
};

export type WatchDeps = {
  store: BridgeStore;
  /** The Hedera recipient the TopUp contract is fixed to (`topup.json`), EVM form. */
  hederaRecipient: Hex;
  /** Its Hedera account id (resolved once from the mirror node). */
  hederaRecipientId: string;
  /** Largest payout accepted (the contract's LARGE_CAP): a bigger event is rejected, not paid. */
  maxUnits: bigint;
  head(): Promise<bigint>;
  /** TopUp logs of the configured contract in `[from, to]`. */
  logs(from: bigint, to: bigint): Promise<TopUpLog[]>;
  /** The reserve's successful transfer with this memo, if the mirror node has one. */
  findByMemo(memo: string): Promise<string | undefined>;
  /** Pays `units` from the reserve to `to` with `memo`; resolves with the Hedera transaction id. */
  pay(to: string, units: bigint, memo: string): Promise<string>;
  /** Records the audit event (MCP server); throws if it did not land. */
  record(e: BridgedEvent): Promise<void>;
  /** The block the scan starts at when nothing was scanned yet (TopUp deployment block). */
  startBlock: bigint;
  /** Largest `eth_getLogs` range per call. */
  maxRange?: bigint;
  retryAfterMs?: number;
  now?: () => number;
  log?: (line: string, fields?: Record<string, unknown>) => void;
};

/** Hedera transactions are valid for 120 s by default; wait past that before trusting the mirror's "not found". */
export const RETRY_AFTER_MS = 180_000;
export const MAX_RANGE = 1_000n;

export const memoFor = (ref: Hex): string => `c2e:${ref.toLowerCase()}`;

export type PollResult = { scannedTo?: bigint; seen: number; paid: number; failed: number; recorded: number };

/** One poll: scan new blocks, then settle every unpaid or unrecorded relay. */
export async function pollOnce(d: WatchDeps): Promise<PollResult> {
  const now = d.now ?? Date.now;
  const log = d.log ?? (() => {});
  const result: PollResult = { seen: 0, paid: 0, failed: 0, recorded: 0 };

  const head = await d.head();
  let from = d.store.lastBlock === undefined ? d.startBlock : d.store.lastBlock + 1n;
  const maxRange = d.maxRange ?? MAX_RANGE;
  while (from <= head) {
    const to = from + maxRange - 1n < head ? from + maxRange - 1n : head;
    for (const l of await d.logs(from, to)) {
      const key = `${l.baseTx.toLowerCase()}:${l.logIndex}`;
      if (d.store.get(key)) continue;
      result.seen++;
      d.store.put({ ...l, key, state: "unpaid", seenAt: new Date(now()).toISOString(), attempts: 0, recorded: false });
    }
    d.store.setLastBlock(to);
    result.scannedTo = to;
    from = to + 1n;
  }

  for (const r of d.store.list()) {
    if (r.state === "unpaid") {
      const outcome = await settle(d, r, now, log);
      if (outcome === "paid") result.paid++;
      if (outcome === "failed") result.failed++;
    }
    const current = d.store.get(r.key)!;
    if (current.state === "paid" && !current.recorded) {
      try {
        await d.record(bridgedEvent(current));
        d.store.put({ ...current, recorded: true });
        result.recorded++;
      } catch (error) {
        log("audit record failed; will retry", { key: r.key, error: message(error) });
      }
    }
  }
  return result;
}

function bridgedEvent(r: Relay): BridgedEvent {
  return {
    type: "TreasuryTopUpBridged",
    key: r.key,
    ref: r.ref,
    amount: r.amount,
    reviewed: r.reviewed,
    baseTx: r.baseTx,
    baseExplorer: basescanTx(r.baseTx),
    hederaRecipient: r.hederaRecipient,
    txId: r.hederaTxId!,
    hashscan: hashscanTx(r.hederaTxId!),
  };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function settle(d: WatchDeps, r: Relay, now: () => number, log: NonNullable<WatchDeps["log"]>): Promise<"paid" | "failed" | "waiting" | "rejected"> {
  if (r.hederaRecipient.toLowerCase() !== d.hederaRecipient.toLowerCase()) {
    d.store.put({ ...r, state: "rejected", reason: `recipient ${r.hederaRecipient} is not the configured ${d.hederaRecipient}` });
    log("rejected top-up for a foreign recipient", { key: r.key });
    return "rejected";
  }
  const units = BigInt(r.amount);
  if (units <= 0n || units > d.maxUnits) {
    d.store.put({ ...r, state: "rejected", reason: `amount ${r.amount} is outside (0, ${d.maxUnits}]` });
    return "rejected";
  }
  const memo = memoFor(r.ref);
  // Every attempt, first or retry, starts at the mirror node.
  const earlier = await d.findByMemo(memo);
  if (earlier) {
    d.store.put({ ...r, state: "paid", hederaTxId: earlier, paidAt: new Date(now()).toISOString() });
    log("top-up already paid on Hedera", { key: r.key, txId: earlier });
    return "paid";
  }
  if (r.attempts > 0 && r.lastAttemptAt && now() - Date.parse(r.lastAttemptAt) < (d.retryAfterMs ?? RETRY_AFTER_MS)) return "waiting";
  const attempt = { ...r, attempts: r.attempts + 1, lastAttemptAt: new Date(now()).toISOString() };
  // Persist the attempt before sending, so a crash mid-send still waits out the validity window on restart.
  d.store.put(attempt);
  try {
    const txId = await d.pay(d.hederaRecipientId, units, memo);
    d.store.put({ ...attempt, state: "paid", hederaTxId: txId, paidAt: new Date(now()).toISOString() });
    log("bridged top-up", { key: r.key, amount: r.amount, txId });
    return "paid";
  } catch (error) {
    d.store.put({ ...attempt, reason: message(error) });
    log("payout failed; will check the mirror before retrying", { key: r.key, error: message(error) });
    return "failed";
  }
}

/** Polls every `intervalMs` until `signal` aborts; errors are logged and the next poll retries. */
export async function watch(d: WatchDeps, intervalMs: number, signal: AbortSignal): Promise<void> {
  const log = d.log ?? (() => {});
  while (!signal.aborted) {
    try {
      const r = await pollOnce(d);
      if (r.seen || r.paid || r.failed || r.recorded) log("poll", { ...r, scannedTo: r.scannedTo?.toString() });
    } catch (error) {
      log("poll failed", { error: message(error) });
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, intervalMs);
      signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
    });
  }
}

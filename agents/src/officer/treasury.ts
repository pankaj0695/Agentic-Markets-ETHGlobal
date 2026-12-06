/**
 * The officer's treasury port (WP7): a policy-approved `request_topup` becomes a request on the lender's Bloxchain
 * treasury on Base Sepolia.
 *
 * - instant: the officer signs a request-and-approve meta-transaction for `topUpInstant` and posts it to the bridge
 *   (`POST /meta/submit`), which submits it as the account's broadcaster. The officer never holds that key.
 * - reviewed: the officer calls `executeWithTimeLock` for `topUpReviewed` itself; the owner approves or cancels.
 *
 * The officer's key (`TREASURY_OFFICER_KEY`) is used only here and never logged; the LLM never sees calldata.
 */
import {
  publicClientFor,
  readTopUpRecord,
  readTreasuryConfig,
  readTreasuryRecord,
  requestReviewedTopUp,
  signInstantTopUp,
  toWire,
  walletFor,
  type OfficerTreasury,
} from "@credeth/treasury";
import { getAddress, type Hex } from "viem";
import type { TreasuryPort } from "./execute.js";

/** A signed Bloxchain meta-transaction (the SDK type, through @credeth/treasury). */
type MetaTransaction = Parameters<typeof toWire>[0];

export const basescanTx = (hash: string) => `https://sepolia.basescan.org/tx/${hash}`;

export type TreasuryOps = {
  signInstant(amount: bigint, ref: Hex): Promise<MetaTransaction>;
  submit(signed: MetaTransaction): Promise<{ txHash: string }>;
  requestReviewed(amount: bigint, ref: Hex): Promise<{ hash: string; txId: bigint }>;
};

export function treasuryPortFrom(ops: TreasuryOps): TreasuryPort {
  return {
    async requestTopUp(route, amountUsdc, ref) {
      if (route === "instant") {
        const { txHash } = await ops.submit(await ops.signInstant(amountUsdc, ref));
        return { txHash, explorer: basescanTx(txHash) };
      }
      const r = await ops.requestReviewed(amountUsdc, ref);
      return { txHash: r.hash, explorer: basescanTx(r.hash), txId: r.txId.toString() };
    },
  };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Hands a signed meta-transaction to the bridge's broadcaster. */
export function bridgeSubmitter(bridgeUrl: string, fetchImpl: FetchLike = fetch): TreasuryOps["submit"] {
  return async (signed) => {
    const res = await fetchImpl(new URL("/meta/submit", bridgeUrl).toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ metaTx: toWire(signed) }),
      signal: AbortSignal.timeout(120_000),
    });
    const body = (await res.json().catch(() => ({}))) as { txHash?: string; error?: string };
    if (!res.ok || !body.txHash) throw new Error(`bridge refused the top-up (HTTP ${res.status}): ${body.error ?? "no txHash"}`);
    return { txHash: body.txHash };
  };
}

/** The live port, or undefined when the treasury is not configured (no officer key or deployment records). */
export function liveTreasuryPort(env: Record<string, string | undefined>): TreasuryPort | undefined {
  const cfg = readTreasuryConfig(env);
  const record = readTreasuryRecord(cfg);
  const topUp = readTopUpRecord(cfg);
  if (!cfg.officerKey || !record || !topUp) return undefined;
  const t: OfficerTreasury = {
    publicClient: publicClientFor(cfg.rpcUrl),
    officer: walletFor(cfg.rpcUrl, cfg.officerKey),
    account: record.account,
    topUp: getAddress(topUp.topUp),
  };
  const bridgeUrl = env.BRIDGE_URL?.trim() || `http://127.0.0.1:${env.BRIDGE_PORT?.trim() || "4040"}`;
  return treasuryPortFrom({
    signInstant: (amount, ref) => signInstantTopUp(t, amount, ref),
    submit: bridgeSubmitter(bridgeUrl),
    requestReviewed: (amount, ref) => requestReviewedTopUp(t, amount, ref),
  });
}

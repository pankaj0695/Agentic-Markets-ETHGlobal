/**
 * Wires the card service to Stripe, the Hedera credit market (through the MCP server, as the demo agents do), the
 * research worker, the optional Anthropic judge and the optional Hedera tip payout. The decisions are small pure
 * functions; `liveCard` only executes them.
 */
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import {
  AgentClient,
  createBuyerAgent,
  createSellerAgent,
  createWorkerAgent,
  loadIdentity,
  mcpResourceUrl,
  spendWalletOf,
  walletCallSender,
  type AgentIdentity,
  type AgentPrefix,
  type AgentRole,
  type AgentWallet,
} from "@casheth/agents";
import { evmClients, hieroClient, longZeroEvmAddress, mirror, transferUsdc } from "@casheth/hedera";
import { RepaymentRouterAbi, loadAddresses, type Env } from "@casheth/shared";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { AgentOffer, CardConfig } from "./config.js";
import { mcpCredit } from "./credit.js";
import { anthropicJudge } from "./judge.js";
import { ReserveLedger } from "./reserve.js";
import type { CardAppDeps } from "./server.js";
import { JobService, type PayoutPort } from "./service.js";
import { JobStore } from "./store.js";
import { liveStripe } from "./stripe.js";
import { researchWorker } from "./worker.js";

type Source = Record<string, string | undefined>;
type Log = NonNullable<CardAppDeps["log"]>;

export const SWEEP_EVERY_MS = 30_000;
/** Quotes and funding scan every lender strategy on a relay that is sometimes slow (as the demo allows). */
const CALL_TIMEOUT_MS = 600_000;

const opt = (env: Source, k: string) => {
  const v = env[k]?.trim();
  return v ? v : undefined;
};

/** The role each demo identity was registered with (`agents/src/demo/identity.ts`); the compiler keeps the keys in step. */
const ROLE_OF = {
  SELLER: "seller",
  BUYER: "buyer",
  WORKER_RESEARCH: "worker",
  WORKER_COMPUTE: "worker",
  LENDER_A: "lender",
  LENDER_B: "lender",
} as const satisfies Record<AgentPrefix, AgentRole>;

export type IdentityPrefixes = { guarantor: AgentPrefix; seller: AgentPrefix; worker: AgentPrefix };

function prefixFor(env: Source, name: string, fallback: AgentPrefix, role: AgentRole): AgentPrefix {
  const value = (opt(env, name) ?? fallback).toUpperCase();
  const ofRole = (Object.keys(ROLE_OF) as AgentPrefix[]).filter((p) => ROLE_OF[p] === role);
  if (!Object.hasOwn(ROLE_OF, value)) throw new Error(`${name}=${value} is not a demo agent identity; use one of ${ofRole.join(", ")}`);
  const prefix = value as AgentPrefix;
  if (ROLE_OF[prefix] !== role) throw new Error(`${name}=${value} is a ${ROLE_OF[prefix]} identity; a ${role} is needed (${ofRole.join(", ")})`);
  return prefix;
}

/** `CARD_GUARANTOR` (a buyer, default BUYER), `CARD_SELLER` (a seller, default SELLER), `CARD_WORKER` (a worker, default WORKER_RESEARCH). */
export function identityPrefixes(env: Source): IdentityPrefixes {
  return {
    guarantor: prefixFor(env, "CARD_GUARANTOR", "BUYER", "buyer"),
    seller: prefixFor(env, "CARD_SELLER", "SELLER", "seller"),
    worker: prefixFor(env, "CARD_WORKER", "WORKER_RESEARCH", "worker"),
  };
}

export function stripeKeys(cfg: CardConfig): { secretKey: string; webhookSecret: string } {
  const missing = [cfg.stripeSecretKey ? undefined : "STRIPE_SECRET_KEY", cfg.stripeWebhookSecret ? undefined : "STRIPE_WEBHOOK_SECRET"].filter(Boolean);
  if (missing.length > 0) throw new Error(`the card service needs Stripe: ${missing.join(", ")} not set`);
  return { secretKey: cfg.stripeSecretKey!, webhookSecret: cfg.stripeWebhookSecret! };
}

/**
 * `mcpCredit.finance` refuses an upload whose seller is not the job's seller, so a mismatch would only fail every job.
 * The check stays at start-up because the loss cover debits the stake of `job.seller` (the catalogue address): every
 * catalogue seller must be the identity wired for its agent, or a failed job would debit a stake nobody posted.
 */
export function assertSellerIdentities(agents: AgentOffer[], wired: Record<string, Address>): void {
  for (const a of agents) {
    const identity = Object.hasOwn(wired, a.id) ? wired[a.id] : undefined;
    if (!identity) throw new Error(`agent ${a.id}: no seller identity is wired for it`);
    if (identity.toLowerCase() !== a.seller.toLowerCase()) {
      throw new Error(`agent ${a.id}: CARD_AGENTS seller ${a.seller} is not the wired seller identity ${identity} (set CARD_SELLER or fix CARD_AGENTS)`);
    }
  }
}

/**
 * `CARD_PAYOUT_ACCOUNT` pays the operators' tips: a Hedera account id (`0.0.x`, key in `CARD_PAYOUT_KEY`) or the prefix
 * of a demo account in `.env.accounts` (e.g. `COORDINATOR`, read as `COORDINATOR_ID` / `COORDINATOR_KEY`). Unset: no payout.
 */
export function payoutAccount(env: Source): { accountId: string; privateKey: string } | undefined {
  const v = opt(env, "CARD_PAYOUT_ACCOUNT");
  if (!v) return undefined;
  if (/^\d+\.\d+\.\d+$/.test(v)) {
    const privateKey = opt(env, "CARD_PAYOUT_KEY");
    if (!privateKey) throw new Error("CARD_PAYOUT_ACCOUNT is an account id: set CARD_PAYOUT_KEY too");
    return { accountId: v, privateKey };
  }
  const prefix = v.toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(prefix)) throw new Error("CARD_PAYOUT_ACCOUNT must be 0.0.x or a demo account prefix");
  const accountId = opt(env, `${prefix}_ID`);
  const privateKey = opt(env, `${prefix}_KEY`);
  if (!accountId || !privateKey) throw new Error(`CARD_PAYOUT_ACCOUNT=${v}: ${prefix}_ID and ${prefix}_KEY are not in the environment`);
  return { accountId, privateKey };
}

export function judgeMode(env: Source): "anthropic" | "deterministic" {
  return opt(env, "ANTHROPIC_API_KEY") ? "anthropic" : "deterministic";
}

/** The reserve from `CARD_RESERVE_USDC`; each operator's stake is the sum of its agents' `stakeUsdc`. */
export function ledgerSeed(cfg: CardConfig): { reserveUsdc: bigint; stakes: Record<Address, bigint> } {
  const stakes: Record<Address, bigint> = {};
  for (const a of cfg.agents) {
    const key = a.seller.toLowerCase() as Address;
    stakes[key] = (stakes[key] ?? 0n) + BigInt(a.stakeUsdc);
  }
  return { reserveUsdc: BigInt(cfg.reserveUsdc), stakes };
}

/** The reserve ledger lives next to the job store. */
export function reserveFileFor(dataFile: string): string {
  if (basename(dataFile) === "reserve.json") throw new Error("CARD_DATA_FILE must not be named reserve.json: the reserve ledger uses that name beside it");
  return join(dirname(dataFile), "reserve.json");
}

/** The local merchant's catalogue, on the port the demo and the MCP server use (`MERCHANT_PORT`, default 3003). */
export function catalogUrls(env: Source): string[] {
  return [`http://localhost:${opt(env, "MERCHANT_PORT") ?? "3003"}/catalog`];
}

/** A log line for the console. The agents log bigint fields (prices, budgets), so a bare `JSON.stringify` would throw. */
export function logLine(line: string, fields?: Record<string, unknown>): string {
  if (!fields) return `[card] ${line}`;
  let json: string;
  try {
    json = JSON.stringify(fields, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  } catch {
    json = "(fields not serialisable)";
  }
  return `[card] ${line} ${json}`;
}

/** Runs `sweep` every `everyMs`, skipping a tick while the previous sweep still runs; returns `stop`. */
export function startSweeper(sweep: () => Promise<void>, everyMs: number, log: Log): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweep()
      .catch((err: unknown) => log("card sweep failed", { error: err instanceof Error ? err.message : String(err) }))
      .finally(() => {
        running = false;
      });
  }, everyMs);
  return () => clearInterval(timer);
}

export type LiveCard = { app: CardAppDeps & { service: JobService }; sweepEveryMs: number; describe: string };

export async function liveCard(env: Env, cfg: CardConfig, log: Log = () => {}): Promise<LiveCard> {
  const raw = env as unknown as Source;
  // Every decision that needs no network first, so a misconfiguration fails before anything connects.
  const keys = stripeKeys(cfg);
  const prefixes = identityPrefixes(raw);
  const payoutFrom = payoutAccount(raw);
  const judging = judgeMode(raw);
  const { repaymentRouter } = loadAddresses();
  if (!repaymentRouter) throw new Error("deployments/testnet/addresses.json has no repaymentRouter");
  const spendWallet = spendWalletOf(prefixes.worker);

  const mcpUrl = mcpResourceUrl(env);
  const connect = async (prefix: AgentPrefix) => {
    const identity = await loadIdentity(env, prefix);
    const client = AgentClient.connect({ agentKey: identity.key, uaid: identity.uaid, role: identity.role, mandateHash: identity.mandateHash, mcpUrl, callTimeoutMs: CALL_TIMEOUT_MS });
    return { identity, client };
  };
  const sender = (identity: AgentIdentity) => walletCallSender(evmClients(env, identity.key).wallet as AgentWallet);
  const [guarantor, seller, worker] = await Promise.all([connect(prefixes.guarantor), connect(prefixes.seller), connect(prefixes.worker)]);

  // One seller identity serves every catalogue agent: each agent's seller address must be that identity.
  const sellerByAgent = Object.fromEntries(cfg.agents.map((a) => [a.id, seller.identity.address])) as Record<string, Address>;
  assertSellerIdentities(cfg.agents, sellerByAgent);
  const sellerAgent = createSellerAgent(seller.client, sender(seller.identity));

  const evm = evmClients(env).public;
  const credit = mcpCredit({
    guarantor: createBuyerAgent({ client: guarantor.client, account: privateKeyToAccount(guarantor.identity.key), send: sender(guarantor.identity) }),
    guarantorAddress: guarantor.identity.address,
    sellers: Object.fromEntries(cfg.agents.map((a) => [a.id, sellerAgent])),
    lenderDue: (receivableId: Hex) => evm.readContract({ address: repaymentRouter, abi: RepaymentRouterAbi, functionName: "lenderDue", args: [receivableId] }),
  });

  let payout: PayoutPort | undefined;
  if (payoutFrom) {
    const hiero = hieroClient(env, payoutFrom);
    payout = {
      async transfer(to, usdc, memo) {
        const { account } = await mirror.account(env, to);
        const txId = await transferUsdc(hiero, { tokenId: env.USDC_TOKEN_ID, from: payoutFrom.accountId, fromKey: payoutFrom.privateKey, to: account, units: usdc, memo });
        return { txId };
      },
    };
  }

  const stripe = liveStripe(keys);
  const merchants = [longZeroEvmAddress(env.MERCHANT_ACCOUNT_ID) as Address];
  let service: JobService | undefined;
  const workerPort = researchWorker({
    seller: sellerAgent,
    worker: createWorkerAgent({ client: worker.client, worker: worker.identity.address, spendWallet, catalogUrls: catalogUrls(raw), log }),
    workerAddress: worker.identity.address,
    merchants,
    deliver: (jobId, text) => {
      if (!service) throw new Error("card service is not ready");
      return service.deliver(jobId, text);
    },
    log,
  });

  if (judging === "deterministic") log("ANTHROPIC_API_KEY is not set: deliveries are judged by the deterministic checks only");
  service = new JobService({
    config: cfg,
    store: new JobStore(cfg.dataFile),
    stripe,
    credit,
    reserve: new ReserveLedger(reserveFileFor(cfg.dataFile), ledgerSeed(cfg)),
    worker: workerPort,
    ...(payout ? { payout } : {}),
    ...(judging === "anthropic" ? { judge: anthropicJudge() } : {}),
    now: () => Math.floor(Date.now() / 1000),
    randomBytes,
    audit: (e) => log(`card audit: ${e.type}`, { jobId: e.jobId, at: e.at, ...e.fields }),
    log,
  });

  const describe = [
    `guarantor ${prefixes.guarantor} ${guarantor.identity.address}`,
    `seller ${prefixes.seller} ${seller.identity.address} (agents: ${cfg.agents.map((a) => a.id).join(", ") || "none"})`,
    `worker ${prefixes.worker} ${worker.identity.address} (spend wallet ${spendWallet})`,
    `judge ${judging}`,
    `tip payout ${payoutFrom?.accountId ?? "off"}`,
    `MCP ${mcpUrl}`,
  ].join(", ");
  return { app: { service, stripe, config: cfg, log }, sweepEveryMs: SWEEP_EVERY_MS, describe };
}

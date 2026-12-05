/**
 * Wires the card service to Stripe, the Hedera credit market (through the MCP server, as the demo agents do), the
 * research worker, the optional Anthropic judge, the optional Hedera tip payout and, with `STAKE_VAULT_ADDRESS`, the
 * on-chain `StakeVault`. The decisions are small pure functions; `liveCard` only executes them.
 */
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import {
  AgentClient,
  asHex,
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
import { RepaymentRouterAbi, StakeVaultAbi, loadAddresses, type Env } from "@casheth/shared";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { AgentOffer, CardConfig } from "./config.js";
import { mcpCredit } from "./credit.js";
import { OperatorRegistry } from "./operators.js";
import { CardDb, MEMORY } from "./db.js";
import { anthropicJudge } from "./judge.js";
import { ReserveLedger } from "./reserve.js";
import type { CardAppDeps } from "./server.js";
import { JobService, type PayoutPort } from "./service.js";
import { vaultStake, type StakePort } from "./stake.js";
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
    if (a.seller && identity.toLowerCase() !== a.seller.toLowerCase()) {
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
  const { accountId, privateKey } = demoAccount(env, "CARD_PAYOUT_ACCOUNT", v, "must be 0.0.x or a demo account prefix");
  return { accountId, privateKey };
}

/** A demo account prefix in `name` (e.g. `COORDINATOR`), read as `<PREFIX>_ID` / `<PREFIX>_KEY` from `.env.accounts`. */
function demoAccount(env: Source, name: string, value: string, shape: string): { prefix: string; accountId: string; privateKey: string } {
  const prefix = value.toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(prefix)) throw new Error(`${name} ${shape}`);
  const accountId = opt(env, `${prefix}_ID`);
  const privateKey = opt(env, `${prefix}_KEY`);
  if (!accountId || !privateKey) throw new Error(`${name}=${value}: ${prefix}_ID and ${prefix}_KEY are not in the environment`);
  return { prefix, accountId, privateKey };
}

/**
 * Vault mode: `CARD_STAKE_CONTROLLER` is the demo account (a prefix, resolved like `CARD_PAYOUT_ACCOUNT`) that signs
 * the vault's `lock`, `release` and `cover` calls; it must be the vault's `controller()`. Required in vault mode.
 * (`STAKE_VAULT_CONTROLLER` is the deploy script's address of that account, so the two can share one `.env`.)
 */
export function stakeController(env: Source): { prefix: string; accountId: string; privateKey: string } {
  const v = opt(env, "CARD_STAKE_CONTROLLER");
  if (!v) throw new Error("CARD_STAKE_CONTROLLER is required when STAKE_VAULT_ADDRESS is set (a demo account prefix such as COORDINATOR)");
  return demoAccount(env, "CARD_STAKE_CONTROLLER", v, "must be a demo account prefix such as COORDINATOR");
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The vault must be controlled by the configured account and sit on the live stack: its `USDC()` and `ROUTER()` must
 * be `usdc` and `repaymentRouter` of `deployments/testnet/addresses.json`. Otherwise every lock would revert, or the
 * cover would pay through another market's router.
 */
export function assertVaultWiring(
  onChain: { controller: Address; usdc: Address; router: Address; minLock: bigint },
  expected: { controller: Address; usdc: Address; router: Address },
): void {
  if (!sameAddress(onChain.controller, expected.controller)) {
    throw new Error(`StakeVault controller() is ${onChain.controller}, not the CARD_STAKE_CONTROLLER account ${expected.controller}`);
  }
  if (onChain.minLock === 0n) throw new Error("StakeVault MIN_LOCK() is 0: every lock would compute to zero for an operator without free stake and revert");
  if (!sameAddress(onChain.usdc, expected.usdc)) throw new Error(`StakeVault USDC() is ${onChain.usdc}, not addresses.json usdc ${expected.usdc}`);
  if (!sameAddress(onChain.router, expected.router)) {
    throw new Error(`StakeVault ROUTER() is ${onChain.router}, not addresses.json repaymentRouter ${expected.router}`);
  }
}

/** In vault mode the ledger seeds are unused: one warning per seed that is set, so nobody expects it to count. */
export function vaultModeWarnings(cfg: CardConfig): string[] {
  const out: string[] = [];
  if (BigInt(cfg.reserveUsdc) > 0n) out.push(`CARD_RESERVE_USDC=${cfg.reserveUsdc} seeds nothing in vault mode: the reserve is the StakeVault's (fundReserve)`);
  const staked = cfg.agents.filter((a) => BigInt(a.stakeUsdc) > 0n).map((a) => a.id);
  if (staked.length > 0) out.push(`CARD_AGENTS stakeUsdc seeds nothing in vault mode (agents: ${staked.join(", ")}): operators bond on the StakeVault`);
  return out;
}

/** The URL of a mirror-node GET: a path relative to `/api/v1`, a `links.next` value (starts with `/api/v1`) or a full URL. */
export function mirrorUrl(base: string, pathOrUrl: string): string {
  if (/^https?:\/\//.test(pathOrUrl)) return pathOrUrl;
  const root = base.replace(/\/+$/, "").replace(/\/api\/v1$/, "");
  return pathOrUrl.startsWith("/api/v1") ? `${root}${pathOrUrl}` : `${root}/api/v1${pathOrUrl}`;
}

export function judgeMode(env: Source): "anthropic" | "deterministic" {
  return opt(env, "ANTHROPIC_API_KEY") ? "anthropic" : "deterministic";
}

/**
 * The reserve from `CARD_RESERVE_USDC`; each operator's stake is the sum of its agents' `stakeUsdc`, keyed by the
 * operator's recorded seller address (`sellerOf`). An agent whose operator has no seller address yet seeds nothing.
 */
export function ledgerSeed(cfg: CardConfig, sellerOf: (operatorId: string) => Address | undefined): { reserveUsdc: bigint; stakes: Record<Address, bigint> } {
  const stakes: Record<Address, bigint> = {};
  for (const a of cfg.agents) {
    const seller = sellerOf(a.operatorId);
    if (!seller) continue;
    const key = seller.toLowerCase() as Address;
    stakes[key] = (stakes[key] ?? 0n) + BigInt(a.stakeUsdc);
  }
  return { reserveUsdc: BigInt(cfg.reserveUsdc), stakes };
}

/** The legacy reserve ledger (`reserve.json`) lived next to the legacy JSON job store. */
export function reserveFileFor(dataFile: string): string {
  if (basename(dataFile) === "reserve.json") throw new Error("CARD_DATA_FILE must not be named reserve.json: the reserve ledger uses that name beside it");
  return join(dirname(dataFile), "reserve.json");
}

/**
 * Opens `CARD_DB_FILE` (`:memory:` is refused). A new, empty database imports the legacy `CARD_DATA_FILE` and its
 * `reserve.json` once (both are left in place, marked as imported and never read again) and the import is logged; a
 * corrupt or newer-schema database, or a new one beside an import marker, throws.
 */
export function openCardDb(cfg: CardConfig, log: Log = () => {}): CardDb {
  // An in-memory database forgets every job and the ledger on each restart (and, beside legacy files, would import them again).
  if (cfg.dbFile.trim() === MEMORY || cfg.dbFile.trim() === "") throw new Error(`CARD_DB_FILE=${cfg.dbFile.trim() || "(empty)"}: the service needs a database file; ${MEMORY} keeps nothing across restarts`);
  const db = CardDb.open({ file: cfg.dbFile, legacy: { jobsFile: cfg.dataFile, reserveFile: reserveFileFor(cfg.dataFile) } });
  const i = db.imported;
  if (i) {
    const from = [i.jobsFile, i.reserveFile].filter(Boolean).join(" and ");
    log(`card database ${db.file}: imported ${i.jobs} jobs, ${i.events} webhook events and ${i.ledgerEntries} ledger entries from ${from} (the JSON files are no longer read)`);
  }
  return db;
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

/** A stalled mirror read must not hold the sweep (which skips its ticks while one runs) for undici's 300 s. */
const MIRROR_TIMEOUT_MS = 30_000;

async function mirrorGet<T>(env: Env, pathOrUrl: string): Promise<T> {
  const url = mirrorUrl(env.HEDERA_MIRROR_NODE_URL, pathOrUrl);
  const res = await fetch(url, { signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`mirror node ${res.status} for ${url}`);
  return (await res.json()) as T;
}

/** Reads the vault's controller, USDC, router and minimum lock, refuses a vault wired otherwise, and returns its port. */
async function connectVault(
  env: Env,
  address: Address,
  controller: { privateKey: string },
  stack: { usdc: Address; router: Address },
): Promise<StakePort> {
  const key = asHex(controller.privateKey);
  const clients = evmClients(env, key);
  const read = { address, abi: StakeVaultAbi } as const;
  const [onController, onUsdc, onRouter, minLock] = await Promise.all([
    clients.public.readContract({ ...read, functionName: "controller" }),
    clients.public.readContract({ ...read, functionName: "USDC" }),
    clients.public.readContract({ ...read, functionName: "ROUTER" }),
    clients.public.readContract({ ...read, functionName: "MIN_LOCK" }),
  ]);
  assertVaultWiring({ controller: onController, usdc: onUsdc, router: onRouter, minLock }, { controller: privateKeyToAccount(key).address, ...stack });
  return vaultStake({ address, public: clients.public, wallet: clients.wallet!, minLock, mirror: <T,>(path: string) => mirrorGet<T>(env, path) });
}

export type LiveCard = { app: CardAppDeps & { service: JobService }; sweepEveryMs: number; describe: string };

export async function liveCard(env: Env, cfg: CardConfig, log: Log = () => {}): Promise<LiveCard> {
  const raw = env as unknown as Source;
  // Every decision that needs no network first, so a misconfiguration fails before anything connects.
  const keys = stripeKeys(cfg);
  const prefixes = identityPrefixes(raw);
  const payoutFrom = payoutAccount(raw);
  const judging = judgeMode(raw);
  const { repaymentRouter, usdc } = loadAddresses();
  if (!repaymentRouter) throw new Error("deployments/testnet/addresses.json has no repaymentRouter");
  const spendWallet = spendWalletOf(prefixes.worker);
  const vaultController = cfg.stakeVaultAddress ? stakeController(raw) : undefined;
  if (vaultController && !usdc) throw new Error("deployments/testnet/addresses.json has no usdc: the stake vault cannot be checked against it");
  // A corrupt or newer-schema database stops the service here, before anything connects.
  const db = openCardDb(cfg, log);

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
    // One seller agent for now: its address is the only usable operators' seller (mcpCredit refuses any other).
    seller: async () => sellerAgent,
    reader: async () => sellerAgent,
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

  let stake: StakePort | undefined;
  if (cfg.stakeVaultAddress && vaultController && usdc) {
    stake = await connectVault(env, cfg.stakeVaultAddress, vaultController, { usdc, router: repaymentRouter });
    for (const warning of vaultModeWarnings(cfg)) log(warning);
    log(`stake vault ${cfg.stakeVaultAddress}: operator stake, job locks and the loss cover are on chain (controller ${vaultController.prefix}, min lock ${stake.minLock})`);
  } else {
    log(`STAKE_VAULT_ADDRESS is not set: operator stake and the loss reserve are the off-chain ledger in ${cfg.dbFile}`);
  }

  const stripe = liveStripe(keys);
  const merchants = [longZeroEvmAddress(env.MERCHANT_ACCOUNT_ID) as Address];
  let service: JobService | undefined;
  const workerIdentity = {
    key: prefixes.worker,
    address: worker.identity.address,
    agent: createWorkerAgent({ client: worker.client, worker: worker.identity.address, spendWallet, catalogUrls: catalogUrls(raw), log }),
  };
  const workerPort = researchWorker({
    sellerFor: async () => sellerAgent,
    workerFor: async () => workerIdentity,
    merchants,
    deliver: (jobId, text) => {
      if (!service) throw new Error("card service is not ready");
      return service.deliver(jobId, text);
    },
    log,
  });

  if (judging === "deterministic") log("ANTHROPIC_API_KEY is not set: deliveries are judged by the deterministic checks only");
  // Until each operator gets its own seller agent, only operators on the CARD_SELLER identity can run.
  const operators = new OperatorRegistry(db);
  operators.load(
    cfg.operators,
    Object.fromEntries(
      cfg.operators.map((o) => [o.id, o.seller === prefixes.seller ? { address: seller.identity.address } : { error: `only the CARD_SELLER identity (${prefixes.seller}) is connected` }]),
    ),
  );
  service = new JobService({
    config: cfg,
    store: new JobStore(db),
    operators,
    stripe,
    credit,
    // In vault mode the ledger only keeps the tip shares (reserve credit, lender bonus): nothing seeds it.
    reserve: new ReserveLedger(db, stake ? undefined : ledgerSeed(cfg, (id) => operators.get(id)?.seller)),
    ...(stake ? { stake } : {}),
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
    `stake ${cfg.stakeVaultAddress ? `vault ${cfg.stakeVaultAddress}` : "off-chain ledger"}`,
    `database ${cfg.dbFile}`,
    `MCP ${mcpUrl}`,
  ].join(", ");
  return { app: { service, stripe, config: cfg, log }, sweepEveryMs: SWEEP_EVERY_MS, describe };
}

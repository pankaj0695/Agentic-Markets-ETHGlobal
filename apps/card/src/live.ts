/**
 * Wires the card service to Stripe, the Hedera credit market (through the MCP server, as the demo agents do: one seller
 * agent per operator and one worker agent per worker identity, connected on first use), the research worker, the optional Anthropic judge, the optional Hedera tip payout and, with `STAKE_VAULT_ADDRESS`, the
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
  type SellerAgent,
} from "@credeth/agents";
import { buildUaid, evmClients, hieroClient, longZeroEvmAddress, mirror, publishAudit, readAuditMessages, transferUsdc, type AuditEvent } from "@credeth/hedera";
import { KYARegistryAbi, RepaymentRouterAbi, StakeVaultAbi, cardTypedData, loadAddresses, verdictsDomain, type Env } from "@credeth/shared";
import { resolve as resolvePath } from "node:path";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { CardConfig } from "./config.js";
import { mcpCredit } from "./credit.js";
import type { DeliverySigner, GovernedDeps } from "./governed/flow.js";
import { holdAttestor } from "./governed/holds.js";
import { settlementVault } from "./governed/settlement.js";
import { liveQuorums, readSignerSet } from "./governed/signers.js";
import { checkGovernedWiring, checkSigners, loadGovernedStack, signersInUse, wiringWarnings, type GovernedStack } from "./governed/startup.js";
import { verdictRegistry } from "./governed/verdicts.js";
import { OperatorRegistry, OperatorUnavailable, checkOperators, recheckUnchecked, type OperatorChecks, type OperatorView } from "./operators.js";
import { CardDb, MEMORY } from "./db.js";
import { anthropicJudge } from "./judge.js";
import { ReserveLedger } from "./reserve.js";
import type { CardAppDeps } from "./server.js";
import { JobService, type HcsPort, type PayoutPort } from "./service.js";
import { vaultStake, type StakePort } from "./stake.js";
import { JobStore, type Job } from "./store.js";
import { liveStripe, type StripePort } from "./stripe.js";
import { reconcileReads } from "./reconcileLive.js";
import type { ReconcileReads } from "./reconcile.js";
import { researchWorker, type WorkerIdentity } from "./worker.js";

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
 * Each operator's seller and each agent's worker is an identity prefix. A demo identity of another role (a buyer as an
 * operator's seller, a lender as a worker) is a malformed configuration and stops the start. A prefix that is not one
 * of the demo identities (a second seller such as `SELLER_B`) passes here; its start-up check loads it.
 */
export function assertIdentityRoles(cfg: CardConfig): void {
  const wrong = (prefix: string, role: AgentRole): AgentRole | undefined => {
    if (!Object.hasOwn(ROLE_OF, prefix)) return undefined;
    const actual = ROLE_OF[prefix as AgentPrefix];
    return actual === role ? undefined : actual;
  };
  for (const o of cfg.operators) {
    const actual = wrong(o.seller, "seller");
    if (actual) throw new Error(`CARD_OPERATORS: operator ${o.id} names seller ${o.seller}, but ${o.seller} is a ${actual} identity; a seller is needed`);
  }
  for (const a of cfg.agents) {
    const actual = wrong(a.worker, "worker");
    if (actual) throw new Error(`CARD_AGENTS: agent ${a.id} names worker ${a.worker}, but ${a.worker} is a ${actual} identity; a worker with a spend wallet is needed`);
  }
}

/** The label an identity was registered under: the prefix in camel case (`WORKER_RESEARCH` -> `workerResearch`). */
export function identityLabel(prefix: string): string {
  return prefix.toLowerCase().replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/**
 * The identity behind a prefix: one of the demo six through `loadIdentity`, any other (a second seller such as
 * `SELLER_B`) the same way from `<PREFIX>_KEY`, `<PREFIX>_ID` and optionally `<PREFIX>_UAID` in the environment, with
 * the mandate hash `keccak256("mandate-v1-<label>")` the demo registration uses.
 */
export async function loadPrefixIdentity(env: Env, prefix: string, role: AgentRole): Promise<AgentIdentity> {
  if (Object.hasOwn(ROLE_OF, prefix)) return loadIdentity(env, prefix as AgentPrefix);
  const vars = env as unknown as Source;
  const need = (name: string) => {
    const v = opt(vars, name);
    if (!v) throw new Error(`${name} is not set (add the identity to .env.accounts)`);
    return v;
  };
  const key = asHex(need(`${prefix}_KEY`));
  const accountId = need(`${prefix}_ID`);
  const address = privateKeyToAccount(key).address;
  const label = identityLabel(prefix);
  const uaid = opt(vars, `${prefix}_UAID`) ?? (await buildUaid({ evmAddress: address, accountId, name: label, role, network: "hedera:testnet" })).uaid;
  return { address, accountId, key, uaid, role, mandateHash: keccak256(toHex(`mandate-v1-${label}`)) };
}

/**
 * The seller identity behind an operator's jobs in flight, whatever its checks say (usability only gates new jobs):
 * its recorded identity, which must still resolve to its recorded seller (its stake and receivables are keyed by it).
 * Every failure is `OperatorUnavailable`.
 */
export async function operatorSellerIdentity(op: OperatorView | undefined, operatorId: string, load: (prefix: string) => Promise<AgentIdentity>): Promise<AgentIdentity> {
  if (!op) throw new OperatorUnavailable(operatorId, "unknown operator");
  if (!op.seller) throw new OperatorUnavailable(operatorId, "its seller was never recorded");
  let identity: AgentIdentity;
  try {
    identity = await load(op.identity);
  } catch (err) {
    throw new OperatorUnavailable(operatorId, `identity ${op.identity} does not load: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (identity.address.toLowerCase() !== op.seller.toLowerCase()) {
    throw new OperatorUnavailable(operatorId, `identity ${op.identity} resolves to ${identity.address}, not the recorded seller ${op.seller}`);
  }
  return identity;
}

/** The worker that buys for a job: the one recorded at creation; an older record falls back to its agent's, then `CARD_WORKER`. */
export function workerPrefixOf(job: { agentId: string; worker?: string }, agents: { id: string; worker: string }[], fallback: string): string {
  return job.worker ?? agents.find((a) => a.id === job.agentId)?.worker ?? fallback;
}

/** The operator whose seller agent reads receivable statuses (open to every role): any whose seller was recorded. */
export function readerOperatorId(list: OperatorView[]): string {
  const op = list.find((o) => o.seller !== undefined);
  if (!op) throw new Error("no operator has a recorded seller: no seller agent can read receivables");
  return op.id;
}

/** Values made on first use per key (concurrent first uses share one creation; a failed one is tried again next time), closed together. */
export function lazyPool<V>(make: (key: string) => Promise<{ value: V; close(): Promise<void> }>): { get(key: string): Promise<V>; closeAll(): Promise<void> } {
  const made = new Map<string, Promise<{ value: V; close(): Promise<void> }>>();
  return {
    get(key) {
      let entry = made.get(key);
      if (!entry) {
        const created = make(key);
        entry = created;
        made.set(key, created);
        created.catch(() => {
          if (made.get(key) === created) made.delete(key);
        });
      }
      return entry.then((e) => e.value);
    },
    async closeAll() {
      const all = [...made.values()];
      made.clear();
      await Promise.allSettled(all.map(async (e) => (await e).close()));
    },
  };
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

/**
 * `CARD_HCS_TOPIC_ID`: the agent ledger's and the reconciliation's messages go to that topic, signed by the Hedera
 * operator account (`HEDERA_OPERATOR_ID` / `_KEY`, the topic's submit key). Each message is JSON of at most 1024 bytes.
 */
export function hcsPort(env: Env, cfg: CardConfig): HcsPort | undefined {
  const topicId = cfg.hcsTopicId;
  if (!topicId) return undefined;
  const client = hieroClient(env);
  return {
    // The card service's own message types (agent_ledger_entry, card_reconciliation) are not in the MCP server's
    // AuditType union; publishAudit only encodes the JSON and checks it fits one message.
    publish: (message) => publishAudit(client, topicId, message as unknown as AuditEvent),
    // A send whose answer was lost is looked for among the topic's latest messages on the mirror node.
    async find(m) {
      const recent = await readAuditMessages(env, topicId, { limit: 100 });
      const hit = recent.find((x) => x.message.type === m.type && x.message[m.key] === m.value);
      return hit ? { sequenceNumber: hit.sequenceNumber, txId: hit.txId ?? "" } : undefined;
    },
  };
}

/**
 * The reconciliation's reads for this configuration: governed (the card stack record), vault (`STAKE_VAULT_ADDRESS`)
 * or ledger mode, over the JSON-RPC node and the Stripe port. Reads only.
 */
export function liveReconcileReads(env: Env, cfg: CardConfig, stripe: Pick<StripePort, "received">, stack?: GovernedStack): ReconcileReads {
  const { repaymentRouter, usdc } = loadAddresses();
  if (!repaymentRouter) throw new Error("deployments/testnet/addresses.json has no repaymentRouter");
  const common = { public: evmClients(env).public, router: repaymentRouter, ...(usdc ? { usdc } : {}), stripe };
  if (stack) {
    return reconcileReads({ ...common, mode: "governed", stakeVault: stack.stakeVaultV2, settlementVault: stack.settlementVault, holdAttestor: stack.holdAttestor, verdictRegistry: stack.verdictRegistry });
  }
  if (cfg.stakeVaultAddress) return reconcileReads({ ...common, mode: "vault", stakeVault: cfg.stakeVaultAddress });
  return reconcileReads({ ...common, mode: "ledger" });
}

export type LiveCard = {
  app: CardAppDeps & { service: JobService };
  sweepEveryMs: number;
  describe: string;
  /** Closes every MCP connection this process opened (the guarantor's and the lazily connected sellers and workers). */
  close(): Promise<void>;
};

export async function liveCard(env: Env, cfg: CardConfig, log: Log = () => {}): Promise<LiveCard> {
  const raw = env as unknown as Source;
  // Every decision that needs no network first, so a misconfiguration fails before anything connects.
  const keys = stripeKeys(cfg);
  const prefixes = identityPrefixes(raw);
  assertIdentityRoles(cfg);
  const payoutFrom = payoutAccount(raw);
  const judging = judgeMode(raw);
  const { repaymentRouter, usdc, kyaRegistry } = loadAddresses();
  if (!repaymentRouter) throw new Error("deployments/testnet/addresses.json has no repaymentRouter");
  if (!kyaRegistry) throw new Error("deployments/testnet/addresses.json has no kyaRegistry: the operators' KYA levels cannot be checked");
  // Every worker an agent names must have a registered spend wallet: a misconfigured agent stops the start.
  const spendWallets = new Map<string, Address>();
  for (const prefix of new Set([...cfg.agents.map((a) => a.worker), prefixes.worker])) spendWallets.set(prefix, spendWalletOf(prefix));
  const vaultController = cfg.stakeVaultAddress || cfg.governed ? stakeController(raw) : undefined;
  if (vaultController && !usdc) throw new Error("deployments/testnet/addresses.json has no usdc: the stake vault cannot be checked against it");
  // Governed mode: the card stack record is read (and refused when malformed) before anything connects.
  const stack: GovernedStack | undefined = cfg.governed ? loadGovernedStack(resolvePath(cfg.governed.stackFile)) : undefined;
  // A corrupt or newer-schema database stops the service here, before anything connects.
  const db = openCardDb(cfg, log);

  const mcpUrl = mcpResourceUrl(env);
  const clientOf = (identity: AgentIdentity) =>
    AgentClient.connect({ agentKey: identity.key, uaid: identity.uaid, role: identity.role, mandateHash: identity.mandateHash, mcpUrl, callTimeoutMs: CALL_TIMEOUT_MS });
  const sender = (identity: AgentIdentity) => walletCallSender(evmClients(env, identity.key).wallet as AgentWallet);
  const evm = evmClients(env).public;

  // The one guarantor, connected now.
  const guarantorIdentity = await loadIdentity(env, prefixes.guarantor);
  const guarantorClient = clientOf(guarantorIdentity);

  let stake: StakePort | undefined;
  let governedPorts: Omit<GovernedDeps, "delivery"> | undefined;
  if (cfg.governed && stack && vaultController && usdc) {
    const key = asHex(vaultController.privateKey);
    const relayerClients = evmClients(env, key);
    const relayer = privateKeyToAccount(key).address;
    const chainId = await relayerClients.public.getChainId();
    if (chainId !== stack.chainId) throw new Error(`CARD_STACK_FILE is for chain ${stack.chainId}, but HEDERA_JSON_RPC_URL serves chain ${chainId}`);
    const wiring = await checkGovernedWiring(relayerClients.public, stack, { router: repaymentRouter, usdc, relayer });
    if (!wiring.financing && (cfg.governed.signers.evaluators.length === 0 || cfg.governed.signers.arbiters.length === 0)) {
      throw new Error("the card stack judges deliveries (VERDICTS() is set): CARD_EVALUATOR_URLS and CARD_ARBITER_URLS are required");
    }
    if (wiring.financing) log(`governed mode is financing-only: VERDICTS() is zero on both vaults, nobody judges deliveries (the customer accepts or rejects), lock buffer ${wiring.financing.lockBufferBps} bps, withdrawal hold ${wiring.financing.withdrawHoldSec} s`);
    // Financing-only mode: the evaluator and arbiter lists are ignored entirely (not health-checked, never asked).
    const inUse = signersInUse(cfg.governed.signers, wiring.financing !== undefined);
    if (inUse.note) log(inUse.note);
    const { warnings } = await checkSigners(inUse.endpoints, wiring.sets);
    for (const w of [...wiringWarnings(wiring), ...warnings]) log(`governed mode: ${w}`);
    const chain = { public: relayerClients.public, wallet: relayerClients.wallet!, mirror: <T,>(path: string) => mirrorGet<T>(env, path) };
    stake = vaultStake({ address: stack.stakeVaultV2, ...chain, minLock: wiring.minLock, v2: { usdc, verdicts: stack.verdictRegistry } });
    governedPorts = {
      holds: holdAttestor({ ...chain, address: stack.holdAttestor }),
      verdicts: verdictRegistry({ ...chain, address: stack.verdictRegistry }),
      settlement: settlementVault({ ...chain, address: stack.settlementVault }),
      quorums: liveQuorums({
        endpoints: inUse.endpoints,
        sets: { attestors: stack.attestors, evaluators: stack.evaluators, arbiters: stack.arbiters },
        read: (address) => readSignerSet(relayerClients.public, address),
        initial: wiring.sets,
      }),
      stack: { ...stack },
      ...(wiring.financing ? { financingOnly: wiring.financing } : {}),
    };
    for (const warning of vaultModeWarnings(cfg)) log(warning);
    const sets = (["attestors", "evaluators", "arbiters"] as const).map((r) => `${r} ${wiring.sets[r].threshold} of ${wiring.sets[r].members.length}`).join(", ");
    log(`governed mode ${cfg.governed.stackFile}: StakeVaultV2 ${stack.stakeVaultV2}, relayer ${vaultController.prefix} ${relayer}, ${sets}, min lock ${wiring.minLock}`);
  } else if (cfg.stakeVaultAddress && vaultController && usdc) {
    stake = await connectVault(env, cfg.stakeVaultAddress, vaultController, { usdc, router: repaymentRouter });
    for (const warning of vaultModeWarnings(cfg)) log(warning);
    log(`stake vault ${cfg.stakeVaultAddress}: operator stake, job locks and the loss cover are on chain (controller ${vaultController.prefix}, min lock ${stake.minLock})`);
  } else {
    log(`neither CARD_STACK_FILE nor STAKE_VAULT_ADDRESS is set: operator stake and the loss reserve are the off-chain ledger in ${cfg.dbFile}`);
  }

  // Start-up checks per operator: a failing one is logged and refused; the others run.
  const sellerIdentities = new Map<string, AgentIdentity>();
  const vault = stake;
  const checks: OperatorChecks = {
    async resolve(prefix) {
      const identity = await loadPrefixIdentity(env, prefix, "seller");
      sellerIdentities.set(prefix, identity);
      return identity.address;
    },
    kyaLevel: async (address) => Number(await evm.readContract({ address: kyaRegistry, abi: KYARegistryAbi, functionName: "level", args: [address] })),
    ...(vault ? { stakePosition: (address: Address) => vault.position(address) } : {}),
  };
  const operators = new OperatorRegistry(db);
  operators.load(cfg.operators, await checkOperators(cfg.operators, cfg.agents, checks, log));

  // One seller agent per operator and one worker agent per worker identity, connected on first use. A seller agent
  // serves the operator's jobs in flight whatever its checks say: only new jobs are gated by usability.
  const sellers = lazyPool<SellerAgent>(async (operatorId) => {
    const identity = await operatorSellerIdentity(operators.get(operatorId), operatorId, async (prefix) => sellerIdentities.get(prefix) ?? loadPrefixIdentity(env, prefix, "seller"));
    try {
      const client = clientOf(identity);
      return { value: createSellerAgent(client, sender(identity)), close: () => client.close() };
    } catch (err) {
      throw new OperatorUnavailable(operatorId, `its seller agent cannot connect: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  const workers = lazyPool<WorkerIdentity>(async (prefix) => {
    const identity = await loadPrefixIdentity(env, prefix, "worker");
    const spendWallet = spendWallets.get(prefix) ?? spendWalletOf(prefix);
    const client = clientOf(identity);
    const agent = createWorkerAgent({ client, worker: identity.address, spendWallet, catalogUrls: catalogUrls(raw), log });
    return { value: { key: prefix, address: identity.address, agent }, close: () => client.close() };
  });
  const operatorOf = (job: Job): string => {
    const id = job.operatorId ?? operators.bySeller(job.seller)?.id;
    if (!id) throw new Error(`job ${job.id}: no operator has its seller ${job.seller}`);
    return id;
  };

  const credit = mcpCredit({
    guarantor: createBuyerAgent({ client: guarantorClient, account: privateKeyToAccount(guarantorIdentity.key), send: sender(guarantorIdentity) }),
    guarantorAddress: guarantorIdentity.address,
    seller: (operatorId) => sellers.get(operatorId),
    reader: async () => sellers.get(readerOperatorId(operators.list())),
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

  const hcs = hcsPort(env, cfg);
  const stripe = liveStripe(keys);
  const merchants = [longZeroEvmAddress(env.MERCHANT_ACCOUNT_ID) as Address];
  let service: JobService | undefined;
  const workerPort = researchWorker({
    sellerFor: (job) => sellers.get(operatorOf(job)),
    workerFor: (job) => workers.get(workerPrefixOf(job, cfg.agents, prefixes.worker)),
    serviceFor: (job) => cfg.agents.find((a) => a.id === job.agentId)?.service ?? "research",
    merchants,
    deliver: (jobId, text) => {
      if (!service) throw new Error("card service is not ready");
      return service.deliver(jobId, text);
    },
    onPurchase: async (jobId, p) => {
      if (!service) throw new Error("card service is not ready");
      await service.recordPurchase(jobId, p);
    },
    log,
  });

  // Governed mode: the service's own worker path delivers signed by the job's operator seller (Delivery typed data).
  const delivery: DeliverySigner | undefined = governedPorts && {
    async sign(job, receivableId, deliverableHash) {
      const operatorId = operatorOf(job);
      const identity = await operatorSellerIdentity(operators.get(operatorId), operatorId, async (prefix) => sellerIdentities.get(prefix) ?? loadPrefixIdentity(env, prefix, "seller"));
      const td = cardTypedData("Delivery", verdictsDomain(governedPorts.stack.verdictRegistry, governedPorts.stack.chainId), { id: receivableId, deliverableHash });
      return privateKeyToAccount(identity.key).signTypedData(td as Parameters<ReturnType<typeof privateKeyToAccount>["signTypedData"]>[0]);
    },
  };

  if (judging === "deterministic" && !governedPorts) log("ANTHROPIC_API_KEY is not set: deliveries are judged by the deterministic checks only");
  service = new JobService({
    config: cfg,
    store: new JobStore(db),
    operators,
    stripe,
    credit,
    // In vault mode the ledger only keeps the tip shares (reserve credit, lender bonus): nothing seeds it.
    reserve: new ReserveLedger(db, stake ? undefined : ledgerSeed(cfg, (id) => operators.get(id)?.seller)),
    ...(stake ? { stake } : {}),
    ...(governedPorts ? { governed: { ...governedPorts, ...(delivery ? { delivery } : {}) } } : {}),
    worker: workerPort,
    ...(payout ? { payout } : {}),
    ...(hcs ? { hcs } : {}),
    reconcile: liveReconcileReads(env, cfg, stripe, stack),
    ...(judging === "anthropic" ? { judge: anthropicJudge() } : {}),
    recheckOperators: () => recheckUnchecked(operators, cfg.operators, cfg.agents, checks, log),
    now: () => Math.floor(Date.now() / 1000),
    randomBytes,
    audit: (e) => log(`card audit: ${e.type}`, { jobId: e.jobId, at: e.at, ...e.fields }),
    log,
  });

  const operatorLine = (o: OperatorView) => {
    const agents = cfg.agents.filter((a) => a.operatorId === o.id).map((a) => a.id);
    const state = !o.usable ? `unusable (${o.unusableReason})` : o.status;
    return `${o.id} ${o.identity} ${o.seller ?? "(unresolved)"} ${state} (agents: ${agents.join(", ") || "none"})`;
  };
  const describe = [
    `guarantor ${prefixes.guarantor} ${guarantorIdentity.address}`,
    `operators ${operators.list().map(operatorLine).join("; ") || "none"}`,
    `workers ${[...spendWallets].map(([p, w]) => `${p} (spend wallet ${w})`).join(", ")}`,
    `judge ${judging}`,
    `tip payout ${payoutFrom?.accountId ?? "off"}`,
    `HCS ${cfg.hcsTopicId ?? "off"}`,
    `stake ${stack ? `governed (StakeVaultV2 ${stack.stakeVaultV2})` : cfg.stakeVaultAddress ? `vault ${cfg.stakeVaultAddress}` : "off-chain ledger"}`,
    `database ${cfg.dbFile}`,
    `MCP ${mcpUrl}`,
  ].join(", ");
  const close = async () => {
    await Promise.allSettled([guarantorClient.close(), sellers.closeAll(), workers.closeAll()]);
  };
  return { app: { service, stripe, config: cfg, log }, sweepEveryMs: SWEEP_EVERY_MS, describe, close };
}

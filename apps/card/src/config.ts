/** Card service settings from the environment. Secrets are passed on, never logged. */
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { CustomerRules } from "@credeth/engine";
import type { Address } from "viem";
import { z } from "zod";

type Source = Record<string, string | undefined>;

/** The party that runs catalogue agents (`CARD_OPERATORS`). */
export type OperatorConfig = {
  /** Slug, `[a-z0-9-]{1,32}`. */
  id: string;
  name: string;
  /** Demo identity prefix of its seller (e.g. `SELLER`, read as `<PREFIX>_KEY` / `_ID`): the receivables' seller and the stake's owner. */
  seller: string;
  /** Bearer token for its routes, at least 24 characters. Absent only for the operator synthesised from `CARD_SELLER`. */
  token?: string;
};

/** The operator synthesised from `CARD_SELLER` when `CARD_OPERATORS` is not set. */
export const DEFAULT_OPERATOR_ID = "default";

export type AgentOffer = {
  /** Slug, `[a-z0-9-]{1,32}`. */
  id: string;
  name: string;
  description: string;
  /** The operator that runs the agent (`default` without `CARD_OPERATORS`). */
  operatorId: string;
  /** Demo identity prefix of the worker (with a spend wallet) that buys for the agent's jobs (default `CARD_WORKER`). */
  worker: string;
  /** Legacy: the operator's on-chain address. When given it must be the operator identity's address (checked at start). */
  seller?: Address;
  /** Integer cents, at least 500. */
  priceCents: number;
  /** Integer seconds, 60..172800. */
  maxDurationSec: number;
  criteria: { minChars: number; minSources: number; mustInclude: string[] };
  /** Legacy: a bearer token for `POST /jobs/:id/deliver` of this agent's jobs, at least 24 chars (the operator's token also works). */
  operatorToken?: string;
  /** Decimal base units; seeds the operator's stake in the off-chain ledger (ignored in vault mode). */
  stakeUsdc: string;
  /** Who the agent works for, by the card's record (`CustomerRules`); rules the operator sets through its API replace these. */
  customerRules?: CustomerRules;
  /** The merchant catalogue service its worker buys for each job (default `research`). */
  service?: string;
  /** What to write in the brief, shown on the hire page. */
  briefHint?: string;
  /** The brief must hold an http(s) link (the agent reads web pages): a brief without one is refused at creation. */
  needsLink?: boolean;
};

export type CardConfig = {
  port: number;
  /** `CARD_DB_FILE`: the SQLite database of jobs, webhook events and the reserve ledger (`:memory:` keeps nothing). */
  dbFile: string;
  /** `CARD_DATA_FILE`: the legacy JSON job store, read once to import it (with its sibling `reserve.json`) into a new database. */
  dataFile: string;
  /** Frontend origin, for checkout return URLs. */
  publicUrl: string;
  corsOrigins: string[];
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  /** Seeds the off-chain ledger's reserve (ignored in vault mode). */
  reserveUsdc: string;
  agents: AgentOffer[];
  /** `CARD_OPERATORS`, or the one operator `default` synthesised from `CARD_SELLER` when it is not set. */
  operators: OperatorConfig[];
  /** `STAKE_VAULT_ADDRESS`: when set, operator stake, job locks and the loss cover are the on-chain `StakeVault`. */
  stakeVaultAddress?: Address;
  /**
   * Governed mode (`CARD_STACK_FILE`): the card stack record and the signer services of each set, as `url|token` pairs
   * (`CARD_ATTESTOR_URLS`, `CARD_EVALUATOR_URLS`, `CARD_ARBITER_URLS`). Supersedes vault mode.
   */
  governed?: { stackFile: string; signers: Record<"attestors" | "evaluators" | "arbiters", { url: string; token: string }[]> };
  /** `CARD_CREATE_RATE_PER_MIN`: `POST /jobs` requests per client per minute (token bucket). */
  createRatePerMin: number;
  /** `CARD_MAX_UNPAID_PER_CLIENT`: jobs a client may have in `requested` (created, not paid) at once. */
  maxUnpaidPerClient: number;
  /** `CARD_TRUST_PROXY=true`: the client address is taken from one reverse-proxy hop (`X-Forwarded-For`). */
  trustProxy: boolean;
  /** `CARD_CREATE_KEYS`: when set, `POST /jobs` needs one of these bearer secrets (each at least 24 characters). */
  createKeys?: string[];
  /** `CARD_ADMIN_TOKEN`: enables the `/admin` API with this bearer token (at least 32 characters). */
  adminToken?: string;
  /**
   * `CARD_HCS_TOPIC_ID`: the HCS audit topic (`0.0.x`) the agent ledger's entries and the reconciliation reports are
   * published to, signed by `HEDERA_OPERATOR_ID` / `HEDERA_OPERATOR_KEY` (the topic's submit key). Unset: nothing is
   * published; both are still stored and served.
   */
  hcsTopicId?: string;
};

const opt = (env: Source, k: string) => {
  const v = env[k]?.trim();
  return v ? v : undefined;
};

const baseUnits = z.string().regex(/^\d+$/, "must be a non-negative integer in base units");

const slug = z.string().regex(/^[a-z0-9-]{1,32}$/);
/** A demo identity prefix such as `SELLER` or `WORKER_RESEARCH` (any case and surrounding space accepted). */
const identityPrefix = z
  .string()
  .transform((v) => v.trim().toUpperCase())
  .pipe(z.string().regex(/^[A-Z][A-Z0-9_]*$/, "must be an identity prefix such as SELLER or WORKER_RESEARCH"));

const operatorSchema = z.object({
  id: slug,
  name: z.string().min(1),
  seller: identityPrefix,
  token: z.string().min(24, "must be at least 24 characters"),
});

/** An operator's rules for its agent (`CustomerRules`): every field optional, `{}` welcomes everyone. */
export const customerRulesSchema = z
  .object({
    maxRejects: z
      .object({ rejects: z.number().int().min(1).max(50), ofLast: z.number().int().min(1).max(50) })
      .strict()
      .refine((r) => r.rejects <= r.ofLast, "rejects must be at most ofLast")
      .optional(),
    newCustomerMaxCents: z.number().int().min(500).max(1_000_000).optional(),
    maxChargebacks: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const agentSchema = z.object({
  id: slug,
  name: z.string().min(1),
  description: z.string(),
  operatorId: slug.optional(),
  worker: identityPrefix.optional(),
  seller: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  priceCents: z.number().int().min(500),
  maxDurationSec: z.number().int().min(60).max(172_800),
  criteria: z.object({
    minChars: z.number().int().min(0),
    minSources: z.number().int().min(0),
    mustInclude: z.array(z.string()),
  }),
  operatorToken: z.string().min(24).optional(),
  stakeUsdc: baseUnits,
  customerRules: customerRulesSchema.optional(),
  service: slug.optional(),
  briefHint: z.string().min(1).max(300).optional(),
  needsLink: z.boolean().optional(),
});

const fail = (name: string, detail: string): never => {
  throw new Error(`${name}: ${detail}`);
};

/** A JSON array of `schema`; zod's messages name the path and rule, never the value. */
function parseArray<T extends z.ZodType>(name: string, raw: string, schema: T): z.infer<T>[] {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail(name, "not valid JSON");
  }
  const parsed = z.array(schema).safeParse(json);
  if (!parsed.success) {
    return fail(name, parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; "));
  }
  return parsed.data;
}

/** `CARD_OPERATORS`; unset means one operator, `default`, with the `CARD_SELLER` identity (default `SELLER`) and no token. */
function parseOperators(raw: string | undefined, legacySeller: string): OperatorConfig[] {
  if (raw === undefined) return [{ id: DEFAULT_OPERATOR_ID, name: "Default operator", seller: legacySeller }];
  const operators = parseArray("CARD_OPERATORS", raw, operatorSchema);
  const byId = new Map<string, OperatorConfig>();
  const bySeller = new Map<string, OperatorConfig>();
  for (const o of operators) {
    if (byId.has(o.id)) fail("CARD_OPERATORS", `duplicate operator id "${o.id}"`);
    // One seller identity is one stake: two operators on it would share their stake and their receivables' seller.
    const twin = bySeller.get(o.seller);
    if (twin) fail("CARD_OPERATORS", `operators ${twin.id} and ${o.id} name the same seller identity ${o.seller}`);
    byId.set(o.id, o);
    bySeller.set(o.seller, o);
  }
  return operators;
}

/**
 * `CARD_AGENTS`. Each agent belongs to an operator: with `CARD_OPERATORS` it must name one (`operatorId`), without it
 * it belongs to `default`. An agent without `worker` uses `CARD_WORKER` (default `WORKER_RESEARCH`).
 */
function parseAgents(raw: string | undefined, operators: OperatorConfig[], explicit: boolean, defaultWorker: string, file?: string): AgentOffer[] {
  const parsed = raw ? parseArray("CARD_AGENTS", raw, agentSchema) : [];
  if (file) {
    // CARD_AGENTS_FILE: more agents from a JSON file (a committed catalogue), after those of CARD_AGENTS.
    let text: string;
    try {
      text = readFileSync(resolve(file), "utf8");
    } catch {
      return fail("CARD_AGENTS_FILE", `cannot read ${file}`);
    }
    parsed.push(...parseArray("CARD_AGENTS_FILE", text, agentSchema));
  }
  const ids = new Set<string>();
  const known = new Set(operators.map((o) => o.id));
  const workerOwner = new Map<string, string>();
  return parsed.map((a) => {
    if (ids.has(a.id)) fail("CARD_AGENTS", `duplicate agent id "${a.id}"`);
    ids.add(a.id);
    if (explicit && a.operatorId === undefined) fail("CARD_AGENTS", `agent ${a.id} has no operatorId (CARD_OPERATORS is set)`);
    const operatorId = a.operatorId ?? DEFAULT_OPERATOR_ID;
    if (!known.has(operatorId)) {
      fail("CARD_AGENTS", `agent ${a.id} names operator "${operatorId}", which is not ${explicit ? "in CARD_OPERATORS" : "the only operator (default) without CARD_OPERATORS"}`);
    }
    const { operatorId: _o, worker, seller, operatorToken, ...rest } = a;
    // A worker's spend wallet and purchase lane belong to one operator: an operator never spends from another's worker.
    const effectiveWorker = worker ?? defaultWorker;
    const owner = workerOwner.get(effectiveWorker);
    if (owner !== undefined && owner !== operatorId) fail("CARD_AGENTS", `worker ${effectiveWorker} is named by agents of operators ${owner} and ${operatorId}; each operator needs its own worker`);
    workerOwner.set(effectiveWorker, operatorId);
    return {
      ...rest,
      operatorId,
      worker: effectiveWorker,
      ...(seller ? { seller: seller as Address } : {}),
      ...(operatorToken ? { operatorToken } : {}),
    };
  });
}

function corsOrigins(raw: string): string[] {
  const origins = raw.split(",").map((s) => s.trim()).filter(Boolean);
  for (const o of origins) {
    if (!/^https?:\/\/[^/\s?#]+$/.test(o)) fail("CARD_CORS_ORIGINS", `"${o}" is not an http(s) origin without a path (no wildcards)`);
  }
  return origins;
}

/** `url|token,url|token`: each signer's base URL and its own bearer token (at least 24 characters, never echoed). */
function signerList(env: Source, name: string, required = true): { url: string; token: string }[] {
  const raw = opt(env, name);
  if (!raw && !required) return [];
  if (!raw) return fail(name, "is required when CARD_STACK_FILE is set (a comma-separated list of url|token pairs)");
  const out = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair, i) => {
      const bar = pair.indexOf("|");
      if (bar < 0) return fail(name, `entry ${i + 1} is not url|token`);
      const url = pair.slice(0, bar).trim();
      const token = pair.slice(bar + 1).trim();
      if (!/^https?:\/\/[^\s|]+$/.test(url)) return fail(name, `entry ${i + 1} does not start with an http(s) URL`);
      if (token.length < 24) return fail(name, `entry ${i + 1}'s token is shorter than 24 characters`);
      return { url, token };
    });
  if (new Set(out.map((e) => e.url.replace(/\/+$/, ""))).size !== out.length) fail(name, "names one URL twice");
  return out;
}

function positiveInt(env: Source, name: string, fallback: number): number {
  const raw = opt(env, name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw))) fail(name, "must be a positive integer");
  return Number(raw);
}

/** Comma-separated secrets; the message never repeats a secret. */
function createKeys(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const keys = raw.split(",").map((k) => k.trim()).filter(Boolean);
  keys.forEach((k, i) => {
    if (k.length < 24) fail("CARD_CREATE_KEYS", `key ${i + 1} is shorter than 24 characters`);
  });
  return keys.length > 0 ? keys : undefined;
}

/** Whether the card stack record says it was deployed without verdicts (`parameters.verdictsRequired` false); an unreadable record says no. */
function stackRunsWithoutVerdicts(file: string): boolean {
  try {
    const record = JSON.parse(readFileSync(resolve(file), "utf8")) as { parameters?: { verdictsRequired?: unknown } };
    return record.parameters?.verdictsRequired === false;
  } catch {
    return false;
  }
}

export function loadCardConfig(env: Source): CardConfig {
  const port = Number(opt(env, "CARD_PORT") ?? 4050);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) fail("CARD_PORT", "must be a port number");
  const reserve = baseUnits.safeParse(opt(env, "CARD_RESERVE_USDC") ?? "0");
  if (!reserve.success) fail("CARD_RESERVE_USDC", "must be a non-negative integer in base units");
  const stripeSecretKey = opt(env, "STRIPE_SECRET_KEY");
  if (stripeSecretKey?.startsWith("sk_live_") && opt(env, "CARD_ALLOW_LIVE") !== "true") {
    fail("STRIPE_SECRET_KEY", "is a live key; set CARD_ALLOW_LIVE=true to use it");
  }
  const stripeWebhookSecret = opt(env, "STRIPE_WEBHOOK_SECRET");
  const dataFile = opt(env, "CARD_DATA_FILE") ?? "data/card.json";
  const dbFile = opt(env, "CARD_DB_FILE") ?? "data/card.db";
  if (resolve(dbFile) === resolve(dataFile) || basename(dbFile) === "reserve.json") {
    fail("CARD_DB_FILE", "must not be the legacy JSON job store (CARD_DATA_FILE) or its reserve.json");
  }
  const stakeVaultAddress = opt(env, "STAKE_VAULT_ADDRESS");
  if (stakeVaultAddress && !/^0x[0-9a-fA-F]{40}$/.test(stakeVaultAddress)) fail("STAKE_VAULT_ADDRESS", "must be a 0x-prefixed 20-byte address");
  const stackFile = opt(env, "CARD_STACK_FILE");
  if (stackFile && stakeVaultAddress) fail("CARD_STACK_FILE", "and STAKE_VAULT_ADDRESS are both set: governed mode uses the stack's StakeVaultV2; unset STAKE_VAULT_ADDRESS");
  if (stackFile && !opt(env, "CARD_STAKE_CONTROLLER")) fail("CARD_STAKE_CONTROLLER", "is required when CARD_STACK_FILE is set (the relayer account that signs every governed-mode transaction)");
  // A stack record deployed without verdicts needs no evaluators or arbiters (start-up confirms it on chain).
  const judged = stackFile ? !stackRunsWithoutVerdicts(stackFile) : true;
  const governed = stackFile
    ? { stackFile, signers: { attestors: signerList(env, "CARD_ATTESTOR_URLS"), evaluators: signerList(env, "CARD_EVALUATOR_URLS", judged), arbiters: signerList(env, "CARD_ARBITER_URLS", judged) } }
    : undefined;
  const keys = createKeys(opt(env, "CARD_CREATE_KEYS"));
  const adminToken = opt(env, "CARD_ADMIN_TOKEN");
  if (adminToken !== undefined && adminToken.length < 32) fail("CARD_ADMIN_TOKEN", "must be at least 32 characters");
  const hcsTopicId = opt(env, "CARD_HCS_TOPIC_ID");
  if (hcsTopicId !== undefined && !/^\d+\.\d+\.\d+$/.test(hcsTopicId)) fail("CARD_HCS_TOPIC_ID", "must be a Hedera topic id such as 0.0.12345");
  const explicitOperators = opt(env, "CARD_OPERATORS");
  const operators = parseOperators(explicitOperators, (opt(env, "CARD_SELLER") ?? "SELLER").toUpperCase());
  return {
    port,
    dbFile,
    dataFile,
    publicUrl: opt(env, "CARD_PUBLIC_URL") ?? "http://localhost:3000",
    corsOrigins: corsOrigins(opt(env, "CARD_CORS_ORIGINS") ?? "http://localhost:3000"),
    ...(stripeSecretKey ? { stripeSecretKey } : {}),
    ...(stripeWebhookSecret ? { stripeWebhookSecret } : {}),
    reserveUsdc: opt(env, "CARD_RESERVE_USDC") ?? "0",
    agents: parseAgents(opt(env, "CARD_AGENTS"), operators, explicitOperators !== undefined, (opt(env, "CARD_WORKER") ?? "WORKER_RESEARCH").toUpperCase(), opt(env, "CARD_AGENTS_FILE")),
    operators,
    ...(stakeVaultAddress ? { stakeVaultAddress: stakeVaultAddress as Address } : {}),
    ...(governed ? { governed } : {}),
    createRatePerMin: positiveInt(env, "CARD_CREATE_RATE_PER_MIN", 6),
    maxUnpaidPerClient: positiveInt(env, "CARD_MAX_UNPAID_PER_CLIENT", 5),
    trustProxy: opt(env, "CARD_TRUST_PROXY") === "true",
    ...(keys ? { createKeys: keys } : {}),
    ...(adminToken ? { adminToken } : {}),
    ...(hcsTopicId ? { hcsTopicId } : {}),
  };
}

/**
 * Settings of the three signer services, each from its own variables (`ATTESTOR_*`, `EVALUATOR_*`, `ARBITER_*`).
 * Every error names the variable and the rule, never the value: keys and tokens are never echoed.
 */
import { readFileSync, statSync } from "node:fs";
import { ADDRESSES_PATH } from "@casheth/shared";
import { getAddress, type Address, type Hex } from "viem";
import { DEFAULT_JUDGE_MODEL } from "../judge.js";
import { CARD_STACK_PATH } from "./stack.js";

type Source = Record<string, string | undefined>;

export type SignerRole = "attestor" | "evaluator" | "arbiter";

export const SIGNER_PREFIX = { attestor: "ATTESTOR", evaluator: "EVALUATOR", arbiter: "ARBITER" } as const satisfies Record<SignerRole, string>;
export const DEFAULT_SIGNER_PORTS = { attestor: 4061, evaluator: 4062, arbiter: 4063 } as const satisfies Record<SignerRole, number>;
export const MIN_SIGNER_TOKEN_CHARS = 24;

export type SignerBaseConfig = {
  port: number;
  /** The bearer token the service must send. */
  authToken: string;
  /** The signer's private key; it never leaves the process. */
  key: Hex;
  /** `CARD_STACK_FILE`: the card stack record. */
  stackFile: string;
  /** `deployments/testnet/addresses.json`: the live stack (the receivable registry). */
  addressesFile: string;
  rpcUrl: string;
  /** `<ROLE>_DATA_FILE`: the durable record of the signer's decisions (default: one file per role and address). */
  dataFile?: string;
};

export type AttestorConfig = SignerBaseConfig & {
  role: "attestor";
  /** `ATTESTOR_STRIPE_KEY`: the attestor's own Stripe key (ideally a restricted read-only key). */
  stripeKey: string;
  /** `CARD_GUARANTOR_ADDRESS`: the buyer of every card receivable (its id is derived from it). */
  guarantor: Address;
};

export type JudgeSignerConfig = SignerBaseConfig & {
  role: "evaluator" | "arbiter";
  /** `ANTHROPIC_API_KEY`: with it the signer also runs the LLM judge; without it only the deterministic checks. */
  anthropicApiKey?: string;
  /** `<ROLE>_MODEL`, default the service judge's model. */
  model: string;
};

export type SignerConfig = AttestorConfig | JudgeSignerConfig;

const fail = (name: string, detail: string): never => {
  throw new Error(`${name}: ${detail}`);
};

const opt = (env: Source, k: string) => {
  const v = env[k]?.trim();
  return v ? v : undefined;
};

const KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** `<P>_KEY` or `<P>_KEY_FILE` (a file holding the key), exactly one of them. */
/** A key file's text and its permission bits. */
export type KeyFileReader = (path: string) => { text: string; mode: number };

function signerKey(env: Source, prefix: string, readFile: KeyFileReader): Hex {
  const inline = opt(env, `${prefix}_KEY`);
  const file = opt(env, `${prefix}_KEY_FILE`);
  if (inline && file) fail(`${prefix}_KEY`, `set ${prefix}_KEY or ${prefix}_KEY_FILE, not both`);
  if (!inline && !file) fail(`${prefix}_KEY`, `set one of ${prefix}_KEY or ${prefix}_KEY_FILE`);
  let raw: string;
  if (inline) raw = inline;
  else {
    let read: { text: string; mode: number };
    try {
      read = readFile(file!);
    } catch {
      return fail(`${prefix}_KEY_FILE`, "cannot be read");
    }
    // A key others on the machine can read is not this signer's alone.
    if ((read.mode & 0o077) !== 0) fail(`${prefix}_KEY_FILE`, "is readable or writable by its group or others; chmod 600 it");
    raw = read.text.trim();
  }
  if (!KEY_RE.test(raw)) fail(inline ? `${prefix}_KEY` : `${prefix}_KEY_FILE`, "must hold a 32-byte hex private key");
  return (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
}

function port(env: Source, name: string, fallback: number): number {
  const raw = opt(env, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n <= 0 || n > 65_535) fail(name, "must be a port number");
  return n;
}

function rpcUrl(env: Source): string {
  const raw = opt(env, "HEDERA_JSON_RPC_URL") ?? fail("HEDERA_JSON_RPC_URL", "is required");
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
  } catch {
    fail("HEDERA_JSON_RPC_URL", "must be an http(s) URL");
  }
  return raw;
}

const readKeyFile: KeyFileReader = (path) => ({ mode: statSync(path).mode, text: readFileSync(path, "utf8") });

export function loadSignerConfig(role: "attestor", env: Source, readFile?: KeyFileReader): AttestorConfig;
export function loadSignerConfig(role: "evaluator" | "arbiter", env: Source, readFile?: KeyFileReader): JudgeSignerConfig;
export function loadSignerConfig(role: SignerRole, env: Source, readFile?: KeyFileReader): SignerConfig;
export function loadSignerConfig(role: SignerRole, env: Source, readFile: KeyFileReader = readKeyFile): SignerConfig {
  const p = SIGNER_PREFIX[role];
  const authToken = opt(env, `${p}_AUTH_TOKEN`) ?? fail(`${p}_AUTH_TOKEN`, "is required");
  if (authToken.length < MIN_SIGNER_TOKEN_CHARS) fail(`${p}_AUTH_TOKEN`, `must be at least ${MIN_SIGNER_TOKEN_CHARS} characters`);
  const base: SignerBaseConfig = {
    port: port(env, `${p}_PORT`, DEFAULT_SIGNER_PORTS[role]),
    authToken,
    key: signerKey(env, p, readFile),
    stackFile: opt(env, "CARD_STACK_FILE") ?? CARD_STACK_PATH,
    addressesFile: ADDRESSES_PATH,
    rpcUrl: rpcUrl(env),
  };
  const dataFile = opt(env, `${p}_DATA_FILE`);
  if (dataFile === ":memory:") fail(`${p}_DATA_FILE`, "must be a file: the record of decisions must be durable");
  if (dataFile) base.dataFile = dataFile;
  if (role === "attestor") {
    const stripeKey = opt(env, "ATTESTOR_STRIPE_KEY") ?? fail("ATTESTOR_STRIPE_KEY", "is required (the attestor's own Stripe key, ideally restricted read-only)");
    if (/^(sk|rk)_live_/.test(stripeKey) && opt(env, "CARD_ALLOW_LIVE") !== "true") fail("ATTESTOR_STRIPE_KEY", "is a live key; set CARD_ALLOW_LIVE=true to use it");
    const guarantor = opt(env, "CARD_GUARANTOR_ADDRESS") ?? fail("CARD_GUARANTOR_ADDRESS", "is required");
    if (!ADDRESS_RE.test(guarantor)) fail("CARD_GUARANTOR_ADDRESS", "must be a 0x-prefixed 20-byte address");
    return { role, ...base, stripeKey, guarantor: getAddress(guarantor) };
  }
  const anthropicApiKey = opt(env, "ANTHROPIC_API_KEY");
  return { role, ...base, ...(anthropicApiKey ? { anthropicApiKey } : {}), model: opt(env, `${p}_MODEL`) ?? DEFAULT_JUDGE_MODEL };
}

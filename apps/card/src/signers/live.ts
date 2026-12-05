/**
 * Starts one signer service with its own key and its own connections: `node main.ts attestor|evaluator|arbiter`
 * (`pnpm card:attestor`, `card:evaluator`, `card:arbiter`). It reads its settings, the card stack record and the live
 * addresses, checks that the RPC is on the record's chain, warns when its address is not in its on-chain signer set,
 * and serves until SIGINT or SIGTERM. It shares code with the card service but no state.
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseEnv } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { loadAddresses } from "@casheth/shared";
import type express from "express";
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { anthropicJudge } from "../judge.js";
import { createArbiterApp } from "./arbiter.js";
import { createAttestorApp } from "./attestor.js";
import { SIGNER_SET_READ_ABI, liveHolds, liveReceivables, liveVerdicts } from "./chain.js";
import { SIGNER_PREFIX, loadSignerConfig, type SignerRole } from "./config.js";
import { DecisionStore } from "./decisions.js";
import { createEvaluatorApp } from "./evaluator.js";
import type { SignerLog } from "./http.js";
import { loadCardStack } from "./stack.js";
import { liveStripeReader } from "./stripeReader.js";

type Source = Record<string, string | undefined>;

/** An error's short form (viem's `shortMessage`, else its name): never a full message, which may name the RPC URL. */
export function shortError(err: unknown): string {
  const e = err as { shortMessage?: unknown; name?: unknown } | null;
  return typeof e?.shortMessage === "string" ? e.shortMessage : typeof e?.name === "string" ? e.name : "error";
}

/** The private keys a signer env file may hold inline. */
const INLINE_KEYS = ["ATTESTOR_KEY", "EVALUATOR_KEY", "ARBITER_KEY"] as const;

/** Adds the `.env` text's variables that `env` does not hold yet (the process environment wins). */
export function mergeEnvFile(env: Source, text: string): void {
  for (const [k, v] of Object.entries(parseEnv(text))) if (env[k] === undefined) env[k] = v;
}

export function assertChainId(actual: number, expected: number): void {
  if (actual !== expected) throw new Error(`the RPC is on chain ${actual}, but the card stack record is for chain ${expected}`);
}

/** The start-up warning about the signer's membership in its on-chain set (`true` member, `false` not, an Error unread). */
export function signerSetWarning(signer: Address, set: Address, member: boolean | Error): string | undefined {
  if (member === true) return undefined;
  // Only the error's short form: a full viem message names the RPC URL, which can carry an API key.
  if (member instanceof Error) return `cannot check that ${signer} is in the signer set ${set}: ${shortError(member)}`;
  return `${signer} is not a signer of ${set}: its signatures will not count until the council adds it`;
}

export function signerLogLine(role: string, line: string, fields?: Record<string, unknown>): string {
  if (!fields) return `[${role}] ${line}`;
  return `[${role}] ${line} ${JSON.stringify(fields, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))}`;
}

const RPC_TIMEOUT_MS = 30_000;

/**
 * The signer's decision file, anchored so a restart from another directory finds the same record: `<ROLE>_DATA_FILE`
 * as an absolute path, or resolved against the directory of `SIGNER_ENV_FILE`; by default `<role>-<address>.db`
 * beside that env file (one per signer). Without an env file the path must be absolute.
 */
export function dataFileFor(role: SignerRole, address: Address, env: Source, dataFile?: string): string {
  const name = `${SIGNER_PREFIX[role]}_DATA_FILE`;
  if (dataFile && isAbsolute(dataFile)) return dataFile;
  const envFile = env.SIGNER_ENV_FILE?.trim();
  if (!envFile) {
    throw new Error(`${name}: set it to an absolute path, or use SIGNER_ENV_FILE (the record is then kept beside that file)`);
  }
  return resolve(dirname(resolve(envFile)), dataFile ?? `${role}-${address.toLowerCase()}.db`);
}

export async function startSigner(role: SignerRole, env: Source, log: SignerLog): Promise<{ app: express.Express; port: number; host: string }> {
  const cfg = loadSignerConfig(role, env);
  const stack = loadCardStack(cfg.stackFile);
  const { receivableRegistry } = loadAddresses(cfg.addressesFile);
  if (!receivableRegistry) throw new Error(`${cfg.addressesFile} has no receivableRegistry`);
  const account = privateKeyToAccount(cfg.key);
  const dataFile = dataFileFor(role, account.address, env, cfg.dataFile);
  const client = createPublicClient({ transport: http(cfg.rpcUrl, { timeout: RPC_TIMEOUT_MS, retryCount: 3 }) }) as PublicClient;
  let chainId: number;
  try {
    chainId = await client.getChainId();
  } catch (err) {
    // A full viem error names the RPC URL, which can carry an API key: only its short form is shown.
    throw new Error(`the RPC cannot be reached: ${shortError(err)}`);
  }
  assertChainId(chainId, stack.chainId);
  const set = { attestor: stack.attestors, evaluator: stack.evaluators, arbiter: stack.arbiters }[role];
  const member = await client.readContract({ address: set, abi: SIGNER_SET_READ_ABI, functionName: "isSigner", args: [account.address] }).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
  const warning = signerSetWarning(account.address, set, member);
  if (warning) log(warning);

  const receivables = liveReceivables(client, receivableRegistry);
  const decisions = DecisionStore.open(dataFile);
  log(`decision record ${dataFile}: ${decisions.count()} decisions`);
  let app: express.Express;
  if (cfg.role === "attestor") {
    app = createAttestorApp({ account, authToken: cfg.authToken, stripe: liveStripeReader({ key: cfg.stripeKey }), receivables, holds: liveHolds(client, stack.holdAttestor), decisions, guarantor: cfg.guarantor, stack, log });
  } else {
    const judge = cfg.anthropicApiKey ? anthropicJudge({ model: cfg.model, client: new Anthropic({ apiKey: cfg.anthropicApiKey }) }) : undefined;
    if (!judge) log("ANTHROPIC_API_KEY is not set: deliverables are judged by the deterministic checks only");
    const deps = { account, authToken: cfg.authToken, receivables, stack, decisions, log, ...(judge ? { judge } : {}) };
    app = cfg.role === "evaluator" ? createEvaluatorApp(deps) : createArbiterApp({ ...deps, verdicts: liveVerdicts(client, stack.verdictRegistry) });
  }
  log(`signer ${account.address}, chain ${stack.chainId}, set ${set}`);
  const host = env.HOST?.trim() || "127.0.0.1";
  return { app, port: cfg.port, host };
}

/**
 * The signer's environment: the process environment plus, when `SIGNER_ENV_FILE` names one, its own env file (the
 * environment wins). It never reads the card service's `.env`: the service is what the signers check, so it must not
 * hold their keys.
 */
export function loadSignerEnv(env: Source = process.env): Source {
  const file = env.SIGNER_ENV_FILE?.trim();
  if (!file) return env;
  let text: string;
  let mode: number;
  try {
    text = readFileSync(file, "utf8");
    mode = statSync(file).mode;
  } catch {
    throw new Error(`SIGNER_ENV_FILE: ${file} cannot be read`);
  }
  // An inline key is as secret as a key file: the same owner-only rule.
  const inline = INLINE_KEYS.filter((k) => Object.hasOwn(parseEnv(text), k));
  if (inline.length > 0 && (mode & 0o077) !== 0) {
    throw new Error(`SIGNER_ENV_FILE: ${file} holds ${inline.join(", ")} but its group or others can read or write it; chmod 600 it`);
  }
  mergeEnvFile(env, text);
  return env;
}

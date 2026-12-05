/**
 * Starts one signer service with its own key and its own connections: `node main.ts attestor|evaluator|arbiter`
 * (`pnpm card:attestor`, `card:evaluator`, `card:arbiter`). It reads its settings, the card stack record and the live
 * addresses, checks that the RPC is on the record's chain, warns when its address is not in its on-chain signer set,
 * and serves until SIGINT or SIGTERM. It shares code with the card service but no state.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
import { loadSignerConfig, type SignerRole } from "./config.js";
import { DecisionStore } from "./decisions.js";
import { createEvaluatorApp } from "./evaluator.js";
import type { SignerLog } from "./http.js";
import { loadCardStack } from "./stack.js";
import { liveStripeReader } from "./stripeReader.js";

type Source = Record<string, string | undefined>;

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
  if (member instanceof Error) return `cannot check that ${signer} is in the signer set ${set}: ${(member as { shortMessage?: string }).shortMessage ?? member.name}`;
  return `${signer} is not a signer of ${set}: its signatures will not count until the council adds it`;
}

export function signerLogLine(role: string, line: string, fields?: Record<string, unknown>): string {
  if (!fields) return `[${role}] ${line}`;
  return `[${role}] ${line} ${JSON.stringify(fields, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))}`;
}

const RPC_TIMEOUT_MS = 30_000;

/** The default decision file: one per role and signer address, so two signers never share a record. */
export function defaultDataFile(role: SignerRole, address: Address): string {
  return resolve("data", "signers", `${role}-${address.toLowerCase()}.db`);
}

export async function startSigner(role: SignerRole, env: Source, log: SignerLog): Promise<{ app: express.Express; port: number; host: string }> {
  const cfg = loadSignerConfig(role, env);
  const stack = loadCardStack(cfg.stackFile);
  const { receivableRegistry } = loadAddresses(cfg.addressesFile);
  if (!receivableRegistry) throw new Error(`${cfg.addressesFile} has no receivableRegistry`);
  const client = createPublicClient({ transport: http(cfg.rpcUrl, { timeout: RPC_TIMEOUT_MS, retryCount: 3 }) }) as PublicClient;
  assertChainId(await client.getChainId(), stack.chainId);
  const account = privateKeyToAccount(cfg.key);
  const set = { attestor: stack.attestors, evaluator: stack.evaluators, arbiter: stack.arbiters }[role];
  const member = await client.readContract({ address: set, abi: SIGNER_SET_READ_ABI, functionName: "isSigner", args: [account.address] }).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
  const warning = signerSetWarning(account.address, set, member);
  if (warning) log(warning);

  const receivables = liveReceivables(client, receivableRegistry);
  const dataFile = cfg.dataFile ?? defaultDataFile(role, account.address);
  const decisions = DecisionStore.open(dataFile);
  let app: express.Express;
  if (cfg.role === "attestor") {
    app = createAttestorApp({ account, authToken: cfg.authToken, stripe: liveStripeReader({ key: cfg.stripeKey }), receivables, holds: liveHolds(client, stack.holdAttestor), decisions, guarantor: cfg.guarantor, stack, log });
  } else {
    const judge = cfg.anthropicApiKey ? anthropicJudge({ model: cfg.model, client: new Anthropic({ apiKey: cfg.anthropicApiKey }) }) : undefined;
    if (!judge) log("ANTHROPIC_API_KEY is not set: deliverables are judged by the deterministic checks only");
    const deps = { account, authToken: cfg.authToken, receivables, stack, decisions, log, ...(judge ? { judge } : {}) };
    app = cfg.role === "evaluator" ? createEvaluatorApp(deps) : createArbiterApp({ ...deps, verdicts: liveVerdicts(client, stack.verdictRegistry) });
  }
  log(`signer ${account.address}, chain ${stack.chainId}, set ${set}, decisions ${dataFile}`);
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
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error(`SIGNER_ENV_FILE: ${file} cannot be read`);
  }
  mergeEnvFile(env, text);
  return env;
}

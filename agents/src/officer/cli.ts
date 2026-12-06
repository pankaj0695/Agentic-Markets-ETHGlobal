/**
 * `pnpm officer [--once] [--watch 60] [--dry-run]` (root) / `pnpm -F @credeth/agents officer ...`.
 * Acts for `OFFICER_ACCOUNT` (default lenderA) with that lender's `.env.accounts` key; `--dry-run` observes, proposes
 * and applies the policy, prints the decision, and executes and records nothing.
 */
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { usdcString, type Verdict } from "@credeth/engine";
import { evmClients, hieroClient, publishProfile } from "@credeth/hedera";
import type { Env } from "@credeth/shared";
import type { Account, Address, Chain, Hex, Transport, WalletClient } from "viem";
import { mandateHashFor } from "../demoAccount.js";
import { createModel, selectProvider } from "../llm/provider.js";
import { AgentClient } from "../mcpClient.js";
import { walletCallSender } from "../sendCalls.js";
import type { DataPort, TreasuryPort } from "./execute.js";
import { ensureOfficerIdentity } from "./identity.js";
import { accountPrefix, intervalOf, loadCheckedMandate, stressBpsOf } from "./mandate.js";
import { observe, readApi } from "./observe.js";
import { runCycle, watch, type CycleDeps } from "./run.js";
import { fileState } from "./state.js";
import type { CycleResult } from "./types.js";

export const USAGE = `usage: pnpm officer [--once] [--watch <seconds>] [--dry-run]
  --once            run one cycle now (default), even without new signals
  --watch <sec>     run a cycle every <sec> seconds (default OFFICER_INTERVAL_SEC or 60) until Ctrl-C
  --dry-run         observe, propose and check only: nothing is executed or recorded
env: OFFICER_ACCOUNT (default lenderA), OFFICER_* mandate, CREDETH_LLM_PROVIDER, MCP_RESOURCE_URL,
     OFFICER_DATA_URL (x402 price feed), TOPUP_ADDRESS / TREASURY_OFFICER_KEY (governed treasury)`;

export type OfficerArgs = { mode: "once" | "watch"; intervalSec?: number; dryRun: boolean; help: boolean };

export function parseOfficerArgs(argv: string[]): OfficerArgs {
  const { values } = parseArgs({
    args: argv.filter((arg, i) => !(arg === "--" && i === argv.indexOf("--"))),
    options: { once: { type: "boolean" }, watch: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } },
  });
  if (values.once && values.watch !== undefined) throw new Error("--once and --watch are exclusive");
  let intervalSec: number | undefined;
  if (values.watch !== undefined) {
    intervalSec = Number(values.watch);
    if (!Number.isInteger(intervalSec) || intervalSec < 5) throw new Error("--watch takes a whole number of seconds (at least 5)");
  }
  return { mode: values.watch !== undefined ? "watch" : "once", ...(intervalSec ? { intervalSec } : {}), dryRun: Boolean(values["dry-run"]), help: Boolean(values.help) };
}

const verdictLine = (v: Verdict): string => {
  const a = v.action;
  const amount = a.kind === "ship_credit" ? ` ${usdcString(a.creditUsdc)} USDC ${a.slabs.join("+")}` : a.kind === "request_topup" ? ` ${usdcString(a.amountUsdc)} USDC` : "";
  return `  ${v.ok ? "ALLOWED " : "REJECTED"} ${a.kind}${amount}${v.ok ? (v.route ? ` [${v.route}]` : "") : `: ${v.reason}`}\n           why: ${a.rationale}`;
};

/** Human-readable decision for the terminal. */
export function formatCycle(r: CycleResult): string {
  if (r.skipped) return `cycle ${r.cycleId}: skipped (${r.skipped})`;
  return [
    `cycle ${r.cycleId}`,
    `signals (${r.signals.length}):`,
    ...r.signals.map((s) => `  - ${s.kind}: ${s.detail}`),
    `proposals and policy verdicts:`,
    ...r.verdicts.map(verdictLine),
    ...r.dropped.map((d) => `  DROPPED  ${d.reason}`),
    ...(r.executed.length ? ["executed:", ...r.executed.map((e) => `  ${e.kind}: ${e.error ? `FAILED ${e.error}` : (e.hashscan ?? e.ref ?? "done")}`)] : []),
    ...(r.recorded ? [`recorded: event seq ${r.recorded.seq}, HCS seq ${r.recorded.hcsSequence ?? "-"}, rationale ${r.recorded.rationaleHash}`] : []),
  ].join("\n");
}

const repoPath = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

export type Ports = { data?: DataPort; treasury?: TreasuryPort };

/** Wires the live officer for `OFFICER_ACCOUNT`; `ports` adds the x402 data buyer and the treasury when configured. */
export async function liveDeps(env: Env, ports: Ports = {}, log: (line: string) => void = console.log) {
  const raw = env as unknown as Record<string, string | undefined>;
  const account = accountPrefix(raw.OFFICER_ACCOUNT ?? "lenderA");
  const key = raw[`${account}_KEY`] as Hex | undefined;
  const uaid = raw[`${account}_UAID`];
  const evm = raw[`${account}_EVM`] as Address | undefined;
  const accountId = raw[`${account}_ID`];
  if (!key || !uaid || !evm || !accountId) throw new Error(`${account}_KEY, _UAID, _EVM and _ID are required (they live in .env.accounts)`);
  const mcpUrl = raw.MCP_RESOURCE_URL ?? "http://localhost:4030/mcp";
  const client = AgentClient.connect({ agentKey: key, uaid, role: "lender", mandateHash: mandateHashFor(account), mcpUrl });
  const mandate = await loadCheckedMandate(raw);
  const stressBps = stressBpsOf(raw);
  const read = readApi(mcpUrl);
  const wallet = evmClients(env, key).wallet as WalletClient<Transport, Chain, Account>;
  const deps: CycleDeps = {
    client,
    send: walletCallSender(wallet),
    ...ports,
    observe: (state) => observe({ client, read, mandate, state, stressBps }),
    model: async () => createModel(await selectProvider(raw)),
    mandate,
    state: fileState(repoPath(`agents/data/officer-${account}.json`)),
    stressBps,
    now: () => Math.floor(Date.now() / 1000),
    log,
  };
  const ensureIdentity = async () => {
    const topicId = raw.HCS_AUDIT_TOPIC_ID;
    if (!topicId) return log("HCS_AUDIT_TOPIC_ID not set: officer identity not published");
    const hiero = hieroClient(env);
    try {
      const { identity, published } = await ensureOfficerIdentity({
        file: repoPath("deployments/testnet/officer.json"),
        account,
        accountId,
        evmAddress: evm,
        publish: (profile) => publishProfile(hiero, topicId, profile),
      });
      log(`officer identity ${identity.uaid} (${published ? `published, HCS seq ${identity.hcsSequence}` : "already published"})`);
    } finally {
      hiero.close();
    }
  };
  return { deps, client, account, intervalSec: intervalOf(raw), ensureIdentity };
}

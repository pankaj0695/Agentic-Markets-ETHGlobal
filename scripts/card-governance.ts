/**
 * `pnpm card:gov`: owner changes of the card stack go through the Council and the Timelock. This CLI builds, signs
 * and sends them; the pure builders live in `packages/shared/src/cardGovernance.ts` (unit-tested, no network).
 *
 *   pnpm card:gov propose <target> <signature> <args...> [--out FILE] [--salt HEX] [--nonce N] [--delay S] [--ttl S]
 *       <target>: an address or a name in the stack record (holdAttestor, settlementVault, stakeVaultV2, ...).
 *       Prints the timelock `schedule` call wrapped in a Council `Call` (nonce, deadline), its EIP-712 digest, and the
 *       later `execute` call (the next nonce); writes both to FILE (default card-gov-<nonce>.json).
 *   pnpm card:gov sign <file> --key-env NAME [--stage cancel]
 *                                                adds one member's signature over the schedule and execute calls, or
 *                                                with --stage cancel over the cancel call only (the key is read from
 *                                                the environment variable NAME and never printed)
 *   pnpm card:gov send <file> --key-env NAME     checks the quorum locally, sends Council.execute(schedule); NAME is
 *                                                the submitting account (anyone; it pays the gas)
 *   pnpm card:gov execute <file> --key-env NAME  once the timelock's delay has passed, the same for its execute call
 *   pnpm card:gov cancel <file>                  adds a Council call to `timelock.cancel(operation id)` at the
 *                                                Council's next nonce (members then sign the file again)
 *   pnpm card:gov cancel <file> --key-env NAME   sends that cancel call once a quorum signed it
 *   pnpm card:gov status                         members, threshold, nonce, timelock delay, pending operations
 *
 * Every command that reads a proposal checks it against itself (the calls must be exactly the timelock calls for the
 * stated action) and against the stack record (chain, Council, timelock), decodes the action against the target
 * contract's own ABI (`CARD_STACK_ABIS`: an unknown target, an unknown selector or a stated signature other than the
 * ABI's is refused, so a 4-byte collision cannot show one function while another runs), and prints what will actually
 * execute before it signs or sends. `propose` applies the same check, so it cannot write such a file.
 *
 * Common: --stack FILE (default deployments/testnet/card-stack.json), --env-file FILE (extra env file to load),
 * --gas N (send/execute; default 3,000,000: Hedera's estimate is unreliable). Reads go to HEDERA_JSON_RPC_URL and,
 * for pending operations, the mirror node.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { mirrorContractLogs } from "@casheth/aqua";
import { evmClients } from "@casheth/hedera";
import {
  CARD_STACK_ABIS,
  CouncilAbi,
  TimelockControllerAbi,
  buildCancel,
  buildProposal,
  callOf,
  checkAgainstStack,
  describeProposal,
  hashscan,
  loadEnv,
  proposalFromJson,
  quorumSignatures,
  signProposal,
  type Env,
  type Proposal,
} from "@casheth/shared";
import { decodeEventLog, encodeEventTopics, getAddress, isAddress, keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const DEFAULT_STACK = "deployments/testnet/card-stack.json";
const DEFAULT_GAS = 3_000_000n;
const DEFAULT_TTL = 86_400;
const OPERATION_STATES = ["Unset", "Waiting", "Ready", "Done"] as const;

type Flags = Record<string, string>;

function parseCommandLine(argv: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      flags[a.slice(2)] = v;
      i++;
    } else positional.push(a);
  }
  return { positional, flags };
}

function stackOf(flags: Flags): { chainId: number; addresses: Record<string, Address> } {
  const raw = JSON.parse(readFileSync(resolve(flags.stack ?? DEFAULT_STACK), "utf8")) as { chainId?: number; addresses?: Record<string, string> };
  if (!raw.addresses?.council || !raw.addresses.timelock || !raw.chainId) throw new Error(`${flags.stack ?? DEFAULT_STACK} is not a card stack record (chainId, addresses.council, addresses.timelock)`);
  return { chainId: raw.chainId, addresses: Object.fromEntries(Object.entries(raw.addresses).map(([k, v]) => [k, getAddress(v)])) };
}

function env(flags: Flags): Env {
  if (flags["env-file"]) process.loadEnvFile(resolve(flags["env-file"]));
  return loadEnv();
}

/** A private key from the named environment variable; the value is never printed. */
function keyFrom(flags: Flags): Hex {
  const name = flags["key-env"];
  if (!name) throw new Error("--key-env NAME is required (the environment variable that holds the key)");
  const raw = process.env[name]?.trim();
  if (!raw) throw new Error(`the environment variable ${name} is not set`);
  const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`the environment variable ${name} does not hold a 32-byte hex key`);
  return key;
}

/** The target's name in the stack record and its ABI (`CARD_STACK_ABIS`), or undefined for a contract outside the stack. */
function abiOf(stack: ReturnType<typeof stackOf>, target: Address) {
  const name = Object.entries(stack.addresses).find(([, address]) => address.toLowerCase() === target.toLowerCase())?.[0];
  return name ? CARD_STACK_ABIS[name] : undefined;
}

/** Checks a proposal against the stack record and its target's ABI, and prints what it will actually do. */
function show(p: Proposal, stack: ReturnType<typeof stackOf>): void {
  checkAgainstStack(p, { chainId: stack.chainId, council: stack.addresses.council!, timelock: stack.addresses.timelock! });
  const names = Object.fromEntries(Object.entries(stack.addresses).map(([name, address]) => [address, name]));
  for (const line of describeProposal(p, names, abiOf(stack, p.action.target))) console.log(line);
}

/** Reads a proposal, checks it against itself, the stack record and its target's ABI, and prints what it will actually do. */
function readProposal(file: string, flags: Flags): Proposal {
  const p = proposalFromJson(JSON.parse(readFileSync(resolve(file), "utf8")));
  show(p, stackOf(flags));
  return p;
}
const writeProposal = (file: string, p: Proposal) => writeFileSync(resolve(file), `${JSON.stringify(p, null, 2)}\n`);

async function councilState(e: Env, council: Address) {
  const pc = evmClients(e).public;
  const read = <T,>(functionName: string) => pc.readContract({ address: council, abi: CouncilAbi, functionName } as never) as Promise<T>;
  const [members, threshold, nonce] = await Promise.all([read<Address[]>("members"), read<number>("threshold"), read<bigint>("nonce")]);
  return { members, threshold: Number(threshold), nonce };
}

async function propose(positional: string[], flags: Flags): Promise<void> {
  const [targetName, signature, ...args] = positional;
  if (!targetName || !signature) throw new Error("usage: propose <target> <signature> <args...>");
  const stack = stackOf(flags);
  const target = isAddress(targetName, { strict: false }) ? getAddress(targetName) : stack.addresses[targetName];
  if (!target) throw new Error(`unknown target ${targetName}: give an address or one of ${Object.keys(stack.addresses).join(", ")}`);
  const e = env(flags);
  const pc = evmClients(e).public;
  const nonce = flags.nonce !== undefined ? BigInt(flags.nonce) : (await councilState(e, stack.addresses.council!)).nonce;
  const delay = flags.delay !== undefined ? BigInt(flags.delay) : await pc.readContract({ address: stack.addresses.timelock!, abi: TimelockControllerAbi, functionName: "getMinDelay" });
  const salt = (flags.salt ?? `0x${randomBytes(32).toString("hex")}`) as Hex;
  const p = buildProposal({
    chainId: stack.chainId,
    council: stack.addresses.council!,
    timelock: stack.addresses.timelock!,
    target,
    signature,
    args,
    nonce,
    delay,
    salt,
    now: Math.floor(Date.now() / 1000),
    ttlSec: flags.ttl !== undefined ? Number(flags.ttl) : DEFAULT_TTL,
  });
  const file = flags.out ?? `card-gov-${nonce}.json`;
  if (existsSync(resolve(file)) && flags.force !== "true") throw new Error(`${file} exists (it may hold signatures): choose another --out, or pass --force true`);
  show(p, stack); // refuses a target outside the stack, an unknown selector or a signature other than the ABI's
  writeProposal(file, p);
  console.log(`written to  ${file}; members sign it with: pnpm card:gov sign ${file} --key-env <NAME>`);
}

async function sign(positional: string[], flags: Flags): Promise<void> {
  const file = positional[0];
  if (!file) throw new Error("usage: sign <file> --key-env NAME");
  if (flags["env-file"]) process.loadEnvFile(resolve(flags["env-file"]));
  try {
    loadEnv(); // loads .env and .env.accounts into process.env; a validation failure does not matter here
  } catch {
    // only the key variable is needed
  }
  const account = privateKeyToAccount(keyFrom(flags));
  const stage = flags.stage ?? "proposal";
  if (stage !== "proposal" && stage !== "cancel") throw new Error("--stage must be cancel (or left out for the schedule and execute calls)");
  const p = readProposal(file, flags);
  if (stage === "cancel" && !p.cancel) throw new Error(`${file} has no cancel call: run pnpm card:gov cancel ${file} first`);
  const signed = await signProposal(p, account, stage === "cancel" ? ["cancel"] : ["schedule", "execute"]);
  writeProposal(file, signed);
  console.log(`${account.address} signed the ${stage === "cancel" ? "cancel call" : "schedule and execute calls"} of ${file} (schedule: ${signed.schedule.signatures.length}, execute: ${signed.execute.signatures.length}${signed.cancel ? `, cancel: ${signed.cancel.signatures.length}` : ""} signatures)`);
}

async function send(positional: string[], flags: Flags, stage: "schedule" | "execute" | "cancel"): Promise<void> {
  const file = positional[0];
  if (!file) throw new Error(`usage: ${stage === "schedule" ? "send" : stage} <file> --key-env NAME`);
  const p = readProposal(file, flags);
  const e = env(flags);
  const key = keyFrom(flags);
  const { public: pc, wallet } = evmClients(e, key);
  const chainId = await pc.getChainId();
  if (chainId !== p.chainId) throw new Error(`the proposal is for chain ${p.chainId}, the RPC serves ${chainId}`);
  const call = p[stage];
  if (!call) throw new Error(`the proposal has no ${stage} call: run pnpm card:gov cancel ${file} first`);
  if (call.tx) throw new Error(`the ${stage} call was already sent: ${call.tx}`);
  const { members, threshold, nonce } = await councilState(e, p.council);
  if (BigInt(call.nonce) < nonce) {
    // A send whose receipt was lost may have landed: the Council's Executed event for this nonce tells.
    const landed = await executedAt(e, p.council, BigInt(call.nonce));
    if (landed && landed.dataHash.toLowerCase() === keccak256(call.data).toLowerCase()) {
      call.tx = landed.tx;
      writeProposal(file, p);
      console.log(`the ${stage} call already ran: ${hashscan.tx(landed.tx)}`);
      return;
    }
  }
  if (BigInt(call.nonce) !== nonce) throw new Error(`the ${stage} call carries Council nonce ${call.nonce}, the Council is at ${nonce}: another call ran in between, propose again`);
  if (Math.floor(Date.now() / 1000) > call.deadline) throw new Error(`the ${stage} call expired at ${call.deadline}: propose again`);
  if (stage === "execute") {
    const state = Number(await pc.readContract({ address: p.timelock, abi: TimelockControllerAbi, functionName: "getOperationState", args: [p.operation.id] }));
    if (state !== 2) throw new Error(`timelock operation ${p.operation.id} is ${OPERATION_STATES[state] ?? state}, not Ready${state === 1 ? " (its delay has not passed)" : ""}`);
  }
  if (stage === "cancel") {
    const state = Number(await pc.readContract({ address: p.timelock, abi: TimelockControllerAbi, functionName: "getOperationState", args: [p.operation.id] }));
    if (state !== 1 && state !== 2) throw new Error(`timelock operation ${p.operation.id} is ${OPERATION_STATES[state] ?? state}: only a pending operation can be cancelled`);
  }
  const q = await quorumSignatures(call.digest, call.signatures, members, threshold);
  const c = callOf(call);
  const args = [c.target, c.value, c.data, c.nonce, BigInt(c.deadline), q.signatures] as const;
  const gas = flags.gas !== undefined ? BigInt(flags.gas) : DEFAULT_GAS;
  await pc.simulateContract({ account: wallet!.account!, address: p.council, abi: CouncilAbi, functionName: "execute", args, gas });
  const hash = await wallet!.writeContract({ account: wallet!.account!, chain: wallet!.chain, address: p.council, abi: CouncilAbi, functionName: "execute", args, gas });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  console.log(`Council.execute (${stage}) ${receipt.status}: ${hashscan.tx(hash)} (signers ${q.signers.join(", ")})`);
  if (receipt.status !== "success") {
    process.exitCode = 1;
    return;
  }
  // Recorded only once it succeeded, so a reverted send can be retried without editing the file.
  call.tx = hash;
  writeProposal(file, p);
  if (stage === "schedule") console.log(`after ${p.operation.delay} s: pnpm card:gov execute ${file} --key-env <NAME>`);
}

/** `cancel <file>`: adds the cancel call (no key), or sends it (`--key-env`). */
async function cancel(positional: string[], flags: Flags): Promise<void> {
  const file = positional[0];
  if (!file) throw new Error("usage: cancel <file> [--key-env NAME]");
  if (flags["key-env"]) return send(positional, flags, "cancel");
  const p = readProposal(file, flags);
  if (p.cancel) throw new Error(`${file} already has a cancel call (nonce ${p.cancel.nonce}); members sign it with --stage cancel, then: pnpm card:gov cancel ${file} --key-env <NAME>`);
  const e = env(flags);
  // Only a scheduled, pending operation can be cancelled: building one earlier would take the schedule call's own nonce.
  const state = Number(await evmClients(e).public.readContract({ address: p.timelock, abi: TimelockControllerAbi, functionName: "getOperationState", args: [p.operation.id] }));
  if (state !== 1 && state !== 2) throw new Error(`timelock operation ${p.operation.id} is ${OPERATION_STATES[state] ?? state}: only a scheduled, pending operation can be cancelled`);
  const { nonce } = await councilState(e, p.council);
  const out = buildCancel(p, { nonce, now: Math.floor(Date.now() / 1000), ttlSec: flags.ttl !== undefined ? Number(flags.ttl) : DEFAULT_TTL });
  writeProposal(file, out);
  console.log(`cancel    Council nonce ${out.cancel!.nonce} (the Council's next), deadline ${out.cancel!.deadline}, digest ${out.cancel!.digest}`);
  console.log(`members sign only this call: pnpm card:gov sign ${file} --stage cancel --key-env <NAME>`);
}

/** The mirror node's GET for a path (relative to `/api/v1`) or a full URL. */
function mirrorGetter(e: Env) {
  return async <T,>(path: string): Promise<T> => {
    const base = e.HEDERA_MIRROR_NODE_URL.replace(/\/+$/, "").replace(/\/api\/v1$/, "");
    const res = await fetch(path.startsWith("http") ? path : `${base}${path.startsWith("/api/v1") ? "" : "/api/v1"}${path}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`mirror node ${res.status}`);
    return (await res.json()) as T;
  };
}

/** The Council's `Executed` event for `nonce` (mirror node), if any: its data hash and transaction. */
async function executedAt(e: Env, council: Address, nonce: bigint): Promise<{ dataHash: Hex; tx: Hex } | undefined> {
  const topic0 = encodeEventTopics({ abi: CouncilAbi, eventName: "Executed" })[0]!;
  const topic1 = `0x${nonce.toString(16).padStart(64, "0")}`;
  const r = await mirrorGetter(e)<{ logs: { data: Hex; topics: Hex[]; transaction_hash: Hex }[] }>(`/contracts/${council}/results/logs?topic0=${topic0}&topic1=${topic1}&limit=1`);
  const log = r.logs[0];
  if (!log) return undefined;
  const { args } = decodeEventLog({ abi: CouncilAbi, eventName: "Executed", data: log.data, topics: log.topics as [Hex, ...Hex[]] });
  return { dataHash: args.dataHash, tx: log.transaction_hash };
}

async function status(flags: Flags): Promise<void> {
  const stack = stackOf(flags);
  const e = env(flags);
  const pc = evmClients(e).public;
  const council = stack.addresses.council!;
  const timelock = stack.addresses.timelock!;
  const { members, threshold, nonce } = await councilState(e, council);
  const delay = await pc.readContract({ address: timelock, abi: TimelockControllerAbi, functionName: "getMinDelay" });
  console.log(`council   ${council}: ${threshold} of ${members.length} (${members.join(", ")}), next nonce ${nonce}`);
  console.log(`timelock  ${timelock}: delay ${delay} s`);
  const topic = encodeEventTopics({ abi: TimelockControllerAbi, eventName: "CallScheduled" })[0]!.toLowerCase();
  const mirrorGet = mirrorGetter(e);
  const { logs } = await mirrorContractLogs(mirrorGet, timelock, { keep: (l) => l.topics[0]?.toLowerCase() === topic });
  const ids = new Map<Hex, { target: Address; data: Hex }>();
  for (const log of logs) {
    const { args } = decodeEventLog({ abi: TimelockControllerAbi, eventName: "CallScheduled", data: log.data, topics: log.topics as [Hex, ...Hex[]] });
    ids.set(args.id, { target: args.target, data: args.data });
  }
  let pending = 0;
  for (const [id, op] of ids) {
    const state = Number(await pc.readContract({ address: timelock, abi: TimelockControllerAbi, functionName: "getOperationState", args: [id] }));
    if (state !== 1 && state !== 2) continue;
    pending++;
    const readyAt = await pc.readContract({ address: timelock, abi: TimelockControllerAbi, functionName: "getTimestamp", args: [id] });
    console.log(`pending   ${id} ${OPERATION_STATES[state]} (ready at ${readyAt}): ${op.target} ${op.data.slice(0, 10)}`);
  }
  if (pending === 0) console.log("pending   none");
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseCommandLine(rest);
  switch (command) {
    case "propose":
      return propose(positional, flags);
    case "sign":
      return sign(positional, flags);
    case "send":
      return send(positional, flags, "schedule");
    case "execute":
      return send(positional, flags, "execute");
    case "cancel":
      return cancel(positional, flags);
    case "status":
      return status(flags);
    default:
      throw new Error("usage: pnpm card:gov <propose|sign|send|execute|cancel|status> ... (see the header of scripts/card-governance.ts)");
  }
}

main().catch((err: unknown) => {
  // The message only: a viem error's details can carry the RPC URL.
  const shortMessage = (err as { shortMessage?: string }).shortMessage;
  console.error(`card:gov: ${shortMessage ?? (err instanceof Error ? err.message : String(err))}`);
  process.exit(1);
});

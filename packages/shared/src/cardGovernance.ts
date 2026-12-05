/**
 * Governance of the card stack (`contracts/src/card/Council.sol` and OZ `TimelockController`): every owner change is
 * a timelock operation, scheduled and later executed through the Council, an M-of-N executor whose members sign an
 * EIP-712 `Call(address target,uint256 value,bytes32 dataHash,uint256 nonce,uint64 deadline)` under the domain
 * `CardCouncil` / `1` (verifying contract the Council). Calls run in nonce order, each once. These are the pure
 * builders `scripts/card-governance.ts` uses; nothing here reads or sends anything.
 *
 * A proposal carries two Council calls to the timelock: `schedule` at the Council's next nonce, and `execute` at the
 * one after (to send once the timelock's delay has passed). Members sign both at once.
 */
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  isAddress,
  isHex,
  keccak256,
  parseAbiItem,
  recoverAddress,
  toFunctionSelector,
  toFunctionSignature,
  toHex,
  type Abi,
  type AbiFunction,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import {
  CouncilAbi,
  HoldAttestorAbi,
  SettlementVaultAbi,
  SignerSetAbi,
  StakeVaultV2Abi,
  TimelockControllerAbi as TimelockAbi,
  VerdictRegistryAbi,
} from "./abis/index.js";

export const COUNCIL_DOMAIN_NAME = "CardCouncil";

/** The ABI of each governed contract, by its name in the card stack record (`deployments/testnet/card-stack.json`). */
export const CARD_STACK_ABIS: Record<string, Abi> = {
  council: CouncilAbi as Abi,
  timelock: TimelockAbi as Abi,
  attestorSet: SignerSetAbi as Abi,
  evaluatorSet: SignerSetAbi as Abi,
  arbiterSet: SignerSetAbi as Abi,
  holdAttestor: HoldAttestorAbi as Abi,
  verdictRegistry: VerdictRegistryAbi as Abi,
  settlementVault: SettlementVaultAbi as Abi,
  stakeVaultV2: StakeVaultV2Abi as Abi,
};

const jsonOf = (v: unknown): string => (typeof v === "bigint" ? v.toString() : typeof v === "string" ? v : JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x)));

export type DecodedAction = { signature: string; name: string; args: { name: string; type: string; value: string }[] };

/**
 * `data` decoded against `abi`: the ABI's own canonical signature, and each argument with the ABI's name and type.
 * A selector that is not a function of `abi` throws.
 */
export function decodeAction(abi: Abi, data: Hex): DecodedAction {
  const selector = data.slice(0, 10).toLowerCase();
  const fn = abi.find((x): x is AbiFunction => x.type === "function" && toFunctionSelector(x) === selector);
  if (!fn) throw new Error(`selector ${selector} is not a function of the target's ABI`);
  const { args } = decodeFunctionData({ abi: [fn], data });
  return {
    signature: toFunctionSignature(fn),
    name: fn.name,
    args: fn.inputs.map((input, i) => ({ name: input.name ?? "", type: input.type, value: jsonOf((args ?? [])[i]) })),
  };
}

/**
 * The proposal's action checked against the target contract's ABI (`abi`, from `CARD_STACK_ABIS` by the target's
 * name in the stack record): an unknown target, a selector the ABI does not have, or a stated signature other than the
 * ABI's (a forged name, or a 4-byte selector collision) throws. Returns the action as the ABI decodes it.
 */
export function checkActionAbi(p: Proposal, abi: Abi | undefined): DecodedAction {
  if (!abi) throw new Error(`the action's target ${p.action.target} is not a contract of the card stack: refused`);
  const decoded = decodeAction(abi, p.action.data);
  const stated = toFunctionSignature(parseAbiItem(`function ${p.action.signature}`) as AbiFunction);
  if (stated !== decoded.signature) throw new Error(`the file states ${stated}, the target's ABI runs ${decoded.signature}: refused`);
  return decoded;
}
export const CALL_TYPEHASH = keccak256(toHex("Call(address target,uint256 value,bytes32 dataHash,uint256 nonce,uint64 deadline)"));
const ZERO32: Hex = `0x${"00".repeat(32)}`;

export const COUNCIL_CALL_TYPES = {
  Call: [
    { name: "target", type: "address" },
    { name: "value", type: "uint256" },
    { name: "dataHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint64" },
  ],
} as const;

export type CouncilCall = { target: Address; value: bigint; data: Hex; nonce: bigint; deadline: number };

/** The typed data members sign for `Council.execute(target, value, data, nonce, deadline, sigs)`. */
export function councilCallTypedData(council: Address, chainId: number, c: CouncilCall) {
  return {
    domain: { name: COUNCIL_DOMAIN_NAME, version: "1", chainId, verifyingContract: getAddress(council) },
    types: COUNCIL_CALL_TYPES,
    primaryType: "Call" as const,
    message: { target: getAddress(c.target), value: c.value, dataHash: keccak256(c.data), nonce: c.nonce, deadline: BigInt(c.deadline) },
  };
}

/** `Council.hashCall(...)`: the EIP-712 digest of the call. */
export function councilCallDigest(council: Address, chainId: number, c: CouncilCall): Hex {
  return hashTypedData(councilCallTypedData(council, chainId, c));
}

export type TimelockOp = { target: Address; value: bigint; data: Hex; predecessor: Hex; salt: Hex };

/** `TimelockController.hashOperation(target, value, data, predecessor, salt)`. */
export function timelockOperationId(op: TimelockOp): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }, { type: "bytes32" }, { type: "bytes32" }], [op.target, op.value, op.data, op.predecessor, op.salt]),
  );
}

export function timelockScheduleData(op: TimelockOp & { delay: bigint }): Hex {
  return encodeFunctionData({ abi: TimelockAbi, functionName: "schedule", args: [op.target, op.value, op.data, op.predecessor, op.salt, op.delay] });
}

export function timelockExecuteData(op: TimelockOp): Hex {
  return encodeFunctionData({ abi: TimelockAbi, functionName: "execute", args: [op.target, op.value, op.data, op.predecessor, op.salt] });
}

export function timelockCancelData(id: Hex): Hex {
  return encodeFunctionData({ abi: TimelockAbi, functionName: "cancel", args: [id] });
}

/**
 * One command-line value as its ABI type: unsigned and signed integers (decimal; 48 bits or fewer as numbers, wider
 * as bigints), `bool` (`true` / `false`), `address` (checksummed), `bytesN` / `bytes` (hex), `string`, and arrays as
 * JSON (`["0x..", "0x.."]`). Anything malformed throws, naming the type.
 */
export function parseArg(type: string, raw: string): unknown {
  const array = /^(.*)\[\d*\]$/.exec(type);
  if (array) {
    let items: unknown;
    try {
      items = JSON.parse(raw);
    } catch {
      throw new Error(`${type}: not a JSON array: ${raw}`);
    }
    if (!Array.isArray(items)) throw new Error(`${type}: not a JSON array: ${raw}`);
    return items.map((v) => parseArg(array[1]!, typeof v === "string" ? v : JSON.stringify(v)));
  }
  const int = /^(u?)int(\d*)$/.exec(type);
  if (int) {
    const unsigned = int[1] === "u";
    const bits = Number(int[2] || 256);
    if (!(unsigned ? /^\d+$/ : /^-?\d+$/).test(raw)) throw new Error(`${type}: not ${unsigned ? "an unsigned" : "an"} integer: ${raw}`);
    const n = BigInt(raw);
    const max = unsigned ? 1n << BigInt(bits) : 1n << BigInt(bits - 1);
    if (n >= max || (!unsigned && n < -max)) throw new Error(`${type}: out of range: ${raw}`);
    return bits <= 48 ? Number(n) : n;
  }
  if (type === "bool") {
    if (raw !== "true" && raw !== "false") throw new Error(`bool: must be true or false: ${raw}`);
    return raw === "true";
  }
  if (type === "address") {
    if (!isAddress(raw, { strict: false })) throw new Error(`address: not an address: ${raw}`);
    return getAddress(raw);
  }
  const bytesN = /^bytes(\d+)$/.exec(type);
  if (bytesN) {
    if (!isHex(raw) || raw.length !== 2 + 2 * Number(bytesN[1])) throw new Error(`${type}: not ${bytesN[1]} bytes of hex: ${raw}`);
    return raw.toLowerCase();
  }
  if (type === "bytes") {
    if (!isHex(raw) || raw.length % 2 !== 0) throw new Error(`bytes: not hex: ${raw}`);
    return raw.toLowerCase();
  }
  if (type === "string") return raw;
  throw new Error(`unsupported argument type ${type}`);
}

/** The calldata of `signature` (such as `setFeeBps(uint256)`) with `args` parsed from their text. */
export function encodeAction(signature: string, args: string[]): Hex {
  const fn = parseAbiItem(`function ${signature}`) as AbiFunction;
  if (fn.inputs.length !== args.length) throw new Error(`${signature} takes ${fn.inputs.length} argument${fn.inputs.length === 1 ? "" : "s"}, got ${args.length}`);
  return encodeFunctionData({ abi: [fn], functionName: fn.name, args: fn.inputs.map((input, i) => parseArg(input.type, args[i]!)) });
}

export type SignedCall = {
  target: Address;
  value: string;
  data: Hex;
  nonce: string;
  deadline: number;
  digest: Hex;
  signatures: { signer: Address; signature: Hex }[];
  /** The Council.execute transaction once sent. */
  tx?: Hex;
};

export type Proposal = {
  version: 1;
  chainId: number;
  council: Address;
  timelock: Address;
  /** What the timelock will call. */
  action: { target: Address; signature: string; args: string[]; data: Hex };
  operation: { id: Hex; predecessor: Hex; salt: Hex; delay: string };
  /** Council call to `timelock.schedule(...)`. */
  schedule: SignedCall;
  /** Council call to `timelock.execute(...)`, at the next nonce, sent once the delay has passed. */
  execute: SignedCall;
  /** Council call to `timelock.cancel(operation.id)`, added by `card:gov cancel` when the operation must not run. */
  cancel?: SignedCall;
};

const STAGES = ["schedule", "execute", "cancel"] as const;

const signedCall = (council: Address, chainId: number, c: CouncilCall): SignedCall => ({
  target: getAddress(c.target),
  value: c.value.toString(),
  data: c.data,
  nonce: c.nonce.toString(),
  deadline: c.deadline,
  digest: councilCallDigest(council, chainId, c),
  signatures: [],
});

/** The Council call a signed call describes. */
export const callOf = (s: SignedCall): CouncilCall => ({ target: s.target, value: BigInt(s.value), data: s.data, nonce: BigInt(s.nonce), deadline: s.deadline });

/**
 * A proposal: the action, its timelock operation (no predecessor, `salt`, `delay`), and the two Council calls. The
 * schedule call expires `ttlSec` after `now`; the execute call `delay + 2 x ttlSec` after it.
 */
export function buildProposal(o: {
  chainId: number;
  council: Address;
  timelock: Address;
  target: Address;
  signature: string;
  args: string[];
  nonce: bigint;
  delay: bigint;
  salt: Hex;
  now: number;
  ttlSec: number;
}): Proposal {
  const target = getAddress(o.target);
  const data = encodeAction(o.signature, o.args);
  const op: TimelockOp = { target, value: 0n, data, predecessor: ZERO32, salt: o.salt };
  const timelock = getAddress(o.timelock);
  return {
    version: 1,
    chainId: o.chainId,
    council: getAddress(o.council),
    timelock,
    action: { target, signature: o.signature, args: [...o.args], data },
    operation: { id: timelockOperationId(op), predecessor: ZERO32, salt: o.salt, delay: o.delay.toString() },
    schedule: signedCall(o.council, o.chainId, { target: timelock, value: 0n, data: timelockScheduleData({ ...op, delay: o.delay }), nonce: o.nonce, deadline: o.now + o.ttlSec }),
    execute: signedCall(o.council, o.chainId, { target: timelock, value: 0n, data: timelockExecuteData(op), nonce: o.nonce + 1n, deadline: o.now + Number(o.delay) + 2 * o.ttlSec }),
  };
}

const sameHex = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Checks a proposal read back from a file against itself, so its description is what gets signed: the action's
 * calldata is its signature and arguments; the operation id is the timelock's hash of that action; the schedule,
 * execute (next nonce) and cancel calls are exactly the timelock calls for that operation, to the timelock, with no
 * value; and every digest is the one its fields produce. Anything else throws.
 */
export function proposalFromJson(json: unknown): Proposal {
  const p = json as Proposal;
  if (!p || p.version !== 1 || !p.schedule || !p.execute || !p.action || !p.operation) throw new Error("not a card governance proposal (version 1)");
  if (!sameHex(encodeAction(p.action.signature, p.action.args), p.action.data)) throw new Error("the action's calldata is not its signature and arguments: the file was changed");
  const op: TimelockOp = { target: getAddress(p.action.target), value: 0n, data: p.action.data, predecessor: p.operation.predecessor, salt: p.operation.salt };
  if (!sameHex(timelockOperationId(op), p.operation.id)) throw new Error("the operation id is not the timelock's hash of the action: the file was changed");
  const expected: Record<(typeof STAGES)[number], Hex> = {
    schedule: timelockScheduleData({ ...op, delay: BigInt(p.operation.delay) }),
    execute: timelockExecuteData(op),
    cancel: timelockCancelData(p.operation.id),
  };
  const verbs = { schedule: "schedule", execute: "execute", cancel: "cancel" } as const;
  for (const stage of STAGES) {
    const call = p[stage];
    if (!call) continue;
    if (!sameHex(call.target, p.timelock) || call.value !== "0") throw new Error(`the ${stage} call is not a call to the timelock without value`);
    if (!sameHex(call.data, expected[stage])) throw new Error(`the ${stage} call does not ${verbs[stage]} the stated action's operation: the file was changed`);
    if (councilCallDigest(p.council, p.chainId, callOf(call)) !== call.digest) throw new Error(`the ${stage} call's digest does not match its fields: the file was changed`);
  }
  if (BigInt(p.execute.nonce) !== BigInt(p.schedule.nonce) + 1n) throw new Error("the execute call's nonce is not the schedule call's plus one");
  return p;
}

/** Throws unless the proposal names the stack record's chain, Council and timelock. */
export function checkAgainstStack(p: Proposal, stack: { chainId: number; council: Address; timelock: Address }): void {
  if (p.chainId !== stack.chainId) throw new Error(`the proposal is for chain ${p.chainId}, the stack record for chain ${stack.chainId}`);
  if (!sameHex(p.council, stack.council)) throw new Error(`the proposal's council ${p.council} is not the stack's ${stack.council}`);
  if (!sameHex(p.timelock, stack.timelock)) throw new Error(`the proposal's timelock ${p.timelock} is not the stack's ${stack.timelock}`);
}

/**
 * What the proposal will actually do, decoded from its calldata (not from its description): the action (target, with
 * its stack name when known, function and arguments), its value, the timelock delay and operation id, and each Council
 * call's nonce and deadline.
 */
export function describeProposal(p: Proposal, names: Record<string, string>, abi: Abi | undefined): string[] {
  const nameOf = (a: Address) => {
    const hit = Object.entries(names).find(([addr]) => sameHex(addr, a));
    return hit ? `${hit[1]} (${getAddress(a)})` : getAddress(a);
  };
  const scheduled = decodeFunctionData({ abi: TimelockAbi, data: p.schedule.data });
  const [target, value, payload, , , delay] = scheduled.args as readonly [Address, bigint, Hex, Hex, Hex, bigint];
  // The function and its arguments come from the target contract's ABI, never from the file's text.
  if (!sameHex(payload, p.action.data)) throw new Error("the scheduled payload is not the action's calldata");
  const inner = checkActionAbi(p, abi);
  const args = inner.args.map((a) => `${a.type} ${a.name} = ${a.value}`);
  const lines = [
    `action    ${nameOf(target)}.${inner.name}(${args.join(", ")}), value ${value}`,
    `timelock  ${getAddress(p.timelock)}: ${scheduled.functionName}, delay ${delay} s, predecessor ${p.operation.predecessor}, operation ${p.operation.id}`,
    `council   ${getAddress(p.council)} on chain ${p.chainId}`,
  ];
  for (const stage of STAGES) {
    const call = p[stage];
    if (call) lines.push(`${stage}: Council nonce ${call.nonce}, deadline ${call.deadline}, digest ${call.digest}, ${call.signatures.length} signature(s)`);
  }
  return lines;
}

/** Adds the Council call that cancels the proposal's operation (`timelock.cancel(id)`) at `nonce`, expiring `ttlSec` after `now`. */
export function buildCancel(p: Proposal, o: { nonce: bigint; now: number; ttlSec: number }): Proposal {
  const out = structuredClone(p);
  out.cancel = signedCall(p.council, p.chainId, { target: p.timelock, value: 0n, data: timelockCancelData(p.operation.id), nonce: o.nonce, deadline: o.now + o.ttlSec });
  return out;
}

/**
 * Adds `account`'s signature over the proposal's calls in `stages` (default: schedule and execute; the cancel call is
 * signed only when asked for, so a member who opposes the proposal signs nothing else). A member that signed already
 * is replaced, never doubled.
 */
export async function signProposal(p: Proposal, account: LocalAccount, stages: readonly (typeof STAGES)[number][] = ["schedule", "execute"]): Promise<Proposal> {
  const out = structuredClone(p);
  for (const stage of stages) {
    const call = out[stage];
    if (!call) continue;
    const signature = await account.signTypedData(councilCallTypedData(out.council, out.chainId, callOf(call)));
    call.signatures = [...call.signatures.filter((s) => s.signer.toLowerCase() !== account.address.toLowerCase()), { signer: account.address, signature }];
  }
  return out;
}

/** secp256k1's group order: OpenZeppelin's ECDSA refuses an `s` above half of it. */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** 65 bytes, `v` 27 or 28, low `s`: what the contract's `tryRecover` accepts. */
function canonical(sig: Hex): boolean {
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return false;
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = parseInt(sig.slice(130, 132), 16);
  return (v === 27 || v === 28) && s > 0n && s <= SECP256K1_N / 2n;
}

/**
 * The signatures `Council.execute` takes for `digest`: those that recover to the signer they name and to a member,
 * one per member, the lowest `threshold` addresses in ascending order (the contract's duplicate check). Fewer than
 * `threshold` throws, saying how many were valid.
 */
export async function quorumSignatures(digest: Hex, sigs: { signer: Address; signature: Hex }[], members: readonly Address[], threshold: number): Promise<{ signers: Address[]; signatures: Hex[] }> {
  const isMember = new Set(members.map((m) => m.toLowerCase()));
  const valid = new Map<string, { signer: Address; signature: Hex }>();
  for (const s of sigs) {
    if (!canonical(s.signature)) continue;
    let recovered: Address;
    try {
      recovered = await recoverAddress({ hash: digest, signature: s.signature });
    } catch {
      continue;
    }
    const key = recovered.toLowerCase();
    if (key !== s.signer.toLowerCase() || !isMember.has(key) || valid.has(key)) continue;
    valid.set(key, { signer: getAddress(recovered), signature: s.signature });
  }
  if (valid.size < threshold) throw new Error(`only ${valid.size} of the ${threshold} member signatures needed are valid for ${digest}`);
  const chosen = [...valid.values()].sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1)).slice(0, threshold);
  return { signers: chosen.map((c) => c.signer), signatures: chosen.map((c) => c.signature) };
}

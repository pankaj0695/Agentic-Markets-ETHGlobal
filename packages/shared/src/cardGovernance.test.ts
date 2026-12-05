/**
 * The card stack's governance builders: the Council's `Call` digest (pinned against values computed independently
 * with Foundry's `cast` and by hand), the timelock's operation id and calldata, argument parsing, signing and the
 * local quorum check. Nothing here touches a network.
 */
import { concat, encodeAbiParameters, getAddress, keccak256, toHex, type Hex } from "viem";
import { encodeAction as encode } from "./cardGovernance.js";
import { SettlementVaultAbi, StakeVaultV2Abi } from "./abis/index.js";
import { CARD_STACK_ABIS, checkActionAbi, decodeAction, signProposal as signStages } from "./cardGovernance.js";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  CALL_TYPEHASH,
  buildCancel,
  buildProposal,
  callOf,
  checkAgainstStack,
  describeProposal,
  timelockCancelData,
  councilCallDigest,
  encodeAction,
  parseArg,
  proposalFromJson,
  quorumSignatures,
  signProposal,
  timelockOperationId,
  timelockScheduleData,
} from "./cardGovernance.js";

const COUNCIL = getAddress("0xD5d977E6703f76AC8387f8Ea863797CFf8F2f7e9");
const TIMELOCK = getAddress("0xEc0B4735267D97EbB09B08EFbc0F1dD2205E59F9");
const TARGET = getAddress("0xb86C000000000000000000000000000000000001");
const SALT: Hex = `0x${"11".repeat(32)}`;
const ZERO32: Hex = `0x${"00".repeat(32)}`;

describe("the Council's Call digest", () => {
  const call = { target: TIMELOCK, value: 0n, data: "0x01ffc9a700000000000000000000000000000000000000000000000000000000deadbeef" as Hex, nonce: 7n, deadline: 1_800_000_000 };

  it("matches the digest Foundry's cast computes for Council.hashCall", () => {
    expect(CALL_TYPEHASH).toBe("0x1087c32b519fe075b39c052e02c70602a2db5e21854610a1b556eb9d1db46d09");
    expect(councilCallDigest(COUNCIL, 296, call)).toBe("0xd5e4ba242b10dbd7547572cc301432294949bb3adb7ee380f3c248ce46643aaa");
  });

  it("equals keccak256(0x1901 || domain separator || struct hash) computed by hand", () => {
    const domainType = keccak256(toHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
    const separator = keccak256(
      encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }], [domainType, keccak256(toHex("CardCouncil")), keccak256(toHex("1")), 296n, COUNCIL]),
    );
    const struct = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint64" }],
        [keccak256(toHex("Call(address target,uint256 value,bytes32 dataHash,uint256 nonce,uint64 deadline)")), call.target, call.value, keccak256(call.data), call.nonce, BigInt(call.deadline)],
      ),
    );
    expect(councilCallDigest(COUNCIL, 296, call)).toBe(keccak256(concat(["0x1901", separator, struct])));
  });
});

describe("the timelock's operation", () => {
  const inner = encodeAction("setFeeBps(uint256)", ["150"]);
  it("encodes the action, its id and the schedule call as cast does", () => {
    expect(inner).toBe("0x72c27b620000000000000000000000000000000000000000000000000000000000000096");
    expect(timelockOperationId({ target: TARGET, value: 0n, data: inner, predecessor: ZERO32, salt: SALT })).toBe("0x0829cdbff858572e7bf846934c73916beedcc3e234f0b1908931ce589fd5f085");
    expect(timelockScheduleData({ target: TARGET, value: 0n, data: inner, predecessor: ZERO32, salt: SALT, delay: 120n })).toBe(
      "0x01d5062a000000000000000000000000b86c000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000000011111111111111111111111111111111111111111111111111111111111111110000000000000000000000000000000000000000000000000000000000000078000000000000000000000000000000000000000000000000000000000000002472c27b62000000000000000000000000000000000000000000000000000000000000009600000000000000000000000000000000000000000000000000000000",
    );
  });
});

describe("parseArg and encodeAction", () => {
  it("reads each ABI type from its command-line text", () => {
    expect(parseArg("uint256", "1000000")).toBe(1_000_000n);
    expect(parseArg("uint8", "2")).toBe(2);
    expect(parseArg("bool", "true")).toBe(true);
    expect(parseArg("address", TARGET.toLowerCase())).toBe(TARGET);
    expect(parseArg("bytes32", SALT)).toBe(SALT);
    expect(parseArg("address[]", `["${TARGET}"]`)).toEqual([TARGET]);
    expect(parseArg("string", "hello")).toBe("hello");
  });

  it("refuses a malformed value or the wrong number of arguments", () => {
    expect(() => parseArg("uint256", "-1")).toThrow(/uint256/);
    expect(() => parseArg("address", "0x12")).toThrow(/address/);
    expect(() => parseArg("bool", "yes")).toThrow(/bool/);
    expect(() => encodeAction("setFeeBps(uint256)", [])).toThrow(/takes 1 argument/);
  });

  it("encodes a SignerSet change with arrays and a small integer", () => {
    const data = encodeAction("setSigners(address[],address[],uint8)", [`["${TARGET}"]`, "[]", "2"]);
    expect(data.startsWith("0x")).toBe(true);
    expect(data.slice(0, 10)).toBe(keccak256(toHex("setSigners(address[],address[],uint8)")).slice(0, 10));
  });
});

describe("proposals: build, sign, check the quorum", () => {
  const keys: Hex[] = [`0x${"a1".repeat(32)}`, `0x${"b2".repeat(32)}`, `0x${"c3".repeat(32)}`];
  const accounts = keys.map((k) => privateKeyToAccount(k));
  const members = accounts.map((a) => a.address);
  const proposal = () =>
    buildProposal({ chainId: 296, council: COUNCIL, timelock: TIMELOCK, target: TARGET, signature: "setFeeBps(uint256)", args: ["150"], nonce: 4n, delay: 120n, salt: SALT, now: 1_800_000_000, ttlSec: 86_400 });

  it("wraps the timelock's schedule and execute in two Council calls at consecutive nonces", () => {
    const p = proposal();
    expect(p.operation).toEqual({ id: "0x0829cdbff858572e7bf846934c73916beedcc3e234f0b1908931ce589fd5f085", predecessor: ZERO32, salt: SALT, delay: "120" });
    expect(p.schedule).toMatchObject({ target: TIMELOCK, value: "0", nonce: "4", deadline: 1_800_086_400, signatures: [] });
    expect(p.execute).toMatchObject({ target: TIMELOCK, value: "0", nonce: "5", deadline: 1_800_000_000 + 120 + 2 * 86_400 });
    expect(p.schedule.digest).toBe(councilCallDigest(COUNCIL, 296, { target: TIMELOCK, value: 0n, data: p.schedule.data, nonce: 4n, deadline: p.schedule.deadline }));
    expect(proposalFromJson(JSON.parse(JSON.stringify(p)))).toEqual(p);
  });

  it("each member's signature is added once to both calls; the quorum is the threshold's lowest members, ascending", async () => {
    let p = proposal();
    for (const a of accounts) p = await signProposal(p, a);
    p = await signProposal(p, accounts[0]!);
    expect(p.schedule.signatures).toHaveLength(3);
    const sigs = await quorumSignatures(p.schedule.digest, p.schedule.signatures, members, 2);
    const order = [...members].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1));
    expect(sigs.signers).toEqual(order.slice(0, 2));
    expect(sigs.signatures).toHaveLength(2);
  });

  it("refuses a quorum short of the threshold, a non-member and a signature for another digest", async () => {
    const p = await signProposal(proposal(), accounts[0]!);
    await expect(quorumSignatures(p.schedule.digest, p.schedule.signatures, members, 2)).rejects.toThrow(/1 of the 2/);
    await expect(quorumSignatures(p.schedule.digest, p.schedule.signatures, [members[1]!], 1)).rejects.toThrow(/0 of the 1/);
    await expect(quorumSignatures(p.execute.digest, p.schedule.signatures, members, 1)).rejects.toThrow(/0 of the 1/);
  });
});

describe("a proposal file is bound to what it describes (S3 review I-3)", () => {
  const keys: Hex[] = [`0x${"a1".repeat(32)}`, `0x${"b2".repeat(32)}`];
  const proposal = () =>
    buildProposal({ chainId: 296, council: COUNCIL, timelock: TIMELOCK, target: TARGET, signature: "setFeeBps(uint256)", args: ["150"], nonce: 4n, delay: 120n, salt: SALT, now: 1_800_000_000, ttlSec: 86_400 });
  /** Rewrites a call's data and re-signs nothing, but recomputes its digest so only the content check can catch it. */
  const retarget = (p: ReturnType<typeof proposal>, stage: "schedule" | "execute", data: Hex) => {
    const out = structuredClone(p);
    out[stage].data = data;
    out[stage].digest = councilCallDigest(out.council, out.chainId, callOf(out[stage]));
    return out;
  };

  it("refuses a schedule call that schedules anything but the stated action", () => {
    const hidden = timelockScheduleData({ target: getAddress("0x00000000000000000000000000000000000000ee"), value: 0n, data: encode("setController(address)", [TARGET]), predecessor: ZERO32, salt: SALT, delay: 120n });
    expect(() => proposalFromJson(retarget(proposal(), "schedule", hidden))).toThrow(/schedule call does not schedule the stated action/);
  });

  it("refuses an action whose calldata is not its signature and arguments, an execute call out of step, and another operation id", () => {
    const p = proposal();
    expect(() => proposalFromJson({ ...structuredClone(p), action: { ...p.action, args: ["999"] } })).toThrow(/action's calldata is not/);
    const q = structuredClone(p);
    q.execute.nonce = "9";
    q.execute.digest = councilCallDigest(q.council, q.chainId, callOf(q.execute));
    expect(() => proposalFromJson(q)).toThrow(/execute call's nonce/);
    expect(() => proposalFromJson({ ...structuredClone(p), operation: { ...p.operation, id: ZERO32 } })).toThrow(/operation id/);
  });

  it("checks the council, timelock and chain id against the stack record", () => {
    const p = proposal();
    expect(() => checkAgainstStack(p, { chainId: 296, council: COUNCIL, timelock: TIMELOCK })).not.toThrow();
    expect(() => checkAgainstStack(p, { chainId: 295, council: COUNCIL, timelock: TIMELOCK })).toThrow(/chain/);
    expect(() => checkAgainstStack(p, { chainId: 296, council: TARGET, timelock: TIMELOCK })).toThrow(/council/);
    expect(() => checkAgainstStack(p, { chainId: 296, council: COUNCIL, timelock: TARGET })).toThrow(/timelock/);
  });

  it("describes what will actually execute, decoded from the calldata", () => {
    const lines = describeProposal(proposal(), { [TARGET]: "settlementVault" }, SettlementVaultAbi).join("\n");
    expect(lines).toMatch(/settlementVault \(0xb86c000000000000000000000000000000000001\)\.setFeeBps\(uint256 feeBps_ = 150\)/i);
    expect(lines).toMatch(/predecessor 0x0{64}/);
    expect(lines).toMatch(/value 0/);
    expect(lines).toMatch(/delay 120 s/);
    expect(lines).toMatch(/operation 0x0829cdbff858572e7bf846934c73916beedcc3e234f0b1908931ce589fd5f085/);
    expect(lines).toMatch(/schedule: Council nonce 4/);
    expect(lines).toMatch(/execute: Council nonce 5/);
  });

  it("a cancel call cancels the proposal's own operation through the Council; members sign it on its own", async () => {
    let p = buildCancel(proposal(), { nonce: 5n, now: 1_800_000_100, ttlSec: 3_600 });
    expect(p.cancel).toMatchObject({ target: TIMELOCK, nonce: "5", deadline: 1_800_003_700, data: timelockCancelData(p.operation.id) });
    expect(proposalFromJson(JSON.parse(JSON.stringify(p)))).toEqual(p);
    p = await signProposal(p, privateKeyToAccount(keys[0]!), ["cancel"]);
    expect(p.cancel!.signatures).toHaveLength(1);
    const forged = structuredClone(p);
    forged.cancel!.data = timelockCancelData(ZERO32);
    forged.cancel!.digest = councilCallDigest(forged.council, forged.chainId, callOf(forged.cancel!));
    expect(() => proposalFromJson(forged)).toThrow(/cancel call does not cancel/);
  });

  it("a non-canonical (high-s) signature is not counted", async () => {
    const a = privateKeyToAccount(keys[0]!);
    const p = await signProposal(proposal(), a);
    const sig = p.schedule.signatures[0]!.signature;
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const s = BigInt(`0x${sig.slice(66, 130)}`);
    const v = parseInt(sig.slice(130, 132), 16);
    const high = `${sig.slice(0, 66)}${(n - s).toString(16).padStart(64, "0")}${(v === 27 ? 28 : 27).toString(16)}` as Hex;
    await expect(quorumSignatures(p.schedule.digest, [{ signer: a.address, signature: high }], [a.address], 1)).rejects.toThrow(/0 of the 1/);
  });
});

describe("the action is decoded against the target contract's own ABI (S3 re-review 2 N-1)", () => {
  const proposalFor = (signature: string, args: string[]) =>
    buildProposal({ chainId: 296, council: COUNCIL, timelock: TIMELOCK, target: TARGET, signature, args, nonce: 4n, delay: 120n, salt: SALT, now: 1_800_000_000, ttlSec: 86_400 });

  it("a real 4-byte collision: calldata built for collate_propagate_storage(bytes16) runs burn(uint256), and the ABI shows burn", () => {
    const burnAbi = [{ type: "function", name: "burn", inputs: [{ name: "amount", type: "uint256" }], outputs: [], stateMutability: "nonpayable" }] as const;
    const p = proposalFor("collate_propagate_storage(bytes16)", [`0x${"01".repeat(16)}`]);
    expect(p.action.data.slice(0, 10)).toBe("0x42966c68"); // burn(uint256) has the same selector
    expect(decodeAction(burnAbi, p.action.data).signature).toBe("burn(uint256)");
    expect(() => checkActionAbi(p, burnAbi)).toThrow(/the file states collate_propagate_storage\(bytes16\), the target's ABI runs burn\(uint256\)/);
  });

  it("a forged signature string for a known selector, an unknown selector and an unknown target are refused", () => {
    const real = proposalFor("setController(address)", [TARGET]);
    expect(checkActionAbi(real, StakeVaultV2Abi).signature).toBe("setController(address)");
    expect(() => checkActionAbi({ ...real, action: { ...real.action, signature: "setTipReserveRecipient(address)" } }, StakeVaultV2Abi)).toThrow(/the file states setTipReserveRecipient\(address\), the target's ABI runs setController\(address\)/);
    expect(() => checkActionAbi(proposalFor("drain(address)", [TARGET]), SettlementVaultAbi)).toThrow(/not a function of the target's ABI/);
    expect(() => checkActionAbi(real, undefined)).toThrow(/not a contract of the card stack/);
  });

  it("CARD_STACK_ABIS names every governed contract of the stack record", () => {
    expect(Object.keys(CARD_STACK_ABIS).sort()).toEqual(["arbiterSet", "attestorSet", "council", "evaluatorSet", "holdAttestor", "settlementVault", "stakeVaultV2", "timelock", "verdictRegistry"]);
  });

  it("sign can take only the cancel call, so a member who opposes the proposal signs nothing else (N-6)", async () => {
    const a = privateKeyToAccount(`0x${"a1".repeat(32)}`);
    const p = await signStages(buildCancel(proposalFor("setFeeBps(uint256)", ["150"]), { nonce: 5n, now: 1_800_000_100, ttlSec: 3_600 }), a, ["cancel"]);
    expect(p.cancel!.signatures).toHaveLength(1);
    expect(p.schedule.signatures).toEqual([]);
    expect(p.execute.signatures).toEqual([]);
  });
});

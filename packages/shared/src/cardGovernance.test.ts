/**
 * The card stack's governance builders: the Council's `Call` digest (pinned against values computed independently
 * with Foundry's `cast` and by hand), the timelock's operation id and calldata, argument parsing, signing and the
 * local quorum check. Nothing here touches a network.
 */
import { concat, encodeAbiParameters, getAddress, keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  CALL_TYPEHASH,
  buildProposal,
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

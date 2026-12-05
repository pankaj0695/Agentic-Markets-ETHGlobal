import { describe, expect, it } from "vitest";
import { concat, encodeAbiParameters, hashStruct, keccak256, recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CARD_CHAIN_ID,
  CARD_DOMAIN_NAMES,
  CARD_TYPES,
  cardTypedData,
  cardTypedDataFromJson,
  cardTypedDataToJson,
  hashCardTypedData,
  holdAttestorDomain,
  settlementDomain,
  sortSignatures,
  stakeVaultDomain,
  verdictsDomain,
  type CardDomain,
  type CardPrimaryType,
  type CardTypedData,
} from "./cardTypedData.js";

/** The Solidity type strings, verbatim from the spec (section 6.4 for `Ruling`). */
const TYPE_STRINGS: Record<CardPrimaryType, string> = {
  Hold: "Hold(bytes32 id,bytes32 holdHash,bytes32 cardHash,address operator,uint256 amount,uint64 holdExpiry,uint64 deadline)",
  VoidHold: "VoidHold(bytes32 id,bytes32 holdHash,uint64 issuedAt)",
  Verdict: "Verdict(bytes32 id,bytes32 specHash,bytes32 deliverableHash,uint8 outcome,uint8 reason,uint64 issuedAt)",
  Ruling: "Ruling(bytes32 id,uint8 outcome,uint64 disputedAt)",
  Capture: "Capture(bytes32 id,bytes32 chargeHash,uint256 priceUsdc,uint256 tipUsdc,uint64 capturedAt,address vault)",
  ChargebackNotice: "ChargebackNotice(bytes32 id,uint8 status,uint256 amount,uint64 issuedAt,address vault)",
  Delivery: "Delivery(bytes32 id,bytes32 deliverableHash)",
};

const H = (s: string): Hex => keccak256(toHex(s));
const ID = H("receivable");
const HOLD_ATTESTOR: Address = "0x1000000000000000000000000000000000000001";
const VERDICTS: Address = "0x2000000000000000000000000000000000000002";
const SETTLEMENT: Address = "0x3000000000000000000000000000000000000003";
const STAKE_VAULT: Address = "0x4000000000000000000000000000000000000004";
const OPERATOR: Address = "0x5000000000000000000000000000000000000005";

/** Each struct with its hand-built `abi.encode(typehash, ...)` (types and values in the Solidity field order). */
const cases: { td: CardTypedData; encoded: Hex }[] = [
  {
    td: cardTypedData("Hold", holdAttestorDomain(HOLD_ATTESTOR), {
      id: ID,
      holdHash: H("pi_1"),
      cardHash: H("fp_1"),
      operator: OPERATOR,
      amount: 20_000_000n,
      holdExpiry: 1_800_600_000n,
      deadline: 1_800_000_600n,
    }),
    encoded: encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }, { type: "uint64" }],
      [H(TYPE_STRINGS.Hold), ID, H("pi_1"), H("fp_1"), OPERATOR, 20_000_000n, 1_800_600_000n, 1_800_000_600n],
    ),
  },
  {
    td: cardTypedData("VoidHold", holdAttestorDomain(HOLD_ATTESTOR), { id: ID, holdHash: H("pi_1"), issuedAt: 1_800_000_000n }),
    encoded: encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint64" }], [H(TYPE_STRINGS.VoidHold), ID, H("pi_1"), 1_800_000_000n]),
  },
  {
    td: cardTypedData("Verdict", verdictsDomain(VERDICTS), { id: ID, specHash: H("spec"), deliverableHash: H("text"), outcome: 2, reason: 1, issuedAt: 1_800_000_000n }),
    encoded: encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint8" }, { type: "uint8" }, { type: "uint64" }],
      [H(TYPE_STRINGS.Verdict), ID, H("spec"), H("text"), 2, 1, 1_800_000_000n],
    ),
  },
  {
    td: cardTypedData("Ruling", verdictsDomain(VERDICTS), { id: ID, outcome: 1, disputedAt: 1_800_003_600n }),
    encoded: encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint8" }, { type: "uint64" }], [H(TYPE_STRINGS.Ruling), ID, 1, 1_800_003_600n]),
  },
  {
    td: cardTypedData("Capture", settlementDomain(SETTLEMENT), { id: ID, chargeHash: H("pi_1"), priceUsdc: 20_000_000n, tipUsdc: 3_000_000n, capturedAt: 1_800_000_000n, vault: SETTLEMENT }),
    encoded: encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint256" }, { type: "uint64" }, { type: "address" }],
      [H(TYPE_STRINGS.Capture), ID, H("pi_1"), 20_000_000n, 3_000_000n, 1_800_000_000n, SETTLEMENT],
    ),
  },
  {
    td: cardTypedData("ChargebackNotice", stakeVaultDomain(STAKE_VAULT), { id: ID, status: 3, amount: 26_000_000n, issuedAt: 1_800_000_000n, vault: STAKE_VAULT }),
    encoded: encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint8" }, { type: "uint256" }, { type: "uint64" }, { type: "address" }],
      [H(TYPE_STRINGS.ChargebackNotice), ID, 3, 26_000_000n, 1_800_000_000n, STAKE_VAULT],
    ),
  },
  {
    td: cardTypedData("Delivery", verdictsDomain(VERDICTS), { id: ID, deliverableHash: H("text") }),
    encoded: encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }], [H(TYPE_STRINGS.Delivery), ID, H("text")]),
  },
];

const domainSeparator = (d: CardDomain): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
      [H("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"), H(d.name), H("1"), BigInt(d.chainId), d.verifyingContract],
    ),
  );

describe("card typed data", () => {
  it("covers every type string", () => {
    expect(cases.map((c) => c.td.primaryType).sort()).toEqual(Object.keys(TYPE_STRINGS).sort());
  });

  for (const { td, encoded } of cases) {
    it(`${td.primaryType}: the struct hash is keccak256(abi.encode(typehash, ...)) of the Solidity type string`, () => {
      const types = td.types as Record<string, readonly { name: string; type: string }[]>;
      expect(hashStruct({ data: td.message as Record<string, unknown>, primaryType: td.primaryType, types })).toBe(keccak256(encoded));
      const fields = types[td.primaryType]!;
      expect(`${td.primaryType}(${fields.map((f) => `${f.type} ${f.name}`).join(",")})`).toBe(TYPE_STRINGS[td.primaryType]);
    });

    it(`${td.primaryType}: the digest is 0x1901 || domainSeparator || structHash under its contract's domain`, () => {
      expect(hashCardTypedData(td)).toBe(keccak256(concat(["0x1901", domainSeparator(td.domain), keccak256(encoded)])));
    });
  }

  it("builds each domain with version 1, chain 296 by default, and the given chain otherwise", () => {
    expect(holdAttestorDomain(HOLD_ATTESTOR)).toEqual({ name: "CardHoldAttestor", version: "1", chainId: CARD_CHAIN_ID, verifyingContract: HOLD_ATTESTOR });
    expect(verdictsDomain(VERDICTS).name).toBe("CardVerdicts");
    expect(settlementDomain(SETTLEMENT).name).toBe("CardSettlement");
    expect(stakeVaultDomain(STAKE_VAULT, 31337)).toEqual({ name: "CardStakeVault", version: "1", chainId: 31337, verifyingContract: STAKE_VAULT });
    expect(CARD_CHAIN_ID).toBe(296);
  });

  it("a signature under one contract's domain does not recover to the signer under another's", async () => {
    const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
    const td = cases[2]!.td;
    const signature = await account.signTypedData(td as Parameters<typeof account.signTypedData>[0]);
    expect(await recoverTypedDataAddress({ ...(td as Parameters<typeof recoverTypedDataAddress>[0]), signature })).toBe(account.address);
    const elsewhere = { ...td, domain: verdictsDomain(SETTLEMENT) };
    expect(await recoverTypedDataAddress({ ...(elsewhere as Parameters<typeof recoverTypedDataAddress>[0]), signature })).not.toBe(account.address);
  });

  it("round-trips through JSON (bigints as strings, uint8 as numbers) and refuses malformed JSON", () => {
    for (const { td } of cases) {
      const json = JSON.parse(JSON.stringify(cardTypedDataToJson(td)));
      expect(cardTypedDataFromJson(json)).toEqual(td);
    }
    const good = cardTypedDataToJson(cases[0]!.td);
    expect(good.message.amount).toBe("20000000");
    const bad = [
      { ...good, primaryType: "Other" },
      { ...good, domain: { ...good.domain, version: "2" } },
      { ...good, message: { ...good.message, extra: "1" } },
      { ...good, message: { ...good.message, amount: "-1" } },
      { ...good, message: { ...good.message, amount: "0x10" } },
      { ...good, message: { ...good.message, holdExpiry: (1n << 64n).toString() } },
      { ...good, message: { ...good.message, id: "0x1234" } },
      { ...good, message: { ...good.message, operator: "nope" } },
      null,
    ];
    for (const b of bad) expect(() => cardTypedDataFromJson(b)).toThrow();
    const verdict = cardTypedDataToJson(cases[2]!.td);
    expect(() => cardTypedDataFromJson({ ...verdict, message: { ...verdict.message, outcome: 256 } })).toThrow(/overflows/);
  });

  it("sortSignatures orders by ascending signer address, case-insensitively, without mutating its input", () => {
    const sigs = [
      { signer: "0xBBbb000000000000000000000000000000000000" as Address, signature: "0x02" as Hex },
      { signer: "0x0a00000000000000000000000000000000000000" as Address, signature: "0x01" as Hex },
      { signer: "0xaAAA000000000000000000000000000000000000" as Address, signature: "0x03" as Hex },
    ];
    expect(sortSignatures(sigs).map((s) => s.signature)).toEqual(["0x01", "0x03", "0x02"]);
    expect(sigs[0]!.signature).toBe("0x02");
  });

  it("signs a Delivery under the VerdictRegistry's CardVerdicts domain (off chain: the seller's statement of what it delivered)", () => {
    expect(CARD_DOMAIN_NAMES.Delivery).toBe("CardVerdicts");
  });

  it("keeps the type tables in step with the struct fields", () => {
    expect(Object.keys(CARD_TYPES)).toEqual(Object.keys(TYPE_STRINGS));
  });
});

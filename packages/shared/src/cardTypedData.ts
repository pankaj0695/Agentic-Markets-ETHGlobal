/**
 * EIP-712 typed data of the card governance contracts, in viem's `signTypedData` shape. Field names, order and types
 * mirror the Solidity type strings exactly (`contracts/src/card/*.sol`):
 * - `Hold`, `VoidHold`: domain `CardHoldAttestor` / `1`, verifying contract the HoldAttestor;
 * - `Verdict`, `Ruling`: domain `CardVerdicts` / `1`, the VerdictRegistry;
 * - `Capture`: domain `CardSettlement` / `1`, the SettlementVault;
 * - `ChargebackNotice`: domain `CardStakeVault` / `1`, StakeVaultV2;
 * - `Delivery`: domain `CardVerdicts` / `1`, the VerdictRegistry, but off chain only: the receivable's seller signs
 *   what it delivered, and evaluators and arbiters judge only a deliverable so signed (no contract verifies it).
 * Each contract builds the digest under its own domain, so a signature for one is useless at another.
 */
import { getAddress, hashTypedData, type Address, type Hex, type TypedDataDomain } from "viem";

/** Hedera testnet. */
export const CARD_CHAIN_ID = 296;

export const CARD_TYPES = {
  Hold: {
    Hold: [
      { name: "id", type: "bytes32" },
      { name: "holdHash", type: "bytes32" },
      { name: "cardHash", type: "bytes32" },
      { name: "operator", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "holdExpiry", type: "uint64" },
      { name: "deadline", type: "uint64" },
    ],
  },
  VoidHold: {
    VoidHold: [
      { name: "id", type: "bytes32" },
      { name: "holdHash", type: "bytes32" },
      { name: "issuedAt", type: "uint64" },
    ],
  },
  Verdict: {
    Verdict: [
      { name: "id", type: "bytes32" },
      { name: "specHash", type: "bytes32" },
      { name: "deliverableHash", type: "bytes32" },
      { name: "outcome", type: "uint8" },
      { name: "reason", type: "uint8" },
      { name: "issuedAt", type: "uint64" },
    ],
  },
  Ruling: {
    Ruling: [
      { name: "id", type: "bytes32" },
      { name: "outcome", type: "uint8" },
      { name: "disputedAt", type: "uint64" },
    ],
  },
  Capture: {
    Capture: [
      { name: "id", type: "bytes32" },
      { name: "chargeHash", type: "bytes32" },
      { name: "priceUsdc", type: "uint256" },
      { name: "tipUsdc", type: "uint256" },
      { name: "capturedAt", type: "uint64" },
      { name: "vault", type: "address" },
    ],
  },
  ChargebackNotice: {
    ChargebackNotice: [
      { name: "id", type: "bytes32" },
      { name: "status", type: "uint8" },
      { name: "amount", type: "uint256" },
      { name: "issuedAt", type: "uint64" },
      { name: "vault", type: "address" },
    ],
  },
  Delivery: {
    Delivery: [
      { name: "id", type: "bytes32" },
      { name: "deliverableHash", type: "bytes32" },
    ],
  },
} as const;

export type CardPrimaryType = keyof typeof CARD_TYPES;

export type Hold = { id: Hex; holdHash: Hex; cardHash: Hex; operator: Address; amount: bigint; holdExpiry: bigint; deadline: bigint };
export type VoidHold = { id: Hex; holdHash: Hex; issuedAt: bigint };
/** `outcome` 1 Pass, 2 Fail; `reason` 0 none, 1 evaluation failed (free code, stored as is). */
export type Verdict = { id: Hex; specHash: Hex; deliverableHash: Hex; outcome: number; reason: number; issuedAt: bigint };
/** Bound to the dispute it rules on through `disputedAt` (spec 6.4). */
export type Ruling = { id: Hex; outcome: number; disputedAt: bigint };
export type Capture = { id: Hex; chargeHash: Hex; priceUsdc: bigint; tipUsdc: bigint; capturedAt: bigint; vault: Address };
/** `status` 1 opened, 2 won (the operator keeps the money), 3 lost. */
export type ChargebackNotice = { id: Hex; status: number; amount: bigint; issuedAt: bigint; vault: Address };
/** The seller's statement that `deliverableHash` (keccak256 of the deliverable's UTF-8 bytes) is what it delivered. */
export type Delivery = { id: Hex; deliverableHash: Hex };

export type CardMessages = {
  Hold: Hold;
  VoidHold: VoidHold;
  Verdict: Verdict;
  Ruling: Ruling;
  Capture: Capture;
  ChargebackNotice: ChargebackNotice;
  Delivery: Delivery;
};

export const CARD_DOMAIN_NAMES = {
  Hold: "CardHoldAttestor",
  VoidHold: "CardHoldAttestor",
  Verdict: "CardVerdicts",
  Ruling: "CardVerdicts",
  Capture: "CardSettlement",
  ChargebackNotice: "CardStakeVault",
  Delivery: "CardVerdicts",
} as const satisfies Record<CardPrimaryType, string>;

export type CardDomain = { name: string; version: "1"; chainId: number; verifyingContract: Address } & TypedDataDomain;

const domain = (name: string, verifyingContract: Address, chainId: number): CardDomain => ({
  name,
  version: "1",
  chainId,
  verifyingContract: getAddress(verifyingContract),
});

export const holdAttestorDomain = (holdAttestor: Address, chainId = CARD_CHAIN_ID) => domain("CardHoldAttestor", holdAttestor, chainId);
export const verdictsDomain = (verdictRegistry: Address, chainId = CARD_CHAIN_ID) => domain("CardVerdicts", verdictRegistry, chainId);
export const settlementDomain = (settlementVault: Address, chainId = CARD_CHAIN_ID) => domain("CardSettlement", settlementVault, chainId);
export const stakeVaultDomain = (stakeVaultV2: Address, chainId = CARD_CHAIN_ID) => domain("CardStakeVault", stakeVaultV2, chainId);

export type CardTypedData<P extends CardPrimaryType = CardPrimaryType> = {
  domain: CardDomain;
  types: (typeof CARD_TYPES)[P];
  primaryType: P;
  message: CardMessages[P];
};

/** The typed data to sign or recover for `message` of `primaryType` under `domain`. */
export function cardTypedData<P extends CardPrimaryType>(primaryType: P, domain: CardDomain, message: CardMessages[P]): CardTypedData<P> {
  return { domain, types: CARD_TYPES[primaryType], primaryType, message };
}

/** The EIP-712 digest the contract checks (`hashHold`, `hashVerdict`, ... return the same value). */
export function hashCardTypedData<P extends CardPrimaryType>(td: CardTypedData<P>): Hex {
  return hashTypedData(td as Parameters<typeof hashTypedData>[0]);
}

/** Integers wider than this many bits travel as decimal strings in JSON and are bigints in memory. */
const NUMBER_MAX_BITS = 48;
const intBits = (type: string): number | undefined => {
  const m = /^u?int(\d*)$/.exec(type);
  return m ? Number(m[1] || 256) : undefined;
};

/** Typed data as JSON (bigints as decimal strings); `types` is left out: a reader takes them from `CARD_TYPES`. */
export type CardTypedDataJson = { domain: CardDomain; primaryType: CardPrimaryType; message: Record<string, string | number> };

export function cardTypedDataToJson(td: CardTypedData): CardTypedDataJson {
  const message: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(td.message)) message[k] = typeof v === "bigint" ? v.toString() : (v as string | number);
  return { domain: td.domain, primaryType: td.primaryType, message };
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * Typed data back from JSON, checked against the canonical field list of its primary type (unknown primary type,
 * missing or extra field, or a value of the wrong shape: throws). The types always come from `CARD_TYPES`.
 */
export function cardTypedDataFromJson(json: unknown): CardTypedData {
  const j = json as Partial<CardTypedDataJson> | null;
  if (!j || typeof j !== "object" || typeof j.primaryType !== "string" || !Object.hasOwn(CARD_TYPES, j.primaryType)) throw new Error("typed data: unknown primary type");
  const primaryType = j.primaryType;
  const d = j.domain as Partial<CardDomain> | undefined;
  if (!d || typeof d.name !== "string" || d.version !== "1" || !Number.isSafeInteger(d.chainId) || typeof d.verifyingContract !== "string" || !ADDRESS.test(d.verifyingContract)) {
    throw new Error("typed data: bad domain");
  }
  const fields = (CARD_TYPES[primaryType] as Record<string, readonly { name: string; type: string }[]>)[primaryType]!;
  const raw = j.message ?? {};
  if (typeof raw !== "object" || Object.keys(raw).length !== fields.length) throw new Error("typed data: wrong field count");
  const message: Record<string, unknown> = {};
  for (const f of fields) {
    const v = (raw as Record<string, unknown>)[f.name];
    const bits = intBits(f.type);
    if (bits !== undefined) {
      if (!((typeof v === "string" && /^\d+$/.test(v)) || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0))) throw new Error(`typed data: ${f.name} is not an unsigned integer`);
      const n = BigInt(v);
      if (n >= 1n << BigInt(bits)) throw new Error(`typed data: ${f.name} overflows ${f.type}`);
      message[f.name] = bits <= NUMBER_MAX_BITS ? Number(n) : n;
    } else if (f.type === "bytes32") {
      if (typeof v !== "string" || !HEX32.test(v)) throw new Error(`typed data: ${f.name} is not bytes32`);
      message[f.name] = v.toLowerCase();
    } else if (f.type === "address") {
      if (typeof v !== "string" || !ADDRESS.test(v)) throw new Error(`typed data: ${f.name} is not an address`);
      message[f.name] = getAddress(v);
    } else {
      throw new Error(`typed data: unsupported type ${f.type}`);
    }
  }
  const domainOut: CardDomain = { name: d.name, version: "1", chainId: d.chainId!, verifyingContract: getAddress(d.verifyingContract) };
  return { domain: domainOut, types: CARD_TYPES[primaryType], primaryType, message } as CardTypedData;
}

/** Signatures in ascending signer address order, as `SignerSet.isQuorum` requires (it is also its duplicate check). */
export function sortSignatures<T extends { signer: Address; signature: Hex }>(sigs: readonly T[]): T[] {
  return [...sigs].sort((a, b) => {
    const x = BigInt(a.signer);
    const y = BigInt(b.signer);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

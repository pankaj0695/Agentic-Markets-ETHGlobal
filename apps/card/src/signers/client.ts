/**
 * The service's side of the signer sets: `collect` asks every signer of a set in parallel (each with its own token)
 * and assembles a quorum the contracts accept. An answer counts only when:
 * - its typed data, rebuilt from the canonical card types, is of the expected primary type under the expected domain;
 * - its signature is canonical as OpenZeppelin's ECDSA requires (65 bytes, v 27 or 28, low s) and recovers to the
 *   signer it names;
 * - that signer is in the on-chain member list the caller passes.
 * Answers are grouped by the EIP-712 digest they signed (and the `agree` key, which can only split a group, never join
 * two digests); the largest group of distinct members must reach `threshold`, and exactly `threshold` signatures (the
 * lowest addresses) are returned, ascending, so `SignerSet.isQuorum` never sees more than it needs. The tokens are
 * sent, never logged or thrown; what a signer sends back is bounded in size.
 */
import { cardTypedDataFromJson, hashCardTypedData, sortSignatures, type CardDomain, type CardPrimaryType, type CardTypedData } from "@casheth/shared";
import { recoverTypedDataAddress, type Address, type Hex } from "viem";

export const DEFAULT_SIGNER_TIMEOUT_MS = 15_000;
/** The largest answer read from a signer; anything longer is `BAD_RESPONSE`. */
export const MAX_SIGNER_RESPONSE_BYTES = 64 * 1024;
const MAX_MESSAGE_CHARS = 200;
/** secp256k1 group order / 2: a larger `s` is refused by OpenZeppelin's `ECDSA` (signature malleability). */
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/** Why one signer's answer did not count: its refusal code (`SPEC_MISMATCH`, ...) or a transport or verification code. */
export type SignerRefusal = { url: string; code: string; message?: string; signer?: Address };

export class QuorumError extends Error {
  constructor(
    readonly threshold: number,
    /** The largest number of distinct members that agreed. */
    readonly agreeing: number,
    readonly refusals: SignerRefusal[],
  ) {
    super(`signer quorum not met: ${agreeing} of ${threshold} agree; ${refusals.map((r) => `${r.url} ${r.code}`).join(", ") || "no refusals"}`);
    this.name = "QuorumError";
  }
}

export type Quorum<T> = {
  struct: T;
  typedData: CardTypedData;
  /** Exactly `threshold` signatures, ascending by signer address, as `SignerSet.isQuorum` requires. */
  signatures: Hex[];
  signers: Address[];
};

export type CollectOptions = {
  /** The set's members on chain (`SignerSet.signers()`): an answer from anyone else is `NOT_A_MEMBER`. */
  members: readonly Address[];
  /** The primary type and domain the consuming contract checks: other answers are `WRONG_TYPE` / `WRONG_DOMAIN`. */
  expect: { primaryType: CardPrimaryType; domain: CardDomain };
  timeoutMs?: number;
  fetch?: typeof fetch;
};

/** One signer of a set: its URL and its own bearer token. */
export type SignerEndpoint = { url: string; token: string };

const stringify = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x));

/** Default agreement key: every field of the struct. */
export const allFields = (struct: unknown): string => {
  const o = struct as Record<string, unknown>;
  return stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
};

type Valid = { url: string; signer: Address; signature: Hex; typedData: CardTypedData };

const sameDomain = (a: CardDomain, b: CardDomain) =>
  a.name === b.name && a.version === b.version && a.chainId === b.chainId && a.verifyingContract.toLowerCase() === b.verifyingContract.toLowerCase();

/** 65 bytes `r || s || v` with `v` 27 or 28 and `s <= n/2`: the only form `ECDSA.tryRecover` accepts. */
export function isCanonicalSignature(signature: string): boolean {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return false;
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = parseInt(signature.slice(130, 132), 16);
  return (v === 27 || v === 28) && s > 0n && s <= HALF_N;
}

/** The response body as text, or undefined when it is longer than the cap. */
async function readCapped(res: Response, max: number): Promise<string | undefined> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function ask({ url, token }: SignerEndpoint, path: string, body: unknown, o: CollectOptions, members: Set<string>): Promise<Valid | SignerRefusal> {
  const doFetch = o.fetch ?? fetch;
  const target = `${url.replace(/\/+$/, "")}${path}`;
  let json: Record<string, unknown>;
  let res: Response;
  try {
    res = await doFetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: stringify(body),
      signal: AbortSignal.timeout(o.timeoutMs ?? DEFAULT_SIGNER_TIMEOUT_MS),
    });
    const text = await readCapped(res, MAX_SIGNER_RESPONSE_BYTES);
    if (text === undefined) return { url, code: "BAD_RESPONSE" };
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { url, code: res.ok ? "BAD_RESPONSE" : `HTTP_${res.status}` };
    }
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    return { url, code: name === "TimeoutError" || name === "AbortError" ? "TIMEOUT" : "UNREACHABLE" };
  }
  if (!res.ok) {
    // A signer's own words are untrusted: only a plain code is kept as given, and the message is cut short.
    const code = typeof json?.error === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(json.error) ? json.error : `HTTP_${res.status}`;
    return { url, code, ...(typeof json?.message === "string" ? { message: json.message.slice(0, MAX_MESSAGE_CHARS) } : {}) };
  }
  const signer = json?.signer;
  const signature = json?.signature;
  if (typeof signer !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(signer) || typeof signature !== "string") return { url, code: "BAD_RESPONSE" };
  let typedData: CardTypedData;
  try {
    typedData = cardTypedDataFromJson(json.typedData);
  } catch {
    return { url, code: "BAD_RESPONSE", signer: signer as Address };
  }
  if (typedData.primaryType !== o.expect.primaryType) return { url, code: "WRONG_TYPE", signer: signer as Address };
  if (!sameDomain(typedData.domain, o.expect.domain)) return { url, code: "WRONG_DOMAIN", signer: signer as Address };
  if (!isCanonicalSignature(signature)) return { url, code: "NON_CANONICAL", signer: signer as Address };
  let recovered: Address;
  try {
    recovered = await recoverTypedDataAddress({ ...typedData, signature: signature as Hex } as Parameters<typeof recoverTypedDataAddress>[0]);
  } catch {
    return { url, code: "BAD_SIGNATURE", signer: signer as Address };
  }
  if (recovered.toLowerCase() !== signer.toLowerCase()) return { url, code: "BAD_SIGNATURE", signer: signer as Address };
  if (!members.has(recovered.toLowerCase())) return { url, code: "NOT_A_MEMBER", signer: recovered };
  return { url, signer: recovered, signature: signature as Hex, typedData };
}

/**
 * Calls `path` on every signer (each with its own token) with `body`, in parallel, each within the timeout (15 s by
 * default), and returns the struct at least `threshold` distinct members signed (one digest, and one `agree` key, all
 * fields by default), with exactly `threshold` signatures ascending by signer. Throws `QuorumError` with each signer's
 * refusal code otherwise.
 */
export async function collect<T>(
  signers: SignerEndpoint[],
  path: string,
  body: unknown,
  threshold: number,
  agree: ((struct: T) => string) | undefined,
  o: CollectOptions,
): Promise<Quorum<T>> {
  if (!Number.isInteger(threshold) || threshold < 1) throw new Error("collect: threshold must be a positive integer");
  const members = new Set(o.members.map((m) => m.toLowerCase()));
  const key = agree ?? allFields;
  const answers = await Promise.all(signers.map((s) => ask(s, path, body, o, members)));
  const refusals: SignerRefusal[] = [];
  const groups = new Map<string, Map<string, Valid>>();
  for (const a of answers) {
    if (!("signature" in a)) {
      refusals.push(a);
      continue;
    }
    const group = `${hashCardTypedData(a.typedData)}|${key(a.typedData.message as T)}`;
    const members = groups.get(group) ?? new Map<string, Valid>();
    // One signer counts once, whichever URLs it answers on: a repeated signer would break the ascending order.
    if (!members.has(a.signer.toLowerCase())) members.set(a.signer.toLowerCase(), a);
    groups.set(group, members);
  }
  let best: Valid[] = [];
  for (const g of groups.values()) if (g.size > best.length) best = [...g.values()];
  if (best.length < threshold) {
    for (const g of groups.values()) {
      if (g.size === best.length && [...g.values()][0] === best[0]) continue;
      for (const v of g.values()) refusals.push({ url: v.url, code: "DISAGREE", signer: v.signer });
    }
    throw new QuorumError(threshold, best.length, refusals);
  }
  const chosen = sortSignatures(best).slice(0, threshold);
  return {
    struct: chosen[0]!.typedData.message as T,
    typedData: chosen[0]!.typedData,
    signatures: chosen.map((s) => s.signature),
    signers: chosen.map((s) => s.signer),
  };
}

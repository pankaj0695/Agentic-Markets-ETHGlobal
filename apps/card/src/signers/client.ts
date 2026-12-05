/**
 * The service's side of the signer sets: `collect` asks every signer of a set in parallel and assembles a quorum the
 * contracts accept. Each answer is verified before it counts: its typed data is rebuilt from the canonical card types,
 * its signature must recover to the signer it names, and (when the caller says which) its primary type and domain must
 * be the expected ones. Answers are grouped by what they signed (domain, primary type and the `agree` key of the
 * struct); the largest group of distinct signers must reach `threshold`. The token is sent, never logged or thrown.
 */
import { cardTypedDataFromJson, sortSignatures, type CardDomain, type CardPrimaryType, type CardTypedData } from "@casheth/shared";
import { recoverTypedDataAddress, type Address, type Hex } from "viem";

export const DEFAULT_SIGNER_TIMEOUT_MS = 15_000;

/** Why one signer's answer did not count: its refusal code (`SPEC_MISMATCH`, ...) or a transport or verification code. */
export type SignerRefusal = { url: string; code: string; message?: string; signer?: Address };

export class QuorumError extends Error {
  constructor(
    readonly threshold: number,
    /** The largest number of distinct signers that agreed. */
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
  /** Ascending by signer address, as `SignerSet.isQuorum` requires. */
  signatures: Hex[];
  signers: Address[];
};

export type CollectOptions = {
  timeoutMs?: number;
  /** Answers of another primary type or under another domain do not count (`WRONG_TYPE`, `WRONG_DOMAIN`). */
  expect?: { primaryType?: CardPrimaryType; domain?: CardDomain };
  fetch?: typeof fetch;
};

const stringify = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x));

/** Default agreement key: every field of the struct. */
export const allFields = (struct: unknown): string => {
  const o = struct as Record<string, unknown>;
  return stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
};

type Valid = { url: string; signer: Address; signature: Hex; typedData: CardTypedData };

const sameDomain = (a: CardDomain, b: CardDomain) =>
  a.name === b.name && a.version === b.version && a.chainId === b.chainId && a.verifyingContract.toLowerCase() === b.verifyingContract.toLowerCase();

/** One signer of a set: its URL and its own bearer token. */
export type SignerEndpoint = { url: string; token: string };

async function ask({ url, token }: SignerEndpoint, path: string, body: unknown, o: CollectOptions): Promise<Valid | SignerRefusal> {
  const doFetch = o.fetch ?? fetch;
  const target = `${url.replace(/\/+$/, "")}${path}`;
  let res: Response;
  try {
    res = await doFetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: stringify(body),
      signal: AbortSignal.timeout(o.timeoutMs ?? DEFAULT_SIGNER_TIMEOUT_MS),
    });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    return { url, code: name === "TimeoutError" || name === "AbortError" ? "TIMEOUT" : "UNREACHABLE" };
  }
  let json: Record<string, unknown>;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    return { url, code: res.ok ? "BAD_RESPONSE" : `HTTP_${res.status}` };
  }
  if (!res.ok) {
    const code = typeof json?.error === "string" ? json.error : `HTTP_${res.status}`;
    return { url, code, ...(typeof json?.message === "string" ? { message: json.message } : {}) };
  }
  const signer = json?.signer;
  const signature = json?.signature;
  if (typeof signer !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(signer) || typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) {
    return { url, code: "BAD_RESPONSE" };
  }
  let typedData: CardTypedData;
  try {
    typedData = cardTypedDataFromJson(json.typedData);
  } catch {
    return { url, code: "BAD_RESPONSE", signer: signer as Address };
  }
  if (o.expect?.primaryType && typedData.primaryType !== o.expect.primaryType) return { url, code: "WRONG_TYPE", signer: signer as Address };
  if (o.expect?.domain && !sameDomain(typedData.domain, o.expect.domain)) return { url, code: "WRONG_DOMAIN", signer: signer as Address };
  let recovered: Address;
  try {
    recovered = await recoverTypedDataAddress({ ...typedData, signature: signature as Hex } as Parameters<typeof recoverTypedDataAddress>[0]);
  } catch {
    return { url, code: "BAD_SIGNATURE", signer: signer as Address };
  }
  if (recovered.toLowerCase() !== signer.toLowerCase()) return { url, code: "BAD_SIGNATURE", signer: signer as Address };
  return { url, signer: recovered, signature: signature as Hex, typedData };
}

/**
 * Calls `path` on every signer (each with its own token) with `body`, in parallel, each within the timeout (15 s by default), and
 * returns the struct at least `threshold` distinct signers agree on (by `agree`, all fields by default) with their
 * signatures ascending by signer. Throws `QuorumError` with each signer's refusal code otherwise.
 */
export async function collect<T>(
  signers: SignerEndpoint[],
  path: string,
  body: unknown,
  threshold: number,
  agree: (struct: T) => string = allFields,
  o: CollectOptions = {},
): Promise<Quorum<T>> {
  if (!Number.isInteger(threshold) || threshold < 1) throw new Error("collect: threshold must be a positive integer");
  const answers = await Promise.all(signers.map((s) => ask(s, path, body, o)));
  const refusals: SignerRefusal[] = [];
  const groups = new Map<string, Map<string, Valid>>();
  for (const a of answers) {
    if (!("signature" in a)) {
      refusals.push(a);
      continue;
    }
    const td = a.typedData;
    const key = `${stringify(td.domain)}|${td.primaryType}|${agree(td.message as T)}`;
    const group = groups.get(key) ?? new Map<string, Valid>();
    // One signer counts once, whichever URLs it answers on: a repeated signer would break the ascending order.
    if (!group.has(a.signer.toLowerCase())) group.set(a.signer.toLowerCase(), a);
    groups.set(key, group);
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
  const sorted = sortSignatures(best);
  return {
    struct: best[0]!.typedData.message as T,
    typedData: best[0]!.typedData,
    signatures: sorted.map((s) => s.signature),
    signers: sorted.map((s) => s.signer),
  };
}

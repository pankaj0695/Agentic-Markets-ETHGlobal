/**
 * The service's quorums of independent signers (attestors, evaluators, arbiters): each set's members and threshold
 * are read from its on-chain `SignerSet` at start and read again when a signer is dropped as a non-member or a
 * submission reverts `QUORUM_NOT_MET` (`refresh`). `collect` (signers/client.ts) assembles the quorum; the answer
 * bodies of the chosen signers (an evaluator's checks, say) are kept as well, read through `collect`'s own fetch with
 * the same size cap.
 */
import { SignerSetAbi } from "@credeth/shared";
import type { Address, PublicClient } from "viem";
import { MAX_SIGNER_RESPONSE_BYTES, QuorumError, collect, type CollectOptions, type Quorum, type SignerEndpoint } from "../signers/client.js";

export type SignerRole = "attestors" | "evaluators" | "arbiters";
export const SIGNER_ROLES: readonly SignerRole[] = ["attestors", "evaluators", "arbiters"];

export type SignerSetView = { members: Address[]; threshold: number };
/** A quorum, plus each chosen signer's whole answer (same order as `signers`). */
export type GovQuorum<T> = Quorum<T> & { bodies: Record<string, unknown>[] };

export interface QuorumPort {
  /** The set's members and threshold as last read from the chain. */
  set(role: SignerRole): Promise<SignerSetView>;
  /** Reads the set from the chain again (after `NOT_A_MEMBER` or a `QUORUM_NOT_MET` revert). */
  refresh(role: SignerRole): Promise<void>;
  collect<T>(role: SignerRole, path: string, body: unknown, expect: CollectOptions["expect"], agree?: (struct: T) => string): Promise<GovQuorum<T>>;
}

/** A `SignerSet`'s members and threshold. */
export async function readSignerSet(client: Pick<PublicClient, "readContract">, address: Address): Promise<SignerSetView> {
  const [members, threshold] = await Promise.all([
    client.readContract({ address, abi: SignerSetAbi, functionName: "signers" }),
    client.readContract({ address, abi: SignerSetAbi, functionName: "threshold" }),
  ]);
  return { members: [...members], threshold: Number(threshold) };
}

async function textCapped(res: Response, max: number): Promise<string | undefined> {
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

export function liveQuorums(o: {
  endpoints: Record<SignerRole, SignerEndpoint[]>;
  sets: Record<SignerRole, Address>;
  read(address: Address): Promise<SignerSetView>;
  /** Sets already read at start (start-up checks), so the first collection needs no read. */
  initial?: Partial<Record<SignerRole, SignerSetView>>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): QuorumPort {
  const cache = new Map<SignerRole, SignerSetView>(Object.entries(o.initial ?? {}) as [SignerRole, SignerSetView][]);
  const port: QuorumPort = {
    async set(role) {
      const cached = cache.get(role);
      if (cached) return cached;
      const view = await o.read(o.sets[role]);
      cache.set(role, view);
      return view;
    },
    async refresh(role) {
      cache.set(role, await o.read(o.sets[role]));
    },
    async collect<T>(role: SignerRole, path: string, body: unknown, expect: CollectOptions["expect"], agree?: (struct: T) => string) {
      const { members, threshold } = await port.set(role);
      const bodies = new Map<string, Record<string, unknown>>();
      const base = o.fetch ?? fetch;
      const keeping: typeof fetch = async (input, init) => {
        const res = await base(input, init);
        if (res.ok) {
          const text = await textCapped(res.clone(), MAX_SIGNER_RESPONSE_BYTES).catch(() => undefined);
          try {
            const json = text === undefined ? undefined : (JSON.parse(text) as Record<string, unknown>);
            if (json && typeof json.signer === "string") bodies.set(json.signer.toLowerCase(), json);
          } catch {
            // `collect` reports the malformed answer itself
          }
        }
        return res;
      };
      try {
        const q = await collect<T>(o.endpoints[role], path, body, threshold, agree, { members, expect, fetch: keeping, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
        return { ...q, bodies: q.signers.map((s) => bodies.get(s.toLowerCase()) ?? {}) };
      } catch (err) {
        // A signer the cached list does not know may have been added on chain since: read the set again.
        if (err instanceof QuorumError && err.refusals.some((r) => r.code === "NOT_A_MEMBER")) await port.refresh(role).catch(() => {});
        throw err;
      }
    },
  };
  return port;
}

/** What a signer answers on `GET /health` (bearer token): its address, or why it could not be read. */
export async function signerHealth(e: SignerEndpoint, f: typeof fetch = fetch, timeoutMs = 10_000): Promise<{ signer: Address } | { down: string }> {
  try {
    const res = await f(`${e.url.replace(/\/+$/, "")}/health`, { headers: { authorization: `Bearer ${e.token}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { down: `HTTP ${res.status}` };
    const json = JSON.parse((await textCapped(res, 4096)) ?? "{}") as { signer?: unknown };
    if (typeof json.signer !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(json.signer)) return { down: "no signer address in its answer" };
    return { signer: json.signer as Address };
  } catch (err) {
    return { down: err instanceof Error ? err.name : "unreachable" };
  }
}

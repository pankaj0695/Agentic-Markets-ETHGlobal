/**
 * CredETH owner app data: the treasury (`GET /treasury` on the MCP read API, proxied from the bridge), the credit
 * officer's decisions and holds, and the bridge's meta-transaction endpoints (`POST /meta/build`, `POST /meta/submit`).
 *
 * The owner signs the meta-transaction's raw EIP-712 digest (`unsigned.message`) with the vault key: the contract
 * recovers the signer from that digest (never a `personal_sign` message). The digest is recomputed and the action
 * checked in the browser first (`metatx.ts`). Amounts: `usdcBalance`, `allowance`, caps
 * and `pending[].amountUsdc` are decimal USDC strings; `bridged[].amount` is USDC base units. No BigInt literals
 * (the frontend targets ES2017).
 */
import { API_URL } from "@/lib/admin/api";
import { verifyOwnerMeta, type Expectation } from "./metatx";

export const BRIDGE_URL = process.env.NEXT_PUBLIC_BRIDGE_URL || "http://localhost:4040";

export type PendingTopUp = { txId: string; amountUsdc: string; ref: string; requester: string; releaseTime: string };
export type BridgedTopUp = {
  key: string;
  ref: string;
  amount: string;
  reviewed: boolean;
  baseTx: string;
  baseExplorer: string;
  hederaTxId?: string;
  hashscan?: string;
  paidAt?: string;
};

export type TreasuryView =
  | { available: false }
  | {
      available: true;
      account: string;
      owner: string;
      usdcBalance: string;
      allowance: string;
      caps: { small: string; daily: string; large: string; instantSpentToday: string };
      pending: PendingTopUp[];
      bridged: BridgedTopUp[];
      flows: { name: string; open: boolean; missing: string[] }[];
      open: boolean;
      topUp: string;
    };

export type Verdict = { kind: string; ok: boolean; reason?: string; route?: string };
export type Executed = { kind: string; txHash?: string; hashscan?: string; ref?: string; error?: string; amount?: string };
export type Signal = { kind: string; [k: string]: unknown };
export type Decision = {
  cycleId: string;
  agent?: string;
  at: string;
  signals: Signal[];
  proposals: { kind: string; [k: string]: unknown }[];
  verdicts: Verdict[];
  executed: Executed[];
  rationale?: string;
  rationaleHash?: string;
  hcsSequence: number | null;
  seq: number;
};
export type Hold = { facilityId: string; placedBy: string; reason: string; evidence: string[]; placedAt: number; expiresAt?: number };

/** A Bloxchain meta-transaction as JSON (bigints as decimal strings). */
export type WireMetaTx = {
  txRecord: { txId: string; [k: string]: unknown };
  params: { signer: string; handlerContract: string; [k: string]: unknown };
  message: string;
  signature: string;
  [k: string]: unknown;
};

export type BuildRequest = { kind: "approve" | "cancel"; txId: string } | { kind: "allowance"; amountUsdc: string };
export type Submitted = { kind: string; txHash: string; explorer: string; txId?: string };

type FetchImpl = typeof fetch;
const defaultFetch: FetchImpl = (input, init) => fetch(input, init);

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

export async function fetchTreasury(f: FetchImpl = defaultFetch): Promise<TreasuryView> {
  return json<TreasuryView>(await f(`${API_URL}/treasury`, { cache: "no-store" }));
}

export async function fetchDecisions(limit = 50, f: FetchImpl = defaultFetch): Promise<Decision[]> {
  return json<Decision[]>(await f(`${API_URL}/officer/decisions?limit=${limit}`, { cache: "no-store" }));
}

export async function fetchHolds(f: FetchImpl = defaultFetch): Promise<Hold[]> {
  return json<Hold[]>(await f(`${API_URL}/holds`, { cache: "no-store" }));
}

export async function buildMeta(req: BuildRequest, f: FetchImpl = defaultFetch): Promise<{ unsigned: WireMetaTx; typedData: unknown }> {
  return json(await f(`${BRIDGE_URL}/meta/build`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req) }));
}

export async function submitMeta(metaTx: WireMetaTx, f: FetchImpl = defaultFetch): Promise<Submitted> {
  return json(await f(`${BRIDGE_URL}/meta/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ metaTx }) }));
}

export type DigestSigner = { address: string; sign: (args: { hash: `0x${string}` }) => Promise<`0x${string}`> };

/**
 * Signs the bridge-built meta-transaction's EIP-712 digest with the owner key, after checking that it is exactly the
 * action `expect` describes and that the vault key is the signer it names.
 */
export async function signMeta(account: DigestSigner, built: { unsigned: WireMetaTx; typedData: unknown }, expect: Expectation): Promise<WireMetaTx> {
  const { unsigned } = built;
  if (String(unsigned.params?.signer).toLowerCase() !== account.address.toLowerCase()) {
    throw new Error(`this passkey's key (${account.address}) is not the treasury owner (${String(unsigned.params?.signer)})`);
  }
  verifyOwnerMeta(unsigned, built.typedData, expect);
  return { ...unsigned, signature: await account.sign({ hash: unsigned.message as `0x${string}` }) };
}

/** The officer's rationale for the decision that made a top-up request (matched by `ref`). */
export function rationaleFor(ref: string, decisions: Decision[]): string | undefined {
  const r = ref.toLowerCase();
  return decisions.find((d) => d.executed.some((e) => e.ref?.toLowerCase() === r))?.rationale;
}

/** "2.5" -> "$2.50". */
export function usd(decimal: string): string {
  const [whole = "0", frac = ""] = decimal.split(".");
  const cents = (frac + "00").slice(0, 2);
  return `$${Number(whole).toLocaleString("en-US")}.${cents}`;
}

/** USDC base units ("2000000") -> "2". */
export function unitsToDecimal(units: string): string {
  const digits = units.replace(/^0+/, "") || "0";
  const padded = digits.padStart(7, "0");
  const whole = padded.slice(0, -6).replace(/^0+(?=\d)/, "");
  const frac = padded.slice(-6).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

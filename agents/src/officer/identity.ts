/**
 * The officer's on-chain identity (docs/CREDETH_BUILD.md 3.3): an HCS-14 UAID for "Cash2ETH Credit Officer" on the
 * lender's own Hedera account, published once to the audit topic and kept in `deployments/testnet/officer.json`.
 * The lender's existing `KYARegistry` entry (and its UAID for MCP sign-in) is reused, not replaced.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { buildUaid, type AgentProfile } from "@credeth/hedera";
import type { Address } from "viem";

export const OFFICER_NAME = "Cash2ETH Credit Officer";

export type OfficerIdentity = {
  uaid: string;
  name: string;
  accountId: string;
  evmAddress: Address;
  hcsSequence: number;
  hcsTxId: string;
  publishedAt: string;
};

type IdentityFile = Record<string, OfficerIdentity>;

const read = (file: string): IdentityFile => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as IdentityFile) : {});

/** The stored identity for `account` (an `.env.accounts` prefix such as LENDER_A), if any. */
export function storedIdentity(file: string, account: string): OfficerIdentity | undefined {
  return read(file)[account];
}

/**
 * Publishes the officer's HCS-14 profile on first start and stores it; later starts return the stored entry.
 * `publish` sends the profile as an `AgentRegistered` message (`publishProfile` on the audit topic).
 */
export async function ensureOfficerIdentity(opts: {
  file: string;
  account: string;
  accountId: string;
  evmAddress: Address;
  publish: (profile: AgentProfile) => Promise<{ sequenceNumber: number; txId: string }>;
  now?: () => Date;
}): Promise<{ identity: OfficerIdentity; published: boolean }> {
  const existing = storedIdentity(opts.file, opts.account);
  if (existing && existing.accountId === opts.accountId) return { identity: existing, published: false };
  const { uaid, profile } = await buildUaid({ evmAddress: opts.evmAddress, accountId: opts.accountId, name: OFFICER_NAME, role: "lender", network: "hedera:testnet" });
  const { sequenceNumber, txId } = await opts.publish(profile);
  const identity: OfficerIdentity = {
    uaid,
    name: OFFICER_NAME,
    accountId: opts.accountId,
    evmAddress: opts.evmAddress,
    hcsSequence: sequenceNumber,
    hcsTxId: txId,
    publishedAt: (opts.now?.() ?? new Date()).toISOString(),
  };
  writeFileSync(opts.file, `${JSON.stringify({ ...read(opts.file), [opts.account]: identity }, null, 2)}\n`);
  return { identity, published: true };
}

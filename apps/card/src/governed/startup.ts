/**
 * Governed mode's start-up: the card stack record (`CARD_STACK_FILE`, written by
 * `contracts/script/05_DeployCardStack.s.sol`), the wiring every contract in it must have (to the live router and USDC
 * and to each other, as the spec says), and the configured signers, whose `/health` addresses must be members of
 * their set (a signer that is down is a warning; one that is not a member stops the start).
 */
import { existsSync, readFileSync } from "node:fs";
import { HoldAttestorAbi, RepaymentRouterAbi, SettlementVaultAbi, StakeVaultV2Abi, VerdictRegistryAbi } from "@casheth/shared";
import { getAddress, isAddress, type Address, type PublicClient } from "viem";
import { z } from "zod";
import type { SignerEndpoint } from "../signers/client.js";
import { SIGNER_ROLES, readSignerSet, signerHealth, type SignerRole, type SignerSetView } from "./signers.js";

export type GovernedStack = {
  chainId: number;
  holdAttestor: Address;
  verdictRegistry: Address;
  settlementVault: Address;
  stakeVaultV2: Address;
  attestors: Address;
  evaluators: Address;
  arbiters: Address;
  council?: Address;
  timelock?: Address;
};

const address = z
  .string()
  .refine((v) => isAddress(v, { strict: false }), "not an EVM address")
  .transform((v) => getAddress(v) as Address);

/** The deploy script's record: nested `addresses` (signer sets as `attestorSet`, ...), `roles` and `parameters`. */
const Nested = z.looseObject({
  chainId: z.number().int().positive(),
  addresses: z.looseObject({
    council: address.optional(),
    timelock: address.optional(),
    attestorSet: address,
    evaluatorSet: address,
    arbiterSet: address,
    holdAttestor: address,
    verdictRegistry: address,
    settlementVault: address,
    stakeVaultV2: address,
  }),
});
/** The flat shape (`signers/stack.ts`): addresses at the top level, signer sets as `attestors`, ... */
const Flat = z.looseObject({
  chainId: z.number().int().positive(),
  council: address.optional(),
  timelock: address.optional(),
  attestors: address,
  evaluators: address,
  arbiters: address,
  holdAttestor: address,
  verdictRegistry: address,
  settlementVault: address,
  stakeVaultV2: address,
});

export function loadGovernedStack(path: string): GovernedStack {
  if (!existsSync(path)) throw new Error(`CARD_STACK_FILE ${path} does not exist: deploy the card stack with contracts/script/05_DeployCardStack.s.sol, which writes it`);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`CARD_STACK_FILE ${path} is not valid JSON`);
  }
  const nested = Nested.safeParse(json);
  if (nested.success) {
    const a = nested.data.addresses;
    return {
      chainId: nested.data.chainId,
      holdAttestor: a.holdAttestor,
      verdictRegistry: a.verdictRegistry,
      settlementVault: a.settlementVault,
      stakeVaultV2: a.stakeVaultV2,
      attestors: a.attestorSet,
      evaluators: a.evaluatorSet,
      arbiters: a.arbiterSet,
      ...(a.council ? { council: a.council } : {}),
      ...(a.timelock ? { timelock: a.timelock } : {}),
    };
  }
  const flat = Flat.safeParse(json);
  if (flat.success) {
    const { chainId, holdAttestor, verdictRegistry, settlementVault, stakeVaultV2, attestors, evaluators, arbiters, council, timelock } = flat.data;
    return { chainId, holdAttestor, verdictRegistry, settlementVault, stakeVaultV2, attestors, evaluators, arbiters, ...(council ? { council } : {}), ...(timelock ? { timelock } : {}) };
  }
  const issues = nested.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
  throw new Error(`CARD_STACK_FILE ${path} is not a card stack record (${issues})`);
}

/** What the wiring checks read: the signer sets, the vault's minimum lock and the registry's dispute bond. */
export type GovernedWiring = { sets: Record<SignerRole, SignerSetView>; minLock: bigint; disputeBond: bigint; usdc: Address };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Reads every cross-reference of the stack and refuses to start, naming each one that is wrong: the contracts must sit
 * on the live router (`addresses.json`), its USDC and registry, point at each other, and know the relayer
 * (`CARD_STAKE_CONTROLLER`) as the vault's `controller()` and the registry's `CUSTOMER_RELAY`.
 */
export async function checkGovernedWiring(
  client: Pick<PublicClient, "readContract">,
  stack: GovernedStack,
  expected: { router: Address; usdc: Address; relayer: Address },
): Promise<GovernedWiring> {
  const r = <T,>(address: Address, abi: unknown, functionName: string): Promise<T> => client.readContract({ address, abi, functionName } as never) as Promise<T>;
  const { holdAttestor: H, verdictRegistry: V, settlementVault: S, stakeVaultV2: K } = stack;
  const [routerUsdc, routerRegistry] = await Promise.all([r<Address>(expected.router, RepaymentRouterAbi, "USDC"), r<Address>(expected.router, RepaymentRouterAbi, "REGISTRY")]);
  const reads = await Promise.all([
    r<Address>(H, HoldAttestorAbi, "ATTESTORS"),
    r<Address>(H, HoldAttestorAbi, "REGISTRY"),
    r<Address>(V, VerdictRegistryAbi, "EVALUATORS"),
    r<Address>(V, VerdictRegistryAbi, "ARBITERS"),
    r<Address>(V, VerdictRegistryAbi, "REGISTRY"),
    r<Address>(V, VerdictRegistryAbi, "USDC"),
    r<Address>(V, VerdictRegistryAbi, "CUSTOMER_RELAY"),
    r<Address>(S, SettlementVaultAbi, "ROUTER"),
    r<Address>(S, SettlementVaultAbi, "ATTESTORS"),
    r<Address>(S, SettlementVaultAbi, "VERDICTS"),
    r<Address>(S, SettlementVaultAbi, "stakeVault"),
    r<Address>(K, StakeVaultV2Abi, "ROUTER"),
    r<Address>(K, StakeVaultV2Abi, "HOLDS"),
    r<Address>(K, StakeVaultV2Abi, "ATTESTORS"),
    r<Address>(K, StakeVaultV2Abi, "VERDICTS"),
    r<Address>(K, StakeVaultV2Abi, "SETTLEMENT"),
    r<Address>(K, StakeVaultV2Abi, "USDC"),
    r<Address>(K, StakeVaultV2Abi, "controller"),
    r<bigint>(K, StakeVaultV2Abi, "MIN_LOCK"),
    r<bigint>(V, VerdictRegistryAbi, "DISPUTE_BOND"),
  ]);
  const [hAtt, hReg, vEval, vArb, vReg, vUsdc, vRelay, sRouter, sAtt, sVer, sStake, kRouter, kHolds, kAtt, kVer, kSet, kUsdc, kController] = reads as Address[];
  const minLock = reads[18] as bigint;
  const disputeBond = reads[19] as bigint;
  const checks: [string, string, string][] = [
    ["RepaymentRouter USDC()", routerUsdc, expected.usdc],
    ["HoldAttestor ATTESTORS()", hAtt!, stack.attestors],
    ["HoldAttestor REGISTRY()", hReg!, routerRegistry],
    ["VerdictRegistry EVALUATORS()", vEval!, stack.evaluators],
    ["VerdictRegistry ARBITERS()", vArb!, stack.arbiters],
    ["VerdictRegistry REGISTRY()", vReg!, routerRegistry],
    ["VerdictRegistry USDC()", vUsdc!, routerUsdc],
    ["VerdictRegistry CUSTOMER_RELAY() (the relayer, CARD_STAKE_CONTROLLER)", vRelay!, expected.relayer],
    ["SettlementVault ROUTER()", sRouter!, expected.router],
    ["SettlementVault ATTESTORS()", sAtt!, stack.attestors],
    ["SettlementVault VERDICTS()", sVer!, V],
    ["SettlementVault stakeVault()", sStake!, K],
    ["StakeVaultV2 ROUTER()", kRouter!, expected.router],
    ["StakeVaultV2 HOLDS()", kHolds!, H],
    ["StakeVaultV2 ATTESTORS()", kAtt!, stack.attestors],
    ["StakeVaultV2 VERDICTS()", kVer!, V],
    ["StakeVaultV2 SETTLEMENT()", kSet!, S],
    ["StakeVaultV2 USDC()", kUsdc!, routerUsdc],
    ["StakeVaultV2 controller() (the relayer, CARD_STAKE_CONTROLLER)", kController!, expected.relayer],
  ];
  const wrong = checks.filter(([, got, want]) => !same(got, want)).map(([name, got, want]) => `${name} is ${got}, expected ${want}`);
  if (minLock === 0n) wrong.push("StakeVaultV2 MIN_LOCK() is 0");
  if (wrong.length > 0) throw new Error(`the card stack in CARD_STACK_FILE is not wired as governed mode needs: ${wrong.join("; ")}`);
  const entries = await Promise.all(SIGNER_ROLES.map(async (role) => [role, await readSignerSet(client, stack[role])] as const));
  const sets = Object.fromEntries(entries) as Record<SignerRole, SignerSetView>;
  for (const role of SIGNER_ROLES) {
    if (sets[role].threshold < 1 || sets[role].threshold > sets[role].members.length) throw new Error(`the ${role} SignerSet has threshold ${sets[role].threshold} for ${sets[role].members.length} members`);
  }
  return { sets, minLock, disputeBond, usdc: routerUsdc };
}

/**
 * Every configured signer's `/health` address must be a member of its role's set: one that answers as a non-member
 * stops the start (its signatures would never count); one that does not answer is a warning (it may come up later).
 * Also warns when fewer signers are configured than the threshold needs.
 */
export async function checkSigners(
  endpoints: Record<SignerRole, SignerEndpoint[]>,
  sets: Record<SignerRole, SignerSetView>,
  f: typeof fetch = fetch,
): Promise<{ warnings: string[] }> {
  const warnings: string[] = [];
  const fatal: string[] = [];
  for (const role of SIGNER_ROLES) {
    const members = new Set(sets[role].members.map((m) => m.toLowerCase()));
    const answers = await Promise.all(endpoints[role].map(async (e) => ({ url: e.url, h: await signerHealth(e, f) })));
    let up = 0;
    for (const { url, h } of answers) {
      if ("down" in h) warnings.push(`${role} signer ${url} does not answer /health (${h.down}); collections go on without it`);
      else if (!members.has(h.signer.toLowerCase())) fatal.push(`${role} signer ${url} signs as ${h.signer}, which is not a member of the ${role} SignerSet`);
      else up++;
    }
    if (endpoints[role].length < sets[role].threshold) warnings.push(`only ${endpoints[role].length} ${role} configured for a threshold of ${sets[role].threshold}`);
    else if (up < sets[role].threshold) warnings.push(`only ${up} ${role} answer now for a threshold of ${sets[role].threshold}`);
  }
  if (fatal.length > 0) throw new Error(`governed mode: ${fatal.join("; ")}`);
  return { warnings };
}

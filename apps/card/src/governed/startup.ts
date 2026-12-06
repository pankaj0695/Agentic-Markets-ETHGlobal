/**
 * Governed mode's start-up: the card stack record (`CARD_STACK_FILE`, written by
 * `contracts/script/05_DeployCardStack.s.sol`), the wiring every contract in it must have (to the live router and USDC
 * and to each other, as the spec says), and the configured signers, whose `/health` addresses must be members of
 * their set (a signer that is down is a warning; one that is not a member stops the start).
 */
import { HoldAttestorAbi, RepaymentRouterAbi, SettlementVaultAbi, StakeVaultV2Abi, VerdictRegistryAbi } from "@credeth/shared";
import { ACCEPT_WINDOW_SEC } from "@credeth/engine";
import { zeroAddress, type Address, type PublicClient } from "viem";
import type { SignerEndpoint } from "../signers/client.js";
import { loadCardStack, type CardStack } from "../signers/stack.js";
import { SIGNER_ROLES, readSignerSet, signerHealth, type SignerRole, type SignerSetView } from "./signers.js";

/** The card stack record's addresses (`signers/stack.ts` reads the deploy script's shape). */
export type GovernedStack = CardStack;

/** `CARD_STACK_FILE`: the deploy script's record, read and checked by the loader the signer services share. */
export function loadGovernedStack(path: string): GovernedStack {
  return loadCardStack(path);
}

/** What the wiring checks read: the signer sets, the vault's minimum lock and the registry's dispute bond. */
export type GovernedWiring = {
  sets: Record<SignerRole, SignerSetView>;
  minLock: bigint;
  disputeBond: bigint;
  usdc: Address;
  /** `VerdictRegistry.DISPUTE_WINDOW`, in seconds. */
  disputeWindow: number;
  /** Which of the pausable contracts the guardian has paused now. */
  paused: { holdAttestor: boolean; settlementVault: boolean; stakeVaultV2: boolean };
  /**
   * Financing-only mode, when both vaults' `VERDICTS()` is zero: StakeVaultV2's lock buffer (`LOCK_BUFFER_BPS`) and
   * withdrawal hold (`WITHDRAW_HOLD`, seconds). Absent: the verdict mode.
   */
  financing?: { lockBufferBps: bigint; withdrawHoldSec: number };
};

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
  const [sVerdicts, kVerdicts] = await Promise.all([r<Address>(S, SettlementVaultAbi, "VERDICTS"), r<Address>(K, StakeVaultV2Abi, "VERDICTS")]);
  if (same(sVerdicts, zeroAddress) !== same(kVerdicts, zeroAddress)) {
    const [zero, other] = same(sVerdicts, zeroAddress) ? ["SettlementVault", "StakeVaultV2"] : ["StakeVaultV2", "SettlementVault"];
    throw new Error(`the card stack in CARD_STACK_FILE is not wired as governed mode needs: ${zero} VERDICTS() is zero but ${other} VERDICTS() is not; both or neither must run without verdicts`);
  }
  if (same(sVerdicts, zeroAddress)) return checkFinancingWiring(r, stack, expected, client);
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
    r<bigint>(V, VerdictRegistryAbi, "DISPUTE_WINDOW"),
    r<boolean>(H, HoldAttestorAbi, "paused"),
    r<boolean>(S, SettlementVaultAbi, "paused"),
    r<boolean>(K, StakeVaultV2Abi, "paused"),
  ]);
  const [hAtt, hReg, vEval, vArb, vReg, vUsdc, vRelay, sRouter, sAtt, sVer, sStake, kRouter, kHolds, kAtt, kVer, kSet, kUsdc, kController] = reads as Address[];
  const minLock = reads[18] as bigint;
  const disputeBond = reads[19] as bigint;
  const disputeWindow = Number(reads[20] as bigint);
  const paused = { holdAttestor: reads[21] as boolean, settlementVault: reads[22] as boolean, stakeVaultV2: reads[23] as boolean };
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
  return { sets, minLock, disputeBond, usdc: routerUsdc, disputeWindow, paused };
}

/**
 * Financing-only mode's wiring (no VerdictRegistry, no evaluator or arbiter set): the same cross-references without
 * the verdicts, the attestor set, and StakeVaultV2's lock buffer and withdrawal hold.
 */
async function checkFinancingWiring(
  r: <T>(address: Address, abi: unknown, functionName: string) => Promise<T>,
  stack: GovernedStack,
  expected: { router: Address; usdc: Address; relayer: Address },
  client: Pick<PublicClient, "readContract">,
): Promise<GovernedWiring> {
  const { holdAttestor: H, settlementVault: S, stakeVaultV2: K } = stack;
  const [routerUsdc, routerRegistry] = await Promise.all([r<Address>(expected.router, RepaymentRouterAbi, "USDC"), r<Address>(expected.router, RepaymentRouterAbi, "REGISTRY")]);
  const reads = await Promise.all([
    r<Address>(H, HoldAttestorAbi, "ATTESTORS"),
    r<Address>(H, HoldAttestorAbi, "REGISTRY"),
    r<Address>(S, SettlementVaultAbi, "ROUTER"),
    r<Address>(S, SettlementVaultAbi, "ATTESTORS"),
    r<Address>(S, SettlementVaultAbi, "stakeVault"),
    r<Address>(K, StakeVaultV2Abi, "ROUTER"),
    r<Address>(K, StakeVaultV2Abi, "HOLDS"),
    r<Address>(K, StakeVaultV2Abi, "ATTESTORS"),
    r<Address>(K, StakeVaultV2Abi, "SETTLEMENT"),
    r<Address>(K, StakeVaultV2Abi, "USDC"),
    r<Address>(K, StakeVaultV2Abi, "controller"),
    r<bigint>(K, StakeVaultV2Abi, "MIN_LOCK"),
    r<boolean>(H, HoldAttestorAbi, "paused"),
    r<boolean>(S, SettlementVaultAbi, "paused"),
    r<boolean>(K, StakeVaultV2Abi, "paused"),
    r<bigint>(K, StakeVaultV2Abi, "LOCK_BUFFER_BPS"),
    r<bigint>(K, StakeVaultV2Abi, "WITHDRAW_HOLD"),
  ]);
  const [hAtt, hReg, sRouter, sAtt, sStake, kRouter, kHolds, kAtt, kSet, kUsdc, kController] = reads as Address[];
  const minLock = reads[11] as bigint;
  const checks: [string, string, string][] = [
    ["RepaymentRouter USDC()", routerUsdc, expected.usdc],
    ["HoldAttestor ATTESTORS()", hAtt!, stack.attestors],
    ["HoldAttestor REGISTRY()", hReg!, routerRegistry],
    ["SettlementVault ROUTER()", sRouter!, expected.router],
    ["SettlementVault ATTESTORS()", sAtt!, stack.attestors],
    ["SettlementVault stakeVault()", sStake!, K],
    ["StakeVaultV2 ROUTER()", kRouter!, expected.router],
    ["StakeVaultV2 HOLDS()", kHolds!, H],
    ["StakeVaultV2 ATTESTORS()", kAtt!, stack.attestors],
    ["StakeVaultV2 SETTLEMENT()", kSet!, S],
    ["StakeVaultV2 USDC()", kUsdc!, routerUsdc],
    ["StakeVaultV2 controller() (the relayer, CARD_STAKE_CONTROLLER)", kController!, expected.relayer],
  ];
  const wrong = checks.filter(([, got, want]) => !same(got, want)).map(([name, got, want]) => `${name} is ${got}, expected ${want}`);
  if (minLock === 0n) wrong.push("StakeVaultV2 MIN_LOCK() is 0");
  if (wrong.length > 0) throw new Error(`the card stack in CARD_STACK_FILE is not wired as financing-only mode needs: ${wrong.join("; ")}`);
  const attestors = await readSignerSet(client, stack.attestors);
  if (attestors.threshold < 1 || attestors.threshold > attestors.members.length) throw new Error(`the attestors SignerSet has threshold ${attestors.threshold} for ${attestors.members.length} members`);
  const none: SignerSetView = { members: [], threshold: 0 };
  return {
    sets: { attestors, evaluators: none, arbiters: none },
    minLock,
    disputeBond: 0n,
    usdc: routerUsdc,
    disputeWindow: 0,
    paused: { holdAttestor: reads[12] as boolean, settlementVault: reads[13] as boolean, stakeVaultV2: reads[14] as boolean },
    financing: { lockBufferBps: reads[15] as bigint, withdrawHoldSec: Number(reads[16] as bigint) },
  };
}

/** The customer's accept window after the deadline (`ACCEPT_WINDOW_SEC` of the engine). */
const ACCEPT_WINDOW = Number(ACCEPT_WINDOW_SEC);

/**
 * What start-up should warn about: a dispute window longer than the accept window (every automatic accept then waits
 * past `acceptBy` for the verdict to be final, up to the hold's last safe moment), and contracts the guardian paused
 * (no new job is taken while HoldAttestor or StakeVaultV2 is paused, and no settlement runs while the vault is).
 */
export function wiringWarnings(w: GovernedWiring): string[] {
  const out: string[] = [];
  if (w.disputeWindow > ACCEPT_WINDOW) {
    out.push(`VerdictRegistry DISPUTE_WINDOW is ${w.disputeWindow} s, longer than the ${ACCEPT_WINDOW} s accept window: automatic accepts wait for final verdicts past acceptBy`);
  }
  for (const [name, on] of Object.entries(w.paused)) if (on) out.push(`${name} is paused by its guardian`);
  return out;
}

/**
 * The signer endpoints start-up checks and the flow uses: all of them with verdicts; in financing-only mode the
 * attestors only (`CARD_EVALUATOR_URLS` and `CARD_ARBITER_URLS` are ignored entirely, with one `note` when set).
 */
export function signersInUse(signers: Record<SignerRole, SignerEndpoint[]>, financingOnly: boolean): { endpoints: Record<SignerRole, SignerEndpoint[]>; note?: string } {
  if (!financingOnly) return { endpoints: signers };
  const set = signers.evaluators.length > 0 || signers.arbiters.length > 0;
  return {
    endpoints: { attestors: signers.attestors, evaluators: [], arbiters: [] },
    ...(set ? { note: "financing-only mode: CARD_EVALUATOR_URLS and CARD_ARBITER_URLS are set but unused (nobody judges deliveries); they are not checked" } : {}),
  };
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

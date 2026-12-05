/**
 * The card governance stack record, `deployments/testnet/card-stack.json`, written by
 * `contracts/script/05_DeployCardStack.s.sol`: top-level `chainId`, `deployedBlock`, `deployer`, `parameters`, `roles`
 * and an `addresses` object (the signer sets as `attestorSet`, `evaluatorSet`, `arbiterSet`). Only the addresses and
 * the chain id are read; the flat shape (addresses at the top level, the sets as `attestors`, ...) is read too.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAddress, isAddress, type Address } from "viem";
import { z } from "zod";

/** Repo root, resolved from this file's location (apps/card/{src,dist}/signers/stack.*). */
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
export const CARD_STACK_PATH = `${repoRoot}deployments/testnet/card-stack.json`;

const address = z
  .string()
  .refine((v) => isAddress(v, { strict: false }), "not an EVM address")
  .transform((v) => getAddress(v) as Address);

export const CardStackSchema = z.looseObject({
  chainId: z.number().int().positive(),
  council: address,
  timelock: address,
  attestors: address,
  evaluators: address,
  arbiters: address,
  holdAttestor: address,
  verdictRegistry: address,
  settlementVault: address,
  stakeVaultV2: address,
});

/** The deploy script's shape: the addresses nested under `addresses`. */
const DeployedRecordSchema = z.looseObject({
  chainId: z.number().int().positive(),
  addresses: z.looseObject({
    council: address,
    timelock: address,
    attestorSet: address,
    evaluatorSet: address,
    arbiterSet: address,
    holdAttestor: address,
    verdictRegistry: address,
    settlementVault: address,
    stakeVaultV2: address,
  }),
});

export type CardStack = Pick<z.infer<typeof CardStackSchema>, "chainId" | "council" | "timelock" | "attestors" | "evaluators" | "arbiters" | "holdAttestor" | "verdictRegistry" | "settlementVault" | "stakeVaultV2">;

export function loadCardStack(path: string = CARD_STACK_PATH): CardStack {
  if (!existsSync(path)) throw new Error(`Missing ${path}: deploy the card stack with contracts/script/05_DeployCardStack.s.sol, which writes it.`);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  if (json !== null && typeof json === "object" && "addresses" in json) {
    const deployed = DeployedRecordSchema.safeParse(json);
    if (!deployed.success) {
      const issues = deployed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new Error(`Invalid ${path}: ${issues}`);
    }
    const a = deployed.data.addresses;
    return {
      chainId: deployed.data.chainId,
      council: a.council,
      timelock: a.timelock,
      attestors: a.attestorSet,
      evaluators: a.evaluatorSet,
      arbiters: a.arbiterSet,
      holdAttestor: a.holdAttestor,
      verdictRegistry: a.verdictRegistry,
      settlementVault: a.settlementVault,
      stakeVaultV2: a.stakeVaultV2,
    };
  }
  const result = CardStackSchema.safeParse(json);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid ${path}: ${issues}`);
  }
  const s = result.data;
  return {
    chainId: s.chainId,
    council: s.council,
    timelock: s.timelock,
    attestors: s.attestors,
    evaluators: s.evaluators,
    arbiters: s.arbiters,
    holdAttestor: s.holdAttestor,
    verdictRegistry: s.verdictRegistry,
    settlementVault: s.settlementVault,
    stakeVaultV2: s.stakeVaultV2,
  };
}

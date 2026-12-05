/**
 * The card governance stack record, `deployments/testnet/card-stack.json`, written by
 * `contracts/script/05_DeployCardStack.s.sol`. Only the addresses and the chain id are read; the script's other keys
 * (parameters, deployer, block) pass through untouched.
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

export type CardStack = Pick<z.infer<typeof CardStackSchema>, "chainId" | "council" | "timelock" | "attestors" | "evaluators" | "arbiters" | "holdAttestor" | "verdictRegistry" | "settlementVault" | "stakeVaultV2">;

export function loadCardStack(path: string = CARD_STACK_PATH): CardStack {
  if (!existsSync(path)) throw new Error(`Missing ${path}: deploy the card stack with contracts/script/05_DeployCardStack.s.sol, which writes it.`);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not valid JSON`);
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

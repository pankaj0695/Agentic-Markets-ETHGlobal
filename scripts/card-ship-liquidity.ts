/**
 * Ships ONE additional credit strategy for one demo lender, with more room than the existing ones, so card
 * receivables (whose buyer is the card guarantor) can be funded again. Existing strategies are never docked or
 * changed: `maxPerBuyer` is a per-strategy rule, so a new strategy (new salt) carries its own cap and balance.
 *
 *   pnpm card:liquidity [--lender A|B|C|D] [--usdc 20] [--max-per-buyer 1000] [--salt 11] [--dry-run | --send]
 *
 * Dry run is the default: it reads the chain and prints the plan, and sends nothing. `--send` raises the lender's
 * USDC allowance to Aqua additively (current + the new virtual balance, never lower; `shipLenderStrategy` does
 * it), ships the strategy, re-discovers the open strategies to verify balance and cap, and appends the record
 * (with `"note": "card liquidity"`) to `deployments/testnet/strategies.json`.
 *
 * The new strategy copies the slabs, seller set, max tenor and max advance of the lender's existing open credit
 * strategy (so the card seller stays eligible); `minReserve` is 0. The lender's wallet is never topped up from
 * another account: if its USDC is below the virtual USDC of all its strategies plus the new one, the script stops.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { formatUnits, parseUnits, erc20Abi, keccak256, type Address, type Hex } from "viem";
import type { LenderStrategy, LenderWallet } from "@credeth/aqua";

const LENDERS = ["A", "B", "C", "D"] as const;
type Lender = (typeof LENDERS)[number];

const USAGE = `Usage: pnpm card:liquidity [options]

Ships one extra credit strategy for one lender (slabs, seller set, tenor and advance copied from its existing
credit strategy; minReserve 0). Existing strategies are not docked or changed.

Options:
  --lender <A|B|C|D>        lender wallet (default A)
  --usdc <units>            virtual USDC of the new strategy, whole units, decimals allowed (default 20)
  --max-per-buyer <units>   lifetime USDC cap against one buyer for the new strategy (default 1000)
  --salt <n>                strategy salt, must differ from the lender's existing salts (default 11)
  --dry-run                 print the plan and send nothing (default)
  --send                    perform it: allowance, ship, verify, record in deployments/testnet/strategies.json
  -h, --help                this text
`;

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

function parseUsdc(name: string, text: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(text)) fail(`${name} must be a positive USDC amount with at most 6 decimals, got "${text}"`);
  const units = parseUnits(text, 6);
  if (units <= 0n) fail(`${name} must be greater than 0`);
  return units;
}

function parseCli() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        lender: { type: "string", default: "A" },
        usdc: { type: "string", default: "20" },
        "max-per-buyer": { type: "string", default: "1000" },
        salt: { type: "string", default: "11" },
        "dry-run": { type: "boolean", default: false },
        send: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
    });
  } catch (e) {
    console.error(USAGE);
    return fail((e as Error).message);
  }
  const v = parsed.values;
  if (v.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (v.send && v["dry-run"]) fail("--send and --dry-run are mutually exclusive");
  const lender = String(v.lender).toUpperCase();
  if (!(LENDERS as readonly string[]).includes(lender)) fail(`--lender must be one of ${LENDERS.join("|")}, got "${v.lender}"`);
  if (!/^\d+$/.test(String(v.salt))) fail(`--salt must be a non-negative integer, got "${v.salt}"`);
  return {
    lender: lender as Lender,
    usdc: parseUsdc("--usdc", String(v.usdc)),
    maxPerBuyer: parseUsdc("--max-per-buyer", String(v["max-per-buyer"])),
    salt: BigInt(String(v.salt)),
    send: Boolean(v.send),
  };
}

const cli = parseCli();

// Env, network clients and the deployment are only touched past this point (`--help` and bad flags exit above).
const { hashscan } = await import("@credeth/shared");
const { buildLenderOrder, creditArgs, listOpenStrategies, shipLenderStrategy, slabsOf } = await import("@credeth/aqua");
const { accountEvm, loadDeployment, walletFor } = await import("./lib/c4.js");
const { pub, readJson, ROOT, txRecord, writeJson } = await import("./spikes/lib.js");
type TxRecord = Awaited<ReturnType<typeof txRecord>>;

const STRATEGIES_FILE = `${ROOT}deployments/testnet/strategies.json`;
const usd = (units: bigint) => `${formatUnits(units, 6)} USDC`;

type StrategyRecord = {
  lender: Lender;
  kind: "credit" | "base";
  maker: Address;
  salt: string;
  usdc: string;
  tUsdt?: string;
  strategyHash: Hex;
  order: { maker: Address; traits: string; data: Hex };
  tx: TxRecord;
  note?: string;
};
type StrategiesFile = { network: "testnet"; chainId: 296; strategies: StrategyRecord[]; topUps?: unknown[] };

const deployment = loadDeployment();
const { aqua } = deployment;
// AQUA_FROM_BLOCK starts the log scan later than the Aqua deployment (a full scan is about 1.3M blocks, 10+ min).
// Only safe at or before the first ship of every strategy still open (e.g. the block of the latest redeploy's ships).
const fromBlock = process.env.AQUA_FROM_BLOCK ? BigInt(process.env.AQUA_FROM_BLOCK) : deployment.fromBlock;
const maker = accountEvm(`LENDER_${cli.lender}`);

if (!existsSync(STRATEGIES_FILE)) fail(`${STRATEGIES_FILE} does not exist`);
const file = readJson<StrategiesFile>(STRATEGIES_FILE);

const open = await listOpenStrategies(pub, aqua, { fromBlock });
const mine = open.filter((s) => s.maker.toLowerCase() === maker.toLowerCase());
const credit = mine.filter((s): s is LenderStrategy & { args: NonNullable<LenderStrategy["args"]> } => s.kind === "credit" && !!s.args);
if (credit.length === 0) fail(`lender ${cli.lender} (${maker}) has no open credit strategy to copy the slabs and seller set from`);
const template = credit[0]!;

const usedSalts = new Set<bigint>([...mine.map((s) => s.salt), ...file.strategies.filter((r) => r.maker.toLowerCase() === maker.toLowerCase()).map((r) => BigInt(r.salt))]);
if (usedSalts.has(cli.salt)) fail(`salt ${cli.salt} is already used by lender ${cli.lender} (used: ${[...usedSalts].join(", ")}); pass another --salt`);

const args = creditArgs(slabsOf(template.args.slabMask), {
  sellerSet: template.args.sellerSet,
  maxPerBuyer: cli.maxPerBuyer,
  minReserve: 0n,
  maxTenorDays: template.args.maxTenorDays,
  maxAdvanceBps: template.args.maxAdvanceBps,
});

const built = await buildLenderOrder(pub, aqua.orderBuilder, { maker, rcn: aqua.rcn, usdc: aqua.usdc, args, salt: cli.salt });
const expectedHash = keccak256(built.strategy);
if (open.some((s) => s.strategyHash === expectedHash)) fail(`a strategy with hash ${expectedHash} is already open`);

const balance = await pub.readContract({ address: aqua.usdc, abi: erc20Abi, functionName: "balanceOf", args: [maker] });
const allowance = await pub.readContract({ address: aqua.usdc, abi: erc20Abi, functionName: "allowance", args: [maker, aqua.aqua] });
const committed = mine.reduce((sum, s) => sum + (s.virtual[aqua.usdc] ?? 0n), 0n);
const total = committed + cli.usdc;
const newAllowance = allowance + cli.usdc;

console.log(`${cli.send ? "SEND" : "DRY RUN"}: card liquidity strategy for lender ${cli.lender}`);
console.log(`  lender address       ${maker}`);
console.log(`  wallet USDC          ${usd(balance)}`);
console.log(`  allowance to Aqua    ${usd(allowance)}`);
console.log(`  committed (open)     ${usd(committed)} across ${mine.length} open strategies`);
console.log(`  new allowance        ${usd(newAllowance)} (current + ${usd(cli.usdc)}; never lowered)`);
console.log(`  copied from          ${template.strategyHash} (salt ${template.salt})`);
console.log(`  slabs                ${slabsOf(args.slabMask).join("+")}`);
console.log(`  seller set           ${args.sellerSet.length === 0 ? "(any seller)" : args.sellerSet.join(", ")}`);
console.log(`  max tenor / advance  ${args.maxTenorDays} days / ${args.maxAdvanceBps} bps`);
console.log(`  maxPerBuyer          ${usd(args.maxPerBuyer)}`);
console.log(`  minReserve           ${usd(args.minReserve)}`);
console.log(`  virtual USDC         ${usd(cli.usdc)}`);
console.log(`  salt / hash          ${cli.salt} / ${expectedHash}`);

if (balance < total) {
  fail(`lender ${cli.lender} holds ${usd(balance)}, less than the ${usd(total)} its strategies would commit (${usd(committed)} open + ${usd(cli.usdc)} new); the wallet is not topped up from another account`);
}
if (!cli.send) {
  console.log("dry run: nothing sent. Pass --send to ship it.");
  process.exit(0);
}

const wallet: LenderWallet = walletFor(`LENDER_${cli.lender}`);
if (wallet.account.address.toLowerCase() !== maker.toLowerCase()) fail("the lender key does not match LENDER_*_EVM");

// shipLenderStrategy raises the allowance by exactly `usdcAmount` on top of the current one, then ships.
const shipped = await shipLenderStrategy(wallet, aqua, { args, salt: cli.salt, usdcAmount: cli.usdc });
if (shipped.strategyHash !== expectedHash) fail(`shipped ${shipped.strategyHash}, expected ${expectedHash}`);
const tx = await txRecord(shipped.txHash, `Aqua.ship(${cli.lender} credit, card liquidity)`);
console.log(`  ship tx ${tx.hash} ${tx.hashscan}`);

// Record first: the strategy is live now, so a failed verification must not lose its Shipped tx.
file.strategies.push({
  lender: cli.lender,
  kind: "credit",
  maker,
  salt: cli.salt.toString(),
  usdc: cli.usdc.toString(),
  strategyHash: shipped.strategyHash,
  order: { maker: shipped.order.maker, traits: shipped.order.traits.toString(), data: shipped.order.data },
  tx,
  note: "card liquidity",
});
writeJson(STRATEGIES_FILE, file);
console.log(`  recorded in deployments/testnet/strategies.json`);

const after = await listOpenStrategies(pub, aqua, { fromBlock });
const found = after.find((s) => s.strategyHash === expectedHash);
if (!found) fail(`strategy ${expectedHash} is not listed among the open strategies after shipping`);
if (found.virtual[aqua.usdc] !== cli.usdc) fail(`virtual USDC is ${found.virtual[aqua.usdc]}, expected ${cli.usdc}`);
if (found.args?.maxPerBuyer !== cli.maxPerBuyer) fail(`maxPerBuyer is ${found.args?.maxPerBuyer}, expected ${cli.maxPerBuyer}`);
console.log(`verified: open with ${usd(found.virtual[aqua.usdc]!)} virtual, maxPerBuyer ${usd(found.args!.maxPerBuyer)}, allowance ${usd(found.allowance)}`);
console.log(`explorer: ${tx.hashscan} (${hashscan.tx(tx.transactionId)})`);

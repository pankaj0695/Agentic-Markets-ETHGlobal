/** Entry point of `pnpm officer`: loads `.env` / `.env.accounts`, then runs one cycle or watches. */
import { loadEnv } from "@credeth/shared";
import { formatCycle, liveDeps, parseOfficerArgs, USAGE } from "./cli.js";
import { livePorts } from "./ports.js";
import { runCycle, watch } from "./run.js";

let args;
try {
  args = parseOfficerArgs(process.argv.slice(2));
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  process.exit(1);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const env = loadEnv();
const { deps, client, account, intervalSec, ensureIdentity } = await liveDeps(env, await livePorts(env));
console.log(`Cash2ETH Credit Officer acting for ${account}${args.dryRun ? " (dry run: nothing is executed or recorded)" : ""}`);
try {
  if (!args.dryRun) await ensureIdentity();
  if (args.mode === "once") {
    console.log(formatCycle(await runCycle(deps, { dryRun: args.dryRun, force: true })));
  } else {
    const stop = new AbortController();
    process.once("SIGINT", () => {
      console.log("stopping after the current cycle...");
      stop.abort();
    });
    await watch(deps, args.intervalSec ?? intervalSec, { dryRun: args.dryRun }, stop.signal, (r) => console.log(formatCycle(r)));
  }
} finally {
  await client.close();
}

/**
 * `pnpm card:reconcile`: one reconciliation and proof-of-reserves report now, stored in the card database
 * (`CARD_DB_FILE`) beside the service's own and published to HCS when `CARD_HCS_TOPIC_ID` is set. It reads Stripe, the
 * chain and the jobs, and writes only the report. Prints the summary, the digest and the mismatches; never a secret.
 */
import { resolve } from "node:path";
import { loadEnv } from "@casheth/shared";
import { loadCardConfig } from "./config.js";
import { loadGovernedStack } from "./governed/startup.js";
import { hcsPort, liveReconcileReads, logLine, openCardDb, stripeKeys } from "./live.js";
import { ReportStore, reportDigest, reportSummary, runReconciliation } from "./reconcile.js";
import { JobStore } from "./store.js";
import { liveStripe } from "./stripe.js";

const env = loadEnv();
const cfg = loadCardConfig(env as unknown as Record<string, string | undefined>);
const log = (line: string, fields?: Record<string, unknown>) => console.log(logLine(line, fields));
try {
  const stack = cfg.governed ? loadGovernedStack(resolve(cfg.governed.stackFile)) : undefined;
  const db = openCardDb(cfg, log);
  const store = new JobStore(db);
  const hcs = hcsPort(env, cfg);
  const report = await runReconciliation({
    reads: liveReconcileReads(env, cfg, liveStripe(stripeKeys(cfg)), stack),
    reports: new ReportStore(db),
    jobs: () => store.list(),
    now: () => Math.floor(Date.now() / 1000),
    ...(hcs ? { hcs } : {}),
    audit: (e) => log(`card audit: ${e.type}`, { at: e.at, ...e.fields }),
    log,
  });
  log(`reconciliation ${report.ok ? "ok" : "NOT ok"}: ${reportSummary(report)}`, { digest: reportDigest(report) });
  for (const m of report.mismatches) log(`mismatch ${m.kind}`, { jobId: m.jobId, detail: m.detail });
  for (const e of report.errors) log("unread part", { error: e });
  db.close();
  process.exit(report.ok ? 0 : 1);
} catch (err) {
  console.error(`[card] reconciliation failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

// Writes public/rec/happy-split.json from the settled job's on-chain split (read-only on the card database).
//   node recorder/split.mjs <jobId> <card.db>
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";

const [jobId, dbFile] = process.argv.slice(2);
const db = new DatabaseSync(dbFile, { readOnly: true });
const job = JSON.parse(db.prepare("SELECT data FROM jobs WHERE id = ?").get(jobId).data);
if (job.state !== "settled") throw new Error(`${jobId} is ${job.state}`);
const u = (v) => Number(v) / 1e6;
const s = job.settlement.split;
const total = job.capturedCents / 100;
const lenders = u(s.toLenders);
const principal = u(job.fundedUsdc);
const operator = +(total - lenders - u(s.lenderTip) - u(s.reserveIn) - u(s.feeKept)).toFixed(6);
const shares = [
  { label: "Lenders repaid", detail: `$${principal.toFixed(2)} advance + $${(lenders - principal).toFixed(2)} interest`, usd: lenders, color: "lender" },
  { label: "Lenders' tip share", detail: "their cut of the 5-star tip", usd: u(s.lenderTip), color: "accent2" },
  { label: "Reserve", detail: "backs future losses", usd: u(s.reserveIn), color: "buyer" },
  { label: "Protocol fee", detail: "kept by the vault", usd: u(s.feeKept), color: "worker" },
  { label: "Agent operator", detail: "what the work earned", usd: operator, color: "accent" },
].filter((x) => x.usd > 0);
writeFileSync("public/rec/happy-split.json", JSON.stringify({ jobId, total, shares, tx: job.settlement.tx }, null, 1));
console.log(JSON.stringify({ total, shares: shares.map((x) => [x.label, x.usd]) }));

// The operator's dashboard while a captured job settles on chain: Payback, then Wallet & credit.
//   node recorder/settle.mjs <recDir> <jobId> <card.db>
import { DatabaseSync } from "node:sqlite";
import { Recorder, sleep } from "./cdp.mjs";
import { SITE } from "./customer.mjs";

const [dir, jobId, dbFile] = process.argv.slice(2);
const state = () => { const db = new DatabaseSync(dbFile, { readOnly: true }); try { return JSON.parse(db.prepare("SELECT data FROM jobs WHERE id = ?").get(jobId).data).state; } finally { db.close(); } };
const r = new Recorder("settle-operator", dir, 9357);
try {
  await r.start(`${SITE}/dashboard`);
  await r.record();
  await sleep(2000);
  await r.click({ css: 'button[aria-label="Open seller"]' });
  await sleep(1500);
  await r.click({ text: "Payback", within: "button" });
  r.mark("view payback");
  let last = state();
  r.mark(`state:${last}`);
  const end = Date.now() + 10 * 60_000;
  while (Date.now() < end && last !== "settled") {
    await sleep(1000);
    const s = state();
    if (s !== last) { last = s; r.mark(`state:${s}`); }
  }
  await sleep(6000);
  await r.click({ text: "Wallet & credit", within: "button" });
  r.mark("view wallet");
  await sleep(6000);
  await r.stop();
} finally {
  await r.close();
}

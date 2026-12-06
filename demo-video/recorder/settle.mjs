// The operator's dashboard while a captured job settles on chain: Payback, then Wallet & credit.
//   node recorder/settle.mjs <recDir> <jobId>   (state read from the card service's public audit view, REC_CARD)
import { Recorder, sleep } from "./cdp.mjs";
import { SITE, CARD } from "./customer.mjs";

const [dir, jobId] = process.argv.slice(2);
const state = async () => (await (await fetch(`${CARD}/audit/jobs/${jobId}`)).json()).state;
const r = new Recorder("settle-operator", dir, 9357);
try {
  await r.start(`${SITE}/dashboard`);
  await r.record();
  await sleep(2000);
  await r.click({ css: 'button[aria-label="Open seller"]' });
  await sleep(1500);
  await r.click({ text: "Payback", within: "button" });
  r.mark("view payback");
  let last = await state();
  r.mark(`state:${last}`);
  const end = Date.now() + 10 * 60_000;
  while (Date.now() < end && last !== "settled") {
    await sleep(1000);
    const s = await state();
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

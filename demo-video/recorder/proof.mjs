// After the happy job settles: the worker's x402 spending, the lender's position and returns, the job's public
// record and the proof-of-reserves page.   node recorder/proof.mjs <recDir> <jobId>
import { Recorder, sleep } from "./cdp.mjs";
import { SITE } from "./customer.mjs";

const [dir, jobId] = process.argv.slice(2);
const r = new Recorder("proof", dir, 9353);
const view = async (agent, tabs) => {
  // The dashboard reopens the last agent; forget it so the agent list shows.
  await r.eval("localStorage.clear()");
  await r.goto(`${SITE}/dashboard`);
  await sleep(2200);
  try {
    await r.click({ css: `[aria-label="Open ${agent}"]` });
  } catch (err) {
    console.log("open buttons:", await r.eval(`JSON.stringify([...document.querySelectorAll('[aria-label^="Open"]')].map((e) => e.tagName + ":" + e.getAttribute("aria-label")))`), "url:", r.url);
    await r.dump(`open-${agent}`);
    throw err;
  }
  r.mark(`open ${agent}`);
  await sleep(2600);
  for (const [tab, hold] of tabs) {
    await r.click({ text: tab, within: "button" });
    r.mark(`${agent} ${tab}`);
    await sleep(hold);
  }
};
const scrollPage = async (stops) => {
  for (const [y, ms, hold] of stops) { await r.scrollTo(y, ms); await sleep(hold); }
};

try {
  await r.start(`${SITE}/dashboard`);
  await r.record();
  await view("workerResearch", [["Spending", 6500]]);
  await view("lenderA", [["Positions", 5500], ["Returns", 4500]]);
  await r.goto(`${SITE}/audit/${jobId}`);
  r.mark("audit job");
  await sleep(3500);
  await scrollPage([[520, 2600, 2600], [1100, 2600, 2600], [1700, 2600, 2600], [0, 1800, 800]]);
  await r.goto(`${SITE}/audit/reserves`);
  r.mark("reserves");
  await sleep(4000);
  await scrollPage([[600, 2600, 3000], [1300, 2600, 3000], [0, 1800, 600]]);
  await r.stop();
} finally {
  await r.close();
}

// Live recording of the happy path: the customer's tab (A) and the operator's dashboard (B), side by side in time.
//   node recorder/happy.mjs <recDir>
import { writeFileSync } from "node:fs";
import { Recorder, sleep } from "./cdp.mjs";
import { SITE, hireAndPay, follow } from "./customer.mjs";

const dir = process.argv[2];
const A = new Recorder("happy-customer", dir, 9351);
const B = new Recorder("happy-operator", dir, 9352);
const both = (label) => { A.mark(label); B.mark(label); };
let opBusy = Promise.resolve();
const op = (fn) => { opBusy = opBusy.then(fn).catch((e) => console.error("[operator]", e.message)); return opBusy; };

try {
  await Promise.all([A.start(`${SITE}/hire`), B.start(`${SITE}/dashboard`)]);
  await Promise.all([A.record(), B.record()]);
  op(async () => {
    await sleep(2500);
    await B.click({ css: 'button[aria-label="Open seller"]' });
    B.mark("seller overview");
  });

  const { jobId, token } = await hireAndPay(A, {
    brief: "Compare the top three x402 data APIs on Hedera: price per call, latency and what each one returns.",
    tip: "30%",
  });
  writeFileSync(`${dir}/happy-job.json`, JSON.stringify({ jobId }));
  console.log("job", jobId);

  const job = await follow(jobId, token, async (state) => {
    both(`state:${state}`);
    if (state === "financed") op(async () => { await sleep(2500); await B.click({ text: "Card jobs", within: "button" }); B.mark("view card jobs"); });
    if (state === "passed") {
      op(async () => { await B.click({ text: "Worker agents", within: "button" }); B.mark("view workers"); });
      // The customer reads the preview (the full work is locked until the card is charged), rates it 5 stars and accepts.
      await sleep(1500);
      await A.scrollToTarget({ css: 'section[aria-label="Preview of the delivered work"]' }, { offset: 110, ms: 1600 });
      A.mark("deliverable");
      await sleep(3500);
      for (let i = 0; i < 3; i++) {
        await A.click({ css: 'label:has(input[aria-label="5 stars"])' });
        await sleep(400);
        if (await A.eval(`document.querySelector('input[aria-label="5 stars"]')?.checked === true`)) break;
      }
      A.mark("5 stars");
      await sleep(1400);
      // Only press Accept once the 5-star tip shows in the button's amount.
      await A.waitFor(`[...document.querySelectorAll('button')].some((b) => /Accept, pay \\$6\\.50/.test(b.innerText))`, { timeout: 8000 });
      await A.click({ text: "Accept, pay", within: "button" });
      A.mark("accept");
      await sleep(1500);
      await A.scrollTo(0, 1500);
    }
    if (state === "captured") op(async () => { await B.click({ text: "Payback", within: "button" }); B.mark("view payback"); });
  }, (s) => ["settled", "failed", "released", "covered", "cancelled"].includes(s));
  console.log("final", job.state);

  await sleep(4000);
  // The card is charged: the full work unlocks, with its hash checked against the one committed at delivery.
  await A.scrollToTarget({ css: 'section[aria-label="Delivered work"]' }, { offset: 110, ms: 1800 });
  A.mark("unlocked");
  await sleep(4500);
  await A.scrollTo(0, 1600);
  await sleep(1500);
  // The settled page: what was charged and where it went.
  await A.scrollTo(380, 2200);
  await sleep(3500);
  await A.scrollTo(900, 2400);
  await sleep(3500);
  await A.scrollTo(0, 1800);
  await sleep(1500);
  await op(async () => { await sleep(1000); await B.click({ text: "Wallet & credit", within: "button" }); B.mark("view wallet"); await sleep(5000); });
  await Promise.all([A.stop(), B.stop()]);
} finally {
  await Promise.all([A.close(), B.close()]);
}

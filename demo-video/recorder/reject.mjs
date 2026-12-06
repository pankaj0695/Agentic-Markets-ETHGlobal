// Live recording of the failure path: the customer rejects the delivered work, the hold is released, nothing is
// charged, the full work stays locked, and the operator's stake repays the lenders ("covered"). Tab A is the customer, tab B the operator.
//   node recorder/reject.mjs <recDir>
import { writeFileSync } from "node:fs";
import { Recorder, sleep } from "./cdp.mjs";
import { SITE, hireAndPay, follow } from "./customer.mjs";

const dir = process.argv[2];
const A = new Recorder("reject-customer", dir, 9355);
const B = new Recorder("reject-operator", dir, 9356);
const both = (label) => { A.mark(label); B.mark(label); };
let opBusy = Promise.resolve();
let stopped = false;
const op = (fn) => { opBusy = opBusy.then(fn).catch((e) => console.error("[operator]", e.message)); return opBusy; };

try {
  await Promise.all([A.start(`${SITE}/hire`), B.start(`${SITE}/dashboard`)]);
  await Promise.all([A.record(), B.record()]);
  op(async () => {
    await sleep(2500);
    await B.click({ css: 'button[aria-label="Open seller"]' });
    await sleep(1500);
    await B.click({ text: "Card jobs", within: "button" });
    B.mark("view card jobs");
  });

  const { jobId, token } = await hireAndPay(A, {
    brief: "Summarise this week's Hedera governance proposals and what each one changes.",
  });
  writeFileSync(`${dir}/reject-job.json`, JSON.stringify({ jobId }));
  console.log("job", jobId);

  const job = await follow(jobId, token, async (state) => {
    both(`state:${state}`);
    if (state === "passed") {
      await sleep(1500);
      await A.scrollToTarget({ css: 'section[aria-label="Preview of the delivered work"]' }, { offset: 110, ms: 1600 });
      A.mark("deliverable");
      await sleep(3000);
      await A.click({ text: "Reject and release my card", within: "button" });
      A.mark("reject");
      await sleep(1600);
      await A.click({ text: "Yes, reject and release my card", within: "button" });
      A.mark("confirm reject");
      await sleep(1500);
      await A.scrollTo(0, 1500);
    }
    if (state === "released") op(async () => { await B.click({ text: "Payback", within: "button" }); B.mark("view payback"); });
  }, (s) => ["covered", "settled", "failed", "cancelled"].includes(s));
  console.log("final", job.state);

  await sleep(4000);
  await A.scrollTo(420, 2200);
  await sleep(3500);
  await A.scrollTo(0, 1800);
  await sleep(1000);
  await op(async () => { await B.click({ text: "Wallet & credit", within: "button" }); B.mark("view wallet"); await sleep(4500); });
  // The public record of the rejected job.
  await A.goto(`${SITE}/audit/${jobId}`);
  A.mark("audit");
  await sleep(3500);
  await A.scrollTo(560, 2600);
  await sleep(3000);
  await A.scrollTo(1150, 2600);
  await sleep(3000);
  await Promise.all([A.stop(), B.stop()]);
  stopped = true;
} finally {
  // Keep whatever was recorded even if a step failed.
  if (!stopped) await Promise.all([A.stop(), B.stop()]).catch(() => {});
  await Promise.all([A.close(), B.close()]);
}

// The home page: the hero and its money-flow diagram playing.   node recorder/landing.mjs <recDir>
import { Recorder, sleep } from "./cdp.mjs";
import { SITE } from "./customer.mjs";

const dir = process.argv[2];
const r = new Recorder("landing", dir, 9354);
try {
  await r.start(`${SITE}/`);
  await sleep(2500);
  await r.record();
  await r.moveTo(1100, 520, 1600);
  await sleep(11000);
  await r.scrollToTarget({ css: "#sides" }, { offset: 90, ms: 2400 });
  r.mark("sides");
  await sleep(4500);
  await r.stop();
} finally {
  await r.close();
}

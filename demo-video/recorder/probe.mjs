// Probe: opens /hire, continues to Stripe Checkout and lists its form fields. Pays nothing.
import { Recorder, sleep } from "./cdp.mjs";

const r = new Recorder("probe", process.argv[2], 9341);
await r.start("http://localhost:3000/hire");
await r.record();
await r.click({ css: "textarea" });
await r.type("Probe: list the checkout fields.", { cps: 60 });
await r.click({ text: "Continue to card" });
await r.waitFor("location.host.includes('stripe.com')", { timeout: 30000 });
await sleep(6000);
console.log(await r.eval(`JSON.stringify([...document.querySelectorAll('input,select,button')].map(e => ({tag: e.tagName, id: e.id, name: e.name, type: e.type, ph: e.placeholder, text: (e.innerText||'').slice(0,40), vis: e.getBoundingClientRect().width > 0})))`));
console.log(await r.eval("location.href.slice(0, 60)"));
await r.stop();
await r.close();

// The customer's side of a card job, shared by the happy and reject recordings: hire on /hire, pay the hold on Stripe
// Checkout in test mode (card 4242), land on the job page, then follow the job's state through the card API.
import { sleep } from "./cdp.mjs";

// SITE: the frontend being recorded. CARD: its card service (the hosted one on the VM, or a local one).
export const SITE = process.env.REC_SITE ?? "http://localhost:3000";
export const CARD = process.env.REC_CARD ?? "http://127.0.0.1:4050";

export async function hireAndPay(r, { brief, tip }) {
  await sleep(1200);
  await r.moveTo(720, 300, 900);
  await r.click({ css: "textarea" });
  await r.type(brief, { cps: 26 });
  r.mark("brief typed");
  await sleep(500);
  if (tip) {
    await r.click({ text: tip, within: "label, button" });
    r.mark(`tip ${tip}`);
    await sleep(700);
  }
  // A flaky chain read can make the card service refuse a job for a moment (STAKE_UNAVAILABLE): press again.
  for (let attempt = 0; ; attempt++) {
    await r.click({ text: "Continue to card", within: "button" });
    r.mark(attempt === 0 ? "continue to card" : `continue to card, retry ${attempt}`);
    try {
      await r.waitFor("location.host.includes('stripe.com')", { timeout: 15000 });
      break;
    } catch (err) {
      if (attempt >= 5) throw err;
      console.log(`[checkout] no Stripe page yet, pressing Continue again (${attempt + 1})`);
      await sleep(4000);
    }
  }
  r.mark("stripe checkout");
  await sleep(2500);
  try {
    await payOnCheckout(r);
    // Stripe returns to the card service's configured frontend (the hosted site); hand the same job page over to SITE.
    await r.waitFor("location.pathname.startsWith('/hire/job_')", { timeout: 90000 });
    const back = new URL(r.url);
    if (back.origin !== new URL(SITE).origin) {
      await r.goto(`${SITE}${back.pathname}${back.search}${back.hash}`);
      await sleep(1500);
    }
  } catch (err) {
    await r.dump("checkout-fail");
    throw err;
  }
  r.mark("job page");
  const url = new URL(r.url);
  const jobId = url.pathname.split("/").pop();
  const token = url.searchParams.get("token") ?? url.hash.match(/token=([^&]+)/)?.[1];
  if (!token) throw new Error(`no token in the return URL ${url.pathname}`);
  return { jobId, token };
}

/** Fills Stripe Checkout (test mode) with card 4242 and pays. The form lives in cross-origin Stripe iframes. */
export async function payOnCheckout(r, { onStage = async () => {} } = {}) {
  const norm = (v) => String(v ?? "").replace(/[^0-9a-z@.]/gi, "").toLowerCase();
  // Types into a field and reads it back; a field that lost keystrokes (frame still loading) is cleared and retyped.
  const field = async (css, text, opts = {}) => {
    const find = `[...document.querySelectorAll(${JSON.stringify(css.join(","))})].find((e) => e.getBoundingClientRect().width > 0)`;
    const read = (s) => r.evalIn(s, `(() => { const e = ${find}; return e ? e.value : null; })()`);
    for (let attempt = 0; attempt < 3; attempt++) {
      const p = await r.frameClick({ css }, { moveMs: attempt ? 300 : opts.moveMs ?? 550, timeout: opts.timeout });
      // Make sure the field really has focus inside its frame, then select whatever is in it.
      await r.evalIn(p.session, `(() => { const e = ${find}; if (e) { e.focus(); e.select(); } })()`);
      await sleep(150);
      // Attempt 0 types into the frame's own session; later attempts type through the page, which routes to the focused frame.
      await r.typeIn(attempt === 1 ? undefined : p.session, text, { cps: opts.cps ?? 16 });
      await sleep(350);
      const v = await read(p.session);
      if (norm(v) === norm(text)) return;
      console.log(`[checkout] retyping ${css[0]} (read back ${JSON.stringify(v)})`);
      if (attempt === 2) {
        // Last resort: set the value the way React expects and fire the input events.
        await r.evalIn(p.session, `(() => { const e = ${find}; if (!e) return; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; e.focus(); set.call(e, ${JSON.stringify(text)}); e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); e.blur(); })()`);
        await sleep(300);
        if (norm(await read(p.session)) === norm(text)) return;
      }
    }
    throw new Error(`could not fill ${css[0]}`);
  };
  // Wait until Stripe's email field is rendered and settled before typing.
  await r.frameLocate({ css: ["input#email", "input[name=email]", "input[autocomplete=email]", "input[type=email]"] }, { timeout: 40000 });
  await sleep(2000);
  await field(["input#email", "input[name=email]", "input[autocomplete=email]", "input[type=email]"], "customer@example.com", { cps: 30, moveMs: 800 });
  await onStage("email");
  try {
    await r.frameClick({ css: ['[data-testid="card-accordion-item-button"]', "button[value=card]", "#card-tab"], text: "Card" }, { timeout: 5000 });
    await sleep(1800);
  } catch { /* card fields already open */ }
  await onStage("card-open");
  await field(["input[name=number]", "input[autocomplete=cc-number]", "#cardNumber", "input[name=cardnumber]"], "4242424242424242", { cps: 18 });
  await field(["input[name=expiry]", "input[autocomplete=cc-exp]", "#cardExpiry", "input[name=exp-date]"], "1234", { cps: 12, moveMs: 400 });
  await field(["input[name=cvc]", "input[autocomplete=cc-csc]", "#cardCvc"], "123", { cps: 12, moveMs: 400 });
  try { await field(["input[autocomplete=cc-name]", "#billingName", "input[name=billingName]"], "Demo Customer", { cps: 24, timeout: 2500 }); } catch { /* no name field */ }
  try { await field(["input[name=postalCode]", "input[autocomplete=postal-code]", "#billingPostalCode"], "10001", { cps: 12, timeout: 2500, moveMs: 400 }); } catch { /* no postal code */ }
  r.mark("card entered");
  await onStage("filled");
  await sleep(900);
  await r.frameClick({ css: ['[data-testid="hosted-payment-submit-button"]', "button.SubmitButton", "button[type=submit]"], text: "Pay" });
  r.mark("pay");
  await sleep(2500);
  await onStage("paying");
}

export async function jobState(jobId, token) {
  const res = await fetch(`${CARD}/jobs/${jobId}`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET /jobs/${jobId}: ${res.status}`);
  return res.json();
}

/** Polls the job; calls onState(state, job) for each new state; resolves once done(state) is true. */
export async function follow(jobId, token, onState, done, { timeoutMs = 25 * 60_000 } = {}) {
  let last;
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    let job;
    try { job = await jobState(jobId, token); } catch { await sleep(2000); continue; }
    if (job.state !== last) {
      last = job.state;
      await onState(job.state, job);
      if (done(job.state)) return job;
    }
    await sleep(1500);
  }
  throw new Error(`job ${jobId} stuck in ${last}`);
}

/**
 * `pnpm -F @credeth/card dev:fake`: the card service's real HTTP app and `JobService` in financing-only mode, over the
 * in-memory fakes the tests use (no Stripe, no Hedera, no keys, nothing moves). For building and checking the frontend
 * against the live code paths when the testnet stack is not running. Every id, hash and amount it serves is fake.
 *
 * It seeds four jobs: one settled (accepted with 5 stars), one rejected and covered from stake, one waiting for the
 * customer, one still being worked on; runs a sweep so the agent ledger and the proof-of-reserves report exist; and
 * prints each job's customer link and the operator token.
 */
import { createCardApp } from "../server.js";
import { GOOD, TOKEN_ACME, T0, hire, setup } from "./governedHarness.js";

const port = Number(process.env.CARD_FAKE_PORT ?? 4051);
const frontend = process.env.CARD_FAKE_FRONTEND ?? "http://localhost:3000";

const h = setup({ financingOnly: true, stake: 400_000_000n, allowance: 600_000_000n });
// Run on the wall clock, so the frontend's countdowns read sensibly.
h.clock.advance(Math.floor(Date.now() / 1000) - T0);
h.config.corsOrigins = [frontend];

const settled = await hire(h);
await h.service.deliver(settled.jobId, GOOD);
await h.service.accept(settled.jobId, 5);

const rejected = await hire(h);
await h.service.deliver(rejected.jobId, GOOD);
await h.service.reject(rejected.jobId);

const waiting = await hire(h);
await h.service.deliver(waiting.jobId, GOOD);

const working = await hire(h);

await h.service.sweep();
await h.service.idle();

// Sweep like the live service does, so new events reach the ledger, the reserves report and the HCS list.
setInterval(() => void h.service.sweep().catch((e: unknown) => console.error("sweep failed", e)), 10_000);

createCardApp({ service: h.service, stripe: h.stripe, config: h.config }).listen(port, "127.0.0.1", () => {
  const link = (j: { jobId: string; token: string }) => `${frontend}/hire/${j.jobId}?token=${j.token}`;
  console.log(`fake card service (financing-only, in memory) on http://127.0.0.1:${port}`);
  console.log(`  settled:  ${link(settled)}`);
  console.log(`  covered:  ${link(rejected)}`);
  console.log(`  passed:   ${link(waiting)}`);
  console.log(`  financed: ${link(working)}`);
  console.log(`  audit:    ${frontend}/audit/${settled.jobId}`);
  console.log(`  operator token: ${TOKEN_ACME}`);
});

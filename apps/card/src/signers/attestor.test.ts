import { cardTypedDataFromJson, computeReceivableId, holdAttestorDomain, settlementDomain, stakeVaultDomain } from "@credeth/shared";
import request from "supertest";
import { keccak256, recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { FakeSignerChain, FakeStripeReader } from "../test/fakes.js";
import { chargebackStatus, createAttestorApp } from "./attestor.js";
import { DecisionStore } from "./decisions.js";
import type { PaymentIntentFacts } from "./stripeReader.js";

const T0 = 1_800_000_000;
const TOKEN = "attestor-auth-token-0123456789";
const account = privateKeyToAccount(`0x${"a1".repeat(32)}`);
const GUARANTOR: Address = "0x00000000000000000000000000000000000000B1";
const OPERATOR: Address = "0x1111111111111111111111111111111111111111";
const stack = {
  chainId: 296,
  holdAttestor: "0x6000000000000000000000000000000000000006" as Address,
  settlementVault: "0x8000000000000000000000000000000000000008" as Address,
  stakeVaultV2: "0x9000000000000000000000000000000000000009" as Address,
};
const PI = "pi_3Qabc123";
const HOLD_HASH = keccak256(toHex(PI));
const ID = computeReceivableId(GUARANTOR, HOLD_HASH);

const held = (over: Partial<PaymentIntentFacts> = {}): PaymentIntentFacts => ({
  id: PI,
  status: "requires_capture",
  captureMethod: "manual",
  currency: "usd",
  amountCents: 2_600,
  amountCapturableCents: 2_600,
  amountReceivedCents: 0,
  captureBefore: T0 + 7 * 86_400,
  cardFingerprint: "fp_card_1",
  latestChargeId: "ch_1",
  ...over,
});

function setup() {
  let ms = T0 * 1000;
  const stripe = new FakeStripeReader();
  const chain = new FakeSignerChain();
  const logs: { line: string; fields?: Record<string, unknown> }[] = [];
  const app = createAttestorApp({
    account,
    authToken: TOKEN,
    stripe,
    receivables: chain,
    holds: chain,
    decisions: DecisionStore.open(":memory:"),
    guarantor: GUARANTOR,
    stack,
    now: () => ms,
    log: (line, fields) => logs.push({ line, ...(fields ? { fields } : {}) }),
  });
  const post = (path: string, body: unknown) => request(app).post(path).set("Authorization", `Bearer ${TOKEN}`).send(body as object);
  return { app, stripe, chain, logs, post, advance: (s: number) => (ms += s * 1000) };
}

/** Recovers the answer's signature against the typed data it returned, rebuilt from the canonical types. */
async function recovered(body: { typedData: unknown; signature: Hex }) {
  const td = cardTypedDataFromJson(body.typedData);
  return { td, signer: await recoverTypedDataAddress({ ...(td as Parameters<typeof recoverTypedDataAddress>[0]), signature: body.signature }) };
}

describe("attestor shell", () => {
  it("answers health with its address only, behind the bearer token", async () => {
    const h = setup();
    expect((await request(h.app).get("/health")).status).toBe(401);
    const res = await request(h.app).get("/health").set("Authorization", `Bearer ${TOKEN}`);
    expect(res.body).toEqual({ ok: true, signer: account.address });
  });

  it("refuses a missing or wrong token with 401 and signs nothing", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    for (const auth of [undefined, "Bearer wrong-token-0123456789abcdef", "Basic x"]) {
      const r = request(h.app).post("/attest/hold");
      if (auth) r.set("Authorization", auth);
      const res = await r.send({ paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "UNAUTHORIZED", message: "missing or invalid token" });
    }
    expect(h.stripe.reads).toBe(0);
  });

  it("limits each client to 120 requests a minute, counted before the token check", async () => {
    const h = setup();
    for (let i = 0; i < 120; i++) await request(h.app).get("/health");
    const limited = await request(h.app).get("/health").set("Authorization", `Bearer ${TOKEN}`);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: "RATE_LIMITED" });
    h.advance(60);
    expect((await request(h.app).get("/health").set("Authorization", `Bearer ${TOKEN}`)).status).toBe(200);
  });

  it("refuses a body over 200 kb and a malformed one with 400", async () => {
    const h = setup();
    expect((await h.post("/attest/hold", { paymentIntentId: "x".repeat(210_000) })).status).toBe(413);
    const bad = await h.post("/attest/hold", { paymentIntentId: PI, operator: "0x12", amountUsdc: "-1" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("BAD_REQUEST");
    expect((await h.post("/attest/hold", { paymentIntentId: "not a payment intent", operator: OPERATOR, amountUsdc: "1" })).status).toBe(400);
  });
});

describe("POST /attest/hold", () => {
  it("signs the Hold it derives from its own read of the payment intent", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    const res = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" });
    expect(res.status).toBe(200);
    expect(res.body.hold).toEqual({
      id: ID,
      holdHash: HOLD_HASH,
      cardHash: keccak256(toHex("fp_card_1")),
      operator: OPERATOR,
      amount: "20000000",
      holdExpiry: String(T0 + 7 * 86_400),
      deadline: String(T0 + 600),
    });
    expect(res.body.signer).toBe(account.address);
    const { td, signer } = await recovered(res.body);
    expect(signer).toBe(account.address);
    expect(td.primaryType).toBe("Hold");
    expect(td.domain).toEqual(holdAttestorDomain(stack.holdAttestor, 296));
    expect(h.logs.at(-1)).toEqual({ line: "attestor decision", fields: { route: "hold", id: ID, holdHash: HOLD_HASH, code: "SIGNED" } });
    expect(JSON.stringify(h.logs)).not.toContain(PI);
  });

  it("accepts an amount up to the capturable amount (cents x 10,000) and a numeric amountUsdc", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: 26_000_000 })).status).toBe(200);
    const over = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "26000001" });
    expect(over.status).toBe(422);
    expect(over.body.error).toBe("AMOUNT_TOO_LOW");
  });

  it("signs with the caller's issuedAt (deadline issuedAt + 600) when it is within 300 s, so several attestors sign one struct", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    const res = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000", issuedAt: T0 - 250 });
    expect(res.body.hold.deadline).toBe(String(T0 - 250 + 600));
    const skewed = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000", issuedAt: T0 + 301 });
    expect(skewed.status).toBe(422);
    expect(skewed.body.error).toBe("CLOCK_SKEW");
  });

  const refusals: [string, Partial<PaymentIntentFacts> | undefined, string][] = [
    ["an unknown payment intent", undefined, "UNKNOWN_PAYMENT_INTENT"],
    ["a payment intent that is not a hold", { status: "succeeded" }, "NOT_HELD"],
    ["automatic capture", { captureMethod: "automatic" }, "NOT_MANUAL_CAPTURE"],
    ["another currency", { currency: "eur" }, "NOT_USD"],
    ["too little capturable", { amountCapturableCents: 1_999 }, "AMOUNT_TOO_LOW"],
    ["a hold expiring within the hour", { captureBefore: T0 + 3_599 }, "HOLD_EXPIRES_SOON"],
    ["no capture_before", { captureBefore: undefined }, "HOLD_EXPIRES_SOON"],
    ["no card fingerprint", { cardFingerprint: undefined }, "NO_FINGERPRINT"],
  ];
  for (const [what, over, code] of refusals) {
    it(`refuses ${what} with 422 ${code} and signs nothing`, async () => {
      const h = setup();
      if (over) h.stripe.intents.set(PI, held(over));
      const res = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" });
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: code, message: expect.any(String) });
      expect(res.body).not.toHaveProperty("signature");
      expect(h.logs.at(-1)?.fields).toMatchObject({ route: "hold", code });
    });
  }

  it("refuses a hold whose capture_before is more than 31 days ahead (HOLD_TOO_LONG)", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held({ captureBefore: T0 + 31 * 86_400 + 1 }));
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" })).body.error).toBe("HOLD_TOO_LONG");
    h.stripe.intents.set(PI, held({ captureBefore: T0 + 31 * 86_400 }));
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" })).status).toBe(200);
  });

  it("measures the hold's remaining hour on the attestor's own clock, whatever issuedAt the caller sends", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held({ captureBefore: T0 + 3_500 }));
    const early = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000", issuedAt: T0 - 300 });
    expect(early.body.error).toBe("HOLD_EXPIRES_SOON");
    h.stripe.intents.set(PI, held({ captureBefore: T0 + 3_650 }));
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000", issuedAt: T0 + 300 })).status).toBe(200);
  });

  it("refuses a payment intent id with a secret part, and an answer from Stripe for another id (PAYMENT_INTENT_MISMATCH)", async () => {
    const h = setup();
    expect((await h.post("/attest/hold", { paymentIntentId: `${PI}_secret_abc`, operator: OPERATOR, amountUsdc: "20000000" })).status).toBe(400);
    h.stripe.intents.set(PI, held({ id: "pi_someoneElse" }));
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" })).body.error).toBe("PAYMENT_INTENT_MISMATCH");
  });

  it("attests a hold once: the same terms get the same answer until its deadline nears, other terms are ALREADY_DECIDED", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    const first = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" });
    h.advance(100);
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" })).body).toEqual(first.body);
    const other = await h.post("/attest/hold", { paymentIntentId: PI, operator: "0x2222222222222222222222222222222222222222", amountUsdc: "20000000" });
    expect(other.body.error).toBe("ALREADY_DECIDED");
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "19000000" })).body.error).toBe("ALREADY_DECIDED");
    h.advance(500); // the first attestation's deadline is near: the same terms are signed again with a fresh deadline
    const fresh = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" });
    expect(fresh.body.hold).toEqual({ ...first.body.hold, deadline: String(T0 + 600 + 600) });
  });

  it("re-signs a stored Hold for a newly requested issuedAt (same facts, new deadline), so a split quorum can be collected again on one value", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    const first = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000", issuedAt: T0 });
    h.advance(30);
    // The same issuedAt gets the stored answer back...
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000", issuedAt: T0 })).body).toEqual(first.body);
    // ...another one is signed for it: the facts are the same, only the deadline follows the requested time.
    const moved = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000", issuedAt: T0 + 30 });
    expect(moved.body.hold).toEqual({ ...first.body.hold, deadline: String(T0 + 30 + 600) });
    expect((await recovered(moved.body)).signer).toBe(account.address);
    // Other facts stay refused, whatever the timestamp.
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "19000000", issuedAt: T0 + 30 })).body.error).toBe("ALREADY_DECIDED");
  });

  it("concurrent requests for one hold are taken one at a time: every answer is the one stored", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    const answers = await Promise.all(Array.from({ length: 5 }, () => h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" })));
    expect(new Set(answers.map((a) => JSON.stringify(a.body))).size).toBe(1);
    expect(h.logs.filter((l) => l.fields?.code === "SIGNED")).toHaveLength(1);
  });

  it("never serves a stored Hold whose deadline has passed: the same terms are signed again with a fresh deadline", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    const first = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000", issuedAt: T0 - 300 });
    expect(first.body.hold.deadline).toBe(String(T0 + 300));
    h.advance(260); // 40 s before its deadline: too close to submit, so it is not served
    const again = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" });
    expect(again.body.hold).toEqual({ ...first.body.hold, deadline: String(T0 + 260 + 600) });
  });

  it("lets a wrong, never-attested Hold give way once its deadline has passed; an attested one binds for good", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    const wrong = { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "19000000" };
    const right = { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" };
    expect((await h.post("/attest/hold", wrong)).status).toBe(200);
    h.advance(300);
    expect((await h.post("/attest/hold", right)).body.error).toBe("ALREADY_DECIDED"); // the wrong one could still be submitted
    h.advance(301); // its deadline (T0 + 600) has passed and HoldAttestor shows no attestation
    const replaced = await h.post("/attest/hold", right);
    expect(replaced.status).toBe(200);
    expect(replaced.body.hold).toMatchObject({ amount: "20000000", deadline: String(T0 + 601 + 600) });
    expect((await h.post("/attest/hold", wrong)).body.error).toBe("ALREADY_DECIDED");
    // once attested on chain, the decision binds even after its deadline
    h.chain.holds.set(ID.toLowerCase() as Hex, { operator: OPERATOR, cardHash: keccak256(toHex("fp_card_1")), holdHash: HOLD_HASH, amount: 20_000_000n, holdExpiry: BigInt(T0 + 7 * 86_400), open: true, void_: false });
    h.advance(1_200);
    expect((await h.post("/attest/hold", wrong)).body.error).toBe("ALREADY_DECIDED");
  });

  it("scopes decisions to the chain and verifying contract: a redeployed HoldAttestor starts afresh on the same record", async () => {
    const decisions = DecisionStore.open(":memory:");
    const app = (holdAttestor: Address) => {
      const stripe = new FakeStripeReader();
      stripe.intents.set(PI, held());
      const chain = new FakeSignerChain();
      const a = createAttestorApp({ account, authToken: TOKEN, stripe, receivables: chain, holds: chain, decisions, guarantor: GUARANTOR, stack: { ...stack, holdAttestor }, now: () => T0 * 1000 });
      return (amountUsdc: string) => request(a).post("/attest/hold").set("Authorization", `Bearer ${TOKEN}`).send({ paymentIntentId: PI, operator: OPERATOR, amountUsdc });
    };
    expect((await app(stack.holdAttestor)("19000000")).status).toBe(200);
    expect((await app(stack.holdAttestor)("20000000")).body.error).toBe("ALREADY_DECIDED");
    expect((await app("0x6100000000000000000000000000000000000061")("20000000")).status).toBe(200);
  });

  it("refuses a zero amount", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "0" })).body.error).toBe("ZERO_AMOUNT");
  });

  it("checks a receivable that already exists: its seller must be the operator and its amount the amount", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    const existing = { seller: OPERATOR, buyer: GUARANTOR, amount: 20_000_000n, state: 2, detailsCommitment: keccak256(toHex("spec")) };
    h.chain.receivables.set(ID.toLowerCase() as Hex, existing);
    expect((await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" })).status).toBe(200);
    const other = await h.post("/attest/hold", { paymentIntentId: PI, operator: "0x2222222222222222222222222222222222222222", amountUsdc: "20000000" });
    expect(other.body.error).toBe("OPERATOR_MISMATCH");
    const amount = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "19000000" });
    expect(amount.body.error).toBe("AMOUNT_MISMATCH");
  });

  it("answers 503 and signs nothing when Stripe or the chain cannot be read", async () => {
    const h = setup();
    h.stripe.fail = new Error("stripe down");
    const s = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" });
    expect(s.status).toBe(503);
    expect(s.body.error).toBe("STRIPE_UNAVAILABLE");
    h.stripe.fail = undefined;
    h.stripe.intents.set(PI, held());
    h.chain.fail = new Error("relay 502");
    const c = await h.post("/attest/hold", { paymentIntentId: PI, operator: OPERATOR, amountUsdc: "20000000" });
    expect(c.status).toBe(503);
    expect(c.body.error).toBe("CHAIN_UNAVAILABLE");
  });
});

describe("POST /attest/void", () => {
  it("signs VoidHold for a cancelled intent that received nothing", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held({ status: "canceled", amountCapturableCents: 0 }));
    const res = await h.post("/attest/void", { paymentIntentId: PI });
    expect(res.status).toBe(200);
    expect(res.body.voidHold).toEqual({ id: ID, holdHash: HOLD_HASH, issuedAt: String(T0) });
    const { td, signer } = await recovered(res.body);
    expect(signer).toBe(account.address);
    expect(td.domain).toEqual(holdAttestorDomain(stack.holdAttestor));
  });

  it("re-signs a stored VoidHold for a newly requested issuedAt; the same one gets the stored answer", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held({ status: "canceled", amountCapturableCents: 0 }));
    const first = await h.post("/attest/void", { paymentIntentId: PI, issuedAt: T0 - 30 });
    h.advance(60);
    expect((await h.post("/attest/void", { paymentIntentId: PI, issuedAt: T0 - 30 })).body).toEqual(first.body);
    const moved = await h.post("/attest/void", { paymentIntentId: PI, issuedAt: T0 + 30 });
    expect(moved.body.voidHold).toEqual({ ...first.body.voidHold, issuedAt: String(T0 + 30) });
  });

  it("refuses an intent that is not cancelled, or that received money", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held());
    expect((await h.post("/attest/void", { paymentIntentId: PI })).body.error).toBe("NOT_CANCELED");
    h.stripe.intents.set(PI, held({ status: "canceled", amountReceivedCents: 100 }));
    expect((await h.post("/attest/void", { paymentIntentId: PI })).body.error).toBe("AMOUNT_RECEIVED");
  });
});

describe("POST /attest/capture", () => {
  const receivable = { seller: OPERATOR, buyer: GUARANTOR, amount: 20_000_000n, state: 2, detailsCommitment: keccak256(toHex("spec")) };
  const attested = { operator: OPERATOR, cardHash: keccak256(toHex("fp_card_1")), holdHash: HOLD_HASH, amount: 20_000_000n, holdExpiry: BigInt(T0 + 7 * 86_400), open: true, void_: false };
  const setupCapture = () => {
    const h = setup();
    h.chain.holds.set(ID.toLowerCase() as Hex, attested);
    return h;
  };

  it("refuses a non-USD payment intent (NOT_USD): its minor units are not cents", async () => {
    const h = setupCapture();
    h.chain.receivables.set(ID.toLowerCase() as Hex, receivable);
    h.stripe.intents.set(PI, held({ status: "succeeded", currency: "vnd", amountReceivedCents: 4_000 }));
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.error).toBe("NOT_USD");
  });

  it("requires the hold to be attested on chain (HOLD_NOT_ATTESTED), not void (HOLD_VOID), with this hold hash (HOLD_MISMATCH)", async () => {
    const h = setup();
    h.chain.receivables.set(ID.toLowerCase() as Hex, receivable);
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_300 }));
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.error).toBe("HOLD_NOT_ATTESTED");
    h.chain.holds.set(ID.toLowerCase() as Hex, { ...attested, open: false, void_: true });
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.error).toBe("HOLD_VOID");
    h.chain.holds.set(ID.toLowerCase() as Hex, { ...attested, holdHash: keccak256(toHex("pi_other")) });
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.error).toBe("HOLD_MISMATCH");
    h.chain.holds.set(ID.toLowerCase() as Hex, { ...attested, open: false }); // closed after repayment is still attested
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).status).toBe(200);
  });

  it("signs a Capture with the receivable's amount as the price and the rest of what was received as the tip", async () => {
    const h = setupCapture();
    h.stripe.intents.set(PI, held({ status: "succeeded", amountCapturableCents: 0, amountReceivedCents: 2_300 }));
    h.chain.receivables.set(ID.toLowerCase() as Hex, receivable);
    const res = await h.post("/attest/capture", { paymentIntentId: PI });
    expect(res.status).toBe(200);
    expect(res.body.capture).toEqual({ id: ID, chargeHash: HOLD_HASH, priceUsdc: "20000000", tipUsdc: "3000000", capturedAt: String(T0), vault: stack.settlementVault });
    const { td, signer } = await recovered(res.body);
    expect(signer).toBe(account.address);
    expect(td.domain).toEqual(settlementDomain(stack.settlementVault));
  });

  it("refuses a charge with any refund, full or partial (CHARGE_REFUNDED), signing nothing", async () => {
    const h = setupCapture();
    h.chain.receivables.set(ID.toLowerCase() as Hex, receivable);
    for (const over of [{ chargeRefunded: true, amountRefundedCents: 2_300 }, { amountRefundedCents: 100 }, { chargeRefunded: true, amountRefundedCents: 0 }]) {
      h.stripe.intents.set(PI, held({ status: "succeeded", amountCapturableCents: 0, amountReceivedCents: 2_300, ...over }));
      const res = await h.post("/attest/capture", { paymentIntentId: PI });
      expect(res.status).toBe(422);
      expect(res.body.error).toBe("CHARGE_REFUNDED");
      expect(res.body).not.toHaveProperty("signature");
    }
  });

  it("refuses a charge with an open or lost dispute (CHARGE_DISPUTED); a won dispute leaves the money in place", async () => {
    const h = setupCapture();
    h.chain.receivables.set(ID.toLowerCase() as Hex, receivable);
    for (const status of ["needs_response", "warning_under_review", "lost"]) {
      h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_300, dispute: { id: "dp_1", status, amountCents: 2_300 } }));
      expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.error).toBe("CHARGE_DISPUTED");
    }
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_300, dispute: { id: "dp_1", status: "won", amountCents: 2_300 } }));
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).status).toBe(200);
  });

  it("stamps capturedAt from the attestor's own clock (to the minute), never from the caller", async () => {
    const h = setupCapture();
    h.chain.receivables.set(ID.toLowerCase() as Hex, receivable);
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_300 }));
    expect((await h.post("/attest/capture", { paymentIntentId: PI, issuedAt: T0 - 200 })).status).toBe(400);
    h.advance(119);
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.capture.capturedAt).toBe(String(T0 + 60));
  });

  it("takes the caller's capturedAt (not in the future, at most 300 s behind) and re-signs a stored Capture for it, so a split quorum can be re-collected on one timestamp", async () => {
    const a = setupCapture();
    const b = setupCapture();
    for (const h of [a, b]) {
      h.chain.receivables.set(ID.toLowerCase() as Hex, receivable);
      h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_300 }));
    }
    a.advance(59);
    b.advance(60);
    const sa = await a.post("/attest/capture", { paymentIntentId: PI });
    const sb = await b.post("/attest/capture", { paymentIntentId: PI });
    expect([sa.body.capture.capturedAt, sb.body.capture.capturedAt]).toEqual([String(T0), String(T0 + 60)]); // split on a minute
    a.advance(120);
    b.advance(119);
    const ra = await a.post("/attest/capture", { paymentIntentId: PI, capturedAt: T0 + 60 });
    const rb = await b.post("/attest/capture", { paymentIntentId: PI, capturedAt: T0 + 60 });
    expect(ra.body.capture).toEqual(rb.body.capture);
    expect(ra.body.capture.capturedAt).toBe(String(T0 + 60));
    expect(rb.body).toEqual(sb.body); // b already had it: the same signed answer
    expect((await a.post("/attest/capture", { paymentIntentId: PI, capturedAt: T0 + 179 + 1 })).body.error).toBe("CLOCK_SKEW"); // in the future
    expect((await a.post("/attest/capture", { paymentIntentId: PI, capturedAt: T0 + 179 - 301 })).body.error).toBe("CLOCK_SKEW"); // too far behind
  });

  it("refuses a receivable that is not financed, overdue or defaulted (NOT_FINANCED)", async () => {
    const h = setupCapture();
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_300 }));
    for (const state of [1, 3, 6]) {
      h.chain.receivables.set(ID.toLowerCase() as Hex, { ...receivable, state });
      expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.error).toBe("NOT_FINANCED");
    }
    for (const state of [2, 4, 5]) {
      h.chain.receivables.set(ID.toLowerCase() as Hex, { ...receivable, state });
      expect((await h.post("/attest/capture", { paymentIntentId: PI })).status).toBe(200);
    }
  });

  it("refuses an intent not captured, a missing receivable, and less received than the price", async () => {
    const h = setupCapture();
    h.stripe.intents.set(PI, held());
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.error).toBe("NOT_CAPTURED");
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_000 }));
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.error).toBe("NO_RECEIVABLE");
    h.chain.receivables.set(ID.toLowerCase() as Hex, receivable);
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 1_999 }));
    expect((await h.post("/attest/capture", { paymentIntentId: PI })).body.error).toBe("CAPTURE_TOO_LOW");
  });
});

describe("POST /attest/chargeback", () => {
  it("signs one notice per dispute status: opened, then lost, each repeated as signed", async () => {
    const h = setup();
    const disputed = (status: string) => held({ status: "succeeded", amountReceivedCents: 2_600, dispute: { id: "dp_1", status, amountCents: 2_600 } });
    h.stripe.intents.set(PI, disputed("needs_response"));
    const opened = await h.post("/attest/chargeback", { paymentIntentId: PI });
    expect(opened.body.notice.status).toBe(1);
    h.advance(3_600);
    expect((await h.post("/attest/chargeback", { paymentIntentId: PI })).body).toEqual(opened.body);
    h.stripe.intents.set(PI, disputed("lost"));
    expect((await h.post("/attest/chargeback", { paymentIntentId: PI })).body.notice).toMatchObject({ status: 3, issuedAt: String(T0 + 3_600) });
  });

  it("makes the final decision on a dispute once: won stays won, a later refund cannot turn it into lost (ALREADY_DECIDED)", async () => {
    const h = setup();
    const charge = (over: Partial<PaymentIntentFacts>) => held({ status: "succeeded", amountReceivedCents: 2_300, dispute: { id: "dp_1", status: "prevented", amountCents: 2_300 }, ...over });
    h.stripe.intents.set(PI, charge({}));
    expect((await h.post("/attest/chargeback", { paymentIntentId: PI })).body.notice.status).toBe(2);
    h.advance(60);
    h.stripe.intents.set(PI, charge({ amountRefundedCents: 2_300, chargeRefunded: true }));
    const flipped = await h.post("/attest/chargeback", { paymentIntentId: PI });
    expect(flipped.status).toBe(422);
    expect(flipped.body.error).toBe("ALREADY_DECIDED");
    // the same final answer is still served
    h.stripe.intents.set(PI, charge({}));
    expect((await h.post("/attest/chargeback", { paymentIntentId: PI })).body.notice.status).toBe(2);
    expect(h.logs.at(-1)?.fields).toMatchObject({ disputeId: "dp_1" });
  });

  it("keys a chargeback by its Stripe dispute id: a new dispute is decided on its own", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_600, dispute: { id: "dp_1", status: "needs_response", amountCents: 2_600 } }));
    expect((await h.post("/attest/chargeback", { paymentIntentId: PI })).body.notice).toMatchObject({ status: 1, amount: "26000000" });
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_600, dispute: { id: "dp_2", status: "needs_response", amountCents: 1_000 } }));
    expect((await h.post("/attest/chargeback", { paymentIntentId: PI })).body.notice).toMatchObject({ status: 1, amount: "10000000" });
  });

  it("refuses an inquiry, which withdraws no money and must not use up the receivable's one chargeback (NOT_A_CHARGEBACK)", async () => {
    const h = setup();
    for (const status of ["warning_needs_response", "warning_under_review", "warning_closed"]) {
      h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_600, dispute: { id: "dp_1", status, amountCents: 2_600 } }));
      const res = await h.post("/attest/chargeback", { paymentIntentId: PI });
      expect(res.status).toBe(422);
      expect(res.body.error).toBe("NOT_A_CHARGEBACK");
    }
  });

  it("maps Stripe's dispute status: won 2, lost 3, anything open 1; prevented and warning_closed 2 unless the charge shows any refund, then 3", () => {
    const clean = { amountRefundedCents: 0, chargeRefunded: false };
    expect(chargebackStatus("won", clean)).toBe(2);
    expect(chargebackStatus("lost", clean)).toBe(3);
    for (const s of ["prevented", "warning_closed"]) {
      expect(chargebackStatus(s, clean)).toBe(2);
      expect(chargebackStatus(s, {})).toBe(2);
      expect(chargebackStatus(s, { amountRefundedCents: 1 })).toBe(3); // a dispute-resolution rule refunded the customer
      expect(chargebackStatus(s, { amountRefundedCents: 0, chargeRefunded: true })).toBe(3);
    }
    for (const s of ["needs_response", "under_review", "warning_needs_response", "warning_under_review", "appeal_needs_response", "something_new"]) expect(chargebackStatus(s, clean)).toBe(1);
  });

  it("signs a prevented dispute whose charge was refunded as lost", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_600, amountRefundedCents: 2_600, chargeRefunded: true, dispute: { id: "dp_1", status: "prevented", amountCents: 2_600 } }));
    expect((await h.post("/attest/chargeback", { paymentIntentId: PI })).body.notice.status).toBe(3);
  });

  it("signs a ChargebackNotice for the charge's dispute, in USDC base units, under StakeVaultV2's domain", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held({ status: "succeeded", amountReceivedCents: 2_600, dispute: { id: "dp_1", status: "lost", amountCents: 2_600 } }));
    const res = await h.post("/attest/chargeback", { paymentIntentId: PI });
    expect(res.status).toBe(200);
    expect(res.body.notice).toEqual({ id: ID, status: 3, amount: "26000000", issuedAt: String(T0), vault: stack.stakeVaultV2 });
    const { td, signer } = await recovered(res.body);
    expect(signer).toBe(account.address);
    expect(td.domain).toEqual(stakeVaultDomain(stack.stakeVaultV2));
  });

  it("answers 409 NO_DISPUTE when the charge has none", async () => {
    const h = setup();
    h.stripe.intents.set(PI, held({ status: "succeeded" }));
    const res = await h.post("/attest/chargeback", { paymentIntentId: PI });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("NO_DISPUTE");
  });
});

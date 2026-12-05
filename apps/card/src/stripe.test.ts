import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { HoldNotCapturable, liveStripe, toCardEvent } from "./stripe.js";

const evt = (type: string, object: unknown, id = "evt_1") => ({ id, type, data: { object } }) as unknown as Stripe.Event;

describe("toCardEvent", () => {
  it("maps amount_capturable_updated to hold_placed", () => {
    expect(toCardEvent(evt("payment_intent.amount_capturable_updated", { id: "pi_1", metadata: { jobId: "job_1" } }))).toEqual({
      id: "evt_1",
      type: "hold_placed",
      paymentIntentId: "pi_1",
      jobId: "job_1",
    });
  });
  it("omits jobId when metadata has none", () => {
    expect(toCardEvent(evt("payment_intent.canceled", { id: "pi_1", metadata: {} }))).toEqual({
      id: "evt_1",
      type: "hold_canceled",
      paymentIntentId: "pi_1",
    });
  });
  it("maps a dispute using the dispute's payment intent", () => {
    expect(toCardEvent(evt("charge.dispute.created", { id: "dp_1", payment_intent: "pi_9" }))).toEqual({
      id: "evt_1",
      type: "dispute_opened",
      paymentIntentId: "pi_9",
    });
    expect(toCardEvent(evt("charge.dispute.created", { id: "dp_1", payment_intent: { id: "pi_8" } }))).toMatchObject({ paymentIntentId: "pi_8" });
  });
  it("maps a closed dispute (won, lost or prevented) using its payment intent", () => {
    expect(toCardEvent(evt("charge.dispute.closed", { id: "dp_1", payment_intent: "pi_9", status: "lost" }))).toEqual({ id: "evt_1", type: "dispute_closed", paymentIntentId: "pi_9" });
    expect(toCardEvent(evt("charge.dispute.closed", { id: "dp_1", payment_intent: null }))).toEqual({ id: "evt_1", type: "ignored" });
  });
  it("ignores a dispute without a payment intent and other types", () => {
    expect(toCardEvent(evt("charge.dispute.created", { id: "dp_1", payment_intent: null }))).toEqual({ id: "evt_1", type: "ignored" });
    expect(toCardEvent(evt("customer.created", { id: "cus_1" }))).toEqual({ id: "evt_1", type: "ignored" });
  });
});

const stubClient = () => {
  const client = {
    checkout: { sessions: { create: vi.fn() } },
    paymentIntents: { retrieve: vi.fn(), capture: vi.fn(), cancel: vi.fn() },
  };
  return { client, stripe: liveStripe({ secretKey: "sk_test_x", webhookSecret: "whsec_test", client: client as unknown as Stripe }) };
};

describe("liveStripe", () => {
  it("creates a manual-capture checkout session", async () => {
    const { client, stripe } = stubClient();
    client.checkout.sessions.create.mockResolvedValue({ id: "cs_1", url: "https://checkout.example/cs_1" });
    const out = await stripe.createCheckout({ jobId: "job_1", amountCents: 700, description: "Research brief", successUrl: "https://s", cancelUrl: "https://c" });
    expect(out).toEqual({ sessionId: "cs_1", url: "https://checkout.example/cs_1" });
    expect(client.checkout.sessions.create).toHaveBeenCalledWith(
      {
        mode: "payment",
        line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: 700, product_data: { name: "Research brief" } } }],
        payment_intent_data: { capture_method: "manual", metadata: { jobId: "job_1" } },
        metadata: { jobId: "job_1" },
        success_url: "https://s",
        cancel_url: "https://c",
      },
      { idempotencyKey: "checkout:job_1" },
    );
  });

  it("rejects a checkout session without a url", async () => {
    const { client, stripe } = stubClient();
    client.checkout.sessions.create.mockResolvedValue({ id: "cs_1", url: null });
    await expect(stripe.createCheckout({ jobId: "j", amountCents: 500, description: "d", successUrl: "s", cancelUrl: "c" })).rejects.toThrow();
  });

  const intent = (over: Record<string, unknown> = {}) => ({
    id: "pi_1",
    status: "requires_capture",
    amount_capturable: 700,
    metadata: { jobId: "job_1" },
    latest_charge: { payment_method_details: { card: { capture_before: 1_800_000_000, fingerprint: "fp_abc" } } },
    ...over,
  });

  it("reads hold details", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.retrieve.mockResolvedValue(intent());
    expect(await stripe.getHold("pi_1")).toEqual({
      paymentIntentId: "pi_1",
      amountCapturableCents: 700,
      captureBefore: 1_800_000_000,
      cardFingerprint: "fp_abc",
      jobId: "job_1",
    });
    expect(client.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1", { expand: ["latest_charge"] });
  });

  it("omits jobId when metadata has none", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.retrieve.mockResolvedValue(intent({ metadata: {} }));
    expect(await stripe.getHold("pi_1")).not.toHaveProperty("jobId");
  });

  it("throws when the intent is not requires_capture or card details are missing", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.retrieve.mockResolvedValue(intent({ status: "canceled" }));
    await expect(stripe.getHold("pi_1")).rejects.toThrow(/requires_capture/);
    client.paymentIntents.retrieve.mockResolvedValue(intent({ latest_charge: "ch_1" }));
    await expect(stripe.getHold("pi_1")).rejects.toThrow(/card/);
    client.paymentIntents.retrieve.mockResolvedValue(intent({ latest_charge: { payment_method_details: { type: "link" } } }));
    await expect(stripe.getHold("pi_1")).rejects.toThrow(/card/);
    client.paymentIntents.retrieve.mockResolvedValue(intent({ latest_charge: { payment_method_details: { card: { fingerprint: "fp" } } } }));
    await expect(stripe.getHold("pi_1")).rejects.toThrow(/card/);
  });

  it("throws HoldNotCapturable carrying the status for an intent that is not requires_capture", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.retrieve.mockResolvedValue(intent({ status: "canceled" }));
    const err = await stripe.getHold("pi_1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HoldNotCapturable);
    expect(err).toMatchObject({ paymentIntentId: "pi_1", status: "canceled" });
    client.paymentIntents.retrieve.mockResolvedValue(intent({ latest_charge: "ch_1" }));
    expect(await stripe.getHold("pi_1").catch((e: unknown) => e)).not.toBeInstanceOf(HoldNotCapturable);
  });

  it("adopts a capture that already succeeded when the capture call fails (an expired idempotency key)", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.capture.mockRejectedValue(new Error("This PaymentIntent has already been captured"));
    client.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "succeeded", amount_received: 640 });
    expect(await stripe.capture("pi_1", 650, "cap:job_1")).toEqual({ capturedCents: 640 });
    expect(client.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1");
  });

  it("rethrows a capture failure when the intent has not succeeded, or cannot be read", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.capture.mockRejectedValue(new Error("card_declined"));
    client.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "requires_capture", amount_received: 0 });
    await expect(stripe.capture("pi_1", 650, "k")).rejects.toThrow("card_declined");
    client.paymentIntents.retrieve.mockRejectedValue(new Error("stripe down"));
    await expect(stripe.capture("pi_1", 650, "k")).rejects.toThrow("card_declined");
  });

  it("a capture that fails on a cancelled hold (cancelled, or expired and cancelled by Stripe) throws HoldNotCapturable", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.capture.mockRejectedValue(new Error("This PaymentIntent could not be captured because it has a status of canceled"));
    client.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "canceled", amount_received: 0 });
    const err = await stripe.capture("pi_1", 650, "k").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HoldNotCapturable);
    expect(err).toMatchObject({ paymentIntentId: "pi_1", status: "canceled" });
  });

  it("captures a partial amount with the idempotency key", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.capture.mockResolvedValue({ amount_received: 650 });
    expect(await stripe.capture("pi_1", 650, "cap:job_1")).toEqual({ capturedCents: 650 });
    expect(client.paymentIntents.capture).toHaveBeenCalledWith("pi_1", { amount_to_capture: 650 }, { idempotencyKey: "cap:job_1" });
  });

  it("cancels with the idempotency key and tolerates an already canceled intent", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.cancel.mockResolvedValue({});
    await stripe.cancel("pi_1", "cancel:job_1");
    expect(client.paymentIntents.cancel).toHaveBeenCalledWith("pi_1", {}, { idempotencyKey: "cancel:job_1" });
    client.paymentIntents.cancel.mockRejectedValue(new Error("This PaymentIntent has a status of canceled"));
    client.paymentIntents.retrieve.mockResolvedValue({ status: "canceled" });
    await expect(stripe.cancel("pi_1", "cancel:job_1")).resolves.toBeUndefined();
  });

  it("rethrows a cancel failure when the intent is not canceled", async () => {
    const { client, stripe } = stubClient();
    client.paymentIntents.cancel.mockRejectedValue(new Error("boom"));
    client.paymentIntents.retrieve.mockResolvedValue({ status: "requires_capture" });
    await expect(stripe.cancel("pi_1", "k")).rejects.toThrow("boom");
  });

  describe("parseWebhook", () => {
    const secret = "whsec_test";
    const stripe = liveStripe({ secretKey: "sk_test_x", webhookSecret: secret, client: new Stripe("sk_test_x") });
    const body = JSON.stringify({
      id: "evt_77",
      object: "event",
      type: "payment_intent.amount_capturable_updated",
      data: { object: { id: "pi_1", metadata: { jobId: "job_1" } } },
    });
    const sign = (payload: string) => new Stripe("sk_test_x").webhooks.generateTestHeaderString({ payload, secret });

    it("accepts a correctly signed body", () => {
      expect(stripe.parseWebhook(Buffer.from(body), sign(body))).toEqual({
        id: "evt_77",
        type: "hold_placed",
        paymentIntentId: "pi_1",
        jobId: "job_1",
      });
    });
    it("throws on a tampered body", () => {
      const header = sign(body);
      expect(() => stripe.parseWebhook(Buffer.from(body.replace("job_1", "job_2")), header)).toThrow();
    });
  });
});

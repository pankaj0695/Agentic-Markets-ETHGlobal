/** The Stripe port: the only code that talks to Stripe. Field names follow the `stripe` package's own typings. */
import Stripe from "stripe";

export type HoldDetails = {
  paymentIntentId: string;
  amountCapturableCents: number;
  captureBefore: number;
  cardFingerprint: string;
  jobId?: string;
};

/** The payment intent is no longer a hold that can be captured (for example it was cancelled or already captured). */
export class HoldNotCapturable extends Error {
  constructor(
    readonly paymentIntentId: string,
    readonly status: string,
  ) {
    super(`payment intent ${paymentIntentId} is ${status}, not requires_capture`);
    this.name = "HoldNotCapturable";
  }
}

export type CardEvent =
  | { id: string; type: "hold_placed"; paymentIntentId: string; jobId?: string }
  | { id: string; type: "hold_canceled"; paymentIntentId: string; jobId?: string }
  | { id: string; type: "dispute_opened"; paymentIntentId: string }
  | { id: string; type: "dispute_closed"; paymentIntentId: string }
  | { id: string; type: "ignored" };

export interface StripePort {
  createCheckout(i: {
    jobId: string;
    amountCents: number;
    description: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ sessionId: string; url: string }>;
  /** Throws `HoldNotCapturable` for a payment intent that is not `requires_capture`. */
  getHold(paymentIntentId: string): Promise<HoldDetails>;
  /**
   * A capture that already succeeded (its idempotency key may have expired after 24 h) returns the amount it captured.
   * A capture that fails because the hold is gone (cancelled, or expired, which Stripe records as cancelled) throws
   * `HoldNotCapturable`.
   */
  capture(paymentIntentId: string, amountCents: number, idempotencyKey: string): Promise<{ capturedCents: number }>;
  cancel(paymentIntentId: string, idempotencyKey: string): Promise<void>;
  /**
   * Governed chargebacks: the charge's newest dispute as this service reads it (its own check of the attestors'
   * notice), with the charge's refund facts; undefined when the charge has none.
   */
  dispute(paymentIntentId: string): Promise<{ id: string; status: string; amountCents: number; amountRefundedCents?: number; chargeRefunded?: boolean } | undefined>;
  /** Reconciliation: the payment intent's status and `amount_received` (cents). */
  received(paymentIntentId: string): Promise<{ status: string; amountReceivedCents: number }>;
  /** Throws on a bad signature. */
  parseWebhook(rawBody: Buffer, signatureHeader: string): CardEvent;
}

const idOf = (v: string | { id: string } | null | undefined): string | undefined => (typeof v === "string" ? v : v?.id);

/** Pure mapping from a Stripe event to the events the service acts on. */
export function toCardEvent(event: Stripe.Event): CardEvent {
  switch (event.type) {
    case "payment_intent.amount_capturable_updated":
    case "payment_intent.canceled": {
      const pi = event.data.object;
      const jobId = pi.metadata?.jobId;
      return {
        id: event.id,
        type: event.type === "payment_intent.canceled" ? "hold_canceled" : "hold_placed",
        paymentIntentId: pi.id,
        ...(jobId ? { jobId } : {}),
      };
    }
    case "charge.dispute.created":
    case "charge.dispute.closed": {
      const paymentIntentId = idOf(event.data.object.payment_intent);
      const type = event.type === "charge.dispute.created" ? "dispute_opened" : "dispute_closed";
      return paymentIntentId ? { id: event.id, type, paymentIntentId } : { id: event.id, type: "ignored" };
    }
    default:
      return { id: event.id, type: "ignored" };
  }
}

export function liveStripe(o: { secretKey: string; webhookSecret: string; client?: Stripe }): StripePort {
  const stripe = o.client ?? new Stripe(o.secretKey);
  return {
    async createCheckout(i) {
      const session = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          line_items: [
            { quantity: 1, price_data: { currency: "usd", unit_amount: i.amountCents, product_data: { name: i.description } } },
          ],
          payment_intent_data: { capture_method: "manual", metadata: { jobId: i.jobId } },
          metadata: { jobId: i.jobId },
          success_url: i.successUrl,
          cancel_url: i.cancelUrl,
        },
        { idempotencyKey: `checkout:${i.jobId}` },
      );
      if (!session.url) throw new Error(`checkout session ${session.id} has no url`);
      return { sessionId: session.id, url: session.url };
    },

    async getHold(paymentIntentId) {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
      if (pi.status !== "requires_capture") throw new HoldNotCapturable(paymentIntentId, pi.status);
      const charge = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
      const card = charge?.payment_method_details?.card;
      if (!card?.capture_before || !card.fingerprint) {
        throw new Error(`payment intent ${paymentIntentId} has no card details (capture_before, fingerprint)`);
      }
      const jobId = pi.metadata?.jobId;
      return {
        paymentIntentId: pi.id,
        amountCapturableCents: pi.amount_capturable,
        captureBefore: card.capture_before,
        cardFingerprint: card.fingerprint,
        ...(jobId ? { jobId } : {}),
      };
    },

    async capture(paymentIntentId, amountCents, idempotencyKey) {
      try {
        const pi = await stripe.paymentIntents.capture(paymentIntentId, { amount_to_capture: amountCents }, { idempotencyKey });
        return { capturedCents: pi.amount_received };
      } catch (err) {
        const pi = await stripe.paymentIntents.retrieve(paymentIntentId).catch(() => undefined);
        if (pi?.status === "succeeded") return { capturedCents: pi.amount_received };
        if (pi?.status === "canceled") throw new HoldNotCapturable(paymentIntentId, pi.status);
        throw err;
      }
    },

    async cancel(paymentIntentId, idempotencyKey) {
      try {
        await stripe.paymentIntents.cancel(paymentIntentId, {}, { idempotencyKey });
      } catch (err) {
        const pi = await stripe.paymentIntents.retrieve(paymentIntentId).catch(() => undefined);
        if (pi?.status === "canceled") return;
        throw err;
      }
    },

    async dispute(paymentIntentId) {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
      const charge = typeof pi.latest_charge === "object" && pi.latest_charge !== null ? pi.latest_charge : undefined;
      if (!charge?.disputed) return undefined;
      const list = await stripe.disputes.list({ payment_intent: pi.id, limit: 10 });
      const newest = [...list.data].sort((a, b) => b.created - a.created)[0];
      if (!newest) return undefined;
      return { id: newest.id, status: newest.status, amountCents: newest.amount, amountRefundedCents: charge.amount_refunded, chargeRefunded: charge.refunded };
    },

    async received(paymentIntentId) {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
      return { status: pi.status, amountReceivedCents: pi.amount_received };
    },

    parseWebhook(rawBody, signatureHeader) {
      return toCardEvent(stripe.webhooks.constructEvent(rawBody, signatureHeader, o.webhookSecret));
    },
  };
}

/**
 * The attestor's own read of a payment intent, through its own (ideally restricted, read-only) Stripe key: the
 * intent, its latest charge's card details and, when the charge is disputed, the dispute. It never writes to Stripe.
 */
import Stripe from "stripe";

export type DisputeFacts = { id: string; status: string; amountCents: number };

export type PaymentIntentFacts = {
  id: string;
  status: string;
  captureMethod: string;
  currency: string;
  amountCents: number;
  amountCapturableCents: number;
  amountReceivedCents: number;
  /** The card authorisation's `capture_before` (unix seconds), when the latest charge has one. */
  captureBefore?: number;
  cardFingerprint?: string;
  latestChargeId?: string;
  /** The latest charge's refunded amount (`amount_refunded`; `amount_received` never goes down after a refund). */
  amountRefundedCents?: number;
  /** The latest charge's `refunded` flag (fully refunded). */
  chargeRefunded?: boolean;
  /** The latest charge's dispute, if any (the newest when there are several). */
  dispute?: DisputeFacts;
};

export interface StripeReader {
  /** The payment intent, or undefined when Stripe has none by that id. */
  paymentIntent(id: string): Promise<PaymentIntentFacts | undefined>;
}

const isMissing = (err: unknown): boolean => {
  const e = err as { code?: unknown; statusCode?: unknown } | null;
  return e?.code === "resource_missing" || e?.statusCode === 404;
};

/**
 * The Stripe API version the reader is written against, pinned rather than left to the SDK. The refund check relies on
 * it: since 2025-03-31.basil a partial capture no longer writes `amount_refunded`, so a capture of less than the held
 * amount is not read as a refund.
 */
export const STRIPE_API_VERSION = "2026-11-18.endive";

/** A Stripe client on the pinned API version. */
export function stripeClient(key: string): Stripe {
  return new Stripe(key, { apiVersion: STRIPE_API_VERSION });
}

export function liveStripeReader(o: { key: string; client?: Stripe }): StripeReader {
  const stripe = o.client ?? stripeClient(o.key);
  return {
    async paymentIntent(id) {
      let pi: Stripe.PaymentIntent;
      try {
        pi = await stripe.paymentIntents.retrieve(id, { expand: ["latest_charge"] });
      } catch (err) {
        if (isMissing(err)) return undefined;
        throw err;
      }
      const charge = typeof pi.latest_charge === "object" && pi.latest_charge !== null ? pi.latest_charge : undefined;
      const card = charge?.payment_method_details?.card;
      const out: PaymentIntentFacts = {
        id: pi.id,
        status: pi.status,
        captureMethod: pi.capture_method,
        currency: pi.currency,
        amountCents: pi.amount,
        amountCapturableCents: pi.amount_capturable,
        amountReceivedCents: pi.amount_received,
        ...(card?.capture_before ? { captureBefore: card.capture_before } : {}),
        ...(card?.fingerprint ? { cardFingerprint: card.fingerprint } : {}),
        ...(charge ? { latestChargeId: charge.id, amountRefundedCents: charge.amount_refunded, chargeRefunded: charge.refunded } : {}),
      };
      if (charge?.disputed) {
        const list = await stripe.disputes.list({ payment_intent: pi.id, limit: 10 });
        const newest = [...list.data].sort((a, b) => b.created - a.created)[0];
        if (newest) out.dispute = { id: newest.id, status: newest.status, amountCents: newest.amount };
      }
      return out;
    },
  };
}

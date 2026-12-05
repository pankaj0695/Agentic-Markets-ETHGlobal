/** In-memory test doubles for the card service's ports. Later tasks add their fakes here. */
import type { Buffer } from "node:buffer";
import type { CardEvent, HoldDetails, StripePort } from "../stripe.js";

export type FakeHold = {
  paymentIntentId: string;
  jobId: string;
  amountCents: number;
  captureBefore: number;
  fingerprint: string;
  status: "requires_capture" | "captured" | "canceled";
  capturedCents?: number;
};

export class FakeStripe implements StripePort {
  readonly holds = new Map<string, FakeHold>();
  private sessions = 0;
  private events = 0;
  private readonly captures = new Map<string, { capturedCents: number }>();
  private readonly cancels = new Set<string>();

  async createCheckout(i: { jobId: string; amountCents: number; description: string; successUrl: string; cancelUrl: string }) {
    const sessionId = `cs_${++this.sessions}`;
    return { sessionId, url: `https://checkout.test/${sessionId}?job=${i.jobId}` };
  }

  /** Simulates the customer completing checkout: a hold appears and its `hold_placed` event is returned. */
  placeHold(jobId: string, h: { amountCents: number; captureBefore: number; fingerprint: string }): CardEvent {
    const paymentIntentId = `pi_${this.holds.size + 1}`;
    this.holds.set(paymentIntentId, { paymentIntentId, jobId, status: "requires_capture", ...h });
    return { id: `evt_${++this.events}`, type: "hold_placed", paymentIntentId, jobId };
  }

  async getHold(paymentIntentId: string): Promise<HoldDetails> {
    const h = this.holds.get(paymentIntentId);
    if (!h) throw new Error(`no such payment intent ${paymentIntentId}`);
    if (h.status !== "requires_capture") throw new Error(`payment intent ${paymentIntentId} is ${h.status}, not requires_capture`);
    return {
      paymentIntentId,
      amountCapturableCents: h.amountCents,
      captureBefore: h.captureBefore,
      cardFingerprint: h.fingerprint,
      jobId: h.jobId,
    };
  }

  async capture(paymentIntentId: string, amountCents: number, idempotencyKey: string) {
    const prior = this.captures.get(idempotencyKey);
    if (prior) return prior;
    const h = this.holds.get(paymentIntentId);
    if (!h) throw new Error(`no such payment intent ${paymentIntentId}`);
    if (h.status !== "requires_capture") throw new Error(`payment intent ${paymentIntentId} is ${h.status}, not capturable`);
    if (amountCents > h.amountCents) throw new Error(`cannot capture ${amountCents} from a hold of ${h.amountCents}`);
    h.status = "captured";
    h.capturedCents = amountCents;
    const out = { capturedCents: amountCents };
    this.captures.set(idempotencyKey, out);
    return out;
  }

  async cancel(paymentIntentId: string, idempotencyKey: string): Promise<void> {
    if (this.cancels.has(idempotencyKey)) return;
    const h = this.holds.get(paymentIntentId);
    if (!h) throw new Error(`no such payment intent ${paymentIntentId}`);
    if (h.status === "captured") throw new Error(`payment intent ${paymentIntentId} is already captured`);
    h.status = "canceled";
    this.cancels.add(idempotencyKey);
  }

  parseWebhook(rawBody: Buffer, signatureHeader: string): CardEvent {
    if (signatureHeader !== "test-signature") throw new Error("bad signature");
    return JSON.parse(rawBody.toString("utf8")) as CardEvent;
  }
}

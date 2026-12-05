import type Stripe from "stripe";
import type { PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { liveHolds, liveReceivables, liveVerdicts } from "./chain.js";
import { STRIPE_API_VERSION, liveStripeReader, stripeClient } from "./stripeReader.js";

const intent = (over: Record<string, unknown> = {}) => ({
  id: "pi_1",
  status: "requires_capture",
  capture_method: "manual",
  currency: "usd",
  amount: 2_600,
  amount_capturable: 2_600,
  amount_received: 0,
  latest_charge: { id: "ch_1", disputed: false, refunded: false, amount_refunded: 0, payment_method_details: { card: { capture_before: 1_800_600_000, fingerprint: "fp_1" } } },
  ...over,
});

const stub = () => {
  const client = { paymentIntents: { retrieve: vi.fn() }, disputes: { list: vi.fn() } };
  return { client, reader: liveStripeReader({ key: "rk_test_x", client: client as unknown as Stripe }) };
};

describe("liveStripeReader", () => {
  it("pins a Stripe API version from 2025-03-31.basil on (before it, a partial capture wrote amount_refunded)", () => {
    expect(STRIPE_API_VERSION >= "2025-03-31").toBe(true);
    const client = stripeClient("rk_test_x") as unknown as { getApiField(k: string): string };
    expect(client.getApiField("version")).toBe(STRIPE_API_VERSION);
  });

  it("reads the intent with its latest charge's card details, and lists no disputes for an undisputed charge", async () => {
    const { client, reader } = stub();
    client.paymentIntents.retrieve.mockResolvedValue(intent());
    expect(await reader.paymentIntent("pi_1")).toEqual({
      id: "pi_1",
      status: "requires_capture",
      captureMethod: "manual",
      currency: "usd",
      amountCents: 2_600,
      amountCapturableCents: 2_600,
      amountReceivedCents: 0,
      captureBefore: 1_800_600_000,
      cardFingerprint: "fp_1",
      latestChargeId: "ch_1",
      amountRefundedCents: 0,
      chargeRefunded: false,
    });
    expect(client.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1", { expand: ["latest_charge"] });
    expect(client.disputes.list).not.toHaveBeenCalled();
  });

  it("reads the charge's refunds", async () => {
    const { client, reader } = stub();
    client.paymentIntents.retrieve.mockResolvedValue(intent({ status: "succeeded", latest_charge: { id: "ch_1", disputed: false, refunded: true, amount_refunded: 2_600, payment_method_details: { card: {} } } }));
    expect(await reader.paymentIntent("pi_1")).toMatchObject({ amountRefundedCents: 2_600, chargeRefunded: true });
  });

  it("takes the newest dispute of a disputed charge", async () => {
    const { client, reader } = stub();
    client.paymentIntents.retrieve.mockResolvedValue(intent({ status: "succeeded", latest_charge: { id: "ch_1", disputed: true, payment_method_details: { card: {} } } }));
    client.disputes.list.mockResolvedValue({
      data: [
        { id: "dp_old", status: "won", amount: 100, created: 1 },
        { id: "dp_new", status: "needs_response", amount: 2_600, created: 2 },
      ],
    });
    const pi = await reader.paymentIntent("pi_1");
    expect(pi?.dispute).toEqual({ id: "dp_new", status: "needs_response", amountCents: 2_600 });
    expect(pi).not.toHaveProperty("captureBefore");
    expect(client.disputes.list).toHaveBeenCalledWith({ payment_intent: "pi_1", limit: 10 });
  });

  it("answers undefined for an intent Stripe does not have, and throws any other error", async () => {
    const { client, reader } = stub();
    client.paymentIntents.retrieve.mockRejectedValueOnce(Object.assign(new Error("No such payment_intent"), { code: "resource_missing", statusCode: 404 }));
    expect(await reader.paymentIntent("pi_x")).toBeUndefined();
    client.paymentIntents.retrieve.mockRejectedValueOnce(Object.assign(new Error("rate limited"), { statusCode: 429 }));
    await expect(reader.paymentIntent("pi_x")).rejects.toThrow("rate limited");
  });
});

describe("live chain readers", () => {
  it("map ReceivableRegistry.get and VerdictRegistry.verdictOf / isDisputed", async () => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "get") return { seller: "0x1111111111111111111111111111111111111111", buyer: "0x2222222222222222222222222222222222222222", currency: "0x0", amount: 5n, dueDate: 1n, detailsCommitment: `0x${"ab".repeat(32)}`, state: 2, registeredAt: 1n };
      if (functionName === "verdictOf") {
        return { specHash: `0x${"01".repeat(32)}`, deliverableHash: `0x${"02".repeat(32)}`, outcome: 1, reason: 0, issuedAt: 9n, submittedAt: 10n, challenger: "0x3333333333333333333333333333333333333333", disputedAt: 20n, resolved: false };
      }
      if (functionName === "isDisputed") return true;
      throw new Error(functionName);
    });
    const client = { readContract } as unknown as PublicClient;
    const id = `0x${"cd".repeat(32)}` as const;
    expect(await liveReceivables(client, "0x4444444444444444444444444444444444444444").receivable(id)).toEqual({
      seller: "0x1111111111111111111111111111111111111111",
      buyer: "0x2222222222222222222222222222222222222222",
      amount: 5n,
      state: 2,
      detailsCommitment: `0x${"ab".repeat(32)}`,
    });
    expect(await liveVerdicts(client, "0x5555555555555555555555555555555555555555").verdict(id)).toEqual({
      specHash: `0x${"01".repeat(32)}`,
      deliverableHash: `0x${"02".repeat(32)}`,
      outcome: 1,
      submittedAt: 10n,
      challenger: "0x3333333333333333333333333333333333333333",
      disputedAt: 20n,
      resolved: false,
      disputed: true,
    });
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address: "0x5555555555555555555555555555555555555555", functionName: "isDisputed", args: [id] }));
  });
});

describe("liveHolds", () => {
  it("maps HoldAttestor.holdOf's seven values, void_ last", async () => {
    const readContract = async () => ["0x1111111111111111111111111111111111111111", `0x${"01".repeat(32)}`, `0x${"02".repeat(32)}`, 5n, 9n, false, true];
    const out = await liveHolds({ readContract } as unknown as PublicClient, "0x6000000000000000000000000000000000000006").hold(`0x${"cd".repeat(32)}`);
    expect(out).toEqual({ operator: "0x1111111111111111111111111111111111111111", cardHash: `0x${"01".repeat(32)}`, holdHash: `0x${"02".repeat(32)}`, amount: 5n, holdExpiry: 9n, open: false, void_: true });
  });
});

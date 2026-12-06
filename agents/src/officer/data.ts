/**
 * Paid market data (WP5): the officer buys `/price-feed` from the live casheth-paid-apis merchant over x402, paying
 * USDC from its own Hedera account. The price is read from the unpaid 402 first and the purchase is refused above
 * `maxPriceUnits`; the paying fetch is guarded too, so a price change between quote and payment cannot overpay.
 * The purchase is recorded as `DataPurchased` through the cycle's decision record and counts toward the daily budget.
 */
import { createClientHederaSigner, createX402Fetch, payX402, PrivateKey, type FetchLike, type X402Result } from "@credeth/hedera";
import { hashscan } from "@credeth/shared";
import { z } from "zod";
import type { DataPort } from "./execute.js";
import type { PriceSample } from "./types.js";

/** The live casheth-paid-apis merchant (a teammate's service on Cloud Run, not in this repo). */
export const DEFAULT_PRICE_FEED_URL = "https://casheth-paid-apis-177290233934.asia-southeast1.run.app/price-feed?symbols=HBAR,ETH,BTC";

const FEED = z.object({
  asOf: z.string(),
  prices: z.array(z.object({ symbol: z.string(), price: z.number(), change24hPct: z.number() })).min(1),
});

export function parsePriceFeed(body: unknown, transactionId?: string): PriceSample {
  const r = FEED.safeParse(body);
  if (!r.success) throw new Error(`not a price feed response: ${r.error.issues.map((i) => i.message).join("; ")}`);
  return { asOf: r.data.asOf, prices: r.data.prices, ...(transactionId ? { transactionId } : {}) };
}

type Offer = { scheme?: string; network?: string; amount?: string; maxAmountRequired?: string };

/** The Hedera `exact` amount (USDC units) of a base64 `PAYMENT-REQUIRED` header (x402 v2 `amount`, v1 `maxAmountRequired`). */
export function requiredAmount(headerValue: string): bigint {
  const decoded = JSON.parse(Buffer.from(headerValue, "base64").toString("utf8")) as { accepts?: Offer[] };
  const offer = (decoded.accepts ?? []).find((o) => o.scheme === "exact" && /^hedera[:-]/.test(o.network ?? ""));
  const amount = offer?.amount ?? offer?.maxAmountRequired;
  if (!amount || !/^\d+$/.test(amount)) throw new Error("the 402 carries no Hedera exact payment requirement");
  return BigInt(amount);
}

const paymentHeader = (res: Response): string | null => res.headers.get("PAYMENT-REQUIRED") ?? res.headers.get("X-PAYMENT-REQUIRED");

/** GET without paying: the price the 402 asks for. */
export async function quotePrice(url: string, fetchImpl: FetchLike = fetch): Promise<bigint> {
  const res = await fetchImpl(url);
  const h = paymentHeader(res);
  if (res.status !== 402 || !h) throw new Error(`${url} answered HTTP ${res.status} without a 402 payment requirement`);
  return requiredAmount(h);
}

/** A fetch that throws on a 402 asking for more than `maxUnits`, before the x402 wrapper can pay it. */
export function guardedFetch(fetchImpl: FetchLike, maxUnits: bigint): FetchLike {
  return async (...args) => {
    const res = await fetchImpl(...args);
    const h = res.status === 402 ? paymentHeader(res) : null;
    if (h) {
      const asked = requiredAmount(h);
      if (asked > maxUnits) throw new Error(`the service asks ${asked} units, above the cap of ${maxUnits}`);
    }
    return res;
  };
}

export type PriceFeedOptions = {
  url: string;
  /** Refuse if the 402 asks for more (USDC units). */
  maxPriceUnits: bigint;
  fetch?: FetchLike;
  /** Pays `url` (tests substitute a fake); defaults to x402 with the officer's Hedera key. */
  pay: (url: string) => Promise<X402Result>;
};

export function priceFeedPort(opts: PriceFeedOptions): DataPort {
  const fetchImpl = opts.fetch ?? fetch;
  return {
    quote: () => quotePrice(opts.url, fetchImpl),
    async buy() {
      const priceUnits = await quotePrice(opts.url, fetchImpl);
      if (priceUnits > opts.maxPriceUnits) throw new Error(`price-feed asks ${priceUnits} units, above the cap of ${opts.maxPriceUnits}`);
      const r = await opts.pay(opts.url);
      if (r.status !== 200 || !r.transactionId) throw new Error(`the price-feed payment did not settle (HTTP ${r.status})`);
      return { sample: parsePriceFeed(r.body, r.transactionId), transactionId: r.transactionId, priceUnits, hashscan: hashscan.tx(r.transactionId) };
    },
  };
}

/** The live buyer: pays from the officer's own Hedera account (its ECDSA key from `.env.accounts`, never logged). */
export function buyPriceFeed(opts: { url: string; accountId: string; privateKey: string; maxPriceUnits: bigint }): DataPort {
  const signer = createClientHederaSigner(opts.accountId, PrivateKey.fromStringECDSA(opts.privateKey), { network: "hedera:testnet" });
  const paying = createX402Fetch(signer, guardedFetch(fetch, opts.maxPriceUnits));
  return priceFeedPort({ url: opts.url, maxPriceUnits: opts.maxPriceUnits, pay: (url) => payX402(paying, url) });
}

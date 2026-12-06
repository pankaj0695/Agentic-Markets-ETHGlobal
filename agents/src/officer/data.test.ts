import { describe, expect, it } from "vitest";
import { DEFAULT_PRICE_FEED_URL, guardedFetch, parsePriceFeed, priceFeedPort, quotePrice, requiredAmount } from "./data.js";

/** A recorded price feed in the shape the officer reads (first recorded from an earlier `/price-feed` merchant). */
const RECORDED = {
  service: "price-feed",
  source: "credeth-demo-oracle",
  quote: "USD",
  asOf: "2026-12-05T10:00:00.000Z",
  prices: [
    { symbol: "HBAR", price: 0.271234, change24hPct: -1.25 },
    { symbol: "ETH", price: 3461.2, change24hPct: 2.01 },
    { symbol: "BTC", price: 98120.5, change24hPct: 0.4 },
  ],
};

const header = (amount: string, network = "hedera:testnet") =>
  Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact", network, asset: "0.0.429274", amount, payTo: "0.0.9001" }] })).toString("base64");

const paywall = (amount: string) => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": header(amount) } });

describe("parsePriceFeed", () => {
  it("parses the recorded response into a sample", () => {
    expect(parsePriceFeed(RECORDED, "0.0.5005@1.2")).toEqual({ asOf: RECORDED.asOf, prices: RECORDED.prices, transactionId: "0.0.5005@1.2" });
  });

  it("parses the CredETH merchant's token-prices response (the default feed)", () => {
    // The shape apps/merchant answers on GET /token-prices: a text report plus asOf and prices.
    const body = {
      service: "token-prices",
      report: "Prices in USD at 2026-12-06 10:00 UTC: …",
      tickers: ["HBAR", "ETH", "BTC"],
      asOf: "2026-12-06T10:00:00.000Z",
      prices: [
        { symbol: "HBAR", price: 0.2345, change24hPct: 4.5 },
        { symbol: "ETH", price: 3461.2, change24hPct: 2.01 },
        { symbol: "BTC", price: 97000.5, change24hPct: -1.25 },
      ],
      sources: ["https://api.coingecko.com/api/v3/simple/price?ids=hedera-hashgraph,ethereum,bitcoin"],
      paidWith: { transactionId: null },
    };
    expect(parsePriceFeed(body, "0.0.5005@1.3")).toEqual({ asOf: body.asOf, prices: body.prices, transactionId: "0.0.5005@1.3" });
    expect(DEFAULT_PRICE_FEED_URL).toBe("https://merchant.34-100-202-7.sslip.io/token-prices?q=HBAR,ETH,BTC");
  });

  it("rejects a body that is not a price feed", () => {
    expect(() => parsePriceFeed({ error: "invalid_symbols" })).toThrow(/price feed/);
  });
});

describe("requiredAmount", () => {
  it("reads the Hedera exact amount from a PAYMENT-REQUIRED header (v2 amount or v1 maxAmountRequired)", () => {
    expect(requiredAmount(header("500000"))).toBe(500_000n);
    const v1 = Buffer.from(JSON.stringify({ accepts: [{ scheme: "exact", network: "hedera-testnet", maxAmountRequired: "250000" }] })).toString("base64");
    expect(requiredAmount(v1)).toBe(250_000n);
  });

  it("refuses a header without a Hedera exact offer", () => {
    expect(() => requiredAmount(header("1", "eip155:84532"))).toThrow(/Hedera/);
  });
});

describe("quotePrice", () => {
  it("reads the price from the unpaid 402 without paying", async () => {
    expect(await quotePrice("https://x/price-feed", async () => paywall("500000"))).toBe(500_000n);
  });

  it("fails when the service answers without a 402", async () => {
    await expect(quotePrice("https://x/price-feed", async () => new Response("{}", { status: 200 }))).rejects.toThrow(/402/);
  });
});

describe("guardedFetch", () => {
  it("passes a 402 at or below the cap through and stops one above it before any payment", async () => {
    await expect(guardedFetch(async () => paywall("500000"), 500_000n)("https://x")).resolves.toHaveProperty("status", 402);
    await expect(guardedFetch(async () => paywall("600000"), 500_000n)("https://x")).rejects.toThrow(/above the cap/);
  });
});

describe("priceFeedPort", () => {
  it("refuses to buy when the quoted price is above maxPriceUnits, without paying", async () => {
    let paid = 0;
    const port = priceFeedPort({
      url: "https://x/price-feed?symbols=HBAR",
      maxPriceUnits: 400_000n,
      fetch: async () => paywall("500000"),
      pay: async () => {
        paid++;
        return { status: 200, body: RECORDED, transactionId: "t" };
      },
    });
    await expect(port.buy()).rejects.toThrow(/above the cap/);
    expect(paid).toBe(0);
  });

  it("buys inside the cap and returns the sample, transaction id, price and HashScan link", async () => {
    const port = priceFeedPort({
      url: "https://x/price-feed?symbols=HBAR",
      maxPriceUnits: 500_000n,
      fetch: async () => paywall("500000"),
      pay: async () => ({ status: 200, body: RECORDED, transactionId: "0.0.5005@1800000000.1" }),
    });
    expect(await port.buy()).toEqual({
      sample: { asOf: RECORDED.asOf, prices: RECORDED.prices, transactionId: "0.0.5005@1800000000.1" },
      transactionId: "0.0.5005@1800000000.1",
      priceUnits: 500_000n,
      hashscan: "https://hashscan.io/testnet/transaction/0.0.5005@1800000000.1",
    });
  });

  it("fails when the payment did not settle", async () => {
    const port = priceFeedPort({ url: "https://x/p", maxPriceUnits: 500_000n, fetch: async () => paywall("500000"), pay: async () => ({ status: 402, body: {} }) });
    await expect(port.buy()).rejects.toThrow(/did not settle/);
  });
});

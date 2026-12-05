import type { Address } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentOffer, CardConfig } from "./config.js";
import {
  SWEEP_EVERY_MS,
  assertSellerIdentities,
  catalogUrls,
  identityPrefixes,
  judgeMode,
  ledgerSeed,
  logLine,
  payoutAccount,
  reserveFileFor,
  startSweeper,
  stripeKeys,
} from "./live.js";

const SELLER: Address = "0xAbCdEf0123456789aBcDeF0123456789ABCDEF01";
const OTHER: Address = "0x2222222222222222222222222222222222222222";

const agent = (over: Partial<AgentOffer> = {}): AgentOffer => ({
  id: "research-bot",
  name: "Research Bot",
  description: "researches things",
  seller: SELLER,
  priceCents: 2_000,
  maxDurationSec: 3_600,
  criteria: { minChars: 40, minSources: 1, mustInclude: [] },
  operatorToken: "operator-token-0123456789abcdef",
  stakeUsdc: "0",
  ...over,
});

const config = (over: Partial<CardConfig> = {}): CardConfig => ({
  port: 4050,
  dataFile: "data/card.json",
  publicUrl: "http://localhost:3000",
  corsOrigins: [],
  reserveUsdc: "0",
  agents: [],
  ...over,
});

describe("identityPrefixes", () => {
  it("defaults to BUYER as guarantor, SELLER as seller and WORKER_RESEARCH as worker", () => {
    expect(identityPrefixes({})).toEqual({ guarantor: "BUYER", seller: "SELLER", worker: "WORKER_RESEARCH" });
  });

  it("accepts another prefix of the right role, in any case", () => {
    expect(identityPrefixes({ CARD_WORKER: "worker_compute", CARD_SELLER: " seller " })).toEqual({
      guarantor: "BUYER",
      seller: "SELLER",
      worker: "WORKER_COMPUTE",
    });
  });

  it("refuses an unknown prefix, naming the variable and the accepted values", () => {
    expect(() => identityPrefixes({ CARD_GUARANTOR: "COORDINATOR" })).toThrow(/CARD_GUARANTOR=COORDINATOR.*BUYER/);
    expect(() => identityPrefixes({ CARD_WORKER: "WORKER" })).toThrow(/CARD_WORKER=WORKER.*WORKER_RESEARCH, WORKER_COMPUTE/);
  });

  it("refuses an identity of the wrong role", () => {
    expect(() => identityPrefixes({ CARD_WORKER: "SELLER" })).toThrow(/CARD_WORKER=SELLER.*worker/);
    expect(() => identityPrefixes({ CARD_SELLER: "BUYER" })).toThrow(/CARD_SELLER=BUYER.*seller/);
  });
});

describe("stripeKeys", () => {
  it("returns both keys when set", () => {
    expect(stripeKeys(config({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_x" }))).toEqual({ secretKey: "sk_test_x", webhookSecret: "whsec_x" });
  });

  it("names every missing variable", () => {
    expect(() => stripeKeys(config())).toThrow("STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET");
    expect(() => stripeKeys(config({ stripeSecretKey: "sk_test_x" }))).toThrow(/STRIPE_WEBHOOK_SECRET/);
    expect(() => stripeKeys(config({ stripeSecretKey: "sk_test_x" }))).not.toThrow(/STRIPE_SECRET_KEY/);
    expect(() => stripeKeys(config({ stripeWebhookSecret: "whsec_x" }))).toThrow(/STRIPE_SECRET_KEY/);
  });
});

describe("assertSellerIdentities", () => {
  it("passes when every catalogue seller is the wired identity, ignoring case", () => {
    const agents = [agent(), agent({ id: "second-bot" })];
    expect(() => assertSellerIdentities(agents, { "research-bot": SELLER.toLowerCase() as Address, "second-bot": SELLER })).not.toThrow();
  });

  it("fails naming the agent and both addresses when they differ", () => {
    expect(() => assertSellerIdentities([agent()], { "research-bot": OTHER })).toThrow(
      new RegExp(`research-bot.*${SELLER}.*${OTHER}`),
    );
  });

  it("fails when an agent has no wired seller", () => {
    expect(() => assertSellerIdentities([agent()], {})).toThrow(/research-bot/);
  });
});

describe("payoutAccount", () => {
  it("is undefined when CARD_PAYOUT_ACCOUNT is not set", () => {
    expect(payoutAccount({})).toBeUndefined();
    expect(payoutAccount({ CARD_PAYOUT_ACCOUNT: "  " })).toBeUndefined();
  });

  it("takes an account id with CARD_PAYOUT_KEY", () => {
    expect(payoutAccount({ CARD_PAYOUT_ACCOUNT: "0.0.123", CARD_PAYOUT_KEY: "abc" })).toEqual({ accountId: "0.0.123", privateKey: "abc" });
    expect(() => payoutAccount({ CARD_PAYOUT_ACCOUNT: "0.0.123" })).toThrow(/CARD_PAYOUT_KEY/);
  });

  it("takes a demo account prefix", () => {
    expect(payoutAccount({ CARD_PAYOUT_ACCOUNT: "coordinator", COORDINATOR_ID: "0.0.9", COORDINATOR_KEY: "k" })).toEqual({ accountId: "0.0.9", privateKey: "k" });
    expect(() => payoutAccount({ CARD_PAYOUT_ACCOUNT: "COORDINATOR" })).toThrow(/COORDINATOR_ID and COORDINATOR_KEY/);
    expect(() => payoutAccount({ CARD_PAYOUT_ACCOUNT: "not a prefix!" })).toThrow(/CARD_PAYOUT_ACCOUNT/);
  });
});

describe("judgeMode", () => {
  it("uses the Anthropic judge only when ANTHROPIC_API_KEY is set", () => {
    expect(judgeMode({ ANTHROPIC_API_KEY: "sk-ant-x" })).toBe("anthropic");
    expect(judgeMode({ ANTHROPIC_API_KEY: " " })).toBe("deterministic");
    expect(judgeMode({})).toBe("deterministic");
  });
});

describe("ledgerSeed", () => {
  it("seeds the reserve and sums each operator's stakes across its agents, ignoring address case", () => {
    const cfg = config({
      reserveUsdc: "7000000",
      agents: [
        agent({ stakeUsdc: "3000000" }),
        agent({ id: "second-bot", seller: SELLER.toLowerCase() as Address, stakeUsdc: "2000000" }),
        agent({ id: "other-bot", seller: OTHER, stakeUsdc: "1" }),
      ],
    });
    expect(ledgerSeed(cfg)).toEqual({ reserveUsdc: 7_000_000n, stakes: { [SELLER.toLowerCase()]: 5_000_000n, [OTHER.toLowerCase()]: 1n } });
  });
});

describe("reserveFileFor / catalogUrls", () => {
  it("keeps the reserve ledger next to the job store", () => {
    expect(reserveFileFor("data/card.json")).toBe("data/reserve.json");
    expect(reserveFileFor("/var/lib/card/jobs.json")).toBe("/var/lib/card/reserve.json");
    expect(() => reserveFileFor("data/reserve.json")).toThrow(/CARD_DATA_FILE/);
  });

  it("points the worker at the local merchant's catalogue", () => {
    expect(catalogUrls({})).toEqual(["http://localhost:3003/catalog"]);
    expect(catalogUrls({ MERCHANT_PORT: "3999" })).toEqual(["http://localhost:3999/catalog"]);
  });
});

describe("logLine", () => {
  it("prefixes the line and renders fields as JSON, bigints included", () => {
    expect(logLine("listening")).toBe("[card] listening");
    expect(logLine("price is above the budget hint", { price: 250_000n, budgetHint: 1n, ok: true })).toBe(
      '[card] price is above the budget hint {"price":"250000","budgetHint":"1","ok":true}',
    );
  });

  it("never throws on fields it cannot serialise", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => logLine("odd", cyclic)).not.toThrow();
    expect(logLine("odd", cyclic)).toContain("[card] odd");
  });
});

describe("startSweeper", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sweeps every 30 seconds, never two at once, logs a failure and keeps going, and stops", async () => {
    vi.useFakeTimers();
    expect(SWEEP_EVERY_MS).toBe(30_000);
    const pending: { resolve(): void; reject(e: Error): void }[] = [];
    const sweep = vi.fn(() => new Promise<void>((resolve, reject) => pending.push({ resolve, reject })));
    const log = vi.fn();
    const stop = startSweeper(sweep, SWEEP_EVERY_MS, log);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(sweep).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000); // the first sweep is still running
    expect(sweep).toHaveBeenCalledTimes(1);

    pending[0]!.reject(new Error("mirror down"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log).toHaveBeenCalledWith("card sweep failed", { error: "mirror down" });
    expect(sweep).toHaveBeenCalledTimes(2);

    pending[1]!.resolve();
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sweep).toHaveBeenCalledTimes(2);
  });
});

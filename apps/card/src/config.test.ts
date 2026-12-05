import { describe, expect, it } from "vitest";
import { loadCardConfig } from "./config.js";

const seller = "0x1111111111111111111111111111111111111111";
const agent = (over: Record<string, unknown> = {}) => ({
  id: "research-bot",
  name: "Research Bot",
  description: "Writes research briefs",
  seller,
  priceCents: 500,
  maxDurationSec: 3600,
  criteria: { minChars: 200, minSources: 2, mustInclude: ["summary"] },
  operatorToken: "t".repeat(24),
  stakeUsdc: "1000000",
  ...over,
});
const agents = (...a: unknown[]) => ({ CARD_AGENTS: JSON.stringify(a) });

describe("loadCardConfig", () => {
  it("applies defaults", () => {
    expect(loadCardConfig({})).toEqual({
      port: 4050,
      dbFile: "data/card.db",
      dataFile: "data/card.json",
      publicUrl: "http://localhost:3000",
      corsOrigins: ["http://localhost:3000"],
      reserveUsdc: "0",
      agents: [],
      createRatePerMin: 6,
      maxUnpaidPerClient: 5,
      trustProxy: false,
    });
  });

  it("reads the access controls: rate, unpaid limit, proxy trust, create keys and the admin token", () => {
    const key1 = "k".repeat(24);
    const key2 = "q".repeat(30);
    const admin = "a".repeat(32);
    const c = loadCardConfig({
      CARD_CREATE_RATE_PER_MIN: "12",
      CARD_MAX_UNPAID_PER_CLIENT: "2",
      CARD_TRUST_PROXY: "true",
      CARD_CREATE_KEYS: ` ${key1}, ${key2} ,`,
      CARD_ADMIN_TOKEN: admin,
    });
    expect(c).toMatchObject({ createRatePerMin: 12, maxUnpaidPerClient: 2, trustProxy: true, createKeys: [key1, key2], adminToken: admin });
    expect(loadCardConfig({ CARD_TRUST_PROXY: "1" }).trustProxy).toBe(false);
  });

  it("refuses short create keys, a short admin token and non-positive limits, naming the variable without the secret", () => {
    const short = "s".repeat(23);
    expect(() => loadCardConfig({ CARD_CREATE_KEYS: `${"k".repeat(24)},${short}` })).toThrow(/CARD_CREATE_KEYS.*24/);
    expect(() => loadCardConfig({ CARD_CREATE_KEYS: `${"k".repeat(24)},${short}` })).not.toThrow(new RegExp(short));
    expect(() => loadCardConfig({ CARD_ADMIN_TOKEN: "a".repeat(31) })).toThrow(/CARD_ADMIN_TOKEN.*32/);
    for (const bad of ["0", "-1", "1.5", "x"]) {
      expect(() => loadCardConfig({ CARD_CREATE_RATE_PER_MIN: bad })).toThrow(/CARD_CREATE_RATE_PER_MIN/);
      expect(() => loadCardConfig({ CARD_MAX_UNPAID_PER_CLIENT: bad })).toThrow(/CARD_MAX_UNPAID_PER_CLIENT/);
    }
  });

  it("takes STAKE_VAULT_ADDRESS (vault mode) when set, and refuses one that is not an address", () => {
    const vault = "0x00000000000000000000000000000000000057A0";
    expect(loadCardConfig({ STAKE_VAULT_ADDRESS: ` ${vault} ` }).stakeVaultAddress).toBe(vault);
    expect(loadCardConfig({ STAKE_VAULT_ADDRESS: " " })).not.toHaveProperty("stakeVaultAddress");
    for (const bad of ["0x1234", "57a0", `${vault}00`]) expect(() => loadCardConfig({ STAKE_VAULT_ADDRESS: bad })).toThrow(/STAKE_VAULT_ADDRESS/);
  });

  it("rejects a wildcard or malformed CORS origin and accepts a plain one", () => {
    for (const bad of ["*", "https://a.example,*", "a.example", "ftp://a.example", "https://a.example/path", "https://a.example/"]) {
      expect(() => loadCardConfig({ CARD_CORS_ORIGINS: bad })).toThrow(/CARD_CORS_ORIGINS/);
    }
    expect(loadCardConfig({ CARD_CORS_ORIGINS: "http://localhost:3000,https://a.example:8443" }).corsOrigins).toEqual([
      "http://localhost:3000",
      "https://a.example:8443",
    ]);
  });

  it("reads overrides", () => {
    const c = loadCardConfig({
      CARD_PORT: "5000",
      CARD_DATA_FILE: "x.json",
      CARD_PUBLIC_URL: "https://app.example",
      CARD_CORS_ORIGINS: "https://a.example, https://b.example",
      STRIPE_SECRET_KEY: "sk_test_abc",
      STRIPE_WEBHOOK_SECRET: "whsec_abc",
      CARD_RESERVE_USDC: "5000000",
      ...agents(agent()),
    });
    expect(c.port).toBe(5000);
    expect(c.dataFile).toBe("x.json");
    expect(c.publicUrl).toBe("https://app.example");
    expect(c.corsOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(c.stripeSecretKey).toBe("sk_test_abc");
    expect(c.stripeWebhookSecret).toBe("whsec_abc");
    expect(c.reserveUsdc).toBe("5000000");
    expect(c.agents).toHaveLength(1);
    expect(c.agents[0]?.id).toBe("research-bot");
  });

  it("takes CARD_DB_FILE, and refuses one that is a legacy JSON file", () => {
    expect(loadCardConfig({ CARD_DB_FILE: " /var/lib/card/card.db " }).dbFile).toBe("/var/lib/card/card.db");
    expect(() => loadCardConfig({ CARD_DB_FILE: "data/card.json" })).toThrow(/CARD_DB_FILE/);
    expect(() => loadCardConfig({ CARD_DB_FILE: "x.json", CARD_DATA_FILE: "x.json" })).toThrow(/CARD_DB_FILE/);
    expect(() => loadCardConfig({ CARD_DB_FILE: "data/reserve.json" })).toThrow(/CARD_DB_FILE/);
  });

  it("rejects a bad port, naming the variable", () => {
    expect(() => loadCardConfig({ CARD_PORT: "abc" })).toThrow(/CARD_PORT/);
    expect(() => loadCardConfig({ CARD_PORT: "0" })).toThrow(/CARD_PORT/);
  });

  it("rejects a bad reserve", () => {
    expect(() => loadCardConfig({ CARD_RESERVE_USDC: "-1" })).toThrow(/CARD_RESERVE_USDC/);
    expect(() => loadCardConfig({ CARD_RESERVE_USDC: "1.5" })).toThrow(/CARD_RESERVE_USDC/);
  });

  it("rejects invalid CARD_AGENTS JSON and shapes", () => {
    expect(() => loadCardConfig({ CARD_AGENTS: "not json" })).toThrow(/CARD_AGENTS/);
    expect(() => loadCardConfig({ CARD_AGENTS: "{}" })).toThrow(/CARD_AGENTS/);
    expect(() => loadCardConfig(agents(agent({ id: "Bad Id" })))).toThrow(/CARD_AGENTS/);
    expect(() => loadCardConfig(agents(agent({ priceCents: 499 })))).toThrow(/CARD_AGENTS/);
    expect(() => loadCardConfig(agents(agent({ priceCents: 500.5 })))).toThrow(/CARD_AGENTS/);
    expect(() => loadCardConfig(agents(agent({ maxDurationSec: 59 })))).toThrow(/CARD_AGENTS/);
    expect(() => loadCardConfig(agents(agent({ maxDurationSec: 172801 })))).toThrow(/CARD_AGENTS/);
    expect(() => loadCardConfig(agents(agent({ operatorToken: "short" })))).toThrow(/CARD_AGENTS/);
    expect(() => loadCardConfig(agents(agent({ seller: "0x123" })))).toThrow(/CARD_AGENTS/);
    expect(() => loadCardConfig(agents(agent({ stakeUsdc: "1.5" })))).toThrow(/CARD_AGENTS/);
  });

  it("accepts the boundary values", () => {
    expect(() =>
      loadCardConfig(agents(agent({ id: "a".repeat(32), priceCents: 500, maxDurationSec: 60 }), agent({ id: "b", maxDurationSec: 172800 }))),
    ).not.toThrow();
  });

  it("rejects duplicate agent ids", () => {
    expect(() => loadCardConfig(agents(agent(), agent()))).toThrow(/CARD_AGENTS.*duplicate/i);
  });

  it("rejects a live Stripe key unless CARD_ALLOW_LIVE=true", () => {
    expect(() => loadCardConfig({ STRIPE_SECRET_KEY: "sk_live_abc" })).toThrow(/STRIPE_SECRET_KEY/);
    expect(loadCardConfig({ STRIPE_SECRET_KEY: "sk_live_abc", CARD_ALLOW_LIVE: "true" }).stripeSecretKey).toBe("sk_live_abc");
  });
});

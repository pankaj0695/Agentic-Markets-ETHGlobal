import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      operators: [{ id: "default", name: "Default operator", seller: "SELLER" }],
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

  it("CARD_HCS_TOPIC_ID: a Hedera topic id publishes the ledger and reconciliation digests; unset publishes nothing", () => {
    expect(loadCardConfig({}).hcsTopicId).toBeUndefined();
    expect(loadCardConfig({ CARD_HCS_TOPIC_ID: " 0.0.12345 " }).hcsTopicId).toBe("0.0.12345");
    expect(() => loadCardConfig({ CARD_HCS_TOPIC_ID: "topic" })).toThrow(/CARD_HCS_TOPIC_ID/);
  });

  it("a stack record that runs without verdicts (parameters.verdictsRequired false) makes the evaluator and arbiter lists optional", () => {
    const dir = mkdtempSync(join(tmpdir(), "card-cfg-"));
    const file = join(dir, "card-stack.json");
    writeFileSync(file, JSON.stringify({ parameters: { verdictsRequired: false } }));
    const env = { CARD_STACK_FILE: file, CARD_STAKE_CONTROLLER: "COSIGNER", CARD_ATTESTOR_URLS: `http://127.0.0.1:4061|${"a".repeat(24)}` };
    expect(loadCardConfig(env).governed?.signers).toEqual({ attestors: [{ url: "http://127.0.0.1:4061", token: "a".repeat(24) }], evaluators: [], arbiters: [] });
    writeFileSync(file, JSON.stringify({ parameters: { verdictsRequired: true } }));
    expect(() => loadCardConfig(env)).toThrow(/CARD_EVALUATOR_URLS: is required/);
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

  describe("operators", () => {
    const TOKEN_A = "acme-operator-token-0123456789";
    const TOKEN_B = "beta-operator-token-0123456789";
    const operators = (...o: unknown[]) => ({ CARD_OPERATORS: JSON.stringify(o) });
    const acme = { id: "acme", name: "Acme", seller: "SELLER", token: TOKEN_A };
    const beta = { id: "beta", name: "Beta", seller: " seller_b ", token: TOKEN_B };
    const newAgent = (over: Record<string, unknown> = {}) => {
      const { seller: _s, operatorToken: _t, ...rest } = agent();
      return { ...rest, operatorId: "acme", worker: "WORKER_RESEARCH", ...over };
    };

    it("without CARD_OPERATORS synthesises the operator default from CARD_SELLER; its agents take CARD_WORKER unless they name a worker", () => {
      const c = loadCardConfig({
        CARD_SELLER: " seller ",
        CARD_WORKER: "worker_compute",
        ...agents(agent(), agent({ id: "second-bot", worker: "worker_research", operatorId: "default" })),
      });
      expect(c.operators).toEqual([{ id: "default", name: "Default operator", seller: "SELLER" }]);
      expect(c.agents.map((a) => [a.id, a.operatorId, a.worker, a.seller, a.operatorToken])).toEqual([
        ["research-bot", "default", "WORKER_COMPUTE", seller, "t".repeat(24)],
        ["second-bot", "default", "WORKER_RESEARCH", seller, "t".repeat(24)],
      ]);
      expect(loadCardConfig(agents(agent())).agents[0]?.worker).toBe("WORKER_RESEARCH");
    });

    it("without CARD_OPERATORS an agent may only belong to the operator default, and needs neither a seller nor an operator token", () => {
      expect(() => loadCardConfig(agents(agent({ operatorId: "acme" })))).toThrow(/CARD_AGENTS.*research-bot.*operator "acme"/);
      const { seller: _s, operatorToken: _t, ...bare } = agent();
      expect(loadCardConfig(agents(bare)).agents[0]).toMatchObject({ id: "research-bot", operatorId: "default" });
      expect(loadCardConfig(agents(bare)).agents[0]).not.toHaveProperty("seller");
    });

    it("reads CARD_OPERATORS (identity prefixes in upper case) and agents with operatorId and worker", () => {
      const c = loadCardConfig({
        ...operators(acme, beta),
        ...agents(newAgent(), newAgent({ id: "compute-bot", operatorId: "beta", worker: "Worker_Compute" })),
      });
      expect(c.operators).toEqual([acme, { ...beta, seller: "SELLER_B" }]);
      expect(c.agents.map((a) => [a.id, a.operatorId, a.worker])).toEqual([
        ["research-bot", "acme", "WORKER_RESEARCH"],
        ["compute-bot", "beta", "WORKER_COMPUTE"],
      ]);
      expect(c.agents[0]).not.toHaveProperty("seller");
      expect(c.agents[0]).not.toHaveProperty("operatorToken");
      expect(loadCardConfig({ ...operators(acme), ...agents(newAgent({ worker: undefined })) }).agents[0]?.worker).toBe("WORKER_RESEARCH");
    });

    it("refuses one worker identity for agents of two operators (an operator never spends from another's worker), allows it within one", () => {
      expect(() => loadCardConfig({ ...operators(acme, beta), ...agents(newAgent(), newAgent({ id: "beta-bot", operatorId: "beta", worker: "worker_research" })) })).toThrow(
        /CARD_AGENTS.*worker WORKER_RESEARCH.*operators acme and beta/,
      );
      // an agent without a worker takes CARD_WORKER, which counts too
      expect(() => loadCardConfig({ ...operators(acme, beta), ...agents(newAgent(), newAgent({ id: "beta-bot", operatorId: "beta", worker: undefined })) })).toThrow(/WORKER_RESEARCH/);
      const ok = loadCardConfig({ ...operators(acme, beta), ...agents(newAgent(), newAgent({ id: "second-bot" }), newAgent({ id: "beta-bot", operatorId: "beta", worker: "WORKER_COMPUTE" })) });
      expect(ok.agents).toHaveLength(3);
    });

    it("with CARD_OPERATORS every agent names a configured operator", () => {
      expect(() => loadCardConfig({ ...operators(acme), ...agents(newAgent({ operatorId: undefined })) })).toThrow(/CARD_AGENTS.*research-bot.*operatorId/);
      expect(() => loadCardConfig({ ...operators(acme), ...agents(newAgent({ operatorId: "beta" })) })).toThrow(/CARD_AGENTS.*research-bot.*operator "beta"/);
    });

    it("refuses malformed operators, naming CARD_OPERATORS and never a token", () => {
      const short = "short-token-0123";
      const bad = [
        "not json",
        "{}",
        JSON.stringify([{ ...acme, id: "Bad Id" }]),
        JSON.stringify([{ ...acme, name: "" }]),
        JSON.stringify([{ ...acme, seller: "not a prefix" }]),
        JSON.stringify([{ ...acme, token: undefined }]),
        JSON.stringify([acme, { ...beta, id: "acme" }]),
        JSON.stringify([acme, { ...beta, seller: "seller" }]),
      ];
      for (const raw of bad) expect(() => loadCardConfig({ CARD_OPERATORS: raw })).toThrow(/CARD_OPERATORS/);
      expect(() => loadCardConfig(operators({ ...acme, token: short }))).toThrow(/CARD_OPERATORS.*24/);
      expect(() => loadCardConfig(operators({ ...acme, token: short }))).not.toThrow(new RegExp(short));
      expect(() => loadCardConfig(operators(acme, { ...beta, id: "acme" }))).toThrow(/duplicate operator id "acme"/);
      expect(() => loadCardConfig(operators(acme, { ...beta, seller: "seller" }))).toThrow(/operators acme and beta.*SELLER/);
      expect(() => loadCardConfig({ ...operators(acme), ...agents(newAgent({ worker: "not a prefix" })) })).toThrow(/CARD_AGENTS/);
    });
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

  it("adds the agents of CARD_AGENTS_FILE after those of CARD_AGENTS, with service, brief hint and needsLink", () => {
    const dir = mkdtempSync(join(tmpdir(), "card-agents-"));
    const file = join(dir, "agents.json");
    writeFileSync(file, JSON.stringify([agent({ id: "page-digest", name: "Page Digest", service: "page-digest", briefHint: "Paste a link.", needsLink: true })]));
    const c = loadCardConfig({ ...agents(agent()), CARD_AGENTS_FILE: file });
    expect(c.agents.map((a) => a.id)).toEqual(["research-bot", "page-digest"]);
    expect(c.agents[1]).toMatchObject({ service: "page-digest", briefHint: "Paste a link.", needsLink: true });
    expect(loadCardConfig({ CARD_AGENTS_FILE: file }).agents.map((a) => a.id)).toEqual(["page-digest"]);
    // The file joins the duplicate-id check, and a missing or malformed file stops the service.
    expect(() => loadCardConfig({ ...agents(agent({ id: "page-digest" })), CARD_AGENTS_FILE: file })).toThrow(/duplicate agent id "page-digest"/);
    expect(() => loadCardConfig({ CARD_AGENTS_FILE: join(dir, "missing.json") })).toThrow(/CARD_AGENTS_FILE: cannot read/);
    writeFileSync(file, JSON.stringify([agent({ service: "Not A Slug" })]));
    expect(() => loadCardConfig({ CARD_AGENTS_FILE: file })).toThrow(/CARD_AGENTS_FILE/);
  });

  it("loads the committed web-agents catalogue", () => {
    const c = loadCardConfig({ CARD_AGENTS_FILE: join(import.meta.dirname, "../catalog/web-agents.json") });
    expect(c.agents.map((a) => [a.id, a.service])).toEqual([["page-digest", "page-digest"], ["seo-auditor", "seo-audit"], ["site-compare", "site-compare"], ["crypto-prices", "token-prices"]]);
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

describe("governed mode settings (CARD_STACK_FILE)", () => {
  const tokenA = "a".repeat(24);
  const tokenB = "b".repeat(30);
  const full = {
    CARD_STACK_FILE: "deployments/testnet/card-stack.json",
    CARD_STAKE_CONTROLLER: "COORDINATOR",
    CARD_ATTESTOR_URLS: `http://127.0.0.1:4061|${tokenA}, http://127.0.0.1:4071|${tokenB}`,
    CARD_EVALUATOR_URLS: `http://127.0.0.1:4062|${tokenA}`,
    CARD_ARBITER_URLS: `https://arb.example/|${tokenB}`,
  };

  it("reads the stack file and each set's url|token pairs", () => {
    expect(loadCardConfig(full).governed).toEqual({
      stackFile: "deployments/testnet/card-stack.json",
      signers: {
        attestors: [
          { url: "http://127.0.0.1:4061", token: tokenA },
          { url: "http://127.0.0.1:4071", token: tokenB },
        ],
        evaluators: [{ url: "http://127.0.0.1:4062", token: tokenA }],
        arbiters: [{ url: "https://arb.example/", token: tokenB }],
      },
    });
  });

  it("is off without CARD_STACK_FILE", () => {
    expect(loadCardConfig({}).governed).toBeUndefined();
  });

  it("refuses CARD_STACK_FILE with STAKE_VAULT_ADDRESS, and without the relayer", () => {
    expect(() => loadCardConfig({ ...full, STAKE_VAULT_ADDRESS: seller })).toThrow(/CARD_STACK_FILE: .*STAKE_VAULT_ADDRESS/);
    const { CARD_STAKE_CONTROLLER: _c, ...noRelayer } = full;
    expect(() => loadCardConfig(noRelayer)).toThrow(/CARD_STAKE_CONTROLLER: is required/);
  });

  it("refuses a missing set, a malformed pair, a short token and a repeated URL, never echoing a token", () => {
    const { CARD_ARBITER_URLS: _a, ...noArbiters } = full;
    expect(() => loadCardConfig(noArbiters)).toThrow(/CARD_ARBITER_URLS: is required/);
    expect(() => loadCardConfig({ ...full, CARD_EVALUATOR_URLS: "http://x" })).toThrow(/entry 1 is not url\|token/);
    expect(() => loadCardConfig({ ...full, CARD_EVALUATOR_URLS: "ftp://x|" + tokenA })).toThrow(/http\(s\) URL/);
    const short = "short-token";
    const err = (() => {
      try {
        loadCardConfig({ ...full, CARD_EVALUATOR_URLS: `http://x|${short}` });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err?.message).toMatch(/token is shorter than 24/);
    expect(err?.message).not.toContain(short);
    expect(() => loadCardConfig({ ...full, CARD_ATTESTOR_URLS: `http://x/|${tokenA},http://x|${tokenB}` })).toThrow(/names one URL twice/);
  });
});

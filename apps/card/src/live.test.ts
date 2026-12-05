import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Env } from "@casheth/shared";
import { keccak256, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentOffer, CardConfig } from "./config.js";
import { OperatorUnavailable, type OperatorView } from "./operators.js";
import {
  SWEEP_EVERY_MS,
  assertIdentityRoles,
  identityLabel,
  lazyPool,
  loadPrefixIdentity,
  assertVaultWiring,
  mirrorUrl,
  catalogUrls,
  identityPrefixes,
  judgeMode,
  ledgerSeed,
  logLine,
  operatorSellerIdentity,
  readerOperatorId,
  workerPrefixOf,
  openCardDb,
  payoutAccount,
  reserveFileFor,
  stakeController,
  startSweeper,
  stripeKeys,
  vaultModeWarnings,
} from "./live.js";

const SELLER: Address = "0xAbCdEf0123456789aBcDeF0123456789ABCDEF01";
const OTHER: Address = "0x2222222222222222222222222222222222222222";

const agent = (over: Partial<AgentOffer> = {}): AgentOffer => ({
  id: "research-bot",
  name: "Research Bot",
  description: "researches things",
  operatorId: "default",
  worker: "WORKER_RESEARCH",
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
  dbFile: "data/card.db",
  dataFile: "data/card.json",
  publicUrl: "http://localhost:3000",
  corsOrigins: [],
  reserveUsdc: "0",
  agents: [],
  operators: [{ id: "default", name: "Default operator", seller: "SELLER" }],
  createRatePerMin: 6,
  maxUnpaidPerClient: 5,
  trustProxy: false,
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

describe("assertIdentityRoles", () => {
  it("passes demo identities of the right role and identities it does not know (a second seller such as SELLER_B)", () => {
    const cfg = config({
      operators: [
        { id: "acme", name: "Acme", seller: "SELLER", token: "t".repeat(24) },
        { id: "beta", name: "Beta", seller: "SELLER_B", token: "u".repeat(24) },
      ],
      agents: [agent({ operatorId: "acme" }), agent({ id: "compute-bot", operatorId: "beta", worker: "WORKER_COMPUTE" })],
    });
    expect(() => assertIdentityRoles(cfg)).not.toThrow();
  });

  it("refuses an operator whose seller is a demo identity of another role, and an agent whose worker is", () => {
    expect(() => assertIdentityRoles(config({ operators: [{ id: "acme", name: "Acme", seller: "BUYER", token: "t".repeat(24) }] }))).toThrow(
      /CARD_OPERATORS: operator acme.*BUYER is a buyer identity/,
    );
    expect(() => assertIdentityRoles(config({ agents: [agent({ worker: "LENDER_A" })] }))).toThrow(/CARD_AGENTS: agent research-bot.*LENDER_A is a lender identity/);
  });
});

describe("loadPrefixIdentity", () => {
  const key = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
  it("loads an identity that is not one of the demo six from <PREFIX>_KEY / _ID / _UAID, labelled like the demo agents", async () => {
    const env = { SELLER_B_KEY: key.slice(2), SELLER_B_ID: "0.0.77", SELLER_B_UAID: "uaid:aid:sellerB" } as unknown as Env;
    const id = await loadPrefixIdentity(env, "SELLER_B", "seller");
    expect(id).toEqual({
      address: privateKeyToAccount(key).address,
      accountId: "0.0.77",
      key,
      uaid: "uaid:aid:sellerB",
      role: "seller",
      mandateHash: keccak256(toHex("mandate-v1-sellerB")),
    });
    expect(identityLabel("WORKER_RESEARCH")).toBe("workerResearch");
  });

  it("names the missing variable", async () => {
    await expect(loadPrefixIdentity({} as unknown as Env, "SELLER_B", "seller")).rejects.toThrow(/SELLER_B_KEY is not set/);
  });
});

describe("lazyPool", () => {
  it("creates each key once on first use, even for concurrent gets, retries a failed creation and closes everything once", async () => {
    const made: string[] = [];
    const closed: string[] = [];
    let failNext = true;
    const pool = lazyPool<string>(async (k) => {
      made.push(k);
      if (k === "flaky" && failNext) {
        failNext = false;
        throw new Error("connect failed");
      }
      return { value: `agent ${k}`, close: async () => void closed.push(k) };
    });
    expect(await Promise.all([pool.get("a"), pool.get("a"), pool.get("b")])).toEqual(["agent a", "agent a", "agent b"]);
    await expect(pool.get("flaky")).rejects.toThrow("connect failed");
    expect(await pool.get("flaky")).toBe("agent flaky");
    expect(made).toEqual(["a", "b", "flaky", "flaky"]);
    await pool.closeAll();
    expect(closed.sort()).toEqual(["a", "b", "flaky"]);
    await pool.closeAll();
    expect(closed).toHaveLength(3);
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

describe("stakeController", () => {
  it("resolves a demo account prefix like CARD_PAYOUT_ACCOUNT does", () => {
    expect(stakeController({ CARD_STAKE_CONTROLLER: " coordinator ", COORDINATOR_ID: "0.0.9", COORDINATOR_KEY: "k" })).toEqual({
      prefix: "COORDINATOR",
      accountId: "0.0.9",
      privateKey: "k",
    });
  });

  it("does not read STAKE_VAULT_CONTROLLER, which is the deploy script's address", () => {
    expect(() => stakeController({ STAKE_VAULT_CONTROLLER: "0x00000000000000000000000000000000000000c1" })).toThrow(/CARD_STAKE_CONTROLLER.*required/);
  });

  it("is required in vault mode, must be a prefix and must have its id and key in the environment", () => {
    expect(() => stakeController({})).toThrow(/CARD_STAKE_CONTROLLER.*required/);
    expect(() => stakeController({ CARD_STAKE_CONTROLLER: "0.0.9" })).toThrow(/CARD_STAKE_CONTROLLER.*prefix/);
    expect(() => stakeController({ CARD_STAKE_CONTROLLER: "COORDINATOR" })).toThrow(/COORDINATOR_ID and COORDINATOR_KEY/);
  });
});

describe("assertVaultWiring", () => {
  const ok = {
    controller: "0x00000000000000000000000000000000000000C1",
    usdc: "0x0000000000000000000000000000000000068cDa",
    router: "0x7baA95E5342d6A0f9Be04b6fF177D05e8e071c34",
    minLock: 1_000_000n,
  } as const;

  it("passes when the vault's controller, USDC and router are the expected ones, ignoring case", () => {
    expect(() => assertVaultWiring({ ...ok, usdc: ok.usdc.toLowerCase() as Address }, ok)).not.toThrow();
  });

  it("refuses a vault whose controller is not the configured account, naming both", () => {
    expect(() => assertVaultWiring({ ...ok, controller: OTHER }, ok)).toThrow(new RegExp(`controller\\(\\) is ${OTHER}.*${ok.controller}`));
  });

  it("refuses a vault whose MIN_LOCK is zero: a lock of zero always reverts", () => {
    expect(() => assertVaultWiring({ ...ok, minLock: 0n }, ok)).toThrow(/MIN_LOCK\(\) is 0/);
  });

  it("refuses a vault on another USDC or router than addresses.json", () => {
    expect(() => assertVaultWiring({ ...ok, usdc: OTHER }, ok)).toThrow(/USDC\(\) is .*addresses\.json/);
    expect(() => assertVaultWiring({ ...ok, router: OTHER }, ok)).toThrow(/ROUTER\(\) is .*addresses\.json/);
  });
});

describe("vaultModeWarnings", () => {
  it("warns that CARD_RESERVE_USDC and non-zero stakeUsdc seed nothing in vault mode", () => {
    expect(vaultModeWarnings(config({ agents: [agent()] }))).toEqual([]);
    const warnings = vaultModeWarnings(config({ reserveUsdc: "5000000", agents: [agent({ stakeUsdc: "2" }), agent({ id: "b", stakeUsdc: "0" })] }));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/CARD_RESERVE_USDC=5000000/);
    expect(warnings[1]).toMatch(/stakeUsdc.*research-bot/);
  });
});

describe("mirrorUrl", () => {
  it("resolves a path relative to /api/v1, a links.next value and a full URL, with or without the /api/v1 suffix", () => {
    for (const base of ["https://testnet.mirrornode.hedera.com", "https://testnet.mirrornode.hedera.com/api/v1/"]) {
      expect(mirrorUrl(base, "/contracts/0xabc/results/logs?order=asc")).toBe("https://testnet.mirrornode.hedera.com/api/v1/contracts/0xabc/results/logs?order=asc");
      expect(mirrorUrl(base, "/api/v1/contracts/0xabc/results/logs?timestamp=gt:1")).toBe("https://testnet.mirrornode.hedera.com/api/v1/contracts/0xabc/results/logs?timestamp=gt:1");
    }
    expect(mirrorUrl("https://m.example", "https://other.example/api/v1/x")).toBe("https://other.example/api/v1/x");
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
  it("seeds the reserve and sums each operator's stakes across its agents under the operator's seller address", () => {
    const cfg = config({
      reserveUsdc: "7000000",
      agents: [
        agent({ stakeUsdc: "3000000" }),
        agent({ id: "second-bot", stakeUsdc: "2000000" }),
        agent({ id: "other-bot", operatorId: "beta", stakeUsdc: "1" }),
        agent({ id: "lost-bot", operatorId: "gamma", stakeUsdc: "9" }),
      ],
    });
    const sellers: Record<string, Address> = { default: SELLER, beta: OTHER };
    expect(ledgerSeed(cfg, (id) => sellers[id])).toEqual({ reserveUsdc: 7_000_000n, stakes: { [SELLER.toLowerCase()]: 5_000_000n, [OTHER.toLowerCase()]: 1n } });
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

describe("openCardDb", () => {
  const fixture = (name: string) => fileURLToPath(new URL(`./test/fixtures/${name}`, import.meta.url));

  it("opens CARD_DB_FILE, importing the legacy CARD_DATA_FILE and its reserve.json once, and logs the import", () => {
    const dir = mkdtempSync(join(tmpdir(), "card-live-"));
    copyFileSync(fixture("legacy-card.json"), join(dir, "card.json"));
    copyFileSync(fixture("legacy-reserve.json"), join(dir, "reserve.json"));
    const lines: string[] = [];
    const cfg = config({ dbFile: join(dir, "db", "card.db"), dataFile: join(dir, "card.json") });
    const db = openCardDb(cfg, (l) => lines.push(l));
    expect(db.imported).toMatchObject({ jobs: 3, events: 3, ledgerEntries: 2 });
    expect(existsSync(join(dir, "db", "card.db"))).toBe(true);
    expect(lines).toEqual([expect.stringMatching(/imported 3 jobs, 3 webhook events and 2 ledger entries from .*card\.json and .*reserve\.json/)]);
    db.close();
    lines.length = 0;
    openCardDb(cfg, (l) => lines.push(l)).close();
    expect(lines).toEqual([]);
  });

  it("refuses CARD_DB_FILE=:memory:, which would keep nothing across restarts", () => {
    expect(() => openCardDb(config({ dbFile: ":memory:" }))).toThrow(/CARD_DB_FILE=:memory:/);
    expect(() => openCardDb(config({ dbFile: " :memory: " }))).toThrow(/CARD_DB_FILE/);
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

describe("operatorSellerIdentity / readerOperatorId", () => {
  const S: Address = "0x1111111111111111111111111111111111111111";
  const view = (over: Partial<OperatorView> = {}): OperatorView => ({ id: "acme", name: "Acme", identity: "SELLER", seller: S, status: "active", createdAt: 1, hasToken: true, usable: true, ...over });
  const identity = (address: Address) => ({ address, accountId: "0.0.1", key: `0x${"11".repeat(32)}` as const, uaid: "uaid", role: "seller" as const, mandateHash: `0x${"22".repeat(32)}` as const });

  it("gives an in-flight job its operator's seller identity whatever its checks say (unusable, unchecked, suspended, removed)", async () => {
    const load = vi.fn(async (prefix: string) => {
      expect(prefix).toBe("SELLER");
      return identity(S);
    });
    for (const op of [view({ usable: false, unusableReason: "KYA level 1" }), view({ usable: false, unchecked: true }), view({ status: "suspended" }), view({ usable: false, unusableReason: "not in the configuration" })]) {
      expect((await operatorSellerIdentity(op, "acme", load)).address).toBe(S);
    }
  });

  it("refuses with OperatorUnavailable an unknown operator, an identity that does not load, a seller never recorded, or one that moved", async () => {
    const ok = async () => identity(S);
    const cases: [OperatorView | undefined, (p: string) => Promise<ReturnType<typeof identity>>, RegExp][] = [
      [undefined, ok, /unknown operator/],
      [view(), async () => Promise.reject(new Error("SELLER_KEY is not set")), /SELLER_KEY is not set/],
      [view({ seller: undefined }), ok, /never recorded/],
      [view(), async () => identity("0x2222222222222222222222222222222222222222"), /recorded seller/],
    ];
    for (const [op, load, msg] of cases) {
      const err = await operatorSellerIdentity(op, "acme", load).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OperatorUnavailable);
      expect((err as Error).message).toMatch(msg);
    }
  });

  it("reads receivables through any operator whose seller was recorded, usable or not", () => {
    expect(readerOperatorId([view({ id: "a", seller: undefined }), view({ id: "b", usable: false }), view({ id: "c" })])).toBe("b");
    expect(() => readerOperatorId([view({ seller: undefined })])).toThrow(/no operator/);
  });
});

describe("workerPrefixOf", () => {
  it("takes the worker recorded on the job; a record without one falls back to its agent's worker, then CARD_WORKER", () => {
    const agents = [{ id: "research-bot", worker: "WORKER_COMPUTE" }];
    expect(workerPrefixOf({ agentId: "research-bot", worker: "WORKER_RESEARCH" }, agents, "WORKER_X")).toBe("WORKER_RESEARCH");
    expect(workerPrefixOf({ agentId: "research-bot" }, agents, "WORKER_X")).toBe("WORKER_COMPUTE");
    expect(workerPrefixOf({ agentId: "gone-bot" }, agents, "WORKER_X")).toBe("WORKER_X");
  });
});

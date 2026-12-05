import { createHash } from "node:crypto";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import type { OperatorConfig } from "./config.js";
import { CardDb } from "./db.js";
import { MIN_OPERATOR_KYA_LEVEL, OperatorRegistry, checkOperators, recheckUnchecked, type OperatorChecks } from "./operators.js";

const A: Address = "0x1111111111111111111111111111111111111111";
const B: Address = "0x2222222222222222222222222222222222222222";
const TOKEN_A = "acme-operator-token-0123456789";
const TOKEN_B = "beta-operator-token-0123456789";
const acme: OperatorConfig = { id: "acme", name: "Acme", seller: "SELLER", token: TOKEN_A };
const beta: OperatorConfig = { id: "beta", name: "Beta", seller: "SELLER_B", token: TOKEN_B };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const registry = (now = 1_800_000_000) => {
  const db = CardDb.open();
  return { db, reg: new OperatorRegistry(db, { now: () => now }) };
};

describe("OperatorRegistry", () => {
  it("seeds the configured operators as active, with the resolved seller, the identity and only the token's hash", () => {
    const { db, reg } = registry();
    reg.load([acme, beta], { acme: { address: A }, beta: { address: B } });
    expect(reg.list()).toEqual([
      { id: "acme", name: "Acme", identity: "SELLER", seller: A, status: "active", createdAt: 1_800_000_000, hasToken: true, usable: true },
      { id: "beta", name: "Beta", identity: "SELLER_B", seller: B, status: "active", createdAt: 1_800_000_000, hasToken: true, usable: true },
    ]);
    const row = db.sql.prepare("SELECT * FROM operators WHERE id = 'acme'").get() as Record<string, unknown>;
    expect(row).toMatchObject({ name: "Acme", seller_address: A, identity_prefix: "SELLER", status: "active", token_hash: sha256(TOKEN_A), created_at: 1_800_000_000 });
    expect(JSON.stringify(db.sql.prepare("SELECT * FROM operators").all())).not.toContain(TOKEN_A);
  });

  it("on a later start updates name and token hash but keeps the status the database owns", () => {
    const db = CardDb.open();
    new OperatorRegistry(db, { now: () => 1 }).load([acme], { acme: { address: A } });
    new OperatorRegistry(db).setStatus("acme", "suspended");
    const later = new OperatorRegistry(db, { now: () => 2 });
    later.load([{ ...acme, name: "Acme Ltd", token: "a-new-operator-token-0123456789" }], { acme: { address: A } });
    expect(later.get("acme")).toMatchObject({ name: "Acme Ltd", status: "suspended", createdAt: 1, usable: true });
    expect(later.byToken(TOKEN_A)).toBeUndefined();
    expect(later.byToken("a-new-operator-token-0123456789")?.id).toBe("acme");
  });

  it("keeps a failed check's operator with its reason as unusable for this process; the others stay usable", () => {
    const { reg } = registry();
    reg.load([acme, beta], { acme: { address: A }, beta: { error: "KYA level 1 on chain, at least 2 needed" } });
    expect(reg.get("acme")).toMatchObject({ usable: true });
    expect(reg.get("beta")).toMatchObject({ usable: false, unusableReason: "KYA level 1 on chain, at least 2 needed" });
    expect(reg.get("beta")).not.toHaveProperty("seller");
  });

  it("an unreadable check leaves the operator unchecked; a recheck with a definite answer makes it usable or failed", () => {
    const { reg } = registry();
    reg.load([acme, beta], { acme: { unreadable: "KYA level cannot be read: relay 502" }, beta: { unreadable: "relay 502" } });
    expect(reg.get("acme")).toMatchObject({ usable: false, unchecked: true, unusableReason: "KYA level cannot be read: relay 502" });
    expect(reg.unchecked([acme, beta]).map((o) => o.id)).toEqual(["acme", "beta"]);
    reg.recheck([acme, beta], { acme: { address: A }, beta: { unreadable: "relay 503" } });
    expect(reg.get("acme")).toMatchObject({ usable: true, seller: A });
    expect(reg.get("acme")).not.toHaveProperty("unchecked");
    expect(reg.get("beta")).toMatchObject({ usable: false, unchecked: true, unusableReason: "relay 503" });
    reg.recheck([acme, beta], { beta: { error: "KYA level 1 on chain, at least 2 needed" } });
    expect(reg.get("beta")).toMatchObject({ usable: false, unusableReason: "KYA level 1 on chain, at least 2 needed" });
    expect(reg.get("beta")).not.toHaveProperty("unchecked");
    expect(reg.unchecked([acme, beta])).toEqual([]);
  });

  it("recheckUnchecked checks only the unchecked operators and applies the answers; with none it reads nothing", async () => {
    const { reg } = registry();
    reg.load([acme, beta], { acme: { address: A }, beta: { unreadable: "relay 502" } });
    const resolved: string[] = [];
    const checks: OperatorChecks = {
      async resolve(identity) {
        resolved.push(identity);
        return identity === "SELLER" ? A : B;
      },
      kyaLevel: async () => 2,
    };
    await recheckUnchecked(reg, [acme, beta], [], checks);
    expect(resolved).toEqual(["SELLER_B"]);
    expect(reg.get("beta")).toMatchObject({ usable: true, seller: B });
    await recheckUnchecked(reg, [acme, beta], [], checks);
    expect(resolved).toEqual(["SELLER_B"]);
  });

  it("a recheck never touches an operator that is usable or definitely failed", () => {
    const { reg } = registry();
    reg.load([acme, beta], { acme: { address: A }, beta: { error: "SELLER_B_KEY is not set" } });
    reg.recheck([acme, beta], { acme: { error: "should be ignored" }, beta: { address: B } });
    expect(reg.get("acme")).toMatchObject({ usable: true });
    expect(reg.get("beta")).toMatchObject({ usable: false, unusableReason: "SELLER_B_KEY is not set" });
  });

  it("a recheck still refuses a resolved address that differs from the recorded seller", () => {
    const db = CardDb.open();
    new OperatorRegistry(db).load([acme], { acme: { address: A } });
    const later = new OperatorRegistry(db);
    later.load([acme], { acme: { unreadable: "relay 502" } });
    later.recheck([acme], { acme: { address: B } });
    expect(later.get("acme")).toMatchObject({ usable: false, unusableReason: expect.stringMatching(new RegExp(`${B}.*${A}`)) });
  });

  it("refuses a new operator id whose seller address is an existing operator's, saying to keep the existing id (moving from CARD_SELLER)", () => {
    const db = CardDb.open();
    new OperatorRegistry(db).load([{ id: "default", name: "Default operator", seller: "SELLER" }], { default: { address: A } });
    const later = new OperatorRegistry(db);
    expect(() => later.load([acme], { acme: { address: A } })).toThrow(/operator acme.*SELLER.*0x1111.*already operator default.*keep the id "default"/);
    expect(later.list().map((o) => o.id)).toEqual(["default"]); // nothing was written
    later.load([{ ...acme, id: "default" }], { default: { address: A } }); // keeping the id works
    expect(later.get("default")).toMatchObject({ name: "Acme", usable: true, hasToken: true });
  });

  it("refuses two configured operators whose distinct identities resolve to one address (the same key under two prefixes)", () => {
    const { reg } = registry();
    expect(() => reg.load([acme, beta], { acme: { address: A }, beta: { address: A } })).toThrow(/operator beta.*SELLER_B.*already operator acme/);
  });

  it("a recheck that resolves to another operator's address fails that operator instead of stopping the sweep", () => {
    const { reg } = registry();
    reg.load([acme, beta], { acme: { address: A }, beta: { unreadable: "relay 502" } });
    reg.recheck([acme, beta], { beta: { address: A } });
    expect(reg.get("beta")).toMatchObject({ usable: false, unusableReason: expect.stringMatching(/already operator acme/) });
    expect(reg.get("beta")).not.toHaveProperty("seller");
  });

  it("records the seller once it resolves after a start where it did not", () => {
    const db = CardDb.open();
    new OperatorRegistry(db).load([beta], { beta: { error: "SELLER_B_KEY is not set" } });
    const later = new OperatorRegistry(db);
    later.load([beta], { beta: { address: B } });
    expect(later.get("beta")).toMatchObject({ seller: B, usable: true });
  });

  it("refuses an operator whose identity changed since it was recorded: its stake is keyed by the recorded seller", () => {
    const db = CardDb.open();
    new OperatorRegistry(db).load([acme], { acme: { address: A } });
    const moved = new OperatorRegistry(db);
    moved.load([{ ...acme, seller: "SELLER_B" }], { acme: { address: B } });
    expect(moved.get("acme")).toMatchObject({ identity: "SELLER", seller: A, usable: false, unusableReason: expect.stringMatching(/identity SELLER_B.*recorded.*SELLER/) });
    const resolvedElsewhere = new OperatorRegistry(db);
    resolvedElsewhere.load([acme], { acme: { address: B } });
    expect(resolvedElsewhere.get("acme")).toMatchObject({ usable: false, unusableReason: expect.stringMatching(new RegExp(`${B}.*${A}`)) });
  });

  it("marks an operator that left the configuration removed: listed, unusable, and its token no longer accepted", () => {
    const db = CardDb.open();
    new OperatorRegistry(db, { now: () => 10 }).load([acme, beta], { acme: { address: A }, beta: { address: B } });
    const later = new OperatorRegistry(db, { now: () => 20 });
    later.load([acme], { acme: { address: A } });
    expect(later.get("beta")).toMatchObject({ seller: B, usable: false, unusableReason: "removed from the configuration", removedAt: 20, hasToken: false });
    expect(later.list().map((o) => o.id)).toEqual(["acme", "beta"]);
    expect(later.byToken(TOKEN_B)).toBeUndefined();
    expect(db.sql.prepare("SELECT token_hash, removed_at FROM operators WHERE id = 'beta'").get()).toEqual({ token_hash: null, removed_at: 20 });
    // a later start keeps the first removal time; configuring it again brings it back with its token
    const third = new OperatorRegistry(db, { now: () => 30 });
    third.load([acme], { acme: { address: A } });
    expect(third.get("beta")?.removedAt).toBe(20);
    third.load([acme, beta], { acme: { address: A }, beta: { address: B } });
    expect(third.get("beta")).toMatchObject({ usable: true, hasToken: true });
    expect(third.get("beta")).not.toHaveProperty("removedAt");
    expect(third.byToken(TOKEN_B)?.id).toBe("beta");
  });

  it("an operator without a check result is unusable", () => {
    const { reg } = registry();
    reg.load([acme], {});
    expect(reg.get("acme")).toMatchObject({ usable: false, unusableReason: "not checked" });
  });

  it("finds an operator by its token (none for an empty or unknown token, or an operator without one) and by seller", () => {
    const { reg } = registry();
    reg.load([acme, { id: "default", name: "Default operator", seller: "SELLER_C" }], { acme: { address: A }, default: { address: B } });
    expect(reg.byToken(TOKEN_A)?.id).toBe("acme");
    expect(reg.byToken("")).toBeUndefined();
    expect(reg.byToken(TOKEN_B)).toBeUndefined();
    expect(reg.get("default")).toMatchObject({ hasToken: false });
    // a tokenless operator is compared against a stand-in digest that no presented token may match
    expect(reg.byToken("no token:default")).toBeUndefined();
    expect(reg.bySeller(A.toUpperCase().replace("0X", "0x") as Address)?.id).toBe("acme");
    expect(reg.bySeller(B)?.id).toBe("default");
    expect(reg.bySeller("0x3333333333333333333333333333333333333333")).toBeUndefined();
  });

  it("suspends and activates; an unknown operator is undefined", () => {
    const { reg } = registry();
    reg.load([acme], { acme: { address: A } });
    expect(reg.setStatus("acme", "suspended")).toMatchObject({ id: "acme", status: "suspended" });
    expect(reg.get("acme")?.status).toBe("suspended");
    expect(reg.setStatus("acme", "active")?.status).toBe("active");
    expect(reg.setStatus("nobody", "suspended")).toBeUndefined();
  });
});

describe("checkOperators", () => {
  const agent = (over: { id?: string; operatorId?: string; seller?: Address } = {}) => ({ id: "research-bot", operatorId: "acme", ...over });

  const fakeChecks = (o: { addresses?: Record<string, Address>; levels?: Record<string, number>; unreadable?: Address[]; vault?: boolean } = {}) => {
    const calls: string[] = [];
    const checks: OperatorChecks = {
      async resolve(identity) {
        calls.push(`resolve ${identity}`);
        const address = (o.addresses ?? { SELLER: A, SELLER_B: B })[identity];
        if (!address) throw new Error(`${identity}_KEY is not set (run pnpm setup:accounts)`);
        return address;
      },
      async kyaLevel(address) {
        calls.push(`kya ${address}`);
        return (o.levels ?? {})[address] ?? 2;
      },
      ...(o.vault
        ? {
            async stakePosition(address: Address) {
              calls.push(`stake ${address}`);
              if (o.unreadable?.includes(address)) throw new Error("vault unavailable");
              return {};
            },
          }
        : {}),
    };
    return { checks, calls };
  };

  it("resolves each identity and reads its KYA level; at least level 2 passes", async () => {
    expect(MIN_OPERATOR_KYA_LEVEL).toBe(2);
    const { checks, calls } = fakeChecks({ levels: { [B]: 3 } });
    expect(await checkOperators([acme, beta], [agent()], checks)).toEqual({ acme: { address: A }, beta: { address: B } });
    expect(calls).toEqual(expect.arrayContaining(["resolve SELLER", "resolve SELLER_B", `kya ${A}`, `kya ${B}`]));
  });

  it("fails only the operator whose identity does not resolve, whose KYA level is below 2 or (vault mode) whose stake cannot be read, and logs each", async () => {
    const logs: { line: string; fields?: Record<string, unknown> }[] = [];
    const log = (line: string, fields?: Record<string, unknown>) => logs.push({ line, ...(fields ? { fields } : {}) });
    const gamma: OperatorConfig = { id: "gamma", name: "Gamma", seller: "SELLER_C", token: "gamma-operator-token-01234567" };
    const delta: OperatorConfig = { id: "delta", name: "Delta", seller: "SELLER_D", token: "delta-operator-token-01234567" };
    const D: Address = "0x4444444444444444444444444444444444444444";
    const { checks } = fakeChecks({ addresses: { SELLER: A, SELLER_B: B, SELLER_D: D }, levels: { [B]: 1 }, unreadable: [D], vault: true });
    const out = await checkOperators([acme, beta, gamma, delta], [], checks, log);
    expect(out.acme).toEqual({ address: A });
    expect(out.beta).toEqual({ error: `KYA level 1 on chain for ${B}, at least 2 needed` });
    expect(out.gamma).toEqual({ error: expect.stringMatching(/identity SELLER_C does not resolve: SELLER_C_KEY is not set/) });
    expect(out.delta).toEqual({ unreadable: `stake position of ${D} cannot be read: vault unavailable` });
    expect(logs.map((l) => l.fields?.operatorId)).toEqual(expect.arrayContaining(["beta", "gamma", "delta"]));
    expect(logs).toHaveLength(3);
    expect(logs.find((l) => l.fields?.operatorId === "beta")!.line).toMatch(/operator.*unusable/);
    expect(logs.find((l) => l.fields?.operatorId === "delta")!.line).toMatch(/operator.*unchecked/);
  });

  it("fails an operator one of whose agents names another seller address (the legacy seller field), ignoring case", async () => {
    const { checks } = fakeChecks();
    const ok = await checkOperators([acme], [agent({ seller: A.toLowerCase() as Address })], checks);
    expect(ok.acme).toEqual({ address: A });
    const bad = await checkOperators([acme, beta], [agent({ seller: B }), agent({ id: "beta-bot", operatorId: "beta", seller: B })], checks);
    expect(bad.acme).toEqual({ error: expect.stringMatching(new RegExp(`agent research-bot.*${B}.*${A}`)) });
    expect(bad.beta).toEqual({ address: B });
  });

  it("a KYA read that fails is unreadable (the operator stays unchecked), not a failure and not a crash", async () => {
    const { checks } = fakeChecks();
    checks.kyaLevel = async () => {
      throw new Error("relay 502");
    };
    expect(await checkOperators([acme], [], checks)).toEqual({ acme: { unreadable: `KYA level of ${A} cannot be read: relay 502` } });
  });
});

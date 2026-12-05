import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CARD_STACK_PATH, loadCardStack } from "./stack.js";
import { DEFAULT_SIGNER_PORTS, loadSignerConfig } from "./config.js";

const KEY = `0x${"ab".repeat(32)}`;
const TOKEN = "signer-auth-token-0123456789";
const RPC = "https://testnet.hashio.io/api";
const GUARANTOR = "0x00000000000000000000000000000000000000b1";

const base = (role: "ATTESTOR" | "EVALUATOR" | "ARBITER", over: Record<string, string | undefined> = {}) => ({
  [`${role}_KEY`]: KEY,
  [`${role}_AUTH_TOKEN`]: TOKEN,
  HEDERA_JSON_RPC_URL: RPC,
  ...(role === "ATTESTOR" ? { ATTESTOR_STRIPE_KEY: "rk_test_123", CARD_GUARANTOR_ADDRESS: GUARANTOR } : {}),
  ...over,
});

const noFile = () => {
  throw new Error("no file expected");
};

describe("loadSignerConfig", () => {
  it("reads the attestor's settings with defaults", () => {
    const cfg = loadSignerConfig("attestor", base("ATTESTOR"), noFile);
    expect(cfg).toMatchObject({
      role: "attestor",
      port: DEFAULT_SIGNER_PORTS.attestor,
      authToken: TOKEN,
      key: KEY,
      rpcUrl: RPC,
      stackFile: CARD_STACK_PATH,
      stripeKey: "rk_test_123",
      guarantor: "0x00000000000000000000000000000000000000B1",
    });
    expect(CARD_STACK_PATH).toMatch(/deployments\/testnet\/card-stack\.json$/);
  });

  it("reads the evaluator's and the arbiter's settings, with the judge only when a key is set", () => {
    const ev = loadSignerConfig("evaluator", base("EVALUATOR", { EVALUATOR_PORT: "5001", ANTHROPIC_API_KEY: "sk-ant-x", EVALUATOR_MODEL: "claude-x" }), noFile);
    expect(ev).toMatchObject({ role: "evaluator", port: 5001, anthropicApiKey: "sk-ant-x", model: "claude-x" });
    const ar = loadSignerConfig("arbiter", base("ARBITER", { CARD_STACK_FILE: "/tmp/stack.json" }), noFile);
    expect(ar).toMatchObject({ role: "arbiter", port: DEFAULT_SIGNER_PORTS.arbiter, stackFile: "/tmp/stack.json", model: "claude-sonnet-5-5" });
    expect(ar).not.toHaveProperty("anthropicApiKey");
  });

  it("takes <ROLE>_DATA_FILE for the signer's decision record, refusing :memory:", () => {
    expect(loadSignerConfig("arbiter", base("ARBITER", { ARBITER_DATA_FILE: "/var/lib/arbiter-1.db" }), noFile).dataFile).toBe("/var/lib/arbiter-1.db");
    expect(loadSignerConfig("arbiter", base("ARBITER"), noFile)).not.toHaveProperty("dataFile");
    expect(() => loadSignerConfig("arbiter", base("ARBITER", { ARBITER_DATA_FILE: ":memory:" }), noFile)).toThrow(/ARBITER_DATA_FILE.*durable/);
  });

  it("reads the key from <ROLE>_KEY_FILE, trimmed, and accepts a key without 0x", () => {
    const cfg = loadSignerConfig("evaluator", base("EVALUATOR", { EVALUATOR_KEY: undefined, EVALUATOR_KEY_FILE: "/keys/e1" }), (p) => {
      expect(p).toBe("/keys/e1");
      return { text: `${"cd".repeat(32)}\n`, mode: 0o100600 };
    });
    expect(cfg.key).toBe(`0x${"cd".repeat(32)}`);
  });

  it("refuses a key file that its group or others can read or write", () => {
    for (const mode of [0o100644, 0o100640, 0o100604, 0o100620]) {
      expect(() => loadSignerConfig("evaluator", base("EVALUATOR", { EVALUATOR_KEY: undefined, EVALUATOR_KEY_FILE: "/keys/e1" }), () => ({ text: KEY, mode }))).toThrow(
        /EVALUATOR_KEY_FILE.*chmod 600/,
      );
    }
    expect(loadSignerConfig("evaluator", base("EVALUATOR", { EVALUATOR_KEY: undefined, EVALUATOR_KEY_FILE: "/k" }), () => ({ text: KEY, mode: 0o100400 })).key).toBe(KEY);
  });

  it("refuses a missing or doubled key, a malformed key, a short token, a bad port and a missing RPC URL, never echoing a secret", () => {
    const cases: [Record<string, string | undefined>, RegExp][] = [
      [{ EVALUATOR_KEY: undefined }, /EVALUATOR_KEY.*one of/],
      [{ EVALUATOR_KEY_FILE: "/k" }, /EVALUATOR_KEY.*not both/],
      [{ EVALUATOR_KEY: "0x1234" }, /EVALUATOR_KEY.*32-byte/],
      [{ EVALUATOR_AUTH_TOKEN: "short-token" }, /EVALUATOR_AUTH_TOKEN.*24/],
      [{ EVALUATOR_AUTH_TOKEN: undefined }, /EVALUATOR_AUTH_TOKEN/],
      [{ EVALUATOR_PORT: "70000" }, /EVALUATOR_PORT/],
      [{ HEDERA_JSON_RPC_URL: undefined }, /HEDERA_JSON_RPC_URL/],
      [{ HEDERA_JSON_RPC_URL: "not a url" }, /HEDERA_JSON_RPC_URL/],
    ];
    for (const [over, msg] of cases) {
      let err: Error | undefined;
      try {
        loadSignerConfig("evaluator", base("EVALUATOR", over), () => ({ text: KEY, mode: 0o100600 }));
      } catch (e) {
        err = e as Error;
      }
      expect(err?.message, JSON.stringify(over)).toMatch(msg);
      for (const secret of [KEY, "0x1234", "short-token", TOKEN]) expect(err!.message).not.toContain(secret);
    }
  });

  it("refuses an attestor without its own Stripe key or the guarantor address, and a live Stripe key without CARD_ALLOW_LIVE", () => {
    expect(() => loadSignerConfig("attestor", base("ATTESTOR", { ATTESTOR_STRIPE_KEY: undefined }), noFile)).toThrow(/ATTESTOR_STRIPE_KEY/);
    expect(() => loadSignerConfig("attestor", base("ATTESTOR", { CARD_GUARANTOR_ADDRESS: "0x12" }), noFile)).toThrow(/CARD_GUARANTOR_ADDRESS/);
    expect(() => loadSignerConfig("attestor", base("ATTESTOR", { ATTESTOR_STRIPE_KEY: "sk_live_abc" }), noFile)).toThrow(/live key/);
    expect(() => loadSignerConfig("attestor", base("ATTESTOR", { ATTESTOR_STRIPE_KEY: "rk_live_abc" }), noFile)).toThrow(/live key/);
    expect(loadSignerConfig("attestor", base("ATTESTOR", { ATTESTOR_STRIPE_KEY: "rk_live_abc", CARD_ALLOW_LIVE: "true" }), noFile).stripeKey).toBe("rk_live_abc");
  });
});

describe("loadCardStack", () => {
  const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
  const full = {
    chainId: 296,
    council: A(1),
    timelock: A(2),
    attestors: A(3),
    evaluators: A(4),
    arbiters: A(5),
    holdAttestor: A(6),
    verdictRegistry: A(7),
    settlementVault: A(8),
    stakeVaultV2: A(9),
    deployer: A(10),
    block: 123,
  };
  const write = (content: string) => {
    const dir = mkdtempSync(join(tmpdir(), "card-stack-"));
    const file = join(dir, "card-stack.json");
    writeFileSync(file, content);
    return file;
  };

  it("reads every address (checksummed) and the chain id, keeping the deploy script's other keys out of the way", () => {
    const stack = loadCardStack(write(JSON.stringify(full)));
    expect(stack.chainId).toBe(296);
    expect(stack.verdictRegistry).toBe("0x0000000000000000000000000000000000000007");
    expect(stack.stakeVaultV2).toBe(A(9));
  });

  it("reads the deploy script's real record (a copy of the testnet card-stack.json): nested addresses, signer sets as attestorSet, ...", () => {
    const fixture = fileURLToPath(new URL("../test/fixtures/card-stack.json", import.meta.url));
    expect(loadCardStack(fixture)).toEqual({
      chainId: 296,
      council: "0xD5d977E6703f76AC8387f8Ea863797CFf8F2f7e9",
      timelock: "0xEc0B4735267D97EbB09B08EFbc0F1dD2205E59F9",
      attestors: "0xee17EF95A5959F00A73d59Da3D99a62F26CDD82C",
      evaluators: "0x44C4d6718EcE3D1cC888e6Eb0020BCc6fd247C59",
      arbiters: "0xc5b12967Ff468897f090e51311D084ac38f40Ad7",
      holdAttestor: "0xfb172aE6537caec7558414c8edfba03ee6936224",
      verdictRegistry: "0xe11Ba28e6c81Cd53aea1bC701307a07F0Aea9f6b",
      settlementVault: "0xb86Ca7Be3B9d16229f46bf24B693Ec9A251977d8",
      stakeVaultV2: "0xB308a3dEC6AEb21453dCCA5956d912dFD6564EB4",
    });
  });

  it("refuses a nested record missing an address, naming the key", () => {
    const nested = { chainId: 296, addresses: { council: A(1), timelock: A(2), attestorSet: A(3), evaluatorSet: A(4), arbiterSet: A(5), holdAttestor: A(6), verdictRegistry: A(7), settlementVault: A(8) } };
    expect(() => loadCardStack(write(JSON.stringify(nested)))).toThrow(/Invalid .*card-stack\.json: .*addresses\.stakeVaultV2/);
  });

  it("refuses a missing file, invalid JSON, the empty placeholder and a malformed address, naming the file and the key", () => {
    expect(() => loadCardStack("/nonexistent/card-stack.json")).toThrow(/Missing \/nonexistent\/card-stack\.json.*05_DeployCardStack/);
    expect(() => loadCardStack(write("{"))).toThrow(/card-stack\.json.*not valid JSON/);
    expect(() => loadCardStack(write("{}"))).toThrow(/Invalid .*card-stack\.json: .*holdAttestor/);
    expect(() => loadCardStack(write(JSON.stringify({ ...full, settlementVault: "0x12" })))).toThrow(/settlementVault/);
    expect(() => loadCardStack(write(JSON.stringify({ ...full, chainId: "296" })))).toThrow(/chainId/);
  });
});

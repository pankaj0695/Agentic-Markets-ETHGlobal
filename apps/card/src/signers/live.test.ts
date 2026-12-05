import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { assertChainId, defaultDataFile, mergeEnvFile, signerLogLine, signerSetWarning } from "./live.js";

describe("signer start-up helpers", () => {
  it("adds the .env file's values without overriding what the environment already holds", () => {
    const env: Record<string, string | undefined> = { EVALUATOR_PORT: "5002" };
    mergeEnvFile(env, "EVALUATOR_PORT=4062\nHEDERA_JSON_RPC_URL=https://rpc.test\n# a comment\nEMPTY=\n");
    expect(env).toEqual({ EVALUATOR_PORT: "5002", HEDERA_JSON_RPC_URL: "https://rpc.test", EMPTY: "" });
  });

  it("defaults each signer's decision file to one per role and address, so signers never share a record", () => {
    expect(defaultDataFile("evaluator", "0xAbCd000000000000000000000000000000000001")).toMatch(/data\/signers\/evaluator-0xabcd000000000000000000000000000000000001\.db$/);
  });

  it("refuses an RPC on another chain than the card stack record's", () => {
    expect(() => assertChainId(296, 296)).not.toThrow();
    expect(() => assertChainId(1, 296)).toThrow(/chain 1.*card stack.*296/);
  });

  it("warns when the signer's address is not (or cannot be checked to be) in its on-chain signer set", () => {
    const a: Address = "0x1111111111111111111111111111111111111111";
    const set: Address = "0x2222222222222222222222222222222222222222";
    expect(signerSetWarning(a, set, true)).toBeUndefined();
    expect(signerSetWarning(a, set, false)).toMatch(/0x1111.*not a signer.*0x2222/);
    expect(signerSetWarning(a, set, new Error("relay 502"))).toMatch(/cannot check.*relay 502/);
  });

  it("formats log lines with the role and serialises bigints", () => {
    expect(signerLogLine("attestor", "attestor decision", { code: "SIGNED", n: 1n })).toBe('[attestor] attestor decision {"code":"SIGNED","n":"1"}');
    expect(signerLogLine("arbiter", "listening")).toBe("[arbiter] listening");
  });
});

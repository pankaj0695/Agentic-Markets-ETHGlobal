import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertChainId, dataFileFor, loadSignerEnv, startSigner, mergeEnvFile, signerLogLine, signerSetWarning } from "./live.js";

describe("signer start-up helpers", () => {
  it("adds the .env file's values without overriding what the environment already holds", () => {
    const env: Record<string, string | undefined> = { EVALUATOR_PORT: "5002" };
    mergeEnvFile(env, "EVALUATOR_PORT=4062\nHEDERA_JSON_RPC_URL=https://rpc.test\n# a comment\nEMPTY=\n");
    expect(env).toEqual({ EVALUATOR_PORT: "5002", HEDERA_JSON_RPC_URL: "https://rpc.test", EMPTY: "" });
  });

  it("anchors the decision file to the signer's env file directory (or an absolute path), never the working directory", () => {
    const A = "0xAbCd000000000000000000000000000000000001";
    expect(dataFileFor("evaluator", A, { SIGNER_ENV_FILE: "/etc/signers/e1.env" })).toBe("/etc/signers/evaluator-0xabcd000000000000000000000000000000000001.db");
    expect(dataFileFor("evaluator", A, { SIGNER_ENV_FILE: "/etc/signers/e1.env" }, "state/e1.db")).toBe("/etc/signers/state/e1.db");
    expect(dataFileFor("evaluator", A, {}, "/var/lib/e1.db")).toBe("/var/lib/e1.db");
    expect(() => dataFileFor("evaluator", A, {}, "state/e1.db")).toThrow(/EVALUATOR_DATA_FILE.*absolute/);
    expect(() => dataFileFor("evaluator", A, {})).toThrow(/EVALUATOR_DATA_FILE.*absolute.*SIGNER_ENV_FILE/);
  });

  it("reads only its own env file (SIGNER_ENV_FILE), never the card service's .env", () => {
    const file = join(mkdtempSync(join(tmpdir(), "signer-env-")), "evaluator-1.env");
    writeFileSync(file, "EVALUATOR_PORT=4072\n");
    expect(loadSignerEnv({ SIGNER_ENV_FILE: file, EVALUATOR_PORT: undefined }).EVALUATOR_PORT).toBe("4072");
    expect(loadSignerEnv({ EVALUATOR_PORT: "4062" })).toEqual({ EVALUATOR_PORT: "4062" });
    expect(() => loadSignerEnv({ SIGNER_ENV_FILE: "/nonexistent/signer.env" })).toThrow(/SIGNER_ENV_FILE/);
  });

  it("refuses an inline key in a SIGNER_ENV_FILE its group or others can read; an owner-only file may hold one", () => {
    const dir = mkdtempSync(join(tmpdir(), "signer-env-"));
    const file = join(dir, "attestor-1.env");
    writeFileSync(file, `ATTESTOR_KEY=0x${"ab".repeat(32)}\nATTESTOR_PORT=4071\n`);
    chmodSync(file, 0o644);
    let err: Error | undefined;
    try {
      loadSignerEnv({ SIGNER_ENV_FILE: file });
    } catch (e) {
      err = e as Error;
    }
    expect(err?.message).toMatch(/SIGNER_ENV_FILE.*ATTESTOR_KEY.*chmod 600/);
    expect(err?.message).not.toContain("abab");
    chmodSync(file, 0o600);
    expect(loadSignerEnv({ SIGNER_ENV_FILE: file }).ATTESTOR_KEY).toBe(`0x${"ab".repeat(32)}`);
    const noKey = join(dir, "attestor-2.env");
    writeFileSync(noKey, "ATTESTOR_KEY_FILE=/keys/a2\n");
    chmodSync(noKey, 0o644);
    expect(loadSignerEnv({ SIGNER_ENV_FILE: noKey }).ATTESTOR_KEY_FILE).toBe("/keys/a2");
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
    const err = Object.assign(new Error("HTTP request failed. URL: https://rpc.example/key-abc123"), { name: "HttpRequestError", shortMessage: "HTTP request failed." });
    const warning = signerSetWarning(a, set, err);
    expect(warning).toMatch(/cannot check.*HTTP request failed\./);
    expect(warning).not.toContain("key-abc123"); // an RPC URL can carry an API key
    expect(signerSetWarning(a, set, Object.assign(new Error("secret url"), { name: "TimeoutError" }))).toMatch(/TimeoutError/);
  });

  it("formats log lines with the role and serialises bigints", () => {
    expect(signerLogLine("attestor", "attestor decision", { code: "SIGNED", n: 1n })).toBe('[attestor] attestor decision {"code":"SIGNED","n":"1"}');
    expect(signerLogLine("arbiter", "listening")).toBe("[arbiter] listening");
  });

  it("never prints the RPC URL when the RPC cannot be reached at start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "signer-start-"));
    const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
    const stackFile = join(dir, "card-stack.json");
    writeFileSync(stackFile, JSON.stringify({ chainId: 296, council: a(1), timelock: a(2), attestors: a(3), evaluators: a(4), arbiters: a(5), holdAttestor: a(6), verdictRegistry: a(7), settlementVault: a(8), stakeVaultV2: a(9) }));
    const env = {
      EVALUATOR_KEY: `0x${"e1".repeat(32)}`,
      EVALUATOR_AUTH_TOKEN: "evaluator-auth-token-0123456789",
      EVALUATOR_DATA_FILE: join(dir, "e.db"),
      HEDERA_JSON_RPC_URL: "http://127.0.0.1:1/api-key-s3cr3t",
      CARD_STACK_FILE: stackFile,
    };
    const err = await startSigner("evaluator", env, () => {}).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/RPC cannot be reached/);
    expect(`${err!.message} ${err!.stack} ${String((err as { cause?: unknown }).cause ?? "")}`).not.toContain("s3cr3t");
  }, 20_000);
});

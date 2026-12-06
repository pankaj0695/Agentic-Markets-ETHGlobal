import { privateKeyToAccount } from "viem/accounts";
import { recoverAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { buildMeta, rationaleFor, signMeta, submitMeta, unitsToDecimal, usd, type Decision, type WireMetaTx } from "./api";
import fixture from "./fixtures/approve-meta.json";

const owner = privateKeyToAccount(`0x${"4c".repeat(32)}`);
const built = { unsigned: fixture.unsigned as unknown as WireMetaTx, typedData: fixture.typedData };
const expectation = { kind: "approve" as const, txId: "7", account: fixture.account, topUp: fixture.topUp, chainId: 84532 };

describe("money formatting", () => {
  it("formats decimal USDC as dollars", () => {
    expect(usd("2.5")).toBe("$2.50");
    expect(usd("1234")).toBe("$1,234.00");
    expect(usd("0.000001")).toBe("$0.00");
  });
  it("turns base units into decimal USDC", () => {
    expect(unitsToDecimal("2000000")).toBe("2");
    expect(unitsToDecimal("1500")).toBe("0.0015");
    expect(unitsToDecimal("0")).toBe("0");
    expect(unitsToDecimal("12345678")).toBe("12.345678");
  });
});

describe("signMeta", () => {
  it("signs the raw digest, recoverable to the owner", async () => {
    const signed = await signMeta(owner, built, expectation);
    expect(await recoverAddress({ hash: built.unsigned.message as `0x${string}`, signature: signed.signature as `0x${string}` })).toBe(owner.address);
  });
  it("refuses when the vault key is not the signer the meta-transaction names", async () => {
    await expect(signMeta(privateKeyToAccount(`0x${"5d".repeat(32)}`), built, expectation)).rejects.toThrow(/not the treasury owner/);
  });
  it("refuses to sign a meta-transaction other than the one the owner clicked", async () => {
    await expect(signMeta(owner, built, { ...expectation, kind: "cancel" })).rejects.toThrow(/not a cancel/);
  });
});

describe("rationaleFor", () => {
  it("finds the decision whose execution carried the ref", () => {
    const d = (rationale: string, ref?: string): Decision => ({ cycleId: rationale, at: "", signals: [], proposals: [], verdicts: [], executed: [{ kind: "topUp", ref }], rationale, hcsSequence: null, seq: 1 });
    expect(rationaleFor("0xABC", [d("other", "0x1"), d("why", "0xabc")])).toBe("why");
    expect(rationaleFor("0xdef", [d("other", "0x1")])).toBeUndefined();
  });
});

describe("bridge calls", () => {
  it("posts build and submit, and surfaces the bridge's error", async () => {
    const f = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ unsigned: {}, typedData: {} })));
    await buildMeta({ kind: "approve", txId: "7" }, f);
    expect(f.mock.calls[0][0]).toBe("https://bridge.34-100-202-7.sslip.io/meta/build");
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ kind: "approve", txId: "7" });
    const bad = vi.fn(async () => new Response(JSON.stringify({ error: "tx 7 is COMPLETED, not PENDING" }), { status: 409 }));
    await expect(submitMeta(built.unsigned, bad)).rejects.toThrow(/not PENDING/);
  });
});

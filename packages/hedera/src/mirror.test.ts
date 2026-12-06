import { loadEnv } from "@credeth/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mirror } from "./mirror.js";

// Live testnet suites run only with `LIVE=1` (they need .env): LIVE=1 pnpm -F @credeth/hedera test
describe.skipIf(!process.env.LIVE)("mirror (live testnet)", () => {
  it("reads the operator account and reports an ECDSA key", async () => {
    const env = loadEnv();
    const account = await mirror.account(env, "0.0.11333252");
    expect(account.account).toBe("0.0.11333252");
    expect(account.key._type).toBe("ECDSA_SECP256K1");
  });
});

describe("mirror.transactionByMemo", () => {
  const env = { HEDERA_MIRROR_NODE_URL: "https://mirror.example/api/v1" } as Parameters<typeof mirror.transactionByMemo>[0];
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  afterEach(() => vi.unstubAllGlobals());

  function stub(transactions: unknown[]) {
    const fetchMock = vi.fn(async (_url: string) => Response.json({ transactions }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("finds the payer's successful transfer with the exact memo", async () => {
    const fetchMock = stub([
      { transaction_id: "0.0.7-1700000001-000000002", memo_base64: b64("c2e:0xother"), result: "SUCCESS" },
      { transaction_id: "0.0.7-1700000000-000000001", memo_base64: b64("c2e:0xref"), result: "SUCCESS" },
    ]);
    expect(await mirror.transactionByMemo(env, "0.0.7", "c2e:0xref")).toBe("0.0.7@1700000000.000000001");
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      "https://mirror.example/api/v1/transactions?account.id=0.0.7&transactiontype=CRYPTOTRANSFER&order=desc&limit=100",
    );
  });

  it("ignores failed transfers, other payers and near-miss memos", async () => {
    stub([
      { transaction_id: "0.0.7-1700000000-000000001", memo_base64: b64("c2e:0xref"), result: "INSUFFICIENT_TOKEN_BALANCE" },
      { transaction_id: "0.0.9-1700000000-000000001", memo_base64: b64("c2e:0xref"), result: "SUCCESS" },
      { transaction_id: "0.0.7-1700000002-000000001", memo_base64: b64("c2e:0xref2"), result: "SUCCESS" },
    ]);
    expect(await mirror.transactionByMemo(env, "0.0.7", "c2e:0xref")).toBeUndefined();
  });
});

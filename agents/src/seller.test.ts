import { getAddress, keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import type { ToolCaller } from "./mcpClient.js";
import { createSellerAgent, type ReceivableTerms } from "./seller.js";

const buyer = getAddress("0x00000000000000000000000000000000000000b7");
const commitment = keccak256(toHex("card-job"));
const terms: ReceivableTerms = { buyer, amount: 26_000_000n, dueDate: 1_800_000_000n, buyerRef: "card-hold-1", detailsCommitment: commitment };

describe("seller agent", () => {
  it("uploads the receivable with its details commitment, and refuses to run without one", async () => {
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const client: ToolCaller = {
      async call(tool, args) {
        calls.push({ tool, args });
        return {} as never;
      },
    };
    await createSellerAgent(client).run({ terms });
    expect(calls.map((c) => c.tool)).toEqual(["upload_receivable"]);
    expect(calls[0]!.args).toMatchObject({ detailsCommitment: commitment, buyerRef: "card-hold-1", amount: "26000000" });
    expect(calls[0]!.args).not.toHaveProperty("documentKeccak");
    await expect(createSellerAgent(client).run({ terms: { ...terms, detailsCommitment: undefined as never } })).rejects.toThrow(/detailsCommitment/);
  });
});

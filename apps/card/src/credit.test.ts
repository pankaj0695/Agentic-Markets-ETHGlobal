import { AgentClient, createBuyerAgent, createSellerAgent, type SellerAgent } from "@casheth/agents";
import { computeReceivableId, ROLES } from "@casheth/shared";
import { getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The agents' in-process stack: the real auth server and MCP app over the MCP server's fake orchestrator.
import { ADDRS, kyaAgent, NOW, startStack, type Stack, type TestAgent } from "../../../agents/src/test/stack.js";
import { CreditDeclined, holdRef, jobCommitment, mcpCredit } from "./credit.js";
import { FakeCredit } from "./test/fakes.js";

const spec = {
  id: "job_1",
  agentId: "research-bot",
  brief: "summarise the market",
  criteria: { minSources: 2, minChars: 400, mustInclude: ["USDC"] },
  priceCents: 1_000,
  maxTipCents: 200,
};

describe("jobCommitment", () => {
  it("is keccak256 of the canonical JSON: fixed field order, criteria keys sorted", () => {
    const canonical =
      '{"id":"job_1","agentId":"research-bot","brief":"summarise the market","criteria":{"minChars":400,"minSources":2,"mustInclude":["USDC"]},"priceCents":1000,"maxTipCents":200}';
    expect(jobCommitment(spec)).toBe(keccak256(new TextEncoder().encode(canonical)));
  });

  it("does not depend on the order the fields were written in", () => {
    const reordered = {
      maxTipCents: 200,
      criteria: { mustInclude: ["USDC"], minChars: 400, minSources: 2 },
      priceCents: 1_000,
      brief: "summarise the market",
      agentId: "research-bot",
      id: "job_1",
    };
    expect(jobCommitment(reordered)).toBe(jobCommitment(spec));
  });

  it("changes when any field changes", () => {
    const variants = [
      { ...spec, id: "job_2" },
      { ...spec, agentId: "other-bot" },
      { ...spec, brief: "summarise the market." },
      { ...spec, criteria: { ...spec.criteria, minChars: 401 } },
      { ...spec, priceCents: 1_001 },
      { ...spec, maxTipCents: 201 },
    ];
    const hashes = new Set([jobCommitment(spec), ...variants.map(jobCommitment)]);
    expect(hashes.size).toBe(variants.length + 1);
  });
});

describe("holdRef", () => {
  it("is keccak256 of the payment intent id's UTF-8 bytes", () => {
    expect(holdRef("pi_3Q1x")).toBe(keccak256(new TextEncoder().encode("pi_3Q1x")));
    expect(holdRef("pi_3Q1x")).not.toBe(holdRef("pi_3Q1y"));
  });
});

describe("mcpCredit through the real auth and MCP servers", () => {
  let stack: Stack;
  let sellerKya: TestAgent;
  let seller: SellerAgent;
  const clients: AgentClient[] = [];
  const dues = new Map<Hex, bigint>();

  const connect = (agent: TestAgent, role: "seller" | "buyer") => {
    const client = AgentClient.connect({ agentKey: agent.privateKey, uaid: agent.uaid, role, mandateHash: agent.record.mandateHash, mcpUrl: stack.mcpUrl });
    clients.push(client);
    return client;
  };

  /** A seller agent registered at KYA level 2 on the (fake) chain. */
  const sellerAgent = () => {
    const kya = stack.registerAgent(ROLES.Seller, 2);
    stack.orchestrator.chain.agents.set(kya.address.toLowerCase(), kyaAgent(2, ROLES.Seller, "operator-co"));
    return { kya, agent: createSellerAgent(connect(kya, "seller")) };
  };

  /** A fresh guarantor (a KYA level 3 buyer) and the credit port over it. */
  const guarantorOf = (o: { send?: Parameters<typeof createBuyerAgent>[0]["send"]; seller?: SellerAgent } = {}) => {
    const kya = stack.registerAgent(ROLES.Buyer, 3);
    stack.orchestrator.chain.agents.set(kya.address.toLowerCase(), kyaAgent(3, ROLES.Buyer, "card-guarantor"));
    const agent = createBuyerAgent({ client: connect(kya, "buyer"), account: privateKeyToAccount(kya.privateKey), send: o.send });
    const sellers = { "research-bot": o.seller ?? seller };
    const credit = mcpCredit({ guarantor: agent, guarantorAddress: kya.address, sellers, lenderDue: async (id) => dues.get(id) ?? 0n });
    return { kya, credit };
  };

  const lender = getAddress("0x00000000000000000000000000000000000000d1");
  const fundWith = (amount: bigint) => {
    stack.orchestrator.aqua.plan = { fills: [{ order: { maker: lender, traits: 1n, data: "0x01" }, amount, aprBps: 1010 }], total: amount, skipped: [] };
  };

  const financeInput = (paymentIntentId: string) => ({
    jobId: "job_1",
    agentId: "research-bot",
    seller: sellerKya.address,
    amountUsdc: 10_000_000n,
    dueDate: NOW + 7n * 86_400n,
    buyerRef: holdRef(paymentIntentId),
    detailsCommitment: jobCommitment(spec),
  });

  /** What `CreditFacility.openAndFund` does on the real chain; the fake chain leaves the receivable Confirmed. */
  const markFinanced = (id: Hex) => {
    stack.orchestrator.chain.receivables.get(id.toLowerCase())!.state = 2;
  };

  beforeAll(async () => {
    stack = await startStack();
    ({ kya: sellerKya, agent: seller } = sellerAgent());
  });
  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
    await stack.stop();
  });

  it("finances: uploads with the guarantor as buyer, confirms with its signature, opens the facility", async () => {
    const { kya, credit } = guarantorOf();
    expect(credit.guarantor).toBe(kya.address);
    fundWith(4_000_000n);
    const input = financeInput("pi_finance");

    const out = await credit.finance(input);

    const { chain } = stack.orchestrator;
    expect(out.receivableId).toBe(computeReceivableId(kya.address, input.buyerRef));
    expect(out.fundedUsdc).toBe(4_000_000n);
    expect(chain.receivables.get(out.receivableId.toLowerCase())).toMatchObject({
      seller: sellerKya.address,
      buyer: kya.address,
      amount: 10_000_000n,
      dueDate: input.dueDate,
      detailsCommitment: input.detailsCommitment,
    });
    const funding = chain.sent.at(-1)!;
    expect(funding).toMatchObject({ from: "coordinator", call: { to: ADDRS.creditFacility } });
    expect(stack.orchestrator.events.list().at(-1)).toMatchObject({ type: "FacilityFunded", id: out.receivableId, txHash: out.txHash });
  });

  it("owed reads what the lenders are due for that receivable", async () => {
    const { credit } = guarantorOf();
    const id = keccak256(toHex("receivable-owed"));
    dues.set(id, 4_123_456n);
    expect(await credit.owed(id)).toBe(4_123_456n);
  });

  it("repays from the guarantor: the router transaction, and a retry of the same attempt replays it", async () => {
    const { kya, credit } = guarantorOf();
    fundWith(4_000_000n);
    const { receivableId } = await credit.finance(financeInput("pi_repay_sent"));
    markFinanced(receivableId);
    const { chain } = stack.orchestrator;
    chain.held.add(kya.address.toLowerCase()); // the server holds the guarantor key and sends both transactions

    const before = chain.sent.length;
    const { txHash } = await credit.repay(receivableId, 10_000_000n, "1");
    expect(chain.sent.slice(before).map((s) => s.call.to)).toEqual([ADDRS.usdc, ADDRS.repaymentRouter]);
    expect(stack.orchestrator.events.list().at(-1)).toMatchObject({ type: "Repaid", id: receivableId, amount: "10000000", txHash });

    expect(await credit.repay(receivableId, 10_000_000n, "1")).toEqual({ txHash });
    expect(chain.sent.length).toBe(before + 2);
    expect((await credit.repay(receivableId, 10_000_000n, "cover")).txHash).not.toBe(txHash);
  });

  it("repays through the guarantor's wallet when the server returns calldata: the last hash it sent", async () => {
    const sent: string[] = [];
    const { credit } = guarantorOf({ send: async (call) => (sent.push(call.description), keccak256(toHex(`wallet-${sent.length}`))) });
    fundWith(4_000_000n);
    const { receivableId } = await credit.finance(financeInput("pi_repay_calldata"));
    markFinanced(receivableId);

    expect(await credit.repay(receivableId, 2_500_000n, "cover")).toEqual({ txHash: keccak256(toHex("wallet-2")) });
    expect(sent).toHaveLength(2);
  });

  it("throws CreditDeclined with the decision's reasons and opens no facility when the decision declines", async () => {
    const risky = sellerAgent();
    stack.orchestrator.chain.reps.set(risky.kya.address.toLowerCase(), { onTime: 0, late: 0, defaults: 3 });
    const { credit } = guarantorOf({ seller: risky.agent });
    fundWith(4_000_000n);
    const facilityCalls = () => stack.orchestrator.chain.sent.filter((s) => s.call.to === ADDRS.creditFacility).length;
    const before = facilityCalls();

    const error = await credit.finance(financeInput("pi_declined")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CreditDeclined);
    expect((error as CreditDeclined).reasons).toEqual([expect.stringMatching(/^score \d+ below 500$/)]);
    expect(facilityCalls()).toBe(before);
  });

  it("throws CreditDeclined(NO_LENDER_FUNDS) when the facility opens with nothing funded", async () => {
    const { credit } = guarantorOf();
    fundWith(0n);
    const error = await credit.finance(financeInput("pi_unfunded")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CreditDeclined);
    expect((error as CreditDeclined).reasons).toEqual(["NO_LENDER_FUNDS"]);
  });

  it("refuses an agent it has no seller for, before calling any tool", async () => {
    const { credit } = guarantorOf();
    const before = stack.orchestrator.chain.sent.length;
    await expect(credit.finance({ ...financeInput("pi_unknown"), agentId: "nobody" })).rejects.toThrow(/nobody/);
    expect(stack.orchestrator.chain.sent.length).toBe(before);
  });
});

describe("FakeCredit", () => {
  const seller: Address = "0x1111111111111111111111111111111111111111";
  const input = (ref: string, amountUsdc = 10_000_000n) => ({
    jobId: "job_1",
    agentId: "research-bot",
    seller,
    amountUsdc,
    dueDate: 1_800_000_000n,
    buyerRef: holdRef(ref),
    detailsCommitment: jobCommitment(spec),
  });

  it("funds 40% by default and owes that plus the fee; repay is idempotent per (id, amount, attempt)", async () => {
    const credit = new FakeCredit();
    credit.feeUsdc = 50_000n;
    const financed = await credit.finance(input("pi_1"));
    const { receivableId, fundedUsdc } = financed;
    expect(fundedUsdc).toBe(4_000_000n);
    expect(await credit.owed(receivableId)).toBe(4_050_000n);

    const first = await credit.repay(receivableId, 1_000_000n, "1");
    expect(await credit.repay(receivableId, 1_000_000n, "1")).toEqual(first);
    expect(await credit.owed(receivableId)).toBe(3_050_000n);
    await credit.repay(receivableId, 1_000_000n, "2");
    expect(await credit.owed(receivableId)).toBe(2_050_000n);
    await credit.repay(receivableId, 10_000_000n, "1");
    expect(await credit.owed(receivableId)).toBe(0n);

    expect(credit.receivables.get(receivableId)).toMatchObject({ jobId: "job_1", amountUsdc: 10_000_000n, fundedUsdc: 4_000_000n });
    expect(await credit.finance(input("pi_1"))).toEqual(financed);
    expect(credit.calls.map((c) => c.method)).toEqual(["finance", "owed", "repay", "repay", "owed", "repay", "owed", "repay", "owed", "finance"]);
  });

  it("declines with the configured reasons, and with NO_LENDER_FUNDS when nothing is advanced", async () => {
    const credit = new FakeCredit();
    credit.decline = ["score 420 below 500"];
    await expect(credit.finance(input("pi_2"))).rejects.toMatchObject({ reasons: ["score 420 below 500"] });
    credit.decline = undefined;
    credit.advanceBps = 0;
    await expect(credit.finance(input("pi_2"))).rejects.toMatchObject({ reasons: ["NO_LENDER_FUNDS"] });
    expect(credit.receivables.size).toBe(0);
  });

  it("refuses to repay a receivable it never financed", async () => {
    await expect(new FakeCredit().repay(keccak256(toHex("x")), 1n, "1")).rejects.toThrow(/unknown receivable/);
  });
});

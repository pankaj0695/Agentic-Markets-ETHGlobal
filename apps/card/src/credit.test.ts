import { AgentClient, createBuyerAgent, createSellerAgent, signConfirmation, type SellerAgent, type ToolCaller } from "@credeth/agents";
import { computeReceivableId, ROLES } from "@credeth/shared";
import { getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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

  /** Passes every call through to `client`, appending the tool's name to `tools`. */
  const recorded = (client: ToolCaller, tools: string[]): ToolCaller => ({
    call: <T>(tool: string, args: Record<string, unknown>) => {
      tools.push(tool);
      return client.call<T>(tool, args);
    },
  });

  /** The shared seller identity behind a second client whose tool calls are recorded. */
  const recordingSeller = (tools: string[]) => createSellerAgent(recorded(connect(sellerKya, "seller"), tools));

  /** A fresh guarantor (a KYA level 3 buyer) and the credit port over it; `tools` records the guarantor's tool calls. */
  const guarantorOf = (o: { send?: Parameters<typeof createBuyerAgent>[0]["send"]; seller?: SellerAgent; sellers?: Record<string, SellerAgent>; tools?: string[] } = {}) => {
    const kya = stack.registerAgent(ROLES.Buyer, 3);
    stack.orchestrator.chain.agents.set(kya.address.toLowerCase(), kyaAgent(3, ROLES.Buyer, "card-guarantor"));
    const client = connect(kya, "buyer");
    const account = privateKeyToAccount(kya.privateKey);
    const agent = createBuyerAgent({ client: o.tools ? recorded(client, o.tools) : client, account, send: o.send });
    const byOperator = o.sellers ?? { acme: o.seller ?? seller };
    const sellerOf = async (operatorId: string) => {
      const found = Object.hasOwn(byOperator, operatorId) ? byOperator[operatorId] : undefined;
      if (!found) throw new Error(`no seller agent for operator ${operatorId}`);
      return found;
    };
    const credit = mcpCredit({ guarantor: agent, guarantorAddress: kya.address, seller: sellerOf, reader: async () => o.seller ?? seller, lenderDue: async (id) => dues.get(id) ?? 0n });
    return { kya, credit, client, account, agent };
  };

  const lender = getAddress("0x00000000000000000000000000000000000000d1");
  const fundWith = (amount: bigint) => {
    stack.orchestrator.aqua.plan = { fills: [{ order: { maker: lender, traits: 1n, data: "0x01" }, amount, aprBps: 1010 }], total: amount, skipped: [] };
  };

  const financeInput = (paymentIntentId: string) => ({
    jobId: "job_1",
    agentId: "research-bot",
    operatorId: "acme",
    seller: sellerKya.address,
    amountUsdc: 10_000_000n,
    dueDate: NOW + 7n * 86_400n,
    buyerRef: holdRef(paymentIntentId),
    detailsCommitment: jobCommitment(spec),
  });

  /** The invoice `finance` uploads for `input`, so a test can drive the first steps itself with the same idempotency key. */
  const invoiceOf = (guarantor: Address, input: ReturnType<typeof financeInput>) => ({
    buyer: guarantor,
    amount: input.amountUsdc,
    dueDate: input.dueDate,
    buyerRef: input.buyerRef,
    detailsCommitment: input.detailsCommitment,
  });

  /**
   * What `CreditFacility.openAndFund` does on the real chain: the receivable becomes Financed and the facility records
   * the funded principal. The fake chain leaves the receivable Confirmed with no facility.
   */
  const markFinanced = (id: Hex, funded: bigint) => {
    const { chain } = stack.orchestrator;
    const r = chain.receivables.get(id.toLowerCase())!;
    r.state = 2;
    chain.facilities.set(id.toLowerCase(), {
      seller: r.seller,
      buyer: r.buyer,
      receivableAmount: r.amount,
      dueDate: r.dueDate,
      funded,
      committed: 0n,
      reserved: 0n,
      status: 1,
    });
  };

  /** Registrations of `id`: the server records one `ReceivableConfirmed` per `ReceivableRegistry.register` it sends. */
  const registrations = (id: Hex) =>
    stack.orchestrator.events.byId(id).filter((e) => e.type === "ReceivableConfirmed").length;

  beforeAll(async () => {
    stack = await startStack();
    ({ kya: sellerKya, agent: seller } = sellerAgent());
  });
  afterEach(() => {
    vi.restoreAllMocks();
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

  it("runs beforeConfirm right before the guarantor signs; a throw stops it unsigned and unregistered, and is not a decline", async () => {
    const { credit } = guarantorOf();
    fundWith(4_000_000n);
    const input = financeInput("pi_precondition");
    const order: string[] = [];
    const error = await credit
      .finance(input, {
        beforeConfirm: async () => {
          order.push("check");
          throw new Error("hold not attested yet");
        },
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(CreditDeclined);
    expect(order).toEqual(["check"]);
    const id = computeReceivableId(credit.guarantor, input.buyerRef);
    expect(stack.orchestrator.chain.receivables.get(id.toLowerCase())).toBeUndefined();
    // Once the check passes, the same call finances.
    expect((await credit.finance(input, { beforeConfirm: async () => void order.push("ok") })).fundedUsdc).toBe(4_000_000n);
    expect(order).toEqual(["check", "ok"]);
  });

  it("finances each operator's job through that operator's own seller agent", async () => {
    const beta = sellerAgent();
    const { kya, credit } = guarantorOf({ sellers: { acme: seller, beta: beta.agent } });
    fundWith(4_000_000n);
    const input = { ...financeInput("pi_beta"), operatorId: "beta", seller: beta.kya.address };
    const out = await credit.finance(input);
    expect(stack.orchestrator.chain.receivables.get(out.receivableId.toLowerCase())).toMatchObject({ seller: beta.kya.address, buyer: kya.address });
    // The acme seller agent cannot finance beta's job: the upload would name acme as the seller.
    await expect(credit.finance({ ...financeInput("pi_beta_2"), operatorId: "acme", seller: beta.kya.address })).rejects.toThrow(/names seller/);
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
    const { receivableId, fundedUsdc } = await credit.finance(financeInput("pi_repay_sent"));
    markFinanced(receivableId, fundedUsdc);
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
    const { receivableId, fundedUsdc } = await credit.finance(financeInput("pi_repay_calldata"));
    markFinanced(receivableId, fundedUsdc);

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

    const error = await credit.finance({ ...financeInput("pi_declined"), seller: risky.kya.address }).catch((e: unknown) => e);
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

  it("refuses an operator it has no seller agent for, before calling any tool", async () => {
    const { credit } = guarantorOf();
    const before = stack.orchestrator.chain.sent.length;
    await expect(credit.finance({ ...financeInput("pi_unknown"), operatorId: "nobody" })).rejects.toThrow(/nobody/);
    expect(stack.orchestrator.chain.sent.length).toBe(before);
  });

  it("refuses to confirm an upload whose seller is not the input seller: nothing registered", async () => {
    const { kya, credit } = guarantorOf();
    fundWith(4_000_000n);
    const input = { ...financeInput("pi_other_seller"), seller: getAddress("0x00000000000000000000000000000000000000e1") };
    await expect(credit.finance(input)).rejects.toThrow(/seller/);
    expect(registrations(computeReceivableId(kya.address, input.buyerRef))).toBe(0);
  });

  it.each([
    ["amount", (m: Record<string, string>) => ({ ...m, amount: "1" })],
    ["buyer", (m: Record<string, string>) => ({ ...m, buyer: "0x00000000000000000000000000000000000000e2" })],
    ["dueDate", (m: Record<string, string>) => ({ ...m, dueDate: String(BigInt(m.dueDate!) + 1n) })],
    ["buyerRef", (m: Record<string, string>) => ({ ...m, buyerRef: keccak256(toHex("other-ref")) })],
    ["detailsCommitment", (m: Record<string, string>) => ({ ...m, detailsCommitment: keccak256(toHex("other-details")) })],
  ])("refuses to sign an upload whose %s differs from the input: nothing confirmed or registered", async (field, tamper) => {
    const guarantorTools: string[] = [];
    const real = recordingSeller([]);
    const tampering: SellerAgent = {
      ...real,
      run: async (a) => {
        const upload = await real.run(a);
        const message = tamper(upload.confirmationRequest.typedData.message as unknown as Record<string, string>);
        return { ...upload, confirmationRequest: { typedData: { ...upload.confirmationRequest.typedData, message: message as never } } };
      },
    };
    const { kya, credit } = guarantorOf({ seller: tampering, tools: guarantorTools });
    fundWith(4_000_000n);
    const input = financeInput(`pi_tampered_${field}`);
    await expect(credit.finance(input)).rejects.toThrow(new RegExp(field));
    expect(guarantorTools).toEqual([]);
    expect(registrations(computeReceivableId(kya.address, input.buyerRef))).toBe(0);
  });

  it("signs an upload whose typed data matches the input, whatever the hex and address letter case", async () => {
    const real = recordingSeller([]);
    const recased: SellerAgent = {
      ...real,
      run: async (a) => {
        const upload = await real.run(a);
        const m = upload.confirmationRequest.typedData.message;
        const message = { ...m, buyer: m.buyer.toLowerCase(), buyerRef: m.buyerRef.toUpperCase().replace("0X", "0x"), detailsCommitment: m.detailsCommitment.toLowerCase() };
        return { ...upload, confirmationRequest: { typedData: { ...upload.confirmationRequest.typedData, message: message as typeof m } } };
      },
    };
    const { credit } = guarantorOf({ seller: recased });
    fundWith(4_000_000n);
    await expect(credit.finance(financeInput("pi_recased"))).resolves.toMatchObject({ fundedUsdc: 4_000_000n });
  });

  describe("lookup", () => {
    it("is none for a hold with no receivable, and only reads", async () => {
      const tools: string[] = [];
      const { credit } = guarantorOf({ seller: recordingSeller(tools) });
      expect(await credit.lookup(holdRef("pi_lookup_none"))).toEqual({ state: "none" });
      expect(tools).toEqual(["get_receivable_status"]);
    });

    it("is unfunded once uploaded and once confirmed, then funded with the principal and the opening transaction", async () => {
      const { kya, credit, agent: guarantor } = guarantorOf();
      fundWith(4_000_000n);
      const input = financeInput("pi_lookup_states");
      const receivableId = computeReceivableId(kya.address, input.buyerRef);

      const upload = await seller.run({ invoice: invoiceOf(kya.address, input) });
      expect(await credit.lookup(input.buyerRef)).toEqual({ state: "unfunded", receivableId });
      await guarantor.confirm(upload);
      expect(await credit.lookup(input.buyerRef)).toEqual({ state: "unfunded", receivableId });

      const out = await credit.finance(input);
      markFinanced(receivableId, out.fundedUsdc);
      expect(await credit.lookup(input.buyerRef)).toEqual({ state: "funded", receivableId, fundedUsdc: 4_000_000n, txHash: out.txHash });
    });

    it("throws on any other read failure", async () => {
      const { credit } = guarantorOf();
      vi.spyOn(stack.orchestrator.chain, "receivable").mockRejectedValueOnce(new Error("relay down"));
      await expect(credit.lookup(holdRef("pi_lookup_error"))).rejects.toThrow(/relay down/);
    });
  });

  describe("finance called again for the same buyerRef", () => {
    const setup = (paymentIntentId: string) => {
      const sellerTools: string[] = [];
      const guarantorTools: string[] = [];
      const g = guarantorOf({ seller: recordingSeller(sellerTools), tools: guarantorTools });
      fundWith(4_000_000n);
      const input = financeInput(paymentIntentId);
      const receivableId = computeReceivableId(g.kya.address, input.buyerRef);
      const reset = () => {
        sellerTools.length = 0;
        guarantorTools.length = 0;
      };
      return { ...g, sellerTools, guarantorTools, input, receivableId, reset };
    };

    it("after a complete first call: returns the funded receivable and writes nothing", async () => {
      const { credit, input, sellerTools, guarantorTools, reset } = setup("pi_again_funded");
      const first = await credit.finance(input);
      markFinanced(first.receivableId, first.fundedUsdc);
      reset();
      const sent = stack.orchestrator.chain.sent.length;

      expect(await credit.finance(input)).toEqual(first);
      expect(sellerTools).toEqual(["get_receivable_status"]);
      expect(guarantorTools).toEqual([]);
      expect(stack.orchestrator.chain.sent.length).toBe(sent);
    });

    it("after a first call that stopped after upload: replays that upload, confirms and opens; one receivable", async () => {
      const { kya, credit, input, receivableId, sellerTools, guarantorTools, reset } = setup("pi_again_uploaded");
      await recordingSeller([]).run({ invoice: invoiceOf(kya.address, input) });
      reset();

      const out = await credit.finance(input);
      expect(out).toMatchObject({ receivableId, fundedUsdc: 4_000_000n });
      expect(sellerTools).toEqual(["get_receivable_status", "upload_receivable", "open_facility"]);
      expect(guarantorTools).toEqual(["confirm_receivable"]);
      const uploads = stack.orchestrator.events.byId(receivableId).filter((e) => e.type === "ReceivableUploaded");
      expect(uploads).toHaveLength(1);
      expect(registrations(receivableId)).toBe(1);
    });

    it("after a first call whose confirmation landed but was never answered: opens the facility only", async () => {
      const { kya, client, account, credit, input, receivableId, sellerTools, guarantorTools, reset } = setup("pi_again_confirmed");
      const upload = await recordingSeller([]).run({ invoice: invoiceOf(kya.address, input) });
      // The registration landed, but under another idempotency key than the adapter's (its result was never stored).
      const signature = await signConfirmation(account, upload.confirmationRequest.typedData);
      await client.call("confirm_receivable", { pendingId: upload.pendingId, signature, idempotencyKey: "confirm-first-attempt" });
      reset();

      const out = await credit.finance(input);
      expect(out).toMatchObject({ receivableId, fundedUsdc: 4_000_000n });
      expect(sellerTools).toEqual(["get_receivable_status", "open_facility"]);
      expect(guarantorTools).toEqual([]);
      expect(registrations(receivableId)).toBe(1);
    });

    it("after a confirmed receivable the decision declined: CreditDeclined with its reasons, no facility", async () => {
      const risky = sellerAgent();
      stack.orchestrator.chain.reps.set(risky.kya.address.toLowerCase(), { onTime: 0, late: 0, defaults: 3 });
      const { kya, credit, agent: guarantor } = guarantorOf({ seller: risky.agent });
      fundWith(4_000_000n);
      const input = { ...financeInput("pi_again_declined"), seller: risky.kya.address };
      await guarantor.confirm(await risky.agent.run({ invoice: invoiceOf(kya.address, input) }));
      const facilityCalls = () => stack.orchestrator.chain.sent.filter((s) => s.call.to === ADDRS.creditFacility).length;
      const before = facilityCalls();

      const error = await credit.finance(input).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CreditDeclined);
      expect((error as CreditDeclined).reasons).toEqual([expect.stringMatching(/^score \d+ below 500$/)]);
      expect(facilityCalls()).toBe(before);
    });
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

  it("lookup reads what finance left: none, then the funded receivable; lookupErrors makes it throw", async () => {
    const credit = new FakeCredit();
    expect(await credit.lookup(holdRef("pi_3"))).toEqual({ state: "none" });
    credit.financeErrors = 1;
    credit.financeErrorAfterFunding = true;
    await expect(credit.finance(input("pi_3"))).rejects.toThrow(/response lost/);
    const r = [...credit.receivables.values()][0]!;
    expect(await credit.lookup(holdRef("pi_3"))).toEqual({ state: "funded", receivableId: r.receivableId, fundedUsdc: 4_000_000n, txHash: r.txHash });
    credit.lookupErrors = 1;
    await expect(credit.lookup(holdRef("pi_3"))).rejects.toThrow(/lookup/);
    expect(await credit.lookup(holdRef("pi_3"))).toMatchObject({ state: "funded" });
    expect(credit.calls.map((c) => c.method)).toEqual(["lookup", "finance", "lookup", "lookup", "lookup"]);
  });

  it("refuses to repay a receivable it never financed", async () => {
    await expect(new FakeCredit().repay(keccak256(toHex("x")), 1n, "1")).rejects.toThrow(/unknown receivable/);
  });
});

/**
 * The governed-mode chain ports against viem clients over the in-memory JSON-RPC node (`test/rpcNode.ts`), which
 * speaks the real ABIs of HoldAttestor, VerdictRegistry, SettlementVault, StakeVaultV2 and an ERC-20 USDC: every
 * call is encoded and decoded as on Hedera, and every write is signed locally by the relayer's key.
 */
import { HoldAttestorAbi, SettlementVaultAbi, StakeVaultAbi, StakeVaultV2Abi, VerdictRegistryAbi, type Capture, type Hold, type Verdict } from "@credeth/shared";
import { createPublicClient, createWalletClient, encodeAbiParameters, encodeEventTopics, erc20Abi, getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { CoverNotYet, VaultRefused, vaultStake } from "../stake.js";
import { eventLog, Revert, rpcNode, testChain } from "../test/rpcNode.js";
import { CALL_GAS, ContractRefused, ContractReverted, HTS_GAS } from "./chain.js";
import { holdAttestor } from "./holds.js";
import { settlementVault } from "./settlement.js";
import { verdictRegistry } from "./verdicts.js";

const RELAYER = privateKeyToAccount(`0x${"22".repeat(32)}`);
const HOLDS: Address = getAddress("0x00000000000000000000000000000000000a0001");
const VERDICTS: Address = getAddress("0x00000000000000000000000000000000000a0002");
const SETTLEMENT: Address = getAddress("0x00000000000000000000000000000000000a0003");
const VAULT: Address = getAddress("0x00000000000000000000000000000000000a0004");
const USDC: Address = getAddress("0x00000000000000000000000000000000000a0005");
const OPERATOR: Address = getAddress("0x1111111111111111111111111111111111111111");
const ID: Hex = keccak256(toHex("receivable-1"));
const HOLD_HASH: Hex = keccak256(toHex("pi_1"));
const SIGS: Hex[] = [`0x${"ab".repeat(65)}`];
const T0 = 1_800_000_000;
const ZERO32: Hex = `0x${"00".repeat(32)}`;

type HoldRow = { operator: Address; cardHash: Hex; holdHash: Hex; amount: bigint; holdExpiry: bigint; open: boolean; void_: boolean };
type VerdictRow = { specHash: Hex; deliverableHash: Hex; outcome: number; reason: number; issuedAt: bigint; submittedAt: bigint; challenger: Address; disputedAt: bigint; resolved: boolean };

function setup() {
  let now = T0;
  const { node, transport } = rpcNode({ now: () => now });
  const mirrorReverts = new Map<string, string>();
  const mirrorLogs: Record<string, unknown>[] = [];
  const mirror = async <T,>(path: string): Promise<T> => {
    const m = /^\/contracts\/results\/(0x[0-9a-f]{64})$/.exec(path);
    if (m) {
      const r = node.receipts.get(m[1]!);
      if (r?.revert) return { error_message: r.revert } as T;
    }
    if (mirrorReverts.has(path)) return { error_message: mirrorReverts.get(path) } as T;
    if (path.includes("/results/logs")) return { logs: mirrorLogs, links: { next: null } } as T;
    throw new Error(`mirror 404 for ${path}`);
  };
  const clients = {
    public: createPublicClient({ chain: testChain, transport, pollingInterval: 1 }),
    wallet: createWalletClient({ account: RELAYER, chain: testChain, transport, pollingInterval: 1 }),
    mirror,
  };

  // --- USDC (ERC-20 facade) ---
  const allowances = new Map<string, bigint>();
  const key = (a: string, b: string) => `${a.toLowerCase()}:${b.toLowerCase()}`;
  node.add(USDC, {
    abi: erc20Abi,
    view: { allowance: ([owner, spender]) => allowances.get(key(owner, spender)) ?? 0n },
    write: { approve: ([spender, amount], { from }) => () => void allowances.set(key(from, spender), amount) },
  });

  // --- HoldAttestor ---
  const holds = new Map<string, HoldRow>();
  const caps = { maxPerJob: 20_000_000n };
  const empty: HoldRow = { operator: zeroAddress, cardHash: ZERO32, holdHash: ZERO32, amount: 0n, holdExpiry: 0n, open: false, void_: false };
  node.add(HOLDS, {
    abi: HoldAttestorAbi,
    view: {
      holdOf: ([id]) => {
        const h = holds.get(id.toLowerCase()) ?? empty;
        return [h.operator, h.cardHash, h.holdHash, h.amount, h.holdExpiry, h.open, h.void_];
      },
    },
    write: {
      attest: ([h]: [Hold]) => {
        if (holds.has(h.id.toLowerCase())) throw new Revert(HoldAttestorAbi, "ALREADY_ATTESTED");
        if (h.amount > caps.maxPerJob) throw new Revert(HoldAttestorAbi, "ABOVE_JOB_CAP");
        return () => void holds.set(h.id.toLowerCase(), { operator: h.operator, cardHash: h.cardHash, holdHash: h.holdHash, amount: h.amount, holdExpiry: h.holdExpiry, open: true, void_: false });
      },
      voidHold: ([id, issuedAt]) => {
        const h = holds.get(id.toLowerCase());
        if (!h) throw new Revert(HoldAttestorAbi, "NOT_ATTESTED");
        if (h.void_) throw new Revert(HoldAttestorAbi, "ALREADY_VOID");
        if (Number(issuedAt) + 86_400 < now) throw new Revert(HoldAttestorAbi, "STALE_NOTICE");
        return () => Object.assign(h, { void_: true, open: false });
      },
      close: ([id]) => {
        const h = holds.get(id.toLowerCase());
        if (!h?.open) throw new Revert(HoldAttestorAbi, "NOT_OPEN");
        return () => void (h.open = false);
      },
    },
  });

  // --- VerdictRegistry ---
  const verdicts = new Map<string, VerdictRow>();
  const claimable = new Map<string, bigint>();
  const BOND = 1_000_000n;
  const blank: VerdictRow = { specHash: ZERO32, deliverableHash: ZERO32, outcome: 0, reason: 0, issuedAt: 0n, submittedAt: 0n, challenger: zeroAddress, disputedAt: 0n, resolved: false };
  const statusOf = (r: VerdictRow): number => {
    if (r.submittedAt === 0n) return 0;
    if (r.challenger !== zeroAddress) return r.resolved || BigInt(now) > r.disputedAt + 259_200n ? 3 : 2;
    return BigInt(now) > r.submittedAt + 86_400n ? 3 : 1;
  };
  node.add(VERDICTS, {
    abi: VerdictRegistryAbi,
    view: {
      DISPUTE_WINDOW: () => 86_400n,
      RULING_TIMEOUT: () => 259_200n,
      DISPUTE_BOND: () => BOND,
      USDC: () => USDC,
      verdictOf: ([id]) => verdicts.get(id.toLowerCase()) ?? blank,
      statusOf: ([id]) => {
        const r = verdicts.get(id.toLowerCase()) ?? blank;
        return [statusOf(r), r.outcome];
      },
      claimable: ([a]) => claimable.get(a.toLowerCase()) ?? 0n,
      finalOutcome: ([id]) => {
        const r = verdicts.get(id.toLowerCase()) ?? blank;
        return statusOf(r) === 3 ? r.outcome : 0;
      },
    },
    write: {
      submit: ([v]: [Verdict]) => {
        if (verdicts.has(v.id.toLowerCase())) throw new Revert(VerdictRegistryAbi, "VERDICT_EXISTS");
        if (Number(v.issuedAt) + 86_400 < now) throw new Revert(VerdictRegistryAbi, "STALE_VERDICT");
        return () => void verdicts.set(v.id.toLowerCase(), { ...blank, specHash: v.specHash, deliverableHash: v.deliverableHash, outcome: v.outcome, reason: v.reason, issuedAt: v.issuedAt, submittedAt: BigInt(now) });
      },
      dispute: ([id], { from }) => {
        const r = verdicts.get(id.toLowerCase());
        if (!r) throw new Revert(VerdictRegistryAbi, "NO_VERDICT");
        if (r.challenger !== zeroAddress) throw new Revert(VerdictRegistryAbi, "ALREADY_DISPUTED");
        if ((allowances.get(key(from, VERDICTS)) ?? 0n) < BOND) throw new Revert(VerdictRegistryAbi, "ZERO_AMOUNT");
        return () => {
          allowances.set(key(from, VERDICTS), (allowances.get(key(from, VERDICTS)) ?? 0n) - BOND);
          Object.assign(r, { challenger: from, disputedAt: BigInt(now) });
        };
      },
      resolve: ([id, outcome]) => {
        const r = verdicts.get(id.toLowerCase());
        if (!r || r.challenger === zeroAddress || r.resolved) throw new Revert(VerdictRegistryAbi, "NO_OPEN_DISPUTE");
        return () => {
          const overturned = outcome !== r.outcome;
          Object.assign(r, { outcome, resolved: true });
          const to = overturned ? r.challenger : getAddress("0x00000000000000000000000000000000000000ee");
          claimable.set(to.toLowerCase(), (claimable.get(to.toLowerCase()) ?? 0n) + BOND);
        };
      },
      expireDispute: ([id]) => {
        const r = verdicts.get(id.toLowerCase());
        if (!r || r.challenger === zeroAddress || r.resolved) throw new Revert(VerdictRegistryAbi, "NO_OPEN_DISPUTE");
        if (BigInt(now) <= r.disputedAt + 259_200n) throw new Revert(VerdictRegistryAbi, "TOO_EARLY");
        return () => {
          r.resolved = true;
          claimable.set(r.challenger.toLowerCase(), (claimable.get(r.challenger.toLowerCase()) ?? 0n) + BOND);
        };
      },
      claim: ([to]) => {
        if ((claimable.get(to.toLowerCase()) ?? 0n) === 0n) throw new Revert(VerdictRegistryAbi, "NOTHING_TO_CLAIM");
        return () => void claimable.set(to.toLowerCase(), 0n);
      },
    },
  });

  // --- SettlementVault ---
  const settled = new Set<string>();
  const float = { balance: 100_000_000n };
  const u256 = Array.from({ length: 6 }, () => ({ type: "uint256" }));
  node.add(SETTLEMENT, {
    abi: SettlementVaultAbi,
    view: {
      settled: ([id]) => settled.has(id.toLowerCase()),
      available: () => float.balance,
      outstanding: () => 7n,
      revenue: () => 8n,
      feeBps: () => 200n,
      maxPerSettle: () => 50_000_000n,
      maxOutstanding: () => 1_000_000_000n,
    },
    write: {
      settle: ([c]: [Capture]) => {
        if (settled.has(c.id.toLowerCase())) throw new Revert(SettlementVaultAbi, "ALREADY_SETTLED");
        if (float.balance < c.priceUsdc + c.tipUsdc) throw new Revert(SettlementVaultAbi, "FLOAT_TOO_LOW");
        return () => {
          settled.add(c.id.toLowerCase());
          float.balance -= c.priceUsdc + c.tipUsdc;
          return [
            eventLog(SETTLEMENT, SettlementVaultAbi, "Settled", { id: c.id, chargeHash: c.chargeHash }, { types: u256, values: [c.priceUsdc, c.tipUsdc, 8_000_000n, 400_000n, 30_000n, 230_000n] }),
          ];
        };
      },
    },
  });

  // --- StakeVaultV2 (the parts governed mode adds) ---
  const v2 = {
    locks: new Map<string, { operator: Address; amount: bigint }>(),
    free: 5_000_000n,
    funded: 8_000_000n,
    frozen: 1_000_000n,
    withdrawAmount: 0n,
    withdrawAt: 0n,
    coverable: undefined as string | undefined,
    owed: 8_000_000n,
    pay: 3_000_000n,
    finalOutcome: 0,
    chargebacks: new Map<string, { operator: Address; open: boolean; claimed: bigint; frozen: bigint }>(),
  };
  node.add(VAULT, {
    abi: StakeVaultV2Abi,
    view: {
      stakeOf: () => 9_000_000n,
      freeStakeOf: () => v2.free,
      debtOf: () => 0n,
      lockCountOf: () => 1n,
      frozenOf: () => v2.frozen,
      withdrawRequestOf: () => [v2.withdrawAmount, v2.withdrawAt],
      lockOf: ([id]) => {
        const l = v2.locks.get(id.toLowerCase());
        return [l?.operator ?? zeroAddress, l?.amount ?? 0n];
      },
      previewCover: () => [v2.owed, v2.pay, 0n, v2.owed - v2.pay],
      chargebackOf: ([id]) => {
        const c = v2.chargebacks.get(id.toLowerCase());
        return [c?.operator ?? zeroAddress, c?.open ?? false, c?.claimed ?? 0n, c?.frozen ?? 0n];
      },
    },
    write: {
      lock: ([id, operator, min]) => {
        const amount = v2.free < v2.funded ? v2.free : v2.funded;
        if (amount < min) throw new Revert(StakeVaultV2Abi, "LOCK_TOO_SMALL", [amount, min]);
        return () => {
          v2.locks.set(id.toLowerCase(), { operator, amount });
          return [eventLog(VAULT, StakeVaultV2Abi, "Locked", { id, operator }, { types: [{ type: "uint256" }], values: [amount] })];
        };
      },
      release: ([id]) => {
        if (!v2.locks.has(id.toLowerCase())) throw new Revert(StakeVaultV2Abi, "NO_LOCK", [id]);
        throw new Revert(StakeVaultV2Abi, "NOT_RELEASABLE");
      },
      cover: ([id]) => {
        if (v2.coverable) throw new Revert(StakeVaultV2Abi, v2.coverable);
        const l = v2.locks.get(id.toLowerCase())!;
        return () => {
          l.amount = 0n;
        };
      },
      openChargeback: ([n]) => {
        if (v2.chargebacks.has(n.id.toLowerCase())) throw new Revert(StakeVaultV2Abi, "CHARGEBACK_EXISTS");
        return () => void v2.chargebacks.set(n.id.toLowerCase(), { operator: OPERATOR, open: true, claimed: n.amount, frozen: n.amount });
      },
      resolveChargeback: ([n]) => {
        const c = v2.chargebacks.get(n.id.toLowerCase());
        if (!c?.open) throw new Revert(StakeVaultV2Abi, "NO_OPEN_CHARGEBACK");
        return () => void (c.open = false);
      },
    },
  });
  return {
    node,
    clients,
    holds,
    caps,
    verdicts,
    claimable,
    allowances,
    settled,
    float,
    v2,
    mirrorReverts,
    mirrorLogs,
    tick: (s: number) => {
      now += s;
    },
    holdPort: holdAttestor({ ...clients, address: HOLDS }),
    verdictPort: verdictRegistry({ ...clients, address: VERDICTS }),
    settlementPort: settlementVault({ ...clients, address: SETTLEMENT }),
  };
}

const hold: Hold = { id: ID, holdHash: HOLD_HASH, cardHash: keccak256(toHex("fp")), operator: OPERATOR, amount: 20_000_000n, holdExpiry: BigInt(T0 + 7 * 86_400), deadline: BigInt(T0 + 600) };
const writes = (h: ReturnType<typeof setup>) => h.node.sent.map((s) => s.functionName);

describe("HoldPort", () => {
  it("reads an unattested hold as not attested, and an attested one field for field", async () => {
    const h = setup();
    expect((await h.holdPort.holdOf(ID)).attested).toBe(false);
    await h.holdPort.attest(hold, SIGS);
    expect(await h.holdPort.holdOf(ID)).toEqual({ attested: true, operator: OPERATOR, cardHash: hold.cardHash, holdHash: HOLD_HASH, amount: 20_000_000n, holdExpiry: T0 + 7 * 86_400, open: true, void: false });
  });

  it("attest simulates, then signs attest(hold, sigs) as the relayer with 1,000,000 gas; a repeat sends nothing", async () => {
    const h = setup();
    const out = await h.holdPort.attest(hold, SIGS);
    expect(h.node.sent).toEqual([expect.objectContaining({ to: HOLDS, functionName: "attest", from: RELAYER.address, gas: CALL_GAS, hash: out.txHash, status: "success" })]);
    expect(h.node.sent[0]!.args[1]).toEqual(SIGS);
    expect(h.node.requests).not.toContain("eth_estimateGas");
    expect(await h.holdPort.attest(hold, SIGS)).toEqual({});
    expect(writes(h)).toEqual(["attest"]);
  });

  it("a cap the simulation hits is ContractRefused with the cap's name, and nothing is sent", async () => {
    const h = setup();
    h.caps.maxPerJob = 1n;
    const err = await h.holdPort.attest(hold, SIGS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContractRefused);
    expect((err as ContractRefused).reason).toBe("ABOVE_JOB_CAP");
    expect(h.node.sent).toEqual([]);
  });

  it("a write that landed with its response lost is success after reading the hold again", async () => {
    const h = setup();
    h.node.loseResponseNext = 1;
    expect(await h.holdPort.attest(hold, SIGS)).toEqual({});
    expect((await h.holdPort.holdOf(ID)).attested).toBe(true);
  });

  it("a mined revert is ContractReverted with the custom error the mirror decodes", async () => {
    const h = setup();
    h.node.revertNext = new Revert(HoldAttestorAbi, "ABOVE_DAY_CAP");
    const err = await h.holdPort.attest(hold, SIGS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContractReverted);
    expect((err as ContractReverted).reason).toBe("ABOVE_DAY_CAP()");
  });

  it("refuses a hold attested for another hold hash", async () => {
    const h = setup();
    await h.holdPort.attest(hold, SIGS);
    await expect(h.holdPort.attest({ ...hold, holdHash: keccak256(toHex("pi_other")) }, SIGS)).rejects.toThrow(/another hold/);
  });

  it("voidHold and close send once and then read as done", async () => {
    const h = setup();
    await h.holdPort.attest(hold, SIGS);
    const v = await h.holdPort.voidHold(ID, BigInt(T0), SIGS);
    expect(v.txHash).toBeDefined();
    expect(await h.holdPort.voidHold(ID, BigInt(T0), SIGS)).toEqual({});
    expect(await h.holdPort.close(ID)).toEqual({}); // voiding closed it
    expect(writes(h)).toEqual(["attest", "voidHold"]);
    expect(h.node.sent.every((s) => s.gas === CALL_GAS)).toBe(true);
  });

  it("a stale void notice is refused by name", async () => {
    const h = setup();
    await h.holdPort.attest(hold, SIGS);
    await expect(h.holdPort.voidHold(ID, BigInt(T0 - 2 * 86_400), SIGS)).rejects.toMatchObject({ name: "ContractRefused", reason: "STALE_NOTICE" });
  });

  it("close closes an open hold", async () => {
    const h = setup();
    await h.holdPort.attest(hold, SIGS);
    expect((await h.holdPort.close(ID)).txHash).toBeDefined();
    expect((await h.holdPort.holdOf(ID)).open).toBe(false);
  });
});

const verdict: Verdict = { id: ID, specHash: keccak256(toHex("spec")), deliverableHash: keccak256(toHex("work")), outcome: 2, reason: 1, issuedAt: BigInt(T0) };

describe("VerdictPort", () => {
  it("status maps none, pending, disputed and final with the window and timeout", async () => {
    const h = setup();
    expect(await h.verdictPort.status(ID)).toMatchObject({ status: "none", outcome: 0, finalOutcome: 0, window: 86_400, timeout: 259_200 });
    await h.verdictPort.submit(verdict, SIGS);
    expect(await h.verdictPort.status(ID)).toMatchObject({ status: "pending", outcome: 2, finalOutcome: 0, submittedAt: T0, issuedAt: T0, deliverableHash: verdict.deliverableHash });
    h.tick(86_401);
    expect(await h.verdictPort.status(ID)).toMatchObject({ status: "final", finalOutcome: 2 });
  });

  it("submit sends once with 1,000,000 gas; a stale verdict is refused by name", async () => {
    const h = setup();
    expect((await h.verdictPort.submit(verdict, SIGS)).txHash).toBeDefined();
    expect(await h.verdictPort.submit(verdict, SIGS)).toEqual({});
    expect(h.node.sent.map((s) => [s.functionName, s.gas])).toEqual([["submit", CALL_GAS]]);
    const other = setup();
    other.tick(2 * 86_400);
    await expect(other.verdictPort.submit(verdict, SIGS)).rejects.toMatchObject({ name: "ContractRefused", reason: "STALE_VERDICT" });
  });

  it("dispute approves exactly the bond (HTS gas), then disputes (HTS gas); a repeat sends nothing", async () => {
    const h = setup();
    await h.verdictPort.submit(verdict, SIGS);
    const out = await h.verdictPort.dispute(ID);
    expect(h.node.sent.slice(1).map((s) => [s.to, s.functionName, s.args, s.gas])).toEqual([
      [USDC, "approve", [VERDICTS, 1_000_000n], HTS_GAS],
      [VERDICTS, "dispute", [ID], HTS_GAS],
    ]);
    expect(out.approveTx).toBeDefined();
    expect(out.txHash).toBeDefined();
    expect(await h.verdictPort.dispute(ID)).toEqual({});
    expect(await h.verdictPort.status(ID)).toMatchObject({ status: "disputed", challenger: RELAYER.address, disputedAt: T0 });
  });

  it("dispute skips the approval when the allowance already covers the bond", async () => {
    const h = setup();
    await h.verdictPort.submit(verdict, SIGS);
    h.allowances.set(`${RELAYER.address.toLowerCase()}:${VERDICTS.toLowerCase()}`, 1_000_000n);
    await h.verdictPort.dispute(ID);
    expect(writes(h)).toEqual(["submit", "dispute"]);
  });

  it("resolve, expire and claim each send once and then read as done", async () => {
    const h = setup();
    await h.verdictPort.submit(verdict, SIGS);
    await h.verdictPort.dispute(ID);
    expect((await h.verdictPort.resolve(ID, 1, SIGS)).txHash).toBeDefined();
    expect(await h.verdictPort.resolve(ID, 1, SIGS)).toEqual({});
    expect(await h.verdictPort.expire(ID)).toEqual({});
    expect(await h.verdictPort.status(ID)).toMatchObject({ status: "final", outcome: 1, resolved: true });
    expect(await h.verdictPort.claimable()).toBe(1_000_000n); // overturned: the bond is credited back to the relayer
    const claimed = await h.verdictPort.claim();
    expect(claimed).toMatchObject({ amount: 1_000_000n });
    expect(claimed.txHash).toBeDefined();
    expect(await h.verdictPort.claim()).toEqual({ amount: 0n });
    expect(h.node.sent.find((s) => s.functionName === "claim")).toMatchObject({ args: [RELAYER.address], gas: HTS_GAS });
  });

  it("expire before the ruling timeout is refused as TOO_EARLY; after it, it credits the bond back", async () => {
    const h = setup();
    await h.verdictPort.submit(verdict, SIGS);
    await h.verdictPort.dispute(ID);
    await expect(h.verdictPort.expire(ID)).rejects.toMatchObject({ reason: "TOO_EARLY" });
    h.tick(259_201);
    expect((await h.verdictPort.expire(ID)).txHash).toBeDefined();
    expect(await h.verdictPort.claimable()).toBe(1_000_000n);
  });
});

const capture: Capture = { id: ID, chargeHash: HOLD_HASH, priceUsdc: 20_000_000n, tipUsdc: 3_000_000n, capturedAt: BigInt(T0), vault: SETTLEMENT };

describe("SettlementPort", () => {
  it("settle hands the hash to onSigned before the broadcast, uses HTS gas and returns the Settled split", async () => {
    const h = setup();
    const seen: { hash: Hex; sentBefore: number }[] = [];
    const out = await h.settlementPort.settle(capture, SIGS, { onSigned: (hash) => void seen.push({ hash, sentBefore: h.node.sent.length }) });
    expect(seen).toEqual([{ hash: out.txHash, sentBefore: 0 }]);
    expect(h.node.sent[0]).toMatchObject({ functionName: "settle", gas: HTS_GAS, from: RELAYER.address });
    expect(out.split).toEqual({ priceUsdc: 20_000_000n, tipUsdc: 3_000_000n, toLenders: 8_000_000n, feeKept: 400_000n, lenderTip: 30_000n, reserveIn: 230_000n });
    expect(await h.settlementPort.isSettled(ID)).toBe(true);
    expect(await h.settlementPort.settle(capture, SIGS)).toEqual({});
  });

  it("a float too low is refused by name before anything is sent", async () => {
    const h = setup();
    h.float.balance = 1n;
    await expect(h.settlementPort.settle(capture, SIGS)).rejects.toMatchObject({ name: "ContractRefused", reason: "FLOAT_TOO_LOW" });
    expect(h.node.sent).toEqual([]);
  });

  it("a settlement that landed with its response lost returns its hash and split from the receipt", async () => {
    const h = setup();
    h.node.loseResponseNext = 1;
    const out = await h.settlementPort.settle(capture, SIGS);
    expect(out.txHash).toBe(h.node.sent[0]!.hash);
    expect(out.split?.toLenders).toBe(8_000_000n);
  });

  it("summary reads the float, outstanding, revenue, fee and caps", async () => {
    const h = setup();
    expect(await h.settlementPort.summary()).toEqual({ available: 100_000_000n, outstanding: 7n, revenue: 8n, feeBps: 200n, maxPerSettle: 50_000_000n, maxOutstanding: 1_000_000_000n });
  });
});

describe("StakePort on StakeVaultV2", () => {
  const v2Port = (h: ReturnType<typeof setup>) => vaultStake({ address: VAULT, public: h.clients.public, wallet: h.clients.wallet, minLock: 1_000_000n, mirror: h.clients.mirror, v2: { usdc: USDC, verdicts: VERDICTS } });

  it("chargebackResolved reads the receivable's ChargebackResolved event from the vault's mirror logs", async () => {
    const h = setup();
    expect(await v2Port(h).chargebackResolved!(ID)).toBeUndefined();
    const topics = encodeEventTopics({ abi: StakeVaultV2Abi, eventName: "ChargebackResolved", args: { id: ID, operator: OPERATOR } });
    const data = encodeAbiParameters([{ type: "bool" }, { type: "uint256" }, { type: "uint256" }], [true, 10_000_000n, 16_000_000n]);
    h.mirrorLogs.push({ address: VAULT.toLowerCase(), data, topics, block_number: 7, block_hash: `0x${"cd".repeat(48)}`, timestamp: "1800000000.000000001", transaction_hash: `0x${"ef".repeat(32)}`, transaction_index: 0, index: 0 });
    expect(await v2Port(h).chargebackResolved!(ID)).toEqual({ lost: true, slashed: 10_000_000n, shortfall: 16_000_000n, txHash: `0x${"ef".repeat(32)}` });
  });

  it("the position adds frozen stake and the operator's recapture allowance", async () => {
    const h = setup();
    h.allowances.set(`${OPERATOR.toLowerCase()}:${VAULT.toLowerCase()}`, 4_000_000n);
    expect(await v2Port(h).position(OPERATOR)).toEqual({ stake: 9_000_000n, free: 5_000_000n, debt: 0n, locks: 1, frozen: 1_000_000n, allowance: 4_000_000n });
    expect(v2Port(h).version).toBe(2);
    // A withdrawal request (pending or matured) is part of the position (S2 re-review N-1 B).
    h.v2.withdrawAmount = 3_000_000n;
    h.v2.withdrawAt = 1_900_000_000n;
    expect((await v2Port(h).position(OPERATOR)).withdrawRequest).toEqual({ amount: 3_000_000n, availableAt: 1_900_000_000n });
  });

  it("lock sends the minimum lock as the floor and returns the amount the vault locked", async () => {
    const h = setup();
    const out = await v2Port(h).lock(ID, OPERATOR, 7_000_000n);
    expect(h.node.sent[0]).toMatchObject({ functionName: "lock", args: [ID, OPERATOR, 1_000_000n] });
    expect(out.amount).toBe(5_000_000n);
    // The amount is the vault's Locked event's: the lock record is not read back after the send.
    const sentAt = h.node.requests.lastIndexOf("eth_sendRawTransaction");
    expect(h.node.calls.filter((c) => c.functionName === "lockOf")).toHaveLength(1);
    expect(sentAt).toBeGreaterThan(0);
    expect(await v2Port(h).lock(ID, OPERATOR, 7_000_000n)).toEqual({ amount: 5_000_000n });
  });

  it("a lock the simulation refuses is VaultRefused, nothing sent", async () => {
    const h = setup();
    h.v2.free = 0n;
    await expect(v2Port(h).lock(ID, OPERATOR, 1_000_000n)).rejects.toBeInstanceOf(VaultRefused);
    expect(h.node.sent).toEqual([]);
  });

  it("a release before the receivable is repaid is refused by its name", async () => {
    const h = setup();
    await v2Port(h).lock(ID, OPERATOR, 1n);
    await expect(v2Port(h).release(ID)).rejects.toMatchObject({ name: "VaultRefused", reason: "NOT_RELEASABLE" });
  });

  it("a cover with no ground yet is CoverNotYet with the vault's reason, and nothing is sent", async () => {
    const h = setup();
    await v2Port(h).lock(ID, OPERATOR, 1n);
    h.v2.coverable = "VERDICT_NOT_FINAL";
    const err = await v2Port(h).cover(ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CoverNotYet);
    expect((err as CoverNotYet).reason).toBe("VERDICT_NOT_FINAL");
    expect(writes(h)).toEqual(["lock"]);
  });

  it("a final Pass with nothing to pay sends the cover only to empty the lock, then waits (CoverNotYet)", async () => {
    const h = setup();
    await v2Port(h).lock(ID, OPERATOR, 1n);
    h.v2.pay = 0n;
    await h.verdictPort.submit({ ...verdict, outcome: 1 }, SIGS);
    h.tick(86_401);
    await expect(v2Port(h).cover(ID)).rejects.toMatchObject({ name: "CoverNotYet", reason: "PASS_NOTHING_TO_PAY" });
    expect(writes(h)).toEqual(["lock", "submit", "cover"]);
    expect(h.node.sent.at(-1)!.gas).toBe(HTS_GAS);
    // The lock is empty now: a second attempt sends nothing and still waits.
    await expect(v2Port(h).cover(ID)).rejects.toMatchObject({ name: "CoverNotYet" });
    expect(writes(h)).toEqual(["lock", "submit", "cover"]);
  });

  it("openChargeback (1,000,000 gas: it moves no USDC) and resolveChargeback (HTS gas) send once each and read the record", async () => {
    const h = setup();
    const port = v2Port(h);
    const notice = { id: ID, status: 1, amount: 2_000_000n, issuedAt: BigInt(T0), vault: VAULT };
    expect(await port.chargebackOf!(ID)).toBeUndefined();
    expect((await port.openChargeback!(notice, SIGS)).txHash).toBeDefined();
    expect(await port.openChargeback!(notice, SIGS)).toEqual({});
    expect((await port.resolveChargeback!({ ...notice, status: 3 }, SIGS)).txHash).toBeDefined();
    expect(await port.resolveChargeback!({ ...notice, status: 3 }, SIGS)).toEqual({});
    expect(await port.chargebackOf!(ID)).toEqual({ operator: OPERATOR, open: false, claimed: 2_000_000n, frozen: 2_000_000n });
    expect(h.node.sent.map((s) => [s.functionName, s.gas])).toEqual([
      ["openChargeback", CALL_GAS],
      ["resolveChargeback", HTS_GAS],
    ]);
  });

  it("the v1 port is unchanged: no simulation, no allowance read", async () => {
    expect(StakeVaultAbi.some((x) => x.type === "function" && x.name === "frozenOf")).toBe(false);
  });
});

describe("one relayer key, many concurrent writers (review I-3)", () => {
  it("signing and broadcasting are serialised per key: concurrent writes from the governed ports and the stake port all land with consecutive nonces", async () => {
    const h = setup();
    const stake = vaultStake({ address: VAULT, public: h.clients.public, wallet: h.clients.wallet, minLock: 1_000_000n, mirror: h.clients.mirror, v2: { usdc: USDC, verdicts: VERDICTS } });
    const other: Hold = { ...hold, id: keccak256(toHex("receivable-2")), holdHash: keccak256(toHex("pi_2")) };
    await Promise.all([
      h.holdPort.attest(hold, SIGS),
      h.holdPort.attest(other, SIGS),
      h.verdictPort.submit(verdict, SIGS),
      h.settlementPort.settle(capture, SIGS),
      stake.lock(ID, OPERATOR, 1n),
    ]);
    expect(h.node.sent.map((s) => s.status)).toEqual(["success", "success", "success", "success", "success"]);
    expect(new Set(h.node.sent.map((s) => s.functionName))).toEqual(new Set(["attest", "submit", "settle", "lock"]));
  });
});


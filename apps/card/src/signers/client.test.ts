import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { cardTypedData, cardTypedDataToJson, verdictsDomain, type Verdict } from "@casheth/shared";
import express from "express";
import { keccak256, recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";
import { jobCommitment } from "../commitment.js";
import type { JudgePort } from "../evaluate.js";
import { FakeJudge, FakeSignerChain } from "../test/fakes.js";
import { QuorumError, collect } from "./client.js";
import { DecisionStore } from "./decisions.js";
import { createEvaluatorApp } from "./evaluator.js";

const T0 = Math.floor(Date.now() / 1000);
const TOKEN = "evaluator-auth-token-0123456789";
const VERDICTS: Address = "0x7000000000000000000000000000000000000007";
const stack = { chainId: 296, verdictRegistry: VERDICTS };
const ID: Hex = keccak256(toHex("receivable-1"));
const spec = {
  id: "job_0101010101010101",
  agentId: "research-bot",
  brief: "Summarise USDC payments on Hedera",
  criteria: { minChars: 40, minSources: 1, mustInclude: ["hedera"] },
  priceCents: 2_000,
  maxTipCents: 600,
};
const GOOD = "A report on Hedera stablecoin payments, see https://example.com/hedera-usdc for details.";
const sellerKey = privateKeyToAccount(`0x${"5e".repeat(32)}`);
const deliverySignature = await sellerKey.signTypedData(
  cardTypedData("Delivery", verdictsDomain(VERDICTS), { id: ID, deliverableHash: keccak256(toHex(GOOD)) }) as Parameters<typeof sellerKey.signTypedData>[0],
);
const body = { receivableId: ID, spec, deliverable: GOOD, deliverySignature, issuedAt: T0 };
const keys = ["0x" + "e1".repeat(32), "0x" + "e2".repeat(32), "0x" + "e3".repeat(32)] as Hex[];

const servers: Server[] = [];
const ep = (urls: string[], token = TOKEN) => urls.map((url) => ({ url, token }));
const MEMBERS = keys.map((k) => privateKeyToAccount(k).address);
/** The on-chain member list and the expected type and domain the service passes. */
const O = { members: MEMBERS, expect: { primaryType: "Verdict" as const, domain: verdictsDomain(VERDICTS) } };
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

function listen(app: express.Express): Promise<string> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    servers.push(server);
  });
}

/** An evaluator on an ephemeral port with its own key and its own view of the chain. */
function evaluator(key: Hex, o: { commitment?: Hex; judge?: JudgePort; token?: string } = {}) {
  const chain = new FakeSignerChain();
  chain.receivables.set(ID, { seller: sellerKey.address, buyer: "0x00000000000000000000000000000000000000b1", amount: 20_000_000n, state: 2, detailsCommitment: o.commitment ?? jobCommitment(spec) });
  return listen(createEvaluatorApp({ account: privateKeyToAccount(key), authToken: o.token ?? TOKEN, receivables: chain, stack, decisions: DecisionStore.open(":memory:"), ...(o.judge ? { judge: o.judge } : {}) }));
}

describe("collect", () => {
  it("returns the agreed struct with exactly threshold signatures (the lowest signers), ascending, each recovering to its signer", async () => {
    const urls = await Promise.all(keys.map((k) => evaluator(k)));
    const q = await collect<Verdict>(ep(urls), "/evaluate", body, 2, undefined, O);
    expect(q.struct).toMatchObject({ id: ID, outcome: 1, reason: 0, issuedAt: BigInt(T0) });
    const expected = keys.map((k) => privateKeyToAccount(k).address).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    expect(q.signers).toEqual(expected.slice(0, 2)); // exactly the threshold: the lowest addresses
    expect(q.signatures).toHaveLength(2);
    for (const [i, signature] of q.signatures.entries()) {
      expect(await recoverTypedDataAddress({ ...(q.typedData as Parameters<typeof recoverTypedDataAddress>[0]), signature })).toBe(q.signers[i]);
    }
  });

  it("sends each signer its own token", async () => {
    const tokens = ["evaluator-one-token-0123456789", "evaluator-two-token-0123456789"];
    const urls = await Promise.all(tokens.map((token, i) => evaluator(keys[i]!, { token })));
    expect((await collect<Verdict>(urls.map((url, i) => ({ url, token: tokens[i]! })), "/evaluate", body, 2, undefined, O)).signers).toHaveLength(2);
    const swapped = (await collect(urls.map((url, i) => ({ url, token: tokens[1 - i]! })), "/evaluate", body, 1, undefined, O).catch((e: unknown) => e)) as QuorumError;
    expect(swapped.refusals.map((r) => r.code)).toEqual(["UNAUTHORIZED", "UNAUTHORIZED"]);
  });

  it("keeps the quorum when one signer refuses, and throws QuorumError with its refusal code when the threshold needs it", async () => {
    const urls = [await evaluator(keys[0]!), await evaluator(keys[1]!), await evaluator(keys[2]!, { commitment: keccak256(toHex("another spec")) })];
    const q = await collect<Verdict>(ep(urls), "/evaluate", body, 2, undefined, O);
    expect(q.signers).toHaveLength(2);
    const err = await collect(ep(urls), "/evaluate", body, 3, undefined, O).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuorumError);
    expect((err as QuorumError).agreeing).toBe(2);
    expect((err as QuorumError).refusals).toEqual([{ url: urls[2], code: "SPEC_MISMATCH", message: expect.any(String) }]);
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it("counts only signers that agree on the struct: a disagreeing signer is listed as DISAGREE", async () => {
    const urls = [await evaluator(keys[0]!), await evaluator(keys[1]!), await evaluator(keys[2]!, { judge: new FakeJudge({ pass: false, score: 5, reason: "no" }) })];
    expect((await collect<Verdict>(ep(urls), "/evaluate", body, 2, undefined, O)).struct.outcome).toBe(1);
    const err = (await collect(ep(urls), "/evaluate", body, 3, undefined, O).catch((e: unknown) => e)) as QuorumError;
    expect(err).toBeInstanceOf(QuorumError);
    expect(err.refusals).toEqual([{ url: urls[2], code: "DISAGREE", signer: privateKeyToAccount(keys[2]!).address }]);
  });

  it("agrees by the caller's key: with outcome only, a Pass and a Fail still disagree, other fields may differ", async () => {
    const urls = [await evaluator(keys[0]!), await evaluator(keys[1]!, { judge: new FakeJudge({ pass: false, score: 5, reason: "no" }) })];
    await expect(collect<Verdict>(ep(urls), "/evaluate", body, 2, (v) => String(v.outcome), O)).rejects.toBeInstanceOf(QuorumError);
  });

  it("drops an answer whose signature does not recover to the signer it names (BAD_SIGNATURE), and a malformed one", async () => {
    const honest = await evaluator(keys[0]!);
    const liar = express();
    liar.post("/evaluate", async (_req, res) => {
      const td = cardTypedData("Verdict", verdictsDomain(VERDICTS), { id: ID, specHash: jobCommitment(spec), deliverableHash: keccak256(toHex(GOOD)), outcome: 1, reason: 0, issuedAt: BigInt(T0) });
      const signature = await privateKeyToAccount(keys[2]!).signTypedData(td as Parameters<ReturnType<typeof privateKeyToAccount>["signTypedData"]>[0]);
      res.json({ signature, signer: privateKeyToAccount(keys[1]!).address, typedData: cardTypedDataToJson(td) });
    });
    const junk = express();
    junk.post("/evaluate", (_req, res) => {
      res.json({ signature: "0x00", signer: privateKeyToAccount(keys[1]!).address, typedData: { primaryType: "Verdict" } });
    });
    const urls = [honest, await listen(liar), await listen(junk)];
    const err = (await collect(ep(urls), "/evaluate", body, 2, undefined, O).catch((e: unknown) => e)) as QuorumError;
    expect(err).toBeInstanceOf(QuorumError);
    expect(err.refusals.map((r) => r.code)).toEqual(["BAD_SIGNATURE", "BAD_RESPONSE"]);
    expect((await collect<Verdict>(ep(urls), "/evaluate", body, 1, undefined, O)).signers).toEqual([privateKeyToAccount(keys[0]!).address]);
  });

  it("drops a non-canonical signature (high s, or v 0/1) and a signer outside the on-chain set, keeping the honest quorum", async () => {
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const td = cardTypedData("Verdict", verdictsDomain(VERDICTS), { id: ID, specHash: jobCommitment(spec), deliverableHash: keccak256(toHex(GOOD)), outcome: 1, reason: 0, issuedAt: BigInt(T0) });
    const rogue = (key: Hex, mangle: (sig: Hex) => Hex) => {
      const app = express();
      app.post("/evaluate", async (_req, res) => {
        const a = privateKeyToAccount(key);
        const sig = await a.signTypedData(td as Parameters<typeof a.signTypedData>[0]);
        res.json({ signature: mangle(sig), signer: a.address, typedData: cardTypedDataToJson(td) });
      });
      return listen(app);
    };
    const highS = (sig: Hex): Hex => {
      const r = sig.slice(2, 66);
      const s = BigInt(`0x${sig.slice(66, 130)}`);
      const v = parseInt(sig.slice(130, 132), 16);
      return `0x${r}${(N - s).toString(16).padStart(64, "0")}${(v === 27 ? 28 : 27).toString(16)}` as Hex;
    };
    const vZero = (sig: Hex): Hex => `0x${sig.slice(2, 130)}${(parseInt(sig.slice(130, 132), 16) - 27).toString(16).padStart(2, "0")}` as Hex;
    const outsider: Hex = `0x${"e9".repeat(32)}`;
    const urls = [await evaluator(keys[0]!), await evaluator(keys[1]!), await rogue(keys[2]!, highS), await rogue(keys[2]!, vZero), await evaluator(outsider)];
    const q = await collect<Verdict>(ep(urls), "/evaluate", body, 2, undefined, O);
    expect(q.signers.sort()).toEqual([privateKeyToAccount(keys[0]!).address, privateKeyToAccount(keys[1]!).address].sort());
    const err = (await collect(ep(urls), "/evaluate", body, 3, undefined, O).catch((e: unknown) => e)) as QuorumError;
    expect(err.refusals.map((r) => r.code)).toEqual(["NON_CANONICAL", "NON_CANONICAL", "NOT_A_MEMBER"]);
  });

  it("never mixes signatures over different digests, even when the agree key is narrower than the struct", async () => {
    const shifted = express();
    shifted.post("/evaluate", async (_req, res) => {
      // a member that signs the same outcome for another issuedAt
      const td = cardTypedData("Verdict", verdictsDomain(VERDICTS), { id: ID, specHash: jobCommitment(spec), deliverableHash: keccak256(toHex(GOOD)), outcome: 1, reason: 0, issuedAt: BigInt(T0 - 1) });
      const a = privateKeyToAccount(keys[1]!);
      res.json({ signature: await a.signTypedData(td as Parameters<typeof a.signTypedData>[0]), signer: a.address, typedData: cardTypedDataToJson(td) });
    });
    const urls = [await evaluator(keys[0]!), await listen(shifted)];
    const err = (await collect(ep(urls), "/evaluate", body, 2, (v: Verdict) => String(v.outcome), O).catch((e: unknown) => e)) as QuorumError;
    expect(err).toBeInstanceOf(QuorumError);
    expect(err.agreeing).toBe(1);
  });

  it("bounds what a signer can send: an oversized answer and an odd refusal code do not count as given", async () => {
    const big = express();
    big.post("/evaluate", (_req, res) => {
      res.json({ pad: "x".repeat(200_000) });
    });
    const odd = express();
    odd.post("/evaluate", (_req, res) => {
      res.status(422).json({ error: "<script>".repeat(50), message: "m".repeat(5_000) });
    });
    const err = (await collect(ep([await listen(big), await listen(odd)]), "/evaluate", body, 1, undefined, O).catch((e: unknown) => e)) as QuorumError;
    expect(err.refusals.map((r) => r.code)).toEqual(["BAD_RESPONSE", "HTTP_422"]);
    expect(err.refusals[1]!.message!.length).toBeLessThanOrEqual(200);
  });

  it("counts a signer once even if it answers on two URLs", async () => {
    const urls = [await evaluator(keys[0]!), await evaluator(keys[0]!)];
    await expect(collect(ep(urls), "/evaluate", body, 2, undefined, O)).rejects.toBeInstanceOf(QuorumError);
  });

  it("drops answers under another domain or of another type when the caller says which it expects", async () => {
    const urls = [await evaluator(keys[0]!)];
    const other = verdictsDomain("0x0000000000000000000000000000000000000001");
    const e1 = (await collect(ep(urls), "/evaluate", body, 1, undefined, { ...O, expect: { ...O.expect, domain: other } }).catch((e: unknown) => e)) as QuorumError;
    expect(e1.refusals[0]?.code).toBe("WRONG_DOMAIN");
    const e2 = (await collect(ep(urls), "/evaluate", body, 1, undefined, { ...O, expect: { ...O.expect, primaryType: "Ruling" } }).catch((e: unknown) => e)) as QuorumError;
    expect(e2.refusals[0]?.code).toBe("WRONG_TYPE");
    expect((await collect(ep(urls), "/evaluate", body, 1, undefined, O)).signers).toHaveLength(1);
  });

  it("reports a wrong token, a signer that does not answer in time and one that is not there", async () => {
    const url = await evaluator(keys[0]!);
    const silent = express();
    silent.post("/evaluate", () => {
      /* never answers */
    });
    const silentUrl = await listen(silent);
    const closed = await listen(express());
    servers.pop()!.close();
    const err = (await collect(ep([url, silentUrl, closed], "wrong-token-0123456789abcdef"), "/evaluate", body, 1, undefined, { ...O, timeoutMs: 300 }).catch((e: unknown) => e)) as QuorumError;
    expect(err).toBeInstanceOf(QuorumError);
    expect(err.refusals.map((r) => r.code)).toEqual(["UNAUTHORIZED", "TIMEOUT", "UNREACHABLE"]);
  });
});

import { cardTypedData, cardTypedDataFromJson, verdictsDomain } from "@casheth/shared";
import request from "supertest";
import { keccak256, recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { jobCommitment } from "../commitment.js";
import type { JudgePort } from "../evaluate.js";
import { FakeJudge, FakeSignerChain } from "../test/fakes.js";
import { createArbiterApp } from "./arbiter.js";
import { DecisionStore } from "./decisions.js";
import { createEvaluatorApp } from "./evaluator.js";

const T0 = 1_800_000_000;
const TOKEN = "judge-signer-auth-token-0123456789";
const account = privateKeyToAccount(`0x${"e1".repeat(32)}`);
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
const BAD = "too short";
const sellerKey = privateKeyToAccount(`0x${"5e".repeat(32)}`);
/** The receivable's seller signs what it delivered (`Delivery`, CardVerdicts domain). */
const deliverySig = (text: string, key = sellerKey, id: Hex = ID) =>
  key.signTypedData(cardTypedData("Delivery", verdictsDomain(VERDICTS), { id, deliverableHash: keccak256(toHex(text)) }) as Parameters<typeof key.signTypedData>[0]);
const SIG_GOOD = await deliverySig(GOOD);
const SIG_BAD = await deliverySig(BAD);
const receivable = (detailsCommitment: Hex = jobCommitment(spec)) => ({ seller: sellerKey.address as Address, buyer: "0x00000000000000000000000000000000000000b1" as Address, amount: 20_000_000n, state: 2, detailsCommitment });

function setup(role: "evaluator" | "arbiter", judge?: JudgePort, decisions = DecisionStore.open(":memory:")) {
  const chain = new FakeSignerChain();
  chain.receivables.set(ID, receivable());
  const logs: { line: string; fields?: Record<string, unknown> }[] = [];
  let ms = T0 * 1000;
  const deps = { account, authToken: TOKEN, receivables: chain, stack, decisions, now: () => ms, log: (line: string, fields?: Record<string, unknown>) => logs.push({ line, ...(fields ? { fields } : {}) }), ...(judge ? { judge } : {}) };
  const app = role === "evaluator" ? createEvaluatorApp(deps) : createArbiterApp({ ...deps, verdicts: chain });
  const post = (path: string, body: unknown) => request(app).post(path).set("Authorization", `Bearer ${TOKEN}`).send(body as object);
  return { app, chain, logs, post, advance: (s: number) => (ms += s * 1000) };
}

async function recovered(body: { typedData: unknown; signature: Hex }) {
  const td = cardTypedDataFromJson(body.typedData);
  return { td, signer: await recoverTypedDataAddress({ ...(td as Parameters<typeof recoverTypedDataAddress>[0]), signature: body.signature }) };
}

describe("POST /evaluate", () => {
  const body = (over: Record<string, unknown> = {}) => ({ receivableId: ID, spec, deliverable: GOOD, deliverySignature: SIG_GOOD, issuedAt: T0, ...over });

  it("recomputes the spec commitment, runs the checks itself and signs a Pass verdict", async () => {
    const h = setup("evaluator");
    const res = await h.post("/evaluate", body());
    expect(res.status).toBe(200);
    expect(res.body.verdict).toEqual({ id: ID, specHash: jobCommitment(spec), deliverableHash: keccak256(toHex(GOOD)), outcome: 1, reason: 0, issuedAt: String(T0) });
    expect(res.body.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(res.body).not.toHaveProperty("judge");
    const { td, signer } = await recovered(res.body);
    expect(signer).toBe(account.address);
    expect(td.primaryType).toBe("Verdict");
    expect(td.domain).toEqual(verdictsDomain(VERDICTS));
    expect(h.logs.at(-1)).toEqual({ line: "evaluator decision", fields: { id: ID, code: "SIGNED", outcome: 1 } });
  });

  it("signs a Fail verdict with reason 1 when a check fails, without asking the judge", async () => {
    const judge = new FakeJudge();
    const h = setup("evaluator", judge);
    const res = await h.post("/evaluate", body({ deliverable: BAD, deliverySignature: SIG_BAD }));
    expect(res.body.verdict).toMatchObject({ outcome: 2, reason: 1, deliverableHash: keccak256(toHex(BAD)) });
    expect(judge.calls).toBe(0);
  });

  it("asks its own judge when one is configured, and fails the work the judge fails", async () => {
    const judge = new FakeJudge({ pass: false, score: 20, reason: "padding" });
    const h = setup("evaluator", judge);
    const res = await h.post("/evaluate", body());
    expect(res.body.verdict).toMatchObject({ outcome: 2, reason: 1 });
    expect(res.body.judge).toEqual({ pass: false, score: 20, reason: "padding" });
    expect(judge.inputs[0]).toEqual({ brief: spec.brief, mustInclude: ["hedera"], deliverable: GOOD });
  });

  it("ignores any verdict the caller sends: unknown fields are refused", async () => {
    const h = setup("evaluator");
    expect((await h.post("/evaluate", body({ verdict: { outcome: 1 } }))).status).toBe(400);
    expect((await h.post("/evaluate", body({ spec: { ...spec, criteria: { ...spec.criteria, extra: 1 } } }))).status).toBe(400);
  });

  it("refuses a spec whose commitment is not the receivable's (SPEC_MISMATCH) and an unknown receivable", async () => {
    const h = setup("evaluator");
    const mismatch = await h.post("/evaluate", body({ spec: { ...spec, brief: "Something else entirely" } }));
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error).toBe("SPEC_MISMATCH");
    expect(mismatch.body).not.toHaveProperty("signature");
    const unknown = await h.post("/evaluate", body({ receivableId: keccak256(toHex("other")) }));
    expect(unknown.body.error).toBe("UNKNOWN_RECEIVABLE");
    expect(h.logs.at(-1)?.fields).toMatchObject({ code: "UNKNOWN_RECEIVABLE" });
  });

  it("judges only a deliverable its receivable's seller signed (DELIVERY_NOT_SIGNED otherwise), and never an empty one", async () => {
    const h = setup("evaluator");
    expect((await h.post("/evaluate", body({ deliverySignature: undefined }))).status).toBe(400);
    const stranger = privateKeyToAccount(`0x${"77".repeat(32)}`);
    for (const deliverySignature of [await deliverySig(GOOD, stranger), SIG_BAD, await deliverySig(GOOD, sellerKey, keccak256(toHex("other id"))), "0x1234"]) {
      const res = await h.post("/evaluate", body({ deliverySignature }));
      expect(res.status).toBe(422);
      expect(res.body.error).toBe("DELIVERY_NOT_SIGNED");
    }
    for (const empty of ["", "   \n"]) {
      const res = await h.post("/evaluate", body({ deliverable: empty, deliverySignature: await deliverySig(empty) }));
      expect(res.body.error).toBe("EMPTY_DELIVERABLE");
    }
  });

  it("refuses an issuedAt more than 300 s from its own clock (CLOCK_SKEW), either way", async () => {
    expect((await setup("evaluator").post("/evaluate", body({ issuedAt: T0 - 300 }))).status).toBe(200);
    expect((await setup("evaluator").post("/evaluate", body({ issuedAt: T0 + 301 }))).body.error).toBe("CLOCK_SKEW");
    expect((await setup("evaluator").post("/evaluate", body({ issuedAt: T0 - 301 }))).body.error).toBe("CLOCK_SKEW");
  });

  it("answers 503 when the chain or the judge cannot be reached, signing nothing", async () => {
    const h = setup("evaluator", {
      judge: async () => {
        throw new Error("anthropic 529");
      },
    });
    const j = await h.post("/evaluate", body());
    expect(j.status).toBe(503);
    expect(j.body.error).toBe("JUDGE_UNAVAILABLE");
    h.chain.fail = new Error("relay 502");
    expect((await h.post("/evaluate", body())).body.error).toBe("CHAIN_UNAVAILABLE");
  });

  it("decides once per receivable: an identical request re-signs the stored outcome for its own issuedAt, another deliverable is ALREADY_DECIDED", async () => {
    const judge = new FakeJudge();
    const h = setup("evaluator", judge);
    const first = await h.post("/evaluate", body());
    expect((await h.post("/evaluate", body())).body).toEqual(first.body); // same issuedAt: the same signed answer
    h.advance(3_600);
    judge.result = { pass: false, score: 1, reason: "would fail now" };
    const again = await h.post("/evaluate", body({ issuedAt: T0 + 3_600 }));
    expect(again.status).toBe(200);
    expect(again.body.verdict).toEqual({ ...first.body.verdict, issuedAt: String(T0 + 3_600) }); // the stored outcome, never re-judged
    expect(again.body.checks).toEqual(first.body.checks);
    expect(judge.calls).toBe(1);
    expect(h.logs.at(-1)?.fields).toMatchObject({ code: "REPEATED", outcome: 1 });
    const other = await h.post("/evaluate", body({ deliverable: BAD, deliverySignature: SIG_BAD, issuedAt: T0 + 3_600 }));
    expect(other.status).toBe(422);
    expect(other.body.error).toBe("ALREADY_DECIDED");
    expect(other.body).not.toHaveProperty("signature");
  });

  it("a late evaluator joins its peers' quorum: a repeat within the skew is re-signed, one outside it is still CLOCK_SKEW", async () => {
    const h = setup("evaluator");
    await h.post("/evaluate", body());
    h.advance(400);
    expect((await h.post("/evaluate", body())).body.error).toBe("CLOCK_SKEW");
    expect((await h.post("/evaluate", body({ issuedAt: T0 + 400 }))).body.verdict).toMatchObject({ outcome: 1, issuedAt: String(T0 + 400) });
  });

  it("concurrent first requests for one receivable share one judging run", async () => {
    let calls = 0;
    const judge: JudgePort = {
      judge: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return { pass: calls % 2 === 1, score: 50, reason: "x" };
      },
    };
    const h = setup("evaluator", judge);
    const answers = await Promise.all(Array.from({ length: 6 }, () => h.post("/evaluate", body())));
    expect(calls).toBe(1);
    expect(new Set(answers.map((a) => JSON.stringify(a.body))).size).toBe(1);
  });

  it("keeps its decisions across a restart (the same data file)", async () => {
    const decisions = DecisionStore.open(":memory:");
    const first = await setup("evaluator", undefined, decisions).post("/evaluate", body());
    const restarted = setup("evaluator", new FakeJudge({ pass: false, score: 1, reason: "changed its mind" }), decisions);
    expect((await restarted.post("/evaluate", body())).body).toEqual(first.body);
  });

  it("records nothing for a refusal: a corrected request is decided afresh", async () => {
    const h = setup("evaluator");
    expect((await h.post("/evaluate", body({ issuedAt: T0 + 400 }))).body.error).toBe("CLOCK_SKEW");
    expect((await h.post("/evaluate", body())).status).toBe(200);
  });

  it("needs its bearer token", async () => {
    const h = setup("evaluator");
    expect((await request(h.app).post("/evaluate").send(body())).status).toBe(401);
  });
});

describe("POST /rule", () => {
  const disputed = (over: Record<string, unknown> = {}) => ({
    specHash: jobCommitment(spec),
    deliverableHash: keccak256(toHex(GOOD)),
    outcome: 2,
    submittedAt: BigInt(T0 - 600),
    challenger: "0x1111111111111111111111111111111111111111" as Address,
    disputedAt: BigInt(T0 - 300),
    resolved: false,
    disputed: true,
    ...over,
  });
  const body = (over: Record<string, unknown> = {}) => ({ receivableId: ID, spec, deliverable: GOOD, deliverySignature: SIG_GOOD, ...over });

  it("re-evaluates an open dispute independently and signs a Ruling bound to its disputedAt", async () => {
    const h = setup("arbiter");
    h.chain.verdicts.set(ID, disputed());
    const res = await h.post("/rule", body());
    expect(res.status).toBe(200);
    expect(res.body.ruling).toEqual({ id: ID, outcome: 1, disputedAt: String(T0 - 300) });
    const { td, signer } = await recovered(res.body);
    expect(signer).toBe(account.address);
    expect(td.primaryType).toBe("Ruling");
    expect(td.domain).toEqual(verdictsDomain(VERDICTS));
    expect(h.logs.at(-1)).toEqual({ line: "arbiter decision", fields: { id: ID, code: "SIGNED", outcome: 1 } });
  });

  it("rules once per dispute: a repeat gets the same signed ruling, a later dispute (new disputedAt) is ruled afresh", async () => {
    const judge = new FakeJudge();
    const h = setup("arbiter", judge);
    h.chain.verdicts.set(ID, disputed());
    const first = await h.post("/rule", body());
    expect((await h.post("/rule", body())).body).toEqual(first.body);
    expect(judge.calls).toBe(1);
    judge.result = { pass: false, score: 1, reason: "no" };
    h.chain.verdicts.set(ID, disputed({ disputedAt: BigInt(T0 + 10) }));
    const later = await h.post("/rule", body());
    expect(later.body.ruling).toEqual({ id: ID, outcome: 2, disputedAt: String(T0 + 10) });
  });

  it("rules Fail when the work fails its checks or the judge", async () => {
    const h = setup("arbiter", new FakeJudge({ pass: false, score: 10, reason: "off topic" }));
    h.chain.verdicts.set(ID, disputed({ outcome: 1 }));
    const res = await h.post("/rule", body());
    expect(res.body.ruling.outcome).toBe(2);
    expect(res.body.judge).toMatchObject({ pass: false });
  });

  it("refuses when no dispute is open (none, resolved or timed out): NOT_DISPUTED", async () => {
    const h = setup("arbiter");
    expect((await h.post("/rule", body())).body.error).toBe("NOT_DISPUTED");
    h.chain.verdicts.set(ID, disputed({ disputed: false, resolved: true }));
    expect((await h.post("/rule", body())).body.error).toBe("NOT_DISPUTED");
  });

  it("refuses a deliverable other than the one the verdict was given on (DELIVERABLE_MISMATCH)", async () => {
    const h = setup("arbiter");
    h.chain.verdicts.set(ID, disputed());
    const edited = `${GOOD} (edited)`;
    const res = await h.post("/rule", body({ deliverable: edited, deliverySignature: await deliverySig(edited) }));
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("DELIVERABLE_MISMATCH");
  });

  it("rules only on a deliverable the seller signed, and never on an empty one", async () => {
    const h = setup("arbiter");
    h.chain.verdicts.set(ID, disputed());
    expect((await h.post("/rule", body({ deliverySignature: await deliverySig(GOOD, privateKeyToAccount(`0x${"77".repeat(32)}`)) }))).body.error).toBe("DELIVERY_NOT_SIGNED");
    h.chain.verdicts.set(ID, disputed({ deliverableHash: keccak256(toHex("")) }));
    expect((await h.post("/rule", body({ deliverable: "", deliverySignature: await deliverySig("") }))).body.error).toBe("EMPTY_DELIVERABLE");
  });

  it("refuses a spec whose commitment is not the receivable's", async () => {
    const h = setup("arbiter");
    h.chain.verdicts.set(ID, disputed());
    expect((await h.post("/rule", body({ spec: { ...spec, priceCents: 1_000 } }))).body.error).toBe("SPEC_MISMATCH");
  });
});

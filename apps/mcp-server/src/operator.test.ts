/** CredETH: the bridge's `POST /operator/events` (operator token, one record per event key). */
import request from "supertest";
import { describe, expect, it } from "vitest";
import { fakeOrchestrator, testApp } from "./test/fakes.js";

const TOKEN = "operator-secret";
const bridged = {
  type: "TreasuryTopUpBridged",
  key: `0x${"11".repeat(32)}:3`,
  ref: `0x${"ab".repeat(32)}`,
  amount: "2000000",
  reviewed: false,
  baseTx: `0x${"11".repeat(32)}`,
  baseExplorer: `https://sepolia.basescan.org/tx/0x${"11".repeat(32)}`,
  hederaRecipient: "0.0.5005",
  txId: "0.0.6006@1700000000.000000001",
  hashscan: "https://hashscan.io/testnet/transaction/0.0.6006@1700000000.000000001",
};

describe("POST /operator/events", () => {
  it("is disabled without MCP_OPERATOR_TOKEN", async () => {
    const { app } = await testApp();
    await request(app).post("/operator/events").set("Authorization", `Bearer ${TOKEN}`).send(bridged).expect(503);
  });

  it("refuses a missing or wrong token", async () => {
    const { app } = await testApp(fakeOrchestrator(), { operatorToken: TOKEN });
    await request(app).post("/operator/events").send(bridged).expect(401);
    await request(app).post("/operator/events").set("Authorization", "Bearer nope").send(bridged).expect(401);
  });

  it("records a bridged top-up once per key", async () => {
    const o = fakeOrchestrator();
    const { app } = await testApp(o, { operatorToken: TOKEN });
    const first = await request(app).post("/operator/events").set("Authorization", `Bearer ${TOKEN}`).send(bridged).expect(201);
    expect(first.body.duplicate).toBe(false);
    expect(first.body.event).toMatchObject({ type: "TreasuryTopUpBridged", key: bridged.key, amount: "2000000", txId: bridged.txId });
    const again = await request(app).post("/operator/events").set("Authorization", `Bearer ${TOKEN}`).send(bridged).expect(200);
    expect(again.body.duplicate).toBe(true);
    expect(again.body.event.seq).toBe(first.body.event.seq);
    expect(o.events.list().filter((e) => e.type === "TreasuryTopUpBridged")).toHaveLength(1);
  });

  it("records approvals and cancellations of reviewed top-ups", async () => {
    const { app } = await testApp(fakeOrchestrator(), { operatorToken: TOKEN });
    const res = await request(app)
      .post("/operator/events")
      .set("Authorization", `Bearer ${TOKEN}`)
      .send({ type: "TreasuryTopUpApproved", key: "approve:7", bloxTxId: "7", baseTx: bridged.baseTx, baseExplorer: bridged.baseExplorer })
      .expect(201);
    expect(res.body.event).toMatchObject({ type: "TreasuryTopUpApproved", bloxTxId: "7" });
  });

  it("rejects other event types and malformed bodies", async () => {
    const { app } = await testApp(fakeOrchestrator(), { operatorToken: TOKEN });
    const auth = { Authorization: `Bearer ${TOKEN}` };
    await request(app).post("/operator/events").set(auth).send({ ...bridged, type: "OfficerDecision" }).expect(400);
    await request(app).post("/operator/events").set(auth).send({ ...bridged, amount: "-1" }).expect(400);
    await request(app).post("/operator/events").set(auth).send({ ...bridged, ref: "0x12" }).expect(400);
  });
});

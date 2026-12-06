import { cardTypedData, cardTypedDataToJson, holdAttestorDomain } from "@credeth/shared";
import { getAddress, keccak256, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { QuorumError } from "../signers/client.js";
import { liveQuorums, type SignerSetView } from "./signers.js";

const HOLDS: Address = getAddress("0x00000000000000000000000000000000000a0001");
const keys = [1, 2, 3].map((n) => privateKeyToAccount(`0x${n.toString(16).padStart(64, "0")}`));
const domain = holdAttestorDomain(HOLDS);
const id = keccak256(toHex("r1"));
const message = { id, holdHash: keccak256(toHex("pi_1")), issuedAt: 1_800_000_000n };

/** Each URL is one signer that signs the same VoidHold and adds `checks` to its answer. */
function signers(accounts = keys): typeof fetch {
  return (async (input: string | URL | Request) => {
    const i = Number(/s(\d)/.exec(String(input))![1]);
    const account = accounts[i]!;
    const td = cardTypedData("VoidHold", domain, message);
    const signature = await account.signTypedData(td as never);
    return new Response(JSON.stringify({ voidHold: { ...message, issuedAt: message.issuedAt.toString() }, signature, signer: account.address, typedData: cardTypedDataToJson(td), checks: [{ name: `c${i}`, ok: true }] }));
  }) as typeof fetch;
}

const endpoints = [0, 1, 2].map((i) => ({ url: `http://s${i}`, token: "t".repeat(24) }));

describe("liveQuorums", () => {
  it("reads the set once, collects exactly the threshold and returns each chosen signer's whole answer", async () => {
    let reads = 0;
    const q = liveQuorums({
      endpoints: { attestors: endpoints, evaluators: [], arbiters: [] },
      sets: { attestors: HOLDS, evaluators: HOLDS, arbiters: HOLDS },
      read: async () => {
        reads++;
        return { members: keys.map((k) => k.address), threshold: 2 };
      },
      fetch: signers(),
    });
    const out = await q.collect("attestors", "/attest/void", { paymentIntentId: "pi_1" }, { primaryType: "VoidHold", domain });
    await q.collect("attestors", "/attest/void", { paymentIntentId: "pi_1" }, { primaryType: "VoidHold", domain });
    expect(reads).toBe(1);
    expect(out.signatures).toHaveLength(2);
    expect(out.bodies.map((b) => (b.signer as string).toLowerCase())).toEqual(out.signers.map((s) => s.toLowerCase()));
    expect(out.bodies[0]!.checks).toBeDefined();
  });

  it("reads the set again after a signer answered as a non-member", async () => {
    const views: SignerSetView[] = [
      { members: [keys[0]!.address], threshold: 2 },
      { members: keys.map((k) => k.address), threshold: 2 },
    ];
    let reads = 0;
    const q = liveQuorums({
      endpoints: { attestors: endpoints, evaluators: [], arbiters: [] },
      sets: { attestors: HOLDS, evaluators: HOLDS, arbiters: HOLDS },
      read: async () => views[Math.min(reads++, 1)]!,
      fetch: signers(),
    });
    await expect(q.collect("attestors", "/attest/void", {}, { primaryType: "VoidHold", domain })).rejects.toBeInstanceOf(QuorumError);
    expect(reads).toBe(2);
    expect((await q.collect("attestors", "/attest/void", {}, { primaryType: "VoidHold", domain })).signatures).toHaveLength(2);
  });

  it("starts from the sets read at start-up, and refresh reads again", async () => {
    let reads = 0;
    const q = liveQuorums({
      endpoints: { attestors: endpoints, evaluators: [], arbiters: [] },
      sets: { attestors: HOLDS, evaluators: HOLDS, arbiters: HOLDS },
      initial: { attestors: { members: keys.map((k) => k.address), threshold: 3 } },
      read: async () => {
        reads++;
        return { members: keys.map((k) => k.address), threshold: 1 };
      },
      fetch: signers(),
    });
    expect(await q.set("attestors")).toEqual({ members: keys.map((k) => k.address), threshold: 3 });
    await q.refresh("attestors");
    expect((await q.set("attestors")).threshold).toBe(1);
    expect(reads).toBe(1);
  });
});

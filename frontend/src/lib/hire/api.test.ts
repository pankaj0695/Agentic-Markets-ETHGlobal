import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptJob, CardApiError, CARD_URL, createJob, disputeJob, getAudit, getJob, getStack, listAgents, rejectJob } from "./api";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

function stub(res: Response) {
  const f = vi.fn(async () => res);
  vi.stubGlobal("fetch", f);
  return f;
}

describe("hire api", () => {
  it("defaults to the hosted card service", () => {
    expect(CARD_URL).toBe("https://card.34-100-202-7.sslip.io");
  });

  it("lists agents", async () => {
    const agents = [{ id: "a", name: "A", description: "d", priceCents: 1000, maxDurationSec: 60, maxTipCentsLimit: 300 }];
    const f = stub(json(200, agents));
    expect(await listAgents()).toEqual(agents);
    expect(f).toHaveBeenCalledWith(`${CARD_URL}/agents`, expect.anything());
  });

  it("creates a job with a JSON body", async () => {
    const f = stub(json(201, { jobId: "job_1", token: "t", checkoutUrl: "https://pay" }));
    const out = await createJob({ agentId: "a", brief: "write something", maxTipCents: 100 });
    expect(out.checkoutUrl).toBe("https://pay");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${CARD_URL}/jobs`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ agentId: "a", brief: "write something", maxTipCents: 100 });
  });

  it("gets a job with the bearer token", async () => {
    const f = stub(json(200, { id: "job_1", state: "held" }));
    await getJob("job_1", "tok");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${CARD_URL}/jobs/job_1`);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it("accepts a job with a rating", async () => {
    const f = stub(json(200, { id: "job_1", state: "accepted" }));
    await acceptJob("job_1", "tok", 4);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${CARD_URL}/jobs/job_1/accept`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ rating: 4 });
  });

  it("maps a non-2xx response to an Error with code and message", async () => {
    stub(json(400, { error: "BAD_BRIEF", message: "brief must be 10..2000 characters" }));
    await expect(createJob({ agentId: "a", brief: "x", maxTipCents: 0 })).rejects.toMatchObject({
      message: "brief must be 10..2000 characters",
      code: "BAD_BRIEF",
      status: 400,
    });
  });

  it("copes with an error body that is not JSON", async () => {
    stub(new Response("oops", { status: 502 }));
    await expect(listAgents()).rejects.toMatchObject({ code: "HTTP_502", status: 502 });
  });

  it("copes with an error body without a message", async () => {
    stub(json(500, { error: "INTERNAL" }));
    await expect(getJob("j", "t")).rejects.toMatchObject({ code: "INTERNAL", message: "Request failed (500)" });
  });
});

describe("governed endpoints", () => {
  it("disputes with the bearer token and POST", async () => {
    const f = stub(json(200, { id: "job_1", state: "passed" }));
    await disputeJob("job_1", "tok");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${CARD_URL}/jobs/job_1/dispute`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it.each([
    [409, "ALREADY_DISPUTED", "already_disputed", /already/i],
    [409, "DISPUTE_WINDOW_CLOSED", "window_closed", /closed/i],
    [503, "DISPUTE_UNAVAILABLE", "unavailable", /try again/i],
    [404, "NOT_GOVERNED", "not_governed", /not available/i],
  ])("maps %s %s to a typed dispute error", async (status, code, kind, words) => {
    stub(json(status, { error: code, message: "server text" }));
    const err = await disputeJob("job_1", "tok").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CardApiError);
    expect(err).toMatchObject({ kind, code, status });
    expect((err as Error).message).toMatch(words);
  });

  it("keeps the server's message for any other dispute failure", async () => {
    stub(json(401, { error: "UNAUTHORIZED", message: "bad token" }));
    await expect(disputeJob("job_1", "tok")).rejects.toMatchObject({ kind: "other", message: "bad token", status: 401 });
  });

  it("rejects with the bearer token, POST and an empty body", async () => {
    const f = stub(json(200, { id: "job_1", state: "released" }));
    expect((await rejectJob("job_1", "tok")).state).toBe("released");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${CARD_URL}/jobs/job_1/reject`);
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it.each([
    [409, "BAD_STATE", "bad_state", /no longer waiting for your decision/i],
    [404, "NOT_FOUND", "not_found", /could not be found/i],
  ])("maps %s %s to a typed reject error", async (status, code, kind, words) => {
    stub(json(status, { error: code, message: "server text" }));
    const err = await rejectJob("job_1", "tok").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CardApiError);
    expect(err).toMatchObject({ kind, code, status });
    expect((err as Error).message).toMatch(words);
  });

  it("keeps the server's message for any other reject failure", async () => {
    stub(json(401, { error: "UNAUTHORIZED", message: "bad token" }));
    await expect(rejectJob("job_1", "tok")).rejects.toMatchObject({ kind: "other", message: "bad token", status: 401 });
  });

  it("reads the public audit view without a token", async () => {
    const f = stub(json(200, { id: "job_1", state: "settled", history: [] }));
    expect((await getAudit("job_1")).state).toBe("settled");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${CARD_URL}/audit/jobs/job_1`);
    expect((init.headers as Record<string, string> | undefined)?.authorization).toBeUndefined();
  });

  it("reads the stack, and returns null on 404 because the service is not governed", async () => {
    stub(json(200, { chainId: 296, verdictRegistry: "0xabc" }));
    expect(await getStack()).toMatchObject({ verdictRegistry: "0xabc" });
    stub(json(404, { error: "NOT_GOVERNED", message: "no" }));
    expect(await getStack()).toBeNull();
    stub(json(500, { error: "INTERNAL" }));
    await expect(getStack()).rejects.toMatchObject({ status: 500 });
  });
});

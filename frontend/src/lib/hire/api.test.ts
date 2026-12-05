import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptJob, CARD_URL, createJob, getJob, listAgents } from "./api";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

function stub(res: Response) {
  const f = vi.fn(async () => res);
  vi.stubGlobal("fetch", f);
  return f;
}

describe("hire api", () => {
  it("defaults to the local card service", () => {
    expect(CARD_URL).toBe("http://localhost:4050");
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

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicJob } from "@/lib/hire/api";
import { JobStatus, type JobStatusDeps } from "./JobStatus";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const base: PublicJob = {
  id: "job_1",
  agentId: "writer",
  state: "financed",
  priceCents: 1250,
  maxTipCents: 250,
  createdAt: 1_800_000_000,
  history: [
    { event: "created", at: 1 },
    { event: "holdConfirmed", at: 2 },
    { event: "financed", at: 3 },
  ],
};

const passed: PublicJob = {
  ...base,
  state: "passed",
  history: [...base.history, { event: "delivered", at: 4 }, { event: "evaluatedPass", at: 5 }],
  evaluation: { verdict: "pass", checks: [{ name: "length", ok: true, detail: "120 words" }, { name: "sources", ok: true, detail: "2 links" }] },
  deliverable: { text: "Hello <b>world</b>\nSecond line" },
};

function deps(job: PublicJob | (() => PublicJob), over: Partial<JobStatusDeps> = {}): JobStatusDeps {
  return {
    get: vi.fn(async () => (typeof job === "function" ? job() : job)),
    accept: vi.fn(async () => ({ ...passed, state: "accepted" as const })),
    intervalMs: 3000,
    ...over,
  };
}

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.useRealTimers());

describe("JobStatus", () => {
  it("shows an explanation, not a crash, when there is no token", async () => {
    const d = deps(base);
    render(<JobStatus jobId="job_1" deps={d} />);
    expect(await screen.findByText(/link is missing its access token/i)).toBeInTheDocument();
    expect(d.get).not.toHaveBeenCalled();
  });

  it("falls back to the token in sessionStorage", async () => {
    sessionStorage.setItem("hire:job_1", JSON.stringify({ jobId: "job_1", token: "stored" }));
    const d = deps(base);
    render(<JobStatus jobId="job_1" deps={d} />);
    expect(await screen.findByText("Agent is working")).toBeInTheDocument();
    expect(d.get).toHaveBeenCalledWith("job_1", "stored");
  });

  it("renders a financed job with steps in a polite live region", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps(base)} />);
    const live = await screen.findByText("Agent is working");
    expect(live.closest("[aria-live='polite']")).not.toBeNull();
    const steps = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(steps.some((t) => /Card hold placed/.test(t!))).toBe(true);
    expect(screen.getByText(/nothing is charged unless/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /accept and pay/i })).not.toBeInTheDocument();
  });

  it("treats requested as a normal waiting state", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...base, state: "requested", history: [{ event: "created", at: 1 }] })} />);
    expect(await screen.findByText("Waiting for card confirmation")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a passed job with the deliverable as plain text and checks, and accepts with a rating", async () => {
    const user = userEvent.setup();
    const d = deps(passed);
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    const text = await screen.findByTestId("deliverable");
    expect(text.textContent).toBe("Hello <b>world</b>\nSecond line");
    expect(text.querySelector("b")).toBeNull();
    expect(screen.getByText(/120 words/)).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "4 stars" }));
    await user.click(screen.getByRole("button", { name: /accept and pay/i }));
    expect(d.accept).toHaveBeenCalledWith("job_1", "tok", 4);
    expect(await screen.findByText("Finalising payment")).toBeInTheDocument();
  });

  it("lets the rating be set from the keyboard", async () => {
    const user = userEvent.setup();
    const d = deps(passed);
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    await screen.findByTestId("deliverable");
    await user.tab();
    const first = screen.getByRole("radio", { name: "1 star" });
    first.focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getByRole("radio", { name: "3 stars" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: /accept and pay/i }));
    expect(d.accept).toHaveBeenCalledWith("job_1", "tok", 3);
  });

  it("accepts without a rating when none is chosen", async () => {
    const user = userEvent.setup();
    const d = deps(passed);
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    await user.click(await screen.findByRole("button", { name: /accept and pay/i }));
    expect(d.accept).toHaveBeenCalledWith("job_1", "tok", null);
  });

  it("shows an accept error in an alert", async () => {
    const user = userEvent.setup();
    const d = deps(passed, { accept: vi.fn(async () => { throw new Error("too late"); }) });
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    await user.click(await screen.findByRole("button", { name: /accept and pay/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("too late");
  });

  it("shows the amount charged and the tip once settled", async () => {
    const settled: PublicJob = { ...passed, state: "settled", capturedCents: 1450, rating: 5 };
    render(<JobStatus jobId="job_1" token="tok" deps={deps(settled)} />);
    expect(await screen.findByText("Paid")).toBeInTheDocument();
    expect(screen.getByTestId("charged")).toHaveTextContent("$14.50");
    expect(screen.getByTestId("charged")).toHaveTextContent(/tip \$2\.00/i);
  });

  it("says the hold was released and nothing was charged for a failed job", async () => {
    const failed: PublicJob = { ...base, state: "failed", failure: "deadline passed" };
    render(<JobStatus jobId="job_1" token="tok" deps={deps(failed)} />);
    expect(await screen.findByText("Work was not delivered")).toBeInTheDocument();
    expect(screen.getByText(/hold was released and nothing was charged/i)).toBeInTheDocument();
  });

  it("says nothing was charged for released, covered and cancelled jobs", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...base, state: "covered" })} />);
    expect(await screen.findByText(/nothing was charged/i)).toBeInTheDocument();
  });

  it("reports a failed load in an alert", async () => {
    render(<JobStatus jobId="job_1" token="bad" deps={deps(base, { get: vi.fn(async () => { throw new Error("missing or invalid token"); }) })} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("missing or invalid token");
  });

  it("polls every 3 seconds until a terminal state, then stops", async () => {
    vi.useFakeTimers();
    let state: PublicJob["state"] = "financed";
    const d = deps(() => ({ ...base, state }));
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(d.get).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(d.get).toHaveBeenCalledTimes(2);
    state = "settled";
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(d.get).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
    expect(d.get).toHaveBeenCalledTimes(3);
  });
});

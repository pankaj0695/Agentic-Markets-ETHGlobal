import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keccak256, toHex } from "viem";
import { CardApiError, type PublicJob } from "@/lib/hire/api";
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
  deliverable: { preview: "Hello <b>world</b>\nSecond…", hash: keccak256(toHex("Hello <b>world</b>\nSecond line")), chars: 29, unlocked: false },
};

function deps(job: PublicJob | (() => PublicJob), over: Partial<JobStatusDeps> = {}): JobStatusDeps {
  return {
    get: vi.fn(async () => (typeof job === "function" ? job() : job)),
    accept: vi.fn(async () => ({ ...passed, state: "accepted" as const })),
    dispute: vi.fn(async () => passed),
    reject: vi.fn(async () => passed),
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

  it("saves a token from the address to sessionStorage, then removes it from the address bar", async () => {
    window.history.replaceState(null, "", "/hire/job_1?token=tok&ref=mail#top");
    const replace = vi.spyOn(window.history, "replaceState");
    const d = deps(base);
    const { unmount } = render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    expect(await screen.findByText("Agent is working")).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem("hire:job_1")!)).toEqual({ jobId: "job_1", token: "tok" });
    expect(window.location.pathname).toBe("/hire/job_1");
    expect(window.location.search).toBe("?ref=mail");
    expect(window.location.hash).toBe("#top");
    expect(replace).toHaveBeenCalledTimes(1);
    unmount();
    replace.mockRestore();

    // A reload has no token in the address: the saved one is used.
    const again = deps(base);
    render(<JobStatus jobId="job_1" deps={again} />);
    expect(await screen.findByText("Agent is working")).toBeInTheDocument();
    expect(again.get).toHaveBeenCalledWith("job_1", "tok");
    window.history.replaceState(null, "", "/");
  });

  it("keeps the token in the address when it cannot be saved, so a reload still works", async () => {
    window.history.replaceState(null, "", "/hire/job_1?token=tok");
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage disabled");
    });
    render(<JobStatus jobId="job_1" token="tok" deps={deps(base)} />);
    expect(await screen.findByText("Agent is working")).toBeInTheDocument();
    expect(window.location.search).toBe("?token=tok");
    setItem.mockRestore();
    window.history.replaceState(null, "", "/");
  });

  it("renders a financed job with steps in a polite live region", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps(base)} />);
    const live = await screen.findByText("Agent is working");
    expect(live.closest("[aria-live='polite']")).not.toBeNull();
    const steps = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(steps.some((t) => /Card hold placed/.test(t!))).toBe(true);
    expect(screen.getByText(/nothing is charged unless/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /accept, pay/i })).not.toBeInTheDocument();
  });

  it("treats requested as a normal waiting state", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...base, state: "requested", history: [{ event: "created", at: 1 }] })} />);
    expect(await screen.findByText("Waiting for card confirmation")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a passed job's preview as plain text, locked, with checks, and accepts with a rating", async () => {
    const user = userEvent.setup();
    const d = deps(passed);
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    const text = await screen.findByTestId("preview");
    expect(text.textContent).toBe("Hello <b>world</b>\nSecond…");
    expect(text.querySelector("b")).toBeNull();
    expect(screen.queryByTestId("deliverable")).not.toBeInTheDocument();
    expect(screen.getByTestId("locked")).toHaveTextContent(/full work \(29 characters\) unlocks when your card is charged/i);
    expect(screen.getByText(/120 words/)).toBeInTheDocument();

    expect(screen.getByTestId("charge")).toHaveTextContent("$12.50");
    await user.click(screen.getByRole("radio", { name: "4 stars" }));
    expect(screen.getByTestId("charge")).toHaveTextContent("$13.75");
    expect(screen.getByRole("button", { name: /accept, pay \$13\.75/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /accept, pay/i }));
    expect(d.accept).toHaveBeenCalledWith("job_1", "tok", 4);
    expect(await screen.findByText("Charging your card")).toBeInTheDocument();
  });

  it("says the rating sets the tip and updates the charge for 5 and 2 stars", async () => {
    const user = userEvent.setup();
    render(<JobStatus jobId="job_1" token="tok" deps={deps(passed)} />);
    await screen.findByTestId("preview");
    expect(screen.getByText(/your rating sets the tip/i)).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "5 stars" }));
    expect(screen.getByTestId("charge")).toHaveTextContent("$15.00");
    await user.click(screen.getByRole("radio", { name: "2 stars" }));
    expect(screen.getByTestId("charge")).toHaveTextContent("$12.50");
  });

  it("shows the automatic acceptance deadline", async () => {
    const acceptBy = 1_800_086_400;
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...passed, acceptBy })} />);
    const note = await screen.findByTestId("auto-accept");
    expect(note).toHaveTextContent(new Date(acceptBy * 1000).toLocaleString());
    expect(note).toHaveTextContent(/accepted automatically/i);
    expect(note).toHaveTextContent(/no tip/i);
  });

  it("lets the rating be set from the keyboard", async () => {
    const user = userEvent.setup();
    const d = deps(passed);
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    await screen.findByTestId("preview");
    await user.tab();
    const first = screen.getByRole("radio", { name: "1 star" });
    first.focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getByRole("radio", { name: "3 stars" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: /accept, pay/i }));
    expect(d.accept).toHaveBeenCalledWith("job_1", "tok", 3);
  });

  it("accepts without a rating when none is chosen", async () => {
    const user = userEvent.setup();
    const d = deps(passed);
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    await user.click(await screen.findByRole("button", { name: /accept, pay/i }));
    expect(d.accept).toHaveBeenCalledWith("job_1", "tok", null);
  });

  it("shows an accept error in an alert", async () => {
    const user = userEvent.setup();
    const d = deps(passed, { accept: vi.fn(async () => { throw new Error("too late"); }) });
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    await user.click(await screen.findByRole("button", { name: /accept, pay/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("too late");
  });

  it("shows the amount charged and the tip once settled", async () => {
    const settled: PublicJob = { ...passed, state: "settled", capturedCents: 1450, rating: 5 };
    render(<JobStatus jobId="job_1" token="tok" deps={deps(settled)} />);
    expect(await screen.findByText("Paid")).toBeInTheDocument();
    expect(screen.getByTestId("charged")).toHaveTextContent("$14.50");
    expect(screen.getByTestId("charged")).toHaveTextContent(/tip \$2\.00/i);
  });

  it("says the hold is being released for a failed job with no failure code", async () => {
    const failed: PublicJob = { ...base, state: "failed" };
    render(<JobStatus jobId="job_1" token="tok" deps={deps(failed)} />);
    expect(await screen.findByText("Job stopped, nothing charged")).toBeInTheDocument();
    expect(screen.getByText(/hold is being released and nothing is charged/i)).toBeInTheDocument();
  });

  it("words a known failure code for the customer", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...base, state: "failed", failure: "DEADLINE_PASSED" })} />);
    expect(await screen.findByTestId("failure")).toHaveTextContent("The agent did not deliver in time. Your hold was released and you were not charged.");
  });

  it("shows a generic sentence and the raw code for an unknown failure code", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...base, state: "cancelled", failure: "SOMETHING_NEW" })} />);
    const p = await screen.findByTestId("failure");
    expect(p).toHaveTextContent("This job could not be completed. You were not charged.");
    expect(p).toHaveTextContent("(SOMETHING_NEW)");
  });

  it.each(["released", "covered", "cancelled"] as const)("says nothing was charged for a %s job", async (state) => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...base, state, history: [{ event: "created", at: 1 }] })} />);
    expect(await screen.findByText(/your card was not charged/i)).toBeInTheDocument();
  });

  it("keeps a funded released job open until the lenders are covered", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...base, state: "released", failure: "CUSTOMER_REJECTED" })} />);
    expect(await screen.findByText(/stake is now repaying the lenders/i)).toBeInTheDocument();
  });

  it("counts down to the agent's deadline while it works", async () => {
    const deadline = Math.floor(Date.now() / 1000) + 2 * 3600 + 5 * 60 + 30;
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...base, deadline })} />);
    expect(await screen.findByTestId("deadline")).toHaveTextContent(/due in 2 h 5 min/i);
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

describe("JobStatus polling", () => {
  it("stops polling after a 401", async () => {
    vi.useFakeTimers();
    const d = deps(base, { get: vi.fn(async () => { throw new CardApiError("UNAUTHORIZED", "bad token", 401); }) });
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(d.get).toHaveBeenCalledTimes(1);
  });

  it("stops polling on unmount", async () => {
    vi.useFakeTimers();
    const d = deps(base);
    const { unmount } = render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(d.get).toHaveBeenCalledTimes(1);
  });

  it("backs off after errors (3s, 6s, 12s, capped at 30s) and resets after a success", async () => {
    vi.useFakeTimers();
    let fail = true;
    const get = vi.fn(async () => {
      if (fail) throw new Error("blip");
      return base;
    });
    render(<JobStatus jobId="job_1" token="tok" deps={deps(base, { get })} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(5999); });
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(get).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(get).toHaveBeenCalledTimes(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(24_000); });
    expect(get).toHaveBeenCalledTimes(5);
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(get).toHaveBeenCalledTimes(5);
    fail = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(get).toHaveBeenCalledTimes(6);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(get).toHaveBeenCalledTimes(7);
  });

  it("ignores a poll that started before the accept resolved", async () => {
    const user = userEvent.setup();
    let release!: (j: PublicJob) => void;
    let calls = 0;
    const get = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return passed;
      return new Promise<PublicJob>((r) => { release = r; });
    });
    const d = deps(passed, { get, intervalMs: 5 });
    render(<JobStatus jobId="job_1" token="tok" deps={d} />);
    const button = await screen.findByRole("button", { name: /accept, pay/i });
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await user.click(button);
    expect(await screen.findByText("Charging your card")).toBeInTheDocument();
    await act(async () => { release(passed); });
    expect(screen.getByText("Charging your card")).toBeInTheDocument();
    expect(screen.queryByText("Ready for your review")).not.toBeInTheDocument();
  });

  it("pay to unlock: once charged, shows the full work and checks it against the hash committed at delivery", async () => {
    const text = "Hello <b>world</b>\nSecond line";
    const settled: PublicJob = { ...passed, state: "settled", capturedCents: 1250, deliverable: { ...passed.deliverable!, unlocked: true, text } };
    render(<JobStatus jobId="job_1" token="tok" deps={deps(settled)} />);
    expect((await screen.findByTestId("deliverable")).textContent).toBe(text);
    expect(screen.getByTestId("hash-check")).toHaveTextContent(/matches the fingerprint the agent committed/i);
    expect(screen.queryByTestId("locked")).not.toBeInTheDocument();
  });

  it("pay to unlock: warns when the unlocked text does not match the committed hash", async () => {
    const swapped: PublicJob = { ...passed, state: "settled", capturedCents: 1250, deliverable: { ...passed.deliverable!, unlocked: true, text: "something else" } };
    render(<JobStatus jobId="job_1" token="tok" deps={deps(swapped)} />);
    expect(await screen.findByTestId("hash-check")).toHaveTextContent(/does not match/i);
  });

  it("a rejected job keeps the work locked, and the reject box shows the card's record", async () => {
    const rejected: PublicJob = { ...passed, state: "covered", failure: "CUSTOMER_REJECTED", rejected: { at: 6 } };
    const { unmount } = render(<JobStatus jobId="job_1" token="tok" deps={deps(rejected)} />);
    expect(await screen.findByTestId("locked")).toHaveTextContent(/you rejected this job, so the full work .* stays locked/i);
    unmount();
    const withRecord: PublicJob = { ...passed, evaluation: undefined, customerRecord: { decided: 3, accepted: 2, rejected: 1, chargebacks: 0 } };
    render(<JobStatus jobId="job_1" token="tok" deps={deps(withRecord)} />);
    expect(await screen.findByTestId("card-record")).toHaveTextContent("Your card so far: 2 accepted, 1 rejected.");
  });
});

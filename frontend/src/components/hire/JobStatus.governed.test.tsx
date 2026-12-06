import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DisputeError, RejectError, type PublicJob } from "@/lib/hire/api";
import * as fixtures from "./governedFixtures";
import { coveredJob, disputedJob, pendingJob, settledJob } from "./governedFixtures";
import { JobStatus, type JobStatusDeps } from "./JobStatus";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const FINAL_AT = pendingJob.verdict!.finalAt;

function deps(job: PublicJob, over: Partial<JobStatusDeps> = {}): JobStatusDeps {
  return {
    get: vi.fn(async () => job),
    accept: vi.fn(async () => ({ ...job, state: "accepted" as const })),
    dispute: vi.fn(async () => disputedJob),
    reject: vi.fn(async () => fixtures.foRejectedJob),
    intervalMs: 3000,
    ...over,
  };
}

/** The dispute window is open: 10 minutes before the verdict is final. */
const windowOpen = () => vi.useFakeTimers({ toFake: ["Date"], now: new Date((FINAL_AT - 600) * 1000) });

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.useRealTimers());

describe("JobStatus, governed mode", () => {
  it("shows who checked a passed and settled job, and links to the public record", async () => {
    render(<JobStatus jobId={settledJob.id} token="tok" deps={deps(settledJob)} />);
    const block = await screen.findByRole("region", { name: /who checked this/i });
    expect(block).toHaveTextContent(/lenders repaid \$4\.023671/i);
    const pub = screen.getByRole("link", { name: /public record of this job/i }) as HTMLAnchorElement;
    expect(pub.getAttribute("href")).toBe(`/audit/${settledJob.id}`);
    expect(screen.queryByRole("button", { name: /dispute/i })).not.toBeInTheDocument();
  });

  it("shows a failed and covered job", async () => {
    render(<JobStatus jobId={coveredJob.id} token="tok" deps={deps(coveredJob)} />);
    expect(await screen.findByText(/the lenders were covered from the operator's stake/i)).toBeInTheDocument();
    expect(screen.getByText(/card hold voided/i)).toBeInTheDocument();
    expect(screen.getByTestId("failure")).toHaveTextContent(/not charged/i);
  });

  it("shows nothing extra for a non-governed job", async () => {
    const plain: PublicJob = { ...settledJob, attestation: undefined, verdict: undefined, settlement: undefined };
    render(<JobStatus jobId="job_1" token="tok" deps={deps(plain)} />);
    await screen.findByText("Paid");
    expect(screen.queryByRole("region", { name: /who checked this/i })).not.toBeInTheDocument();
    // Every job has a public record, governed or not.
    expect(screen.getByRole("link", { name: /public record/i })).toHaveAttribute("href", "/audit/job_1");
    expect(screen.queryByRole("button", { name: /dispute/i })).not.toBeInTheDocument();
  });

  it("shows a dispute, and disables Accept with the reason while it is open", async () => {
    windowOpen();
    render(<JobStatus jobId="job_1" token="tok" deps={deps(disputedJob)} />);
    expect(await screen.findByText(/you disputed this result/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /accept and pay/i })).toBeDisabled();
    expect(screen.getByText(/while the dispute is open you cannot accept/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /dispute this result/i })).not.toBeInTheDocument();
  });

  describe("the dispute button", () => {
    it("shows on a passed job inside its dispute window with no dispute", async () => {
      windowOpen();
      render(<JobStatus jobId="job_1" token="tok" deps={deps(pendingJob)} />);
      expect(await screen.findByRole("button", { name: /dispute this result/i })).toBeEnabled();
      expect(screen.getByRole("button", { name: /accept and pay/i })).toBeEnabled();
    });

    it("is hidden once the verdict is final", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date((FINAL_AT + 5) * 1000) });
      render(<JobStatus jobId="job_1" token="tok" deps={deps(pendingJob)} />);
      await screen.findByRole("button", { name: /accept and pay/i });
      expect(screen.queryByRole("button", { name: /dispute this result/i })).not.toBeInTheDocument();
    });

    it("is hidden on a job that is not passed or has no verdict", async () => {
      windowOpen();
      const { unmount } = render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...pendingJob, state: "accepted" })} />);
      await screen.findByText("Charging your card");
      expect(screen.queryByRole("button", { name: /dispute this result/i })).not.toBeInTheDocument();
      unmount();
      render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...pendingJob, verdict: undefined })} />);
      await screen.findByRole("button", { name: /accept and pay/i });
      expect(screen.queryByRole("button", { name: /dispute this result/i })).not.toBeInTheDocument();
    });

    it("asks once, explains, then calls dispute with the token and shows the refreshed job", async () => {
      windowOpen();
      const user = userEvent.setup();
      const d = deps(pendingJob);
      render(<JobStatus jobId="job_1" token="tok" deps={d} />);
      await user.click(await screen.findByRole("button", { name: /dispute this result/i }));
      expect(d.dispute).not.toHaveBeenCalled();
      expect(screen.getByText(/independent arbiters re-check the work/i)).toBeInTheDocument();
      expect(screen.getByText(/charge waits until they rule/i)).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /yes, dispute/i }));
      expect(d.dispute).toHaveBeenCalledWith("job_1", "tok");
      expect(await screen.findByText(/you disputed this result/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /accept and pay/i })).toBeDisabled();
      expect(screen.queryByRole("button", { name: /yes, dispute/i })).not.toBeInTheDocument();
    });

    it("can be cancelled without calling anything", async () => {
      windowOpen();
      const user = userEvent.setup();
      const d = deps(pendingJob);
      render(<JobStatus jobId="job_1" token="tok" deps={d} />);
      await user.click(await screen.findByRole("button", { name: /dispute this result/i }));
      await user.click(screen.getByRole("button", { name: /^cancel$/i }));
      expect(d.dispute).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /dispute this result/i })).toBeInTheDocument();
    });

    it("tells the customer that accepting ends the chance to dispute", async () => {
      windowOpen();
      render(<JobStatus jobId="job_1" token="tok" deps={deps(pendingJob)} />);
      expect(await screen.findByText(/accepting ends your chance to dispute/i)).toBeInTheDocument();
    });

    it.each([
      ["window_closed", "DISPUTE_WINDOW_CLOSED"],
      ["already_disputed", "ALREADY_DISPUTED"],
    ] as const)("collapses the box and refreshes the job after %s", async (kind, code) => {
      windowOpen();
      const user = userEvent.setup();
      const d = deps(pendingJob, { dispute: vi.fn(async () => { throw new DisputeError(kind, code, "refused plainly", 409); }) });
      render(<JobStatus jobId="job_1" token="tok" deps={d} />);
      await user.click(await screen.findByRole("button", { name: /dispute this result/i }));
      const before = (d.get as ReturnType<typeof vi.fn>).mock.calls.length;
      await user.click(screen.getByRole("button", { name: /yes, dispute/i }));
      expect(await screen.findByRole("alert")).toHaveTextContent("refused plainly");
      expect(screen.queryByRole("button", { name: /yes, dispute/i })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^cancel$/i })).not.toBeInTheDocument();
      expect((d.get as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(before);
    });

    it("words a refused dispute plainly", async () => {
      windowOpen();
      const user = userEvent.setup();
      const d = deps(pendingJob, { dispute: vi.fn(async () => { throw new DisputeError("window_closed", "DISPUTE_WINDOW_CLOSED", "The dispute window has closed, so the result can no longer be disputed.", 409); }) });
      render(<JobStatus jobId="job_1" token="tok" deps={d} />);
      await user.click(await screen.findByRole("button", { name: /dispute this result/i }));
      await user.click(screen.getByRole("button", { name: /yes, dispute/i }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/dispute window has closed/i);
    });
  });
});

describe("JobStatus, financing-only mode", () => {
  const rejectedAfter = { ...fixtures.foRejectedJob };

  it("shows Accept and Reject, the explanation and the automatic acceptance time, and no Dispute or verdict", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps(fixtures.foPendingJob)} />);
    expect(await screen.findByRole("button", { name: /accept and pay/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject and release my card" })).toBeInTheDocument();
    expect(screen.getByText(/if you reject, your card is not charged and the operator's stake repays its lenders\./i)).toBeInTheDocument();
    expect(screen.getByTestId("auto-accept")).toHaveTextContent(/if you do nothing, the job is accepted for you at .* with no rating/i);
    expect(screen.queryByRole("button", { name: /dispute/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/verdict/i)).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: /how this job was financed and settled/i })).toBeInTheDocument();
  });

  it("omits the automatic acceptance line without a deadline", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps({ ...fixtures.foPendingJob, acceptBy: undefined })} />);
    await screen.findByRole("button", { name: /accept and pay/i });
    expect(screen.queryByTestId("auto-accept")).not.toBeInTheDocument();
  });

  it("does not offer Reject for a job with a verdict, or one that is not awaiting the decision", async () => {
    windowOpen();
    const { unmount } = render(<JobStatus jobId="job_1" token="tok" deps={deps(pendingJob)} />);
    await screen.findByRole("button", { name: /accept and pay/i });
    expect(screen.queryByRole("button", { name: /reject/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /dispute this result/i })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: /who checked this/i })).toBeInTheDocument();
    unmount();
    render(<JobStatus jobId="job_1" token="tok" deps={deps(fixtures.foSettledJob)} />);
    await screen.findByText("Paid");
    expect(screen.queryByRole("button", { name: /reject/i })).not.toBeInTheDocument();
  });

  it("asks once to confirm, then rejects and shows the returned job", async () => {
    const reject = vi.fn(async () => rejectedAfter);
    render(<JobStatus jobId="job_1" token="tok" deps={deps(fixtures.foPendingJob, { reject })} />);
    await userEvent.click(await screen.findByRole("button", { name: "Reject and release my card" }));
    expect(reject).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /yes, reject/i }));
    expect(reject).toHaveBeenCalledWith("job_1", "tok");
    expect(await screen.findByText(/you rejected this result\. your card was not charged\./i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /reject/i })).not.toBeInTheDocument();
  });

  it("can back out of the confirmation", async () => {
    const reject = vi.fn(async () => rejectedAfter);
    render(<JobStatus jobId="job_1" token="tok" deps={deps(fixtures.foPendingJob, { reject })} />);
    await userEvent.click(await screen.findByRole("button", { name: "Reject and release my card" }));
    await userEvent.click(screen.getByRole("button", { name: /cancel/i }));
    expect(screen.getByRole("button", { name: "Reject and release my card" })).toBeInTheDocument();
    expect(reject).not.toHaveBeenCalled();
  });

  it("shows plain wording when the reject is refused", async () => {
    const reject = vi.fn(async () => {
      throw new RejectError("bad_state", "BAD_STATE", "This job is no longer waiting for your decision, so it cannot be rejected now.", 409);
    });
    render(<JobStatus jobId="job_1" token="tok" deps={deps(fixtures.foPendingJob, { reject })} />);
    await userEvent.click(await screen.findByRole("button", { name: "Reject and release my card" }));
    await userEvent.click(screen.getByRole("button", { name: /yes, reject/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/no longer waiting for your decision/i);
  });

  it("describes an accepted job in the block", async () => {
    render(<JobStatus jobId="job_1" token="tok" deps={deps(fixtures.foSettledJob)} />);
    const block = await screen.findByRole("region", { name: /how this job was financed and settled/i });
    expect(block).toHaveTextContent(/card hold attested/i);
    expect(block).toHaveTextContent(/card captured and lenders repaid/i);
    expect(block).toHaveTextContent(/lenders repaid \$4\.023671/i);
    expect(block).not.toHaveTextContent(/verdict/i);
  });
});

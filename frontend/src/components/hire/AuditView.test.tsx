import { act, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CardApiError } from "@/lib/hire/api";
import { AuditView, type AuditDeps } from "./AuditView";
import { auditFoRejected, auditFoSettled, auditSettled, stack } from "./governedFixtures";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

type AuditJobState = (typeof auditSettled)["state"];
const deps = (over: Partial<AuditDeps> = {}): AuditDeps => ({ getAudit: vi.fn(async () => auditSettled), getStack: vi.fn(async () => stack), ...over });

afterEach(() => vi.useRealTimers());

describe("AuditView", () => {
  it("shows the status, who checked it, the timeline and the contracts, with no token", async () => {
    const d = deps();
    render(<AuditView jobId={auditSettled.id} deps={d} />);
    expect(await screen.findByText("Paid")).toBeInTheDocument();
    expect(d.getAudit).toHaveBeenCalledWith(auditSettled.id);
    expect(screen.getByText(auditSettled.id)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: /who checked this/i })).toHaveTextContent(/lenders repaid \$4\.023671/i);

    const timeline = screen.getByRole("list", { name: /history/i });
    const steps = within(timeline).getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(steps).toHaveLength(auditSettled.history.length);
    expect(steps[0]).toMatch(/job created/i);
    expect(steps[2]).toMatch(/hold attested/i);
    expect(steps.at(-1)).toMatch(/lenders repaid/i);

    const contracts = screen.getByRole("region", { name: /contracts/i });
    const verdict = within(contracts).getByRole("link", { name: stack.verdictRegistry as string }) as HTMLAnchorElement;
    expect(verdict.href).toBe(`https://hashscan.io/testnet/contract/${stack.verdictRegistry}`);
    expect(within(contracts).getAllByRole("listitem")).toHaveLength(9);
    expect(contracts).toHaveTextContent(/dispute window/i);
  });

  it("shows an unfamiliar history event in readable words", async () => {
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => ({ ...auditSettled, history: [{ event: "something_new", at: 1796491278 }] })) })} />);
    expect(await screen.findByText(/something new/i)).toBeInTheDocument();
  });

  it("omits the contracts when the service is not governed", async () => {
    render(<AuditView jobId="job_1" deps={deps({ getStack: vi.fn(async () => null) })} />);
    await screen.findByText("Paid");
    expect(screen.queryByRole("region", { name: /contracts/i })).not.toBeInTheDocument();
  });

  it("says so when the job does not exist", async () => {
    render(<AuditView jobId="job_nope" deps={deps({ getAudit: vi.fn(async () => { throw new CardApiError("NOT_FOUND", "no such job", 404); }) })} />);
    expect(await screen.findByText(/no job with this id/i)).toBeInTheDocument();
  });

  it("says so when the service cannot be reached, and offers a retry", async () => {
    const getAudit = vi.fn<AuditDeps["getAudit"]>().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValue(auditSettled);
    render(<AuditView jobId="job_1" deps={deps({ getAudit })} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not reach the card service/i);
    screen.getByRole("button", { name: /try again/i }).click();
    expect(await screen.findByText("Paid")).toBeInTheDocument();
  });

  it("keeps the job when only the contract list fails", async () => {
    render(<AuditView jobId="job_1" deps={deps({ getStack: vi.fn(async () => { throw new Error("down"); }) })} />);
    expect(await screen.findByText("Paid")).toBeInTheDocument();
    expect(screen.getByText(/could not load the contract list/i)).toBeInTheDocument();
  });

  it("shows no raw error text or codes on the public page", async () => {
    const job = { ...auditSettled, failure: "EVALUATION_FAILED", history: [{ event: "error", at: 1796491365 }, { event: "verdict_stale", at: 1796491366 }, { event: "dispute_window_cut", at: 1796491367 }, { event: "made_up_event", at: 1796491368 }] };
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => job) })} />);
    expect(await screen.findByText(/a step was retried/i)).toBeInTheDocument();
    expect(screen.queryByText(/^error$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/EVALUATION_FAILED/)).not.toBeInTheDocument();
    expect(screen.getByText(/the work did not pass the checks/i)).toBeInTheDocument();
    expect(screen.queryByText(/verdict_stale|dispute_window_cut/)).not.toBeInTheDocument();
    expect(screen.getByText(/made up event/i)).toBeInTheDocument();
  });

  it("refreshes every 3 seconds until the job is in a final state", async () => {
    vi.useFakeTimers();
    let state: AuditJobState = "financed";
    const getAudit = vi.fn(async () => ({ ...auditSettled, state }));
    render(<AuditView jobId="job_1" deps={deps({ getAudit, intervalMs: 3000 })} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(getAudit).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(getAudit).toHaveBeenCalledTimes(2);
    state = "settled";
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(getAudit).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
    expect(getAudit).toHaveBeenCalledTimes(3);
  });
});

describe("AuditView, financing-only mode", () => {
  it("lists no verdict, evaluator or arbiter contracts when verdicts are off, and says why", async () => {
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => auditFoSettled), getStack: vi.fn(async () => ({ ...stack, verdictsRequired: false })) })} />);
    const contracts = await screen.findByRole("region", { name: /contracts/i });
    expect(within(contracts).queryByText(/verdict registry/i)).not.toBeInTheDocument();
    expect(within(contracts).queryByText("Evaluators")).not.toBeInTheDocument();
    expect(within(contracts).queryByText("Arbiters")).not.toBeInTheDocument();
    expect(within(contracts).getAllByRole("listitem")).toHaveLength(6);
    expect(contracts).toHaveTextContent("This deployment is financing-only: the customer accepts or rejects the work; no third party judges it.");
  });

  it("keeps every contract when verdictsRequired is true or absent", async () => {
    render(<AuditView jobId="job_1" deps={deps({ getStack: vi.fn(async () => ({ ...stack, verdictsRequired: true })) })} />);
    const contracts = await screen.findByRole("region", { name: /contracts/i });
    expect(within(contracts).getAllByRole("listitem")).toHaveLength(9);
    expect(contracts).not.toHaveTextContent(/financing-only/i);
  });

  it("words a rejected job for the public and shows the financing block", async () => {
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => auditFoRejected) })} />);
    const block = await screen.findByRole("region", { name: /how this job was financed and settled/i });
    expect(block).toHaveTextContent("The customer rejected this result. The card was not charged.");
    expect(block).not.toHaveTextContent(/you rejected/i);
    expect(block).toHaveTextContent(/hold released/i);
    expect(block).toHaveTextContent(/lenders were covered from the operator's stake/i);
  });

  it("describes an accepted job's capture and repayment", async () => {
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => auditFoSettled) })} />);
    const block = await screen.findByRole("region", { name: /how this job was financed and settled/i });
    expect(block).toHaveTextContent(/card captured and lenders repaid/i);
  });

  it("shows where the money went, with a HashScan link per transaction, and links to the ledger and reserves", async () => {
    const job = { ...auditFoSettled, fundedUsdc: "4000000", receivableId: "0xaf5c", holdHash: "0xb92e", txs: { finance: "0x4207", lock: "0x6907", repay: "0x1081" } };
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => job) })} />);
    const money = await screen.findByRole("region", { name: /money/i });
    expect(within(money).getByTestId("funded")).toHaveTextContent("$4.00");
    const links = within(money).getAllByRole("link", { name: /view on hashscan/i }) as HTMLAnchorElement[];
    expect(links.map((a) => a.href)).toEqual(["https://hashscan.io/testnet/transaction/0x4207", "https://hashscan.io/testnet/transaction/0x6907", "https://hashscan.io/testnet/transaction/0x1081"]);
    expect(money).toHaveTextContent("0xaf5c");
    expect(screen.getByRole("link", { name: /profit and loss/i })).toHaveAttribute("href", `/audit/agents/${job.agentId}`);
    expect(screen.getByRole("link", { name: /proof of reserves/i })).toHaveAttribute("href", "/audit/reserves");
  });

  it("words every failure code for the public, and shows an unknown one as is", async () => {
    const { unmount } = render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => ({ ...auditFoRejected, failure: "DEADLINE_PASSED" })) })} />);
    expect(await screen.findByTestId("audit-failure")).toHaveTextContent("The agent did not deliver in time, so the card was not charged.");
    unmount();
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => ({ ...auditFoRejected, failure: "BRAND_NEW" })) })} />);
    expect(await screen.findByTestId("audit-failure")).toHaveTextContent("Stopped: BRAND_NEW.");
  });

  it("lists the job's messages on the Hedera audit trail", async () => {
    const job = { ...auditFoSettled, hcs: [{ type: "CardFunded", sequence: 12 }, { type: "CardSettled" }] };
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => job) })} />);
    const trail = await screen.findByRole("region", { name: /hedera audit trail/i });
    expect(trail).toHaveTextContent(/message #12/);
    expect(trail).toHaveTextContent(/waiting to be published/);
  });

  it("words a financing-only history without implying anyone checked the work", async () => {
    const history = [{ event: "delivered", at: 1 }, { event: "evaluatedPass", at: 2 }, { event: "customer_rejected", at: 3 }];
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => ({ ...auditFoRejected, history })), getStack: vi.fn(async () => ({ ...stack, verdictsRequired: false })) })} />);
    const steps = within(await screen.findByRole("list", { name: /history/i })).getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(steps[1]).toMatch(/ready for the customer's review/i);
    expect(steps[1]).not.toMatch(/checks/i);
    expect(steps[2]).toMatch(/customer rejected the result/i);
  });
});

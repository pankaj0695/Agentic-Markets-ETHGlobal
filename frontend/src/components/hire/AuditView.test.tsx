import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CardApiError } from "@/lib/hire/api";
import { AuditView, type AuditDeps } from "./AuditView";
import { auditSettled, stack } from "./governedFixtures";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const deps = (over: Partial<AuditDeps> = {}): AuditDeps => ({ getAudit: vi.fn(async () => auditSettled), getStack: vi.fn(async () => stack), ...over });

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

  it("shows an unfamiliar history event by its raw name", async () => {
    render(<AuditView jobId="job_1" deps={deps({ getAudit: vi.fn(async () => ({ ...auditSettled, history: [{ event: "something_new", at: 1796491278 }] })) })} />);
    expect(await screen.findByText(/something_new/)).toBeInTheDocument();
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
});

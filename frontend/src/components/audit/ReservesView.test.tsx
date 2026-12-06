import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ago, ReservesView } from "./ReservesView";
import { reportWithIssue } from "./fixtures";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const now = () => (reportWithIssue.at + 3 * 3600) * 1000;

describe("ReservesView", () => {
  it("shows a failing report plainly: the issue, the balances, the jobs table and the digest", async () => {
    render(<ReservesView deps={{ getReserves: vi.fn(async () => reportWithIssue), now }} />);
    expect(await screen.findByTestId("reserves-status")).toHaveTextContent("1 issue found");
    expect(screen.getByText(/written 3 h ago/i)).toBeInTheDocument();

    const balances = screen.getByRole("region", { name: /balances/i });
    expect(balances).toHaveTextContent("Operator stake in the vault$7.939151");
    expect(balances).toHaveTextContent("Settlement float available$8.55");

    const issues = screen.getByRole("region", { name: /issues/i });
    expect(issues).toHaveTextContent(/card was charged, but no settlement/i);
    expect(within(issues).getByRole("link", { name: "job_599f5390967d2666" })).toHaveAttribute("href", "/audit/job_599f5390967d2666");

    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent(/yes$/i);
    expect(rows[2]).toHaveTextContent(/none.*no$/i);
    expect(screen.getByTestId("digest")).toHaveTextContent("0x90cfd81cb1");
    expect(screen.getByText(/not yet published/i)).toBeInTheDocument();
  });

  it("says the books balance for a clean report", async () => {
    const clean = { ...reportWithIssue, ok: true, mismatches: [], hcs: { sequenceNumber: 9, txId: "0.0.5@1.2" } };
    render(<ReservesView deps={{ getReserves: vi.fn(async () => clean), now }} />);
    expect(await screen.findByTestId("reserves-status")).toHaveTextContent("Books balance");
    expect(screen.queryByRole("region", { name: /issues/i })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "message #9" })).toBeInTheDocument();
  });

  it("explains when no report exists yet", async () => {
    render(<ReservesView deps={{ getReserves: vi.fn(async () => null) }} />);
    expect(await screen.findByText(/no report has been written yet/i)).toBeInTheDocument();
  });

  it("offers a retry when the service cannot be reached", async () => {
    const getReserves = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(reportWithIssue);
    render(<ReservesView deps={{ getReserves, now }} />);
    (await screen.findByRole("button", { name: /try again/i })).click();
    expect(await screen.findByTestId("reserves-status")).toBeInTheDocument();
  });
});

describe("ago", () => {
  it("rounds to the largest unit", () => {
    expect(ago(100, 130)).toBe("just now");
    expect(ago(0, 600)).toBe("10 min ago");
    expect(ago(0, 7200)).toBe("2 h ago");
    expect(ago(0, 3 * 86400)).toBe("3 d ago");
  });
});

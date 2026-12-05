import { act, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GovernedBlock } from "./GovernedBlock";
import { coveredJob, disputedJob, pendingJob, settledJob, tx } from "./governedFixtures";

afterEach(() => vi.useRealTimers());

const link = (name: RegExp) => screen.getByRole("link", { name }) as HTMLAnchorElement;

describe("GovernedBlock", () => {
  it("renders nothing for a job without governed fields", () => {
    const { container } = render(<GovernedBlock job={{ ...settledJob, attestation: undefined, verdict: undefined, settlement: undefined }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a passed and settled job in the order things happen", () => {
    render(<GovernedBlock job={settledJob} />);
    const block = screen.getByRole("region", { name: /who checked this/i });
    const items = within(block).getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(items).toHaveLength(3);
    expect(items[0]).toMatch(/2 attestors signed/i);
    expect(items[1]).toMatch(/pass/i);
    expect(items[1]).toMatch(/2 evaluators signed/i);
    expect(items[2]).toMatch(/lenders repaid \$4\.023671/i);
    expect(items[2]).toMatch(/fee \$0\.10/i);
    expect(items[2]).toMatch(/tip.*operator \$1\.20.*lenders \$0\.15.*reserve \$0\.15/i);
    expect(screen.getAllByRole("link").map((a) => (a as HTMLAnchorElement).href)).toEqual([
      `https://hashscan.io/testnet/transaction/${tx.attest}`,
      `https://hashscan.io/testnet/transaction/${tx.verdict}`,
      `https://hashscan.io/testnet/transaction/${tx.settle}`,
    ]);
    // The window is over, so there is no countdown.
    expect(block).not.toHaveTextContent(/open to dispute/i);
  });

  it("shows a failed and covered job: fail verdict, hold voided, lenders covered from the stake", () => {
    render(<GovernedBlock job={coveredJob} />);
    const block = screen.getByRole("region", { name: /who checked this/i });
    expect(block).toHaveTextContent(/fail/i);
    expect(block).toHaveTextContent(/the lenders were covered from the operator's stake/i);
    expect(block).toHaveTextContent(/card hold voided/i);
    expect(link(/hold void/i).href).toBe(`https://hashscan.io/testnet/transaction/${tx.voidHold}`);
    expect(link(/cover/i).href).toBe(`https://hashscan.io/testnet/transaction/${tx.cover}`);
    expect(block).not.toHaveTextContent(/lenders repaid/i);
  });

  it("says a hold found on chain has no transaction link of its own", () => {
    render(<GovernedBlock job={{ ...settledJob, attestation: { signers: ["0x1"] } }} />);
    expect(screen.getByText(/1 attestor signed/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /attest/i })).not.toBeInTheDocument();
  });

  it("counts down the dispute window from finalAt, once a second", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date((1796491749 - 125) * 1000));
    render(<GovernedBlock job={pendingJob} />);
    expect(screen.getByText(/open to dispute for 2 min 5 s/i)).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(5000));
    expect(screen.getByText(/open to dispute for 2 min 0 s/i)).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(121_000));
    expect(screen.queryByText(/open to dispute/i)).not.toBeInTheDocument();
  });

  it("shows who raised a dispute, its status and links", () => {
    render(<GovernedBlock job={disputedJob} viewer="customer" />);
    const block = screen.getByRole("region", { name: /who checked this/i });
    expect(block).toHaveTextContent(/you disputed this result/i);
    expect(block).toHaveTextContent(/arbiters are re-checking/i);
    expect(link(/dispute transaction/i).href).toBe("https://hashscan.io/testnet/transaction/0xdddd");
  });

  it("uses neutral wording for the public viewer", () => {
    render(<GovernedBlock job={disputedJob} />);
    expect(screen.getByText(/the customer disputed this result/i)).toBeInTheDocument();
    expect(screen.queryByText(/you disputed/i)).not.toBeInTheDocument();
  });

  it("leaves no stray punctuation when a settlement part is absent", () => {
    const withSplit = (split: Record<string, string>) => ({ ...settledJob, tipSplit: undefined, settlement: { tx: "0x1", split } });
    const { rerender } = render(<GovernedBlock job={withSplit({ feeKept: "100000" })} />);
    expect(screen.getByText(/^Settled: fee \$0\.10\./)).toBeInTheDocument();
    rerender(<GovernedBlock job={withSplit({ toLenders: "4023671" })} />);
    expect(screen.getByText(/^Settled: lenders repaid \$4\.023671\./)).toBeInTheDocument();
    rerender(<GovernedBlock job={withSplit({})} />);
    expect(screen.getByText(/^Settled\./)).toBeInTheDocument();
  });

  it("shows a resolved dispute with its outcome and an operator dispute by the operator", () => {
    const { rerender } = render(<GovernedBlock job={{ ...disputedJob, dispute: { by: "customer", status: "resolved", outcome: "pass", overturned: false, txs: { dispute: "0xdddd", resolve: "0xrrrr" } } }} />);
    expect(screen.getByText(/the arbiters ruled: the pass stands/i)).toBeInTheDocument();
    expect(link(/ruling/i).href).toBe("https://hashscan.io/testnet/transaction/0xrrrr");
    rerender(<GovernedBlock job={{ ...coveredJob, dispute: { by: "operator", status: "resolved", outcome: "fail", overturned: false, txs: {} } }} />);
    expect(screen.getByText(/the operator disputed this result/i)).toBeInTheDocument();
    rerender(<GovernedBlock job={{ ...disputedJob, dispute: { by: "customer", status: "resolved", outcome: "fail", overturned: true, txs: {} } }} />);
    expect(screen.getByText(/the arbiters ruled: the result was overturned to fail/i)).toBeInTheDocument();
    rerender(<GovernedBlock job={{ ...disputedJob, dispute: { by: "customer", status: "expired", txs: { expire: "0xeeee" } } }} />);
    expect(screen.getByText(/no ruling came in time, so the original verdict stands/i)).toBeInTheDocument();
  });
});

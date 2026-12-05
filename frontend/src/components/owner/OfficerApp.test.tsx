import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Decision, Hold } from "@/lib/treasury/api";
import { OfficerApp, describeAction } from "./OfficerApp";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const STRATEGY = `0x${"5a".repeat(32)}`;
const FACILITY = `0x${"fa".repeat(32)}`;

const decisions: Decision[] = [
  {
    cycleId: "c2",
    agent: "0xofficer",
    at: "2026-12-05T10:00:00.000Z",
    signals: [{ kind: "idleTooHigh", detail: "62% of the pool is idle", data: {} }],
    proposals: [
      { kind: "ship_credit", slabs: ["low", "medium"], creditUsdc: "5000000", rationale: "deploy idle cash" },
      { kind: "request_topup", amountUsdc: "60000000", rationale: "large bridge" },
    ],
    verdicts: [
      { kind: "ship_credit", ok: true },
      { kind: "request_topup", ok: false, reason: "amount 60 USDC is above the reviewed cap of 50 USDC" },
    ],
    executed: [{ kind: "ship_credit", txHash: "0xabc", hashscan: "https://hashscan.io/testnet/transaction/0xabc" }],
    rationale: "The pool is mostly idle; a small low-risk offer puts it to work.",
    rationaleHash: "0x01",
    hcsSequence: 42,
    seq: 9,
  },
];
const holds: Hold[] = [{ facilityId: FACILITY, placedBy: "0x1234567890abcdef1234567890abcdef12345678", reason: "two late repayments", evidence: ["0xdeadbeef"], placedAt: 1_800_000_000 }];

const deps = () => ({ decisions: vi.fn(async () => decisions), holds: vi.fn(async () => holds), intervalMs: 60_000 });

describe("OfficerApp", () => {
  it("shows what the officer saw, proposed, and why the policy rejected a proposal", async () => {
    render(<OfficerApp deps={deps()} />);
    const feed = await screen.findByRole("region", { name: "Decisions" });
    expect(within(feed).getByText("62% of the pool is idle")).toBeInTheDocument();
    expect(within(feed).getByText(/Open a lending offer of \$5\.00 for risk levels low, medium/)).toBeInTheDocument();
    expect(within(feed).getByText("Rejected")).toBeInTheDocument();
    expect(within(feed).getByText(/above the reviewed cap of 50 USDC/)).toBeInTheDocument();
    expect(within(feed).getByText(/a small low-risk offer puts it to work/)).toBeInTheDocument();
    expect(within(feed).getByRole("link", { name: /HCS message #42/ })).toHaveAttribute("href", "https://hashscan.io/testnet/topic/0.0.11338927/message/42");
    expect(within(feed).getByRole("link", { name: "HashScan" })).toHaveAttribute("href", "https://hashscan.io/testnet/transaction/0xabc");
    expect(within(feed).queryByText(/strategy|slab/i)).not.toBeInTheDocument();
  });

  it("lists active holds with who placed them and the evidence", async () => {
    render(<OfficerApp deps={deps()} />);
    const section = await screen.findByRole("region", { name: "Paused facilities" });
    expect(await within(section).findByText("two late repayments")).toBeInTheDocument();
    expect(within(section).getByText(/0x1234…5678/)).toBeInTheDocument();
    expect(within(section).getByText("0xdeadbeef")).toBeInTheDocument();
  });

  it("says when there are no decisions yet, and shows load errors", async () => {
    render(<OfficerApp deps={{ decisions: async () => [], holds: async () => Promise.reject(new Error("HTTP 502")), intervalMs: 60_000 }} />);
    expect(await screen.findByText(/has not made any decisions yet/)).toBeInTheDocument();
    expect(await screen.findByText(/HTTP 502/)).toBeInTheDocument();
  });

  it("does not report empty or loading data when the initial requests fail", async () => {
    render(<OfficerApp deps={{ decisions: async () => { throw new Error("offline"); }, holds: async () => { throw new Error("offline"); }, intervalMs: 60_000 }} />);
    expect(await screen.findByText(/Could not load everything/)).toBeInTheDocument();
    expect(screen.queryByText("No facility is paused.")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(screen.getAllByText("Unavailable")).toHaveLength(2);
  });
});

describe("describeAction", () => {
  it("uses the owner's words for every action", () => {
    expect(describeAction({ kind: "dock_strategy", strategyHash: STRATEGY })).toBe("Withdraw lending offer 0x5a5a…5a5a");
    expect(describeAction({ kind: "request_topup", amountUsdc: "2500000" })).toBe("Ask for $2.50 from your reserve");
    expect(describeAction({ kind: "place_hold", facilityId: FACILITY, reason: "late" })).toBe("Pause facility 0xfafa…fafa: late");
    expect(describeAction({ kind: "no_op" })).toBe("Do nothing this time");
  });
});

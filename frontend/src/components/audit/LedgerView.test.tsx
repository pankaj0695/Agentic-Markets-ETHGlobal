import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CardApiError, type Agent } from "@/lib/hire/api";
import { AgentsView } from "./AgentsView";
import { ledger } from "./fixtures";
import { LedgerView, lineLabel } from "./LedgerView";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const agent: Agent = { id: "research-bot", name: "Research Bot", description: "Researches a topic.", priceCents: 500, maxDurationSec: 3600, maxTipCentsLimit: 150 };

describe("LedgerView", () => {
  it("shows the totals and each job with proof links, newest first, and never hides unproven figures", async () => {
    render(<LedgerView agentId="research-bot" deps={{ getLedger: vi.fn(async () => ledger), listAgents: vi.fn(async () => [agent]) }} />);
    expect(await screen.findByTestId("net")).toHaveTextContent("$6.06548");
    expect(await screen.findByRole("heading", { name: "Research Bot" })).toBeInTheDocument();

    const jobs = within(screen.getByRole("region", { name: /jobs/i })).getAllByRole("article");
    expect(jobs).toHaveLength(2);
    // Newest first: the covered job finished later.
    expect(within(jobs[0]).getByTestId("entry-net")).toHaveTextContent("-$0.010849");
    expect(within(jobs[1]).getByTestId("entry-net")).toHaveTextContent("$6.076329");
    expect(within(jobs[1]).getAllByRole("link", { name: "proof" })[0]).toHaveAttribute("href", "https://hashscan.io/testnet/transaction/0x1081");
    expect(within(jobs[1]).getByText("Price paid by the customer")).toBeInTheDocument();
    expect(within(jobs[1]).getByTestId("unproven")).toHaveTextContent(/x402 purchases: none recorded/);
    expect(within(jobs[0]).getByText(/message #41/)).toBeInTheDocument();
  });

  it("says when the agent is unknown", async () => {
    render(<LedgerView agentId="nobody" deps={{ getLedger: vi.fn(async () => { throw new CardApiError("NOT_FOUND", "no", 404); }), listAgents: vi.fn(async () => []) }} />);
    expect(await screen.findByText(/no agent with this id/i)).toBeInTheDocument();
  });

  it("labels every line kind", () => {
    expect(lineLabel({ kind: "purchase", merchant: "price-feed" })).toBe("Paid API bought over x402 (price-feed)");
    expect(lineLabel({ kind: "stake_slashed" })).toBe("Stake taken to repay the lenders");
    expect(lineLabel({ kind: "new_kind" })).toBe("new kind");
  });
});

describe("AgentsView", () => {
  it("lists each agent with its proven net and links to its ledger", async () => {
    render(<AgentsView deps={{ listAgents: vi.fn(async () => [agent]), getTotals: vi.fn(async () => ledger.totals) }} />);
    const card = await screen.findByRole("link", { name: /research bot: profit and loss/i });
    expect(card).toHaveAttribute("href", "/audit/agents/research-bot");
    expect(await screen.findByTestId("totals-research-bot")).toHaveTextContent("$6.06548 net · $6.20 in · 1 paid, 1 not");
  });
});

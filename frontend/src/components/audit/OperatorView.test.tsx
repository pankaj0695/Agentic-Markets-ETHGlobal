import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CardApiError } from "@/lib/hire/api";
import { operatorJobs, operatorStake } from "./fixtures";
import { cardRecordText, OperatorView, refusalText } from "./OperatorView";
import { rulesOf } from "./RulesPanel";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

beforeEach(() => sessionStorage.clear());

describe("OperatorView", () => {
  it("asks for the token, keeps it in the tab only, and lists the jobs open first", async () => {
    const user = userEvent.setup();
    const getJobs = vi.fn(async () => operatorJobs);
    render(<OperatorView deps={{ getJobs }} />);
    await user.type(await screen.findByLabelText(/operator token/i), "op-secret");
    await user.click(screen.getByRole("button", { name: /show my jobs/i }));

    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(getJobs).toHaveBeenCalledWith("op-secret");
    expect(sessionStorage.getItem("operator:token")).toBe("op-secret");
    expect(window.location.href).not.toContain("op-secret");

    const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("job_a");
    expect(rows[0]).toHaveTextContent(/deliver before the deadline/i);
    expect(rows[2]).toHaveTextContent(/your stake repaid the lenders/i);

    const summary = screen.getByRole("region", { name: /summary/i });
    expect(summary).toHaveTextContent("Open jobs1$4.00 advanced by lenders");
    expect(summary).toHaveTextContent("Charged to cards$6.50");
    expect(summary).toHaveTextContent("1 rejected by the customer");
  });

  it("forgets a token the service refuses", async () => {
    sessionStorage.setItem("operator:token", "wrong");
    render(<OperatorView deps={{ getJobs: vi.fn(async () => { throw new CardApiError("UNAUTHORIZED", "no", 401); }) }} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/was not accepted/i);
    expect(sessionStorage.getItem("operator:token")).toBeNull();
    expect(screen.getByLabelText(/operator token/i)).toBeInTheDocument();
  });

  it("forgets the token on request", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("operator:token", "op-secret");
    render(<OperatorView deps={{ getJobs: vi.fn(async () => []) }} />);
    expect(await screen.findByText(/no jobs yet/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /forget my token/i }));
    expect(sessionStorage.getItem("operator:token")).toBeNull();
  });

  it("shows the operator's stake: staked, free, locked, and that each agent can take a job", async () => {
    sessionStorage.setItem("operator:token", "op-secret");
    const getStake = vi.fn(async () => operatorStake);
    render(<OperatorView deps={{ getJobs: vi.fn(async () => operatorJobs), getStake }} />);
    const panel = await screen.findByRole("region", { name: /your stake/i });
    expect(getStake).toHaveBeenCalledWith("op-secret");
    expect(within(panel).getByTestId("stake")).toHaveTextContent("$40.00");
    expect(within(panel).getByTestId("free-stake")).toHaveTextContent("$31.20");
    expect(panel).toHaveTextContent("one job needs $4.40");
    expect(panel).toHaveTextContent("Locked for open jobs$8.80");
    expect(panel).toHaveTextContent("1 open lock");
    expect(within(panel).getByTestId("agent-research-bot")).toHaveTextContent(/can take a new job now/i);
    expect(panel).toHaveTextContent(/withdrawn only 7 days after your last released job/i);
    expect(within(panel).getByRole("link", { name: /your seller address/i })).toHaveAttribute("href", "https://hashscan.io/testnet/account/0x1111111111111111111111111111111111111111");
    expect(within(panel).queryByTestId("debt")).toBeNull();
  });

  it("says why an agent is paused, and shows debt, frozen stake and a withdrawal request", async () => {
    sessionStorage.setItem("operator:token", "op-secret");
    const stake = {
      ...operatorStake,
      freeUsdc: "2000000",
      debtUsdc: "1500000",
      frozenUsdc: "3000000",
      withdrawRequest: { amountUsdc: "5000000", availableAt: 1 },
      agents: [{ agentId: "research-bot", priceCents: 500, requiredFreeUsdc: "4400000", refusal: "OPERATOR_UNDER_STAKED" as const }],
    };
    render(<OperatorView deps={{ getJobs: vi.fn(async () => []), getStake: vi.fn(async () => stake) }} />);
    const panel = await screen.findByRole("region", { name: /your stake/i });
    expect(within(panel).getByTestId("agent-research-bot")).toHaveTextContent("free stake is below the $4.40 one job needs");
    expect(within(panel).getByTestId("debt")).toHaveTextContent("$1.50");
    expect(panel).toHaveTextContent("Frozen by chargebacks$3.00");
    expect(within(panel).getByTestId("withdraw")).toHaveTextContent("You asked to withdraw $5.00: it can be taken now");
  });

  it("without a stake vault it shows no stake panel, and a stake read failure does not hide the jobs", async () => {
    sessionStorage.setItem("operator:token", "op-secret");
    const { unmount } = render(<OperatorView deps={{ getJobs: vi.fn(async () => operatorJobs), getStake: vi.fn(async () => null) }} />);
    expect(await screen.findByText(/no stake position for you/i)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /your stake/i })).toBeNull();
    unmount();
    render(<OperatorView deps={{ getJobs: vi.fn(async () => operatorJobs), getStake: vi.fn(async () => { throw new CardApiError("STAKE_UNAVAILABLE", "down", 503); }) }} />);
    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(await screen.findByText(/stake vault cannot be read right now/i)).toBeInTheDocument();
  });

  it("words every refusal for the operator", () => {
    for (const r of ["OPERATOR_HAS_DEBT", "OPERATOR_NO_FREE_STAKE", "OPERATOR_LOCK_LIMIT", "OPERATOR_RECAPTURE_NOT_APPROVED", "OPERATOR_UNDER_STAKED"] as const) {
      expect(refusalText(r)).toMatch(/^Paused: /);
      expect(refusalText(r)).not.toContain("OPERATOR_");
    }
  });

  it("shows each job's card record, and lets the operator set its agent's rules", async () => {
    const user = userEvent.setup();
    sessionStorage.setItem("operator:token", "op-secret");
    const jobs = operatorJobs.map((j, i) => (i === 0 ? { ...j, customer: { decided: 3, accepted: 1, rejected: 2, chargebacks: 0 } } : j));
    const saveRules = vi.fn(async (_t: string, _a: string, rules: object) => rules);
    const getAgents = vi.fn(async () => [{ agentId: "research-bot", name: "Research Bot", priceCents: 2000, rules: {}, record: { decided: 3, accepted: 1, rejected: 2 } }]);
    render(<OperatorView deps={{ getJobs: vi.fn(async () => jobs), getAgents, saveRules }} />);
    expect(await screen.findByTestId("customer-job_a")).toHaveTextContent("1 accepted, 2 rejected");
    const form = await screen.findByRole("form", { name: /rules for research bot/i });
    expect(within(form).getByTestId("rules-research-bot")).toHaveTextContent("Now: takes every card.");
    await user.type(within(form).getByLabelText("Rejects"), "2");
    await user.type(within(form).getByLabelText("Of the last"), "5");
    await user.type(within(form).getByLabelText(/first job limit/i), "50");
    await user.click(within(form).getByRole("button", { name: /save rules/i }));
    expect(saveRules).toHaveBeenCalledWith("op-secret", "research-bot", { maxRejects: { rejects: 2, ofLast: 5 }, newCustomerMaxCents: 5000 });
    expect(await within(form).findByRole("status")).toHaveTextContent(/apply from the next card hold/i);
    expect(within(form).getByTestId("rules-research-bot")).toHaveTextContent("Refuses cards that rejected 2 or more of their last 5 jobs");
  });

  it("describes card records and checks rule drafts the way the service does", () => {
    expect(cardRecordText(undefined)).toBe("");
    expect(cardRecordText({ decided: 0, accepted: 0, rejected: 0, chargebacks: 0 })).toBe("new card");
    expect(cardRecordText({ decided: 2, accepted: 1, rejected: 1, chargebacks: 1 })).toBe("1 accepted, 1 rejected, 1 chargebacks");
    const empty = { rejects: "", ofLast: "", firstJobDollars: "", chargebacks: "" };
    expect(rulesOf(empty)).toEqual({ rules: {} });
    expect(rulesOf({ ...empty, rejects: "3", ofLast: "2" })).toEqual({ error: expect.stringMatching(/cannot be more/) });
    expect(rulesOf({ ...empty, rejects: "2" })).toEqual({ error: expect.stringMatching(/both numbers/) });
    expect(rulesOf({ ...empty, firstJobDollars: "4" })).toEqual({ error: expect.stringMatching(/\$5/) });
    expect(rulesOf({ ...empty, chargebacks: "1" })).toEqual({ rules: { maxChargebacks: 1 } });
  });
});

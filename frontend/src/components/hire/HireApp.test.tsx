import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@/lib/hire/api";
import { HireApp, type HireDeps } from "./HireApp";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const agents: Agent[] = [
  { id: "writer", name: "Copy Writer", description: "Short marketing copy", priceCents: 1250, maxDurationSec: 600, maxTipCentsLimit: 375 },
  { id: "researcher", name: "Researcher", description: "Sourced summaries", priceCents: 2000, maxDurationSec: 1200, maxTipCentsLimit: 600 },
];

function deps(over: Partial<HireDeps> = {}): HireDeps {
  return {
    agents: vi.fn(async () => agents),
    create: vi.fn(async () => ({ jobId: "job_1", token: "tok_1", checkoutUrl: "https://checkout.example/pay" })),
    navigate: vi.fn(),
    ...over,
  };
}

const BRIEF = "Write a friendly product announcement for our launch.";

beforeEach(() => sessionStorage.clear());

describe("HireApp", () => {
  it("lists the agents with their price", async () => {
    render(<HireApp deps={deps()} />);
    const writer = await screen.findByRole("radio", { name: /Copy Writer/ });
    expect(within(writer.closest("label")!).getByText("$12.50")).toBeInTheDocument();
    const researcher = screen.getByRole("radio", { name: /Researcher/ });
    expect(within(researcher.closest("label")!).getByText("$20.00")).toBeInTheDocument();
  });

  it("states the maximum hold and the promise", async () => {
    const user = userEvent.setup();
    render(<HireApp deps={deps()} />);
    await screen.findByRole("radio", { name: /Copy Writer/ });
    expect(screen.getByTestId("summary")).toHaveTextContent("$12.50");
    expect(screen.getByTestId("summary")).toHaveTextContent(/only held now\. You are charged only if you accept the work/i);
    await user.click(screen.getByRole("radio", { name: /20%/ }));
    expect(screen.getByTestId("summary")).toHaveTextContent("$15.00");
  });

  it("labels the tip as a maximum and states the rule", async () => {
    render(<HireApp deps={deps()} />);
    await screen.findByRole("radio", { name: /Copy Writer/ });
    expect(screen.getByText(/maximum tip/i)).toBeInTheDocument();
    expect(screen.getByText(/full tip for 5 stars, half for 4 stars, none otherwise/i)).toBeInTheDocument();
  });

  it("validates the brief on the trimmed text", async () => {
    const user = userEvent.setup();
    render(<HireApp deps={deps()} />);
    await screen.findByRole("radio", { name: /Copy Writer/ });
    await user.click(screen.getByLabelText(/what do you need/i));
    await user.paste("   short     ");
    expect(screen.getByRole("button", { name: /continue to card/i })).toBeDisabled();
    await user.clear(screen.getByLabelText(/what do you need/i));
    await user.paste("y".repeat(2000) + "   ");
    expect(screen.getByRole("button", { name: /continue to card/i })).toBeEnabled();
  });

  it("refuses an insecure or malformed checkout URL", async () => {
    for (const url of ["http://evil.example/pay", "javascript:alert(1)", "not a url"]) {
      const user = userEvent.setup();
      const d = deps({ create: vi.fn(async () => ({ jobId: "job_1", token: "t", checkoutUrl: url })) });
      const { unmount } = render(<HireApp deps={d} />);
      await screen.findByRole("radio", { name: /Copy Writer/ });
      await user.type(screen.getByLabelText(/what do you need/i), BRIEF);
      await user.click(screen.getByRole("button", { name: /continue to card/i }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/checkout/i);
      expect(d.navigate).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("allows http checkout only on localhost", async () => {
    const user = userEvent.setup();
    const d = deps({ create: vi.fn(async () => ({ jobId: "job_1", token: "t", checkoutUrl: "http://localhost:3000/pay" })) });
    render(<HireApp deps={d} />);
    await screen.findByRole("radio", { name: /Copy Writer/ });
    await user.type(screen.getByLabelText(/what do you need/i), BRIEF);
    await user.click(screen.getByRole("button", { name: /continue to card/i }));
    expect(d.navigate).toHaveBeenCalledWith("http://localhost:3000/pay");
  });

  it("still navigates when sessionStorage fails", async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    const d = deps();
    render(<HireApp deps={d} />);
    await screen.findByRole("radio", { name: /Copy Writer/ });
    await user.type(screen.getByLabelText(/what do you need/i), BRIEF);
    await user.click(screen.getByRole("button", { name: /continue to card/i }));
    spy.mockRestore();
    expect(d.navigate).toHaveBeenCalledWith("https://checkout.example/pay");
  });

  it("validates the brief inline and does not submit", async () => {
    const user = userEvent.setup();
    const d = deps();
    render(<HireApp deps={d} />);
    await screen.findByRole("radio", { name: /Copy Writer/ });
    await user.type(screen.getByLabelText(/what do you need/i), "too short");
    expect(screen.getByText(/at least 10 characters/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /continue to card/i })).toBeDisabled();
    expect(d.create).not.toHaveBeenCalled();
  });

  it("flags a brief over 2000 characters", async () => {
    const user = userEvent.setup();
    render(<HireApp deps={deps()} />);
    await screen.findByRole("radio", { name: /Copy Writer/ });
    await user.click(screen.getByLabelText(/what do you need/i));
    await user.paste("x".repeat(2001));
    expect(screen.getByText(/at most 2000 characters/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /continue to card/i })).toBeDisabled();
  });

  it("creates the job, stores the token and navigates to checkout", async () => {
    const user = userEvent.setup();
    const d = deps();
    render(<HireApp deps={d} />);
    await screen.findByRole("radio", { name: /Copy Writer/ });
    await user.click(screen.getByRole("radio", { name: /Researcher/ }));
    await user.type(screen.getByLabelText(/what do you need/i), BRIEF);
    await user.click(screen.getByRole("radio", { name: /10%/ }));
    await user.click(screen.getByRole("button", { name: /continue to card/i }));
    expect(d.create).toHaveBeenCalledWith({ agentId: "researcher", brief: BRIEF, maxTipCents: 200 });
    expect(JSON.parse(sessionStorage.getItem("hire:job_1")!)).toEqual({ jobId: "job_1", token: "tok_1" });
    expect(d.navigate).toHaveBeenCalledWith("https://checkout.example/pay");
  });

  it("shows a server error in an alert and does not navigate", async () => {
    const user = userEvent.setup();
    const d = deps({ create: vi.fn(async () => { throw new Error("job terms refused"); }) });
    render(<HireApp deps={d} />);
    await screen.findByRole("radio", { name: /Copy Writer/ });
    await user.type(screen.getByLabelText(/what do you need/i), BRIEF);
    await user.click(screen.getByRole("button", { name: /continue to card/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("job terms refused");
    expect(d.navigate).not.toHaveBeenCalled();
  });

  it("shows an alert when the agents cannot be loaded", async () => {
    render(<HireApp deps={deps({ agents: vi.fn(async () => { throw new Error("offline"); }) })} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("offline");
  });

  it("shows each agent's own record and its operator's rules for which cards it takes", async () => {
    const withRecord: Agent[] = [
      { ...agents[0], record: { decided: 4, accepted: 3, rejected: 1 }, customerRules: { maxRejects: { rejects: 2, ofLast: 5 }, newCustomerMaxCents: 5000 } },
      { ...agents[1], record: { decided: 0, accepted: 0, rejected: 0 }, customerRules: {} },
    ];
    render(<HireApp deps={deps({ agents: vi.fn(async () => withRecord) })} />);
    expect(await screen.findByTestId("record-writer")).toHaveTextContent("3 of 4 jobs accepted (75%)");
    expect(screen.getByTestId("record-researcher")).toHaveTextContent(/new agent/i);
    const rules = screen.getByRole("list", { name: /copy writer's rules/i });
    expect(rules).toHaveTextContent("Refuses cards that rejected 2 or more of their last 5 jobs");
    expect(rules).toHaveTextContent("A first job from a new card holds at most $50.00");
    expect(screen.queryByRole("list", { name: /researcher's rules/i })).not.toBeInTheDocument();
    expect(screen.getByText(/you see a preview first, and the full work unlocks when your card is charged/i)).toBeInTheDocument();
  });
});

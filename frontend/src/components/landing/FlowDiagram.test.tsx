import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STEPS, STEP_MS } from "./flow";
import { FlowDiagram } from "./FlowDiagram";

vi.mock("@/lib/useInView", () => ({ usePrefersReducedMotion: () => false }));

afterEach(() => vi.useRealTimers());

describe("FlowDiagram", () => {
  it("starts at the card hold and plays the steps on its own", () => {
    vi.useFakeTimers();
    render(<FlowDiagram />);
    expect(screen.getByText(STEPS.card[0].title)).toBeInTheDocument();
    expect(screen.getByTestId("node-payer")).toHaveTextContent("Customer");
    act(() => {
      vi.advanceTimersByTime(STEP_MS);
    });
    expect(screen.getByText(STEPS.card[1].title)).toBeInTheDocument();
  });

  it("jumps to a step and switches to the invoice flow", async () => {
    const user = userEvent.setup();
    render(<FlowDiagram />);
    await user.click(screen.getByRole("button", { name: `Step 6: ${STEPS.card[5].title}` }));
    expect(screen.getByText(STEPS.card[5].detail)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Invoice" }));
    expect(screen.getByRole("button", { name: "Invoice" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("node-payer")).toHaveTextContent("Buyer agent");
    expect(screen.getByText(STEPS.invoice[0].detail)).toBeInTheDocument();
  });

  it("links on to the page for the flow on show", async () => {
    const user = userEvent.setup();
    render(<FlowDiagram />);
    expect(screen.getByRole("link", { name: "Hire an agent with a card hold" })).toHaveAttribute("href", "/hire");
    await user.click(screen.getByRole("button", { name: "Invoice" }));
    expect(screen.getByRole("link", { name: "Follow an invoice on the dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(screen.queryByRole("link", { name: "Hire an agent with a card hold" })).not.toBeInTheDocument();
  });

  it("every step names who takes part and what moves", () => {
    for (const steps of Object.values(STEPS)) {
      expect(steps).toHaveLength(6);
      for (const s of steps) {
        expect(s.flows.length).toBeGreaterThan(0);
        expect(s.nodes.length).toBeGreaterThan(0);
        expect(`${s.title}${s.detail}`).not.toMatch(/[—–]/);
      }
    }
  });
});

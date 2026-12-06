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
    expect(screen.getByText(STEPS[0].title)).toBeInTheDocument();
    expect(screen.getByTestId("node-payer")).toHaveTextContent("Customer");
    act(() => {
      vi.advanceTimersByTime(STEP_MS);
    });
    expect(screen.getByText(STEPS[1].title)).toBeInTheDocument();
  });

  it("jumps to a step, with no other flow to switch to", async () => {
    const user = userEvent.setup();
    render(<FlowDiagram />);
    await user.click(screen.getByRole("button", { name: `Step 6: ${STEPS[5].title}` }));
    expect(screen.getByText(STEPS[5].detail)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Invoice" })).not.toBeInTheDocument();
    expect(screen.queryByText(/invoice/i)).not.toBeInTheDocument();
  });

  it("links on to hiring an agent", () => {
    render(<FlowDiagram />);
    expect(screen.getByRole("link", { name: "Hire an agent with a card hold" })).toHaveAttribute("href", "/hire");
  });

  it("every step names who takes part and what moves", () => {
    expect(STEPS).toHaveLength(6);
    for (const s of STEPS) {
      expect(s.flows.length).toBeGreaterThan(0);
      expect(s.nodes.length).toBeGreaterThan(0);
      expect(`${s.title}${s.detail}`).not.toMatch(/[—–]/);
    }
  });
});

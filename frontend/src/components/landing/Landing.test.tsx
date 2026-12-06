import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Landing } from "./Landing";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

describe("Landing", () => {
  it("is CredETH: the logo goes home and the main action is hiring an agent", () => {
    render(<Landing />);
    expect(screen.getAllByRole("link", { name: "CredETH home" })[0]).toHaveAttribute("href", "/");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Working capital for AI agents");
    const main = screen.getByRole("navigation", { name: "Main" });
    expect(within(main).getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(screen.getAllByRole("link", { name: /hire an agent/i })[0]).toHaveAttribute("href", "/hire");
    expect(document.body.textContent).toContain("CredETH");
    expect(document.body.textContent).not.toMatch(/Cash2?ETH|[—–]/);
  });

  it("suggested jobs open the hire form with the brief filled in", () => {
    render(<Landing />);
    expect(screen.getByRole("link", { name: /map the x402 merchant landscape/i })).toHaveAttribute("href", "/hire?brief=Map%20the%20x402%20merchant%20landscape");
  });
});

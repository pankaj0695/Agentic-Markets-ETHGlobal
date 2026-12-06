import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Logo } from "./Logo";

describe("Logo", () => {
  it("reads Cash2ETH and links home", () => {
    render(<Logo />);
    const link = screen.getByRole("link", { name: "Cash2ETH home" });
    expect(link).toHaveAttribute("href", "/");
    expect(link).toHaveTextContent("Cash2ETH");
  });
});

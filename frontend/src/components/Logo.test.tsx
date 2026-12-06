import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Logo } from "./Logo";

describe("Logo", () => {
  it("reads CredETH and links home", () => {
    render(<Logo />);
    const link = screen.getByRole("link", { name: "CredETH home" });
    expect(link).toHaveAttribute("href", "/");
    expect(link).toHaveTextContent("CredETH");
  });
});

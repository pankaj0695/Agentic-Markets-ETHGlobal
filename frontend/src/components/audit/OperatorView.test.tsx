import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CardApiError } from "@/lib/hire/api";
import { operatorJobs } from "./fixtures";
import { OperatorView } from "./OperatorView";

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
});

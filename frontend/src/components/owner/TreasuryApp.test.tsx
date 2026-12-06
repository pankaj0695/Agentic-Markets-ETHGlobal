import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import type { Decision, TreasuryView, WireMetaTx } from "@/lib/treasury/api";
import fixture from "@/lib/treasury/fixtures/approve-meta.json";
import { TreasuryApp, type TreasuryDeps } from "./TreasuryApp";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const owner = privateKeyToAccount(`0x${"4c".repeat(32)}`);
const REF = `0x${"12".repeat(32)}`;
const BASE_TX = `0x${"cc".repeat(32)}`;

const treasury: TreasuryView = {
  available: true,
  account: fixture.account,
  owner: owner.address,
  usdcBalance: "40",
  allowance: "25.5",
  caps: { small: "2", daily: "10", large: "50", instantSpentToday: "2" },
  pending: [{ txId: "7", amountUsdc: "15", ref: REF, requester: "0x01", releaseTime: "1800000000" }],
  bridged: [
    { key: "k1", ref: `0x${"34".repeat(32)}`, amount: "2000000", reviewed: false, baseTx: BASE_TX, baseExplorer: "https://sepolia.basescan.org/tx/1", hederaTxId: "0.0.9@1.2", hashscan: "https://hashscan.io/testnet/transaction/0.0.9@1.2" },
  ],
  flows: [],
  open: true,
  topUp: fixture.topUp,
};

const decisions: Decision[] = [
  { cycleId: "c1", at: "", signals: [], proposals: [], verdicts: [], executed: [{ kind: "topUp", ref: REF }], rationale: "Card job JOB-7 is confirmed; a $15 bridge covers the supplier.", hcsSequence: 4, seq: 1 },
];

function deps(over: Partial<TreasuryDeps> = {}) {
  const unsigned = fixture.unsigned as unknown as WireMetaTx;
  const d: TreasuryDeps = {
    treasury: vi.fn(async () => treasury),
    decisions: vi.fn(async () => decisions),
    build: vi.fn(async () => ({ unsigned, typedData: fixture.typedData })),
    submit: vi.fn(async () => ({ kind: "approveMeta", txHash: BASE_TX, explorer: `https://sepolia.basescan.org/tx/${BASE_TX}` })),
    unlock: vi.fn(async () => owner),
    vault: { info: async () => ({ exists: true, address: owner.address, mode: "prf" }), create: async () => ({ address: owner.address, mode: "prf" }) },
    intervalMs: 60_000,
    ...over,
  };
  return d;
}

describe("TreasuryApp", () => {
  it("shows the reserve, what was sent, and the pending request with the officer's reasoning", async () => {
    render(<TreasuryApp deps={deps()} />);
    const pending = await screen.findByRole("region", { name: "Waiting for your approval" });
    expect(within(pending).getByText("$15.00")).toBeInTheDocument();
    expect(within(pending).getByText(/Card job JOB-7 is confirmed/)).toBeInTheDocument();
    const reserve = screen.getByRole("region", { name: "Your reserve" });
    expect(within(reserve).getByText("$40.00")).toBeInTheDocument();
    const sent = screen.getByRole("region", { name: "Sent to your Credit Officer" });
    expect(within(sent).getByText("$2.00")).toBeInTheDocument();
    expect(within(sent).getByRole("link", { name: "Hedera payment" })).toHaveAttribute("href", "https://hashscan.io/testnet/transaction/0.0.9@1.2");
  });

  it("approve unlocks the passkey, signs the bridge-built digest and submits it", async () => {
    const d = deps();
    render(<TreasuryApp deps={d} />);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(d.unlock).toHaveBeenCalledTimes(1);
    expect(d.build).toHaveBeenCalledWith({ kind: "approve", txId: "7" });
    const signed = vi.mocked(d.submit).mock.calls[0][0];
    expect(signed.signature).toMatch(/^0x[0-9a-f]{130}$/);
    const done = await screen.findByRole("list", { name: "Your decisions" });
    expect(within(done).getByText("Approved")).toBeInTheDocument();
    expect(within(done).getByRole("link", { name: "Base transaction" })).toHaveAttribute("href", `https://sepolia.basescan.org/tx/${BASE_TX}`);
  });

  it("shows why an action failed and does not submit", async () => {
    const d = deps({ unlock: vi.fn(async () => privateKeyToAccount(`0x${"5d".repeat(32)}`)) });
    render(<TreasuryApp deps={d} />);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/is not the treasury owner/)).toBeInTheDocument();
    expect(d.submit).not.toHaveBeenCalled();
  });

  it("refuses to sign when the bridge returns a different action than the one clicked", async () => {
    const d = deps();
    render(<TreasuryApp deps={d} />);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" })); // the bridge fake always returns an approval
    expect(await screen.findByText(/not a cancel of a reviewed top-up/)).toBeInTheDocument();
    expect(d.submit).not.toHaveBeenCalled();
  });

  it("says when the treasury is unreachable", async () => {
    render(<TreasuryApp deps={deps({ treasury: async () => ({ available: false }) })} />);
    expect(await screen.findByText(/not reachable right now/)).toBeInTheDocument();
  });
});

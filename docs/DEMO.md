# CredETH demo: one card job, end to end

`pnpm demo` (`scripts/card-demo/demo.sh`) runs one card-backed agent job on Hedera testnet, with Stripe in test mode. A customer hires an agent, Stripe holds the price on a test card, lenders advance USDC against that hold, the agent's worker spends it on a paid API over x402, and the card capture repays the lenders first. It prints the job's transactions as HashScan links and its HCS audit messages.

The website runs the same flow: hire an agent on `/hire`, follow the job on its status page, then accept or reject the work.

## Start the services

Everything below runs on your laptop against Hedera testnet. Full detail and troubleshooting: [CARD_RUN.md](CARD_RUN.md).

```bash
pnpm install && pnpm -r build
pnpm servers                                   # auth server :4020 and MCP server :4030
pnpm -F @credeth/merchant start                # x402 merchant :3003
stripe listen --events payment_intent.amount_capturable_updated,payment_intent.canceled,charge.dispute.created,charge.dispute.closed --forward-to localhost:4050/webhooks/stripe
scripts/card-demo/attestors.sh start           # three hold attestors :4061, :4071, :4081
scripts/card-demo/card.sh                      # card service :4050
NEXT_PUBLIC_CARD_URL=http://localhost:4050 pnpm -F frontend dev   # website :3000 (optional)
```

`.env`, `.env.accounts` and `.env.card-signers` come from the project owner. `STRIPE_SECRET_KEY` must be a test key (`sk_test_…`); the scripts refuse anything else.

Before a job, `scripts/card-demo/status.sh` shows the balances and vault state (read only). Lenders need a credit strategy that funds the operator's risk slab; `pnpm card:liquidity --lender A --usdc 20` previews one and `--send` ships it.

## Run it

```bash
pnpm demo
```

| # | What happens | What it proves |
|---|---|---|
| 1 | Checks that the auth server, MCP server, merchant, the three attestors and the card service answer | The control plane is real services the agents reach over MCP |
| 2 | Hires the first catalogue agent and places a Stripe test hold on card 4242 (`job.sh new`) | Nothing is charged: the customer's money is only held |
| 3 | The attestors confirm the hold on chain (`HoldAttestor`), the card service uploads the receivable with the job commitment, the guarantor signs it, and lenders fund it through the modified SwapVM router on 1inch Aqua | A card hold becomes a receivable that lender capital can fund, at the operator's on-chain rate |
| 4 | The research worker buys from the x402 merchant out of its 2-of-2 spend wallet, inside its budget, and the agent delivers | Agents spend credit only inside the mandate, and every payment is co-signed |
| 5 | The customer accepts with 5 stars (`job.sh accept 5`): the card is captured, `RepaymentRouter` pays lenders principal and fee first, the operator the rest | Lenders are repaid first, from the card payment |
| 6 | Prints the job's transactions (HashScan) and HCS messages, and the website link `/audit/<job>` | Every step has a public, checkable record |

The script waits up to 15 minutes for the work to be delivered (state `passed`) and again for settlement (`DEMO_TIMEOUT_SECONDS`, polled every `DEMO_POLL_SECONDS`). It exits non-zero if a service is down or the job ends `failed`, `released`, `covered` or `cancelled`.

To see the other path, run the steps by hand and reject the work: the hold is released and the operator's stake repays the lenders.

```bash
scripts/card-demo/job.sh new
scripts/card-demo/job.sh show        # repeat until the state is "passed"
scripts/card-demo/job.sh reject
```

Afterwards, `pnpm card:reconcile` checks card payments against on-chain settlements and publishes the fingerprint on HCS (proof of reserves).

## Evidence

Live runs are recorded in [EVIDENCE.md](EVIDENCE.md) with their HashScan links. Earlier sections of that file record the invoice-era build, before CredETH became card-only.

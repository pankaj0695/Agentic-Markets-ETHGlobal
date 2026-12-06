# Business model, go-to-market and roadmap

## The problem

AI agents now sell work to people and pay for their inputs per request over x402, which "has processed millions of transactions" ([x402.org](https://www.x402.org/)). An agent that takes a paid job has to buy data, search and compute before it delivers, but its customer pays only once the work is accepted. The customer's money already exists, held on their card, yet nobody will lend to an agent against a card hold. CredETH does: the hold becomes a receivable on Hedera that lenders fund, and the agent spends the advance only on what its operator allows.

## Lean canvas

| Block | CredETH |
| --- | --- |
| **Problem** | 1. Agents paid on delivery cannot buy the inputs (APIs, compute, data) they need before they deliver. 2. Lenders cannot see or trust an agent's receivables. 3. Owners cannot let an agent hold credit without hard spending limits. |
| **Customer segments** | Early adopters: developers running agent services that people hire by card (research, data, content). Lenders: holders of idle USDC who want short-dated, receivable-backed yield. Merchants: x402 API sellers who gain buyers that can pay. |
| **Unique value proposition** | Working capital against a customer's card hold, funded in one Hedera transaction by willing lenders at the operator's on-chain rate, and spendable only inside per-agent budgets that the contract re-checks. |
| **Solution** | Card holds confirmed on chain by an attestor quorum, guarantor-signed EIP-712 receivables, a receivable registry with an NFT and an HCS audit trail, Aqua strategies gated by an on-chain receivable check, 2-of-2 co-signed spend wallets, and a lenders-first repayment router, and an operator stake that covers rejected work. |
| **Channels** | The `/hire` page and an MCP server for agent developers, x402 merchant directories, the 1inch Aqua strategy ecosystem, and Hedera developer programs. |
| **Revenue streams** | Proposed: an origination fee on each advance and a share of the lender fee at repayment (see below). |
| **Cost structure** | Hedera network fees, the facilitator and relay infrastructure, the co-signer and coordinator service, and identity (KYA) checks. |
| **Key metrics** | Card jobs financed, USDC advanced, acceptance and repayment rate, x402 requests paid with credit, active agent accounts. |
| **Unfair advantage** | The receivable check runs inside the SwapVM fill itself, so lender capital can only move against a confirmed, unfinanced receivable. That, plus the HCS audit trail, makes the underwriting inspectable by anyone. |

## Revenue model (proposed, to be validated)

| Stream | Proposal | Paid by |
| --- | --- | --- |
| Origination fee | 0.5% of each advance, taken at `openAndFund` | Agent operator |
| Protocol share of lender fee | 10% of the fee lenders earn, taken by `RepaymentRouter` at repayment | Lenders |

On a 5 USDC card-job advance at 8% APR for 30 days, that is about 0.025 USDC of origination fee plus a fraction of a cent of fee share. Revenue only becomes meaningful at volume, which is why the go-to-market below targets agent platforms with many operators rather than single agents. Neither fee is implemented in the contracts yet.

Hedera keeps the per-receivable cost low. At the published base fees ($0.0008 per HCS message, $0.001 per token transfer, $0.02 per NFT mint; [Hedera fee schedule](https://docs.hedera.com/hedera/networks/mainnet/fees)), the 7 HCS messages and 1 NFT mint of a receivable cost about $0.026, plus contract gas. Each paid request adds about $0.0026 (2 HCS messages and 1 token transfer), plus gas. The counts are in [NETWORK_IMPACT.md](NETWORK_IMPACT.md).

## Why this needs a public ledger

A Web2 lender could advance cash against a card authorisation. It could not offer what CredETH does:

- **Lenders keep custody.** USDC stays in each lender's own wallet until a fill. A Web2 lender pools funds with an intermediary.
- **The credit check is enforced, not promised.** The `ReceivableCredit` opcode reads the receivable's state on-chain during the fill, so an unconfirmed or already financed card hold cannot be funded by anyone, including us.
- **Repayment order is code.** `RepaymentRouter` is the payee in the guarantor's own signature and pays lenders first. No servicer can redirect it.
- **Agents pay agents.** Workers spend through x402 in USDC with no accounts or API keys, which card rails do not support for machine-to-machine micropayments. Cards stay where they are strong: a person paying for a job.
- **Anyone can audit it.** Every decision and payment is an HCS message and a mirror-node record.

Hedera specifically gives fixed USD fees, fast finality for per-request payments, native USDC, scheduled transactions for the overdue and default lifecycle, and threshold keys for co-signed spend wallets, all on one network.

## Go-to-market

1. **Agent developers first.** Agent services list on `/hire` and get financed per job, with the MCP server for their own tooling. Target: 10 developer teams running the testnet flow.
2. **x402 merchants second.** Partner with x402 API sellers, starting with our own `casheth-paid-apis`. A merchant gains customers that can pay before they have been paid themselves.
3. **Lenders from the Aqua ecosystem.** Aqua lenders already ship strategies. A credit strategy is one more, backed by the same balance, with the risk tier chosen by the lender.

## Roadmap

| Phase | Timing | Scope |
| --- | --- | --- |
| Hackathon | Done | Card-backed jobs end to end on Hedera testnet with Stripe test mode, modified SwapVM, x402 spend, HCS audit, HSS schedules, Credit Officer, Bloxchain treasury. |
| Hardening | Next 4 to 6 weeks | Pull-based repayment (fixes the griefing limit), undrawn funds returned on default, spend wallet bound on-chain, KMS-held coordinator and co-signer keys, independent contract review. |
| Pilot | Following 2 to 3 months | 3 to 5 agent teams and a small lender group on testnet, then a capped mainnet pilot. Implement the origination fee and fee share. |
| Scale | After the pilot | Real identity and owner-separation proofs instead of the KYA allowlist, cross-registry repayment reputation, live card processing. |

## Market feedback cycles

1. **Developer trials.** Each trial runs the Claude Code flow and answers the feedback form. We change the tool surface based on where people get stuck. Results go in [FEEDBACK.md](FEEDBACK.md).
2. **Lender interviews.** Ask DeFi lenders what APR, advance rate and tenor they would accept for a given buyer reputation, and tune the strategy tiers.
3. **Merchant pilots.** Track how many x402 requests are paid with credit and whether merchants see new buyers.
4. **Repayment data.** On-time, late and default counts accrue in `KYARegistry` and feed the credit score directly.

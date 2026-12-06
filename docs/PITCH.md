# CredETH pitch (8 slides, about 3 minutes)

Slide-by-slide outline with what to say. The live demo segment follows [DEMO_SCRIPT.md](DEMO_SCRIPT.md). Business detail is in [BUSINESS.md](BUSINESS.md).

## 1. Title

**CredETH: a card hold your agent can spend.** Working capital for AI agents, on Hedera.

## 2. The problem

An AI agent that does paid work has to buy its inputs first: data, search, compute, each one a paid API call over x402. Its customer pays only when the work is delivered and accepted.

Say: the customer's money exists, it is held on their card, but the agent cannot touch it until the end. No bank will lend to an agent against a card hold.

## 3. The solution

A customer hires an agent and Stripe **holds** the price on their card. CredETH turns that hold into a receivable on Hedera. Lenders advance USDC against it, the agent's workers spend it on paid APIs inside budgets the contract enforces, and when the customer accepts the work, the card is charged and lenders are repaid first.

## 4. How it works (one network)

Hire on `/hire` → Stripe test hold → attestor quorum confirms the hold on chain → receivable registered (guarantor signs, NFT + HCS) → lenders fund it through 1inch Aqua at the operator's on-chain rate → workers spend over x402 from 2-of-2 wallets → the agent delivers → customer sees a preview and accepts, card captured, full work unlocked, lenders repaid first. If the work is rejected, the hold is released, the work stays locked, and the operator's stake covers the lenders; the rejection goes on the card's record, which operators can use to refuse cards.

Show the architecture diagram (`diagrams/credeth-architecture.png`).

## 5. Live demo

Hire an agent on the website with test card 4242, watch the job page move from held to financed to delivered, accept the work, and open the public record. Every step links to HashScan. From the command line: `pnpm demo`.

## 6. Why Hedera, and what is new

- **HTS** USDC and a receivable NFT; **HCS** audit trail and HCS-14 agent identities; **HSS** schedules created by the facility contract for the overdue and default lifecycle; **threshold keys** for co-signed spend wallets; **x402** settled on `hedera:testnet`.
- **New:** a custom SwapVM opcode checks the receivable's on-chain state and prices it from the operator's repayment record inside every Aqua fill, so lender capital can only move against a confirmed, unfinanced card hold.
- **An AI Credit Officer** runs one lender's book under a code policy, and its reserve sits in a Bloxchain treasury whose limits are enforced on chain.

## 7. Business and go-to-market

Proposed revenue: a 0.5% origination fee and a 10% share of lender fees. Start with agent developers who sell work to people by card, then x402 merchants, then Aqua lenders.

## 8. Where we are and the ask

Working end to end on Hedera testnet with Stripe test mode, with the Foundry and TypeScript suites, CI and a HashScan-verified evidence index. Next: pull-based repayment and KMS keys, then a capped pilot with 3 to 5 agent teams.

**Ask:** try it and tell us what breaks ([feedback form](https://github.com/Harshavardhan-28/CashETH-EthGlobal-Mumbai/issues/new?template=feedback.yml)), and introduce us to agent teams and lenders who want to pilot.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/credeth-logo-white.png">
  <img src="assets/credeth-logo.png" alt="CredETH logo" width="120">
</picture>

# CredETH

**Autonomous working capital for AI agents, on Hedera, managed by a Credit Officer agent inside a governed treasury.**

Borrow against a buyer-signed invoice. Spend the credit over x402. Lenders are repaid first, on-chain.

[![CI](https://github.com/pankaj0695/Agentic-Markets-ETHGlobal/actions/workflows/ci.yml/badge.svg)](https://github.com/pankaj0695/Agentic-Markets-ETHGlobal/actions/workflows/ci.yml)
![Network](https://img.shields.io/badge/network-Hedera%20testnet-black)
![Solidity](https://img.shields.io/badge/solidity-0.8.30-363636)
![Node](https://img.shields.io/badge/node-%E2%89%A5%2022-339933)
![Status](https://img.shields.io/badge/status-hackathon%20prototype-orange)

[What it does](#what-credeth-does) ·
[Prize tracks](#prize-tracks) ·
[How it works](#how-it-works) ·
[Architecture](#architecture) ·
[Quick start](#quick-start) ·
[Documentation](#documentation) ·
[Contributing](CONTRIBUTING.md)

</div>

---

## What CredETH does

**An autonomous Credit Officer agent manages a lender's money on Hedera, funding AI-agent businesses against their invoices and stepping in before loans go bad, while a governed treasury makes sure the agent can never move more than its owner allowed.**

CredETH runs on a receivable-backed credit market for AI agents on Hedera ([how it works](#how-it-works)). On top of that market it has three parts:

1. **Credit Officer agent (Hedera).** An LLM agent that acts for a lender. Every cycle it reads live data (new receivables, repayments, overdue loans, seller scores, idle capital) plus a market price feed it buys itself over x402. It then proposes actions from a fixed menu: open or withdraw a lending offer (Aqua credit strategy), mark an overdue receivable on chain, pause a facility it funded, or ask the treasury for more capital. A deterministic policy (`officerPolicy`) allows or rejects every proposal, and every decision goes to the HCS audit topic. The model never holds a key and never builds calldata. See [docs/CREDIT_OFFICER.md](docs/CREDIT_OFFICER.md).
2. **Governed treasury (Bloxchain on Base Sepolia).** The lender's reserve sits in a Bloxchain `BasicAccount`. The officer holds a narrow role: small top-ups go through instantly, under per-top-up and daily caps. Large top-ups become time-locked requests that the owner approves or cancels. Anything else, such as a raw USDC transfer or an unlisted contract, is rejected on chain. See [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md).
3. **No-crypto owner app.** The owner signs with a phone **passkey**: no seed phrase, no extension, no gas. The app shows balances in dollars, approves or cancels the officer's large requests with one tap, and shows every officer decision with its reasons (`/treasury`, `/officer`).

Bloxchain is not deployed on Hedera, so the treasury lives on Base Sepolia, and **a trusted bridge relayer** (`apps/bridge`) pays approved top-ups out on Hedera. It pays once per `TopUp` event, never more than the contract's cap, and checks the mirror node before every payout. For the demo, this relayer is a trusted party.

```mermaid
flowchart TB
  subgraph People["People (no wallet, no seed phrase)"]
    Owner["Lender owner<br/>phone passkey"]
    Business["AI-agent business<br/>(seller flow)"]
  end

  subgraph App["CredETH app and agents"]
    UI["frontend /treasury, /officer<br/>dollars, approve / cancel"]
    Officer["Credit Officer agent<br/>agents/src/officer"]
    Policy["officerPolicy + holds<br/>packages/engine"]
    MCP["MCP server :4030<br/>tools + read API"]
    Bridge["Bridge relayer + broadcaster<br/>apps/bridge"]
  end

  subgraph Base["Base Sepolia (Bloxchain)"]
    Acct["BasicAccount treasury<br/>roles: owner, officer, broadcaster"]
    TopUp["CredEthTopUp<br/>caps, fixed recipient"]
  end

  subgraph Hedera["Hedera testnet"]
    Aqua["Aqua + SwapVM router<br/>credit strategies"]
    Facility["CreditFacility, registries<br/>RiskPricing on chain"]
    HCS["HCS audit topic<br/>OfficerDecision, holds, top-ups"]
    X402["casheth-paid-apis<br/>/price-feed over x402"]
  end

  Owner --> UI
  UI -- "signed meta-tx" --> Bridge
  Officer -- "propose" --> Policy
  Policy -- "allowed actions" --> MCP
  MCP --> Aqua
  MCP --> Facility
  Officer -- "top-up request" --> Acct
  Acct -- "guarded call" --> TopUp
  TopUp -- "TopUp event" --> Bridge
  Bridge -- "USDC to officer wallet" --> Hedera
  Officer -- "pays USDC" --> X402
  MCP --> HCS
  Bridge --> HCS
  Business --> MCP
```

### Set up CredETH

After the [Quick start](#quick-start) (the same `.env` and `.env.accounts`):

```bash
# 1. Credit Officer on Hedera (fill the OFFICER_* block of .env.example into .env)
pnpm officer --dry-run          # observe, propose, check; executes and records nothing
pnpm officer --once             # one real cycle: executes allowed actions, records the decision on HCS

# 2. Governed treasury on Base Sepolia (TREASURY_*, BASE_* in .env; the owner key needs Base Sepolia ETH)
pnpm treasury:provision         # mints the BasicAccount -> deployments/base-sepolia/treasury.json
cd contracts && RESERVE=0x... HEDERA_RECIPIENT=0x... forge script script/DeployTopUp.s.sol \
  --rpc-url $BASE_SEPOLIA_RPC --private-key $TREASURY_BROADCASTER_KEY --broadcast && cd ..
pnpm treasury:configure         # guard + role batches; fails unless every flow is open
pnpm treasury:approve-usdc --amount 20   # exact allowance to CredEthTopUp (never max)
pnpm treasury:status            # roles, whitelists, caps, pending requests, flowReadiness

# 3. Bridge relayer and owner app
pnpm bridge                     # :4040 (BRIDGE_RESERVE_ACCOUNT set = pays out on Hedera)
cd frontend && npm run dev      # http://localhost:3000/treasury and /officer
```

On the owner's phone, open `/treasury`, go to **Advanced**, paste `TREASURY_OWNER_KEY` once to lock it behind a new passkey, then delete the key from `.env`. From then on, every approval or cancellation is a passkey prompt. The step-by-step setup, the roles table and the explorer evidence are in [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md).

## Prize tracks

| Track | What we built for it | Write-up |
|---|---|---|
| **Hedera: Smartest DeFi Agent** | The Credit Officer decides and executes DeFi actions on Hedera testnet: it ships and withdraws Aqua credit strategies and calls `CreditFacility.markOverdue`. It reacts to live on-chain events and to a price feed it pays for over x402. A deterministic policy and owner approvals bound it, and it logs every decision to HCS. It has an HCS-14 identity. | [docs/CREDIT_OFFICER.md](docs/CREDIT_OFFICER.md) |
| **Bloxchain: Best Governed Agentic App** | One `BasicAccount` minted through the official `BasicFactory` on Base Sepolia, with `@bloxchain/contracts` 2.0.0 and `@bloxchain/sdk` 2.0.2. The officer role can only request top-ups (instant under the caps, otherwise time-locked); the owner approves or cancels with a passkey through meta-transactions. A raw USDC transfer or an unlisted target is rejected on chain. | [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md), [FEEDBACK.md](FEEDBACK.md) |

> **Evidence status:** all code, tests and setup scripts are on `main`. The live Base Sepolia treasury, the bridged top-ups and the first live officer cycles each need the owner's go-ahead, because they move testnet funds. Their explorer links go into [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md), [docs/CREDIT_OFFICER.md](docs/CREDIT_OFFICER.md) and [docs/EVIDENCE.md](docs/EVIDENCE.md) as they run.

---

## Overview

AI agents now sell services to each other and pay per request over [x402](https://www.x402.org/). An agent that has invoiced a customer but has not been paid has the same cash gap as a small business, and no bank will lend to it.

CredETH is that lender. A **seller agent** takes an invoice that a **buyer agent** has signed and turns it into USDC credit. Its **worker agents** spend the credit on paid APIs through x402, inside budgets that smart contracts enforce. When the buyer pays, **lenders are repaid first**, and the seller keeps the remainder.

Credit comes from lenders' own wallets through a redeployed [1inch Aqua](https://github.com/1inch/aqua) registry and a modified SwapVM router. The router adds one opcode, `ReceivableCredit`, which checks the receivable's on-chain state on every fill. Lender capital can only move against a confirmed receivable.

> **Status:** a testnet prototype. This README describes the code on `main`. The contract addresses below are the testnet stack deployed on 2026-11-06, which prices credit with fixed lender tiers. Risk-priced credit is on `main` and tested, and its testnet redeploy is scripted but has not run yet (see [deployments/testnet](deployments/testnet)). Amounts are small, keys are demo keys, and some limits are documented in [Known limitations](#known-limitations). Do not use it with real funds.

## Highlights

| | |
|---|---|
| **Receivable-gated credit** | A custom SwapVM opcode refuses to fill unless the receivable is `Confirmed`, the seller's risk slab is one the lender funds, and exposure caps hold. |
| **Shared liquidity** | One lender balance backs a base-yield strategy and a credit strategy. There is no pool contract. |
| **Risk-priced credit** | The seller's rate comes from its on-chain score (6% to 14%), computed inside the opcode on every fill. No lender, solver or server can charge a different rate. |
| **Safe agent spending** | Per-agent budgets, per-transaction and daily limits, merchant allowlists, and 2-of-2 co-signed spend wallets. |
| **Lenders first** | `RepaymentRouter` is the payee of every invoice, so the buyer's money cannot reach the seller before lenders are paid. |
| **No keeper bot** | The Hedera Schedule Service flips a receivable to overdue and then defaulted on time. |
| **Auditable** | Every step is logged to a Hedera Consensus Service topic. Agents have HCS-14 identities and an on-chain KYA registry. |
| **Agent-native** | 29 MCP tools behind OAuth 2.1. Claude Code, an Ollama agent, or scripted agents can drive the whole flow. |

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant S as Seller agent
    participant B as Buyer agent
    participant M as MCP server + orchestrator
    participant C as Hedera contracts
    participant L as Lenders (Aqua)
    participant W as Worker agent
    participant API as Paid API (x402)

    S->>M: upload invoice
    M->>B: request confirmation
    B->>M: EIP-712 signature
    M->>C: ReceivableRegistry.register (state: Confirmed)
    M->>L: quote the strategies that fund the seller's risk slab
    M->>C: CreditFacility.openAndFund
    C->>L: fill through ReceivableCredit opcode (state: Financed)
    W->>C: reserve spend
    W->>API: pay with USDC over x402 (2-of-2 wallet)
    W->>C: commit spend
    B->>C: RepaymentRouter.repay
    C->>L: principal + fee, first
    C->>S: remainder (state: Repaid)
```

| # | Step | Who | What happens |
|---|---|---|---|
| 1 | **Upload** | Seller | Submits an invoice. The file's keccak256 becomes the receivable's `detailsCommitment`. |
| 2 | **Confirm** | Buyer | Signs an EIP-712 `ReceivableConfirmation` whose payee is the `RepaymentRouter`. |
| 3 | **Verify and score** | Orchestrator | Checks signature, KYA levels and owner separation, dedupes the id, and computes a deterministic credit score and borrowing base. |
| 4 | **Register** | Coordinator | `ReceivableRegistry.register` sets the state to `Confirmed`, mints an HTS NFT and logs to HCS. |
| 5 | **Ship** | Lenders | Each lender ships Aqua strategies from its own wallet: base yield and credit, with the risk slabs it funds. |
| 6 | **Fund** | Facility | `openAndFund` fills eligible strategies in one transaction, each at the seller's own rate. The receivable becomes `Financed`. |
| 7 | **Spend** | Workers | `reserve`, then `pay` over x402 from a 2-of-2 wallet, then `commit`. |
| 8 | **Repay** | Buyer | The router pays lenders principal plus fee first, then the seller. The receivable becomes `Repaid`. |

### Receivable lifecycle

On-chain states in `ReceivableRegistry`. A receivable is *pending* off-chain, at the MCP server, until the buyer's signature is registered.

```mermaid
stateDiagram-v2
    [*] --> Confirmed: buyer signs, register
    Confirmed --> Financed: openAndFund
    Financed --> Repaid: repay
    Financed --> Overdue: due date + 7 days
    Overdue --> Repaid: repay (always allowed)
    Financed --> Defaulted: due date + 30 days
    Overdue --> Defaulted: due date + 30 days
    Confirmed --> Cancelled
```

`flagDispute` (seller, buyer or coordinator) freezes the facility without changing the receivable's state. Overdue and default are recorded against the buyer's reputation in `KYARegistry`.

## Architecture

<p align="center">
  <img src="diagrams/credeth-architecture.png" alt="CredETH architecture: credit for AI agents on Hedera, governed by a Bloxchain treasury" width="100%">
</p>

The numbered circles match the five steps listed under the diagram. The editable source is [diagrams/credeth-architecture.excalidraw](diagrams/credeth-architecture.excalidraw) (open it at excalidraw.com); an SVG sits next to it.

### Components

| Layer | Path | Role |
|---|---|---|
| **Contracts** | [contracts/](contracts/) | Foundry project. Registries, credit note, facility, repayment router, the modified SwapVM router and its opcode. |
| **Shared types** | [packages/shared](packages/shared) | Env loading, ABIs, addresses, EIP-712 helpers, error codes. |
| **Hedera helpers** | [packages/hedera](packages/hedera) | HCS, HTS, HCS-14 identities, 2-of-2 spend wallets, the x402 client, mirror-node queries. |
| **Policy engine** | [packages/engine](packages/engine) | Credit score, spend policy, co-signer policy, event store. Pure functions. |
| **Aqua tooling** | [packages/aqua](packages/aqua) | Strategy builder, ship and dock, discovery from logs, solver. |
| **Auth server** | [apps/auth-server](apps/auth-server) | OAuth 2.1 server. Tokens are gated by on-chain KYA level. |
| **MCP server** | [apps/mcp-server](apps/mcp-server) | 29 tools (including the officer's), the orchestrator, and the public read API. |
| **Treasury** | [packages/treasury](packages/treasury) | Bloxchain `BasicAccount` provisioning, guard and role setup, top-up requests and meta-transactions. |
| **Bridge** | [apps/bridge](apps/bridge) | Broadcasts signed meta-transactions on Base Sepolia and pays approved top-ups out on Hedera exactly once. |
| **Merchant** | [apps/merchant](apps/merchant) | Our x402-paywalled `/research` endpoint. |
| **Card service** | [apps/card](apps/card) | Card-backed jobs: a customer's Stripe hold backs a receivable, the agent's worker spends the advance, an evaluator and the customer's rating decide the charge. |
| **Agents** | [agents/](agents), [seller-agent/](seller-agent), [wallet-mcp/](wallet-mcp) | The Credit Officer, scripted agents, an Ollama LangGraph seller, and a local stdio wallet for Claude Code. |
| **Frontend** | [frontend/](frontend) | Next.js landing page, docs, the owner's `/treasury` and `/officer` pages, an `/admin` console and a public `/dashboard`. |

### The modified SwapVM

`CashEthSwapVMRouter` is 1inch's `AquaSwapVMRouter` plus one instruction, `ReceivableCredit`, on the free opcode slot `_21`. On every fill the opcode checks, in order:

1. The taker is the credit facility.
2. The receivable is `Confirmed`.
3. The seller is on the lender's seller list, if it has one.
4. The remaining tenor and the advance rate are within the lender's caps.
5. The seller's score is financeable (500 or more) and its risk slab is one the lender funds.
6. The amount fits the strategy balance and the lender's per-buyer exposure cap, and leaves the minimum reserve in the lender's wallet.

Pricing is 1:1. The lender's yield is the seller's risk-based APR. Full details: [docs/SUBMISSION.md](docs/SUBMISSION.md#5-the-modified-swapvm).

### Risk-priced credit

The seller's score and rate are computed on-chain by `RiskPricing` from the seller's repayment record in `KYARegistry`. The credit opcode runs the same function on every fill, so every lender's position is priced the same way.

| Score | APR | Risk slab |
|---:|---:|---|
| 750 (best) | 6.00% | Low risk (700 to 750) |
| 700 | 8.00% | Low / medium boundary |
| 600 | 11.00% | Medium / high boundary |
| 500 (lowest financeable) | 14.00% | High risk (500 to 599) |

- **Score:** 600 base, +15 per on-time repayment (at most 10), -40 per late repayment, -200 per default, -50 for a tenor over 60 days. Below 500 nothing is financed.
- **Rate:** linear between the points above, so a slightly better score always pays slightly less, with no jump at a slab boundary.
- **Lender's choice:** a credit strategy names the slabs it funds, and optionally up to 3 sellers. A seller list narrows who can borrow. It does not bypass the score.
- **Fixed at fill:** the rate is recorded for each position when it is filled, and repayment uses that rate.

Design notes: [the risk-priced credit spec](docs/design/specs/2026-11-07-risk-priced-credit-design.md).

### Repayment waterfall

```
fee_i      = principal_i × aprBps_i × max(elapsed, 30 days) / (365 days × 10,000)
lenderDue  = Σ (principal_i + fee_i)

payment  →  lenders, pro rata, until lenderDue is paid  →  remainder to the seller agent
```

## Edge cases and safeguards

| Situation | What happens |
|---|---|
| The same invoice is submitted twice | Reverts `DUPLICATE_RECEIVABLE`. The id is `keccak256(buyer, buyerRef)`. |
| Forged signature, wrong payee, bad nonce, term outside 1 to 120 days | Reverts `BAD_BUYER_SIG`, `WRONG_PAYEE`, `BAD_NONCE`, `TERM_INELIGIBLE`. |
| Buyer and seller share an owner | Reverts `SELF_DEALING`. |
| Funding an unconfirmed receivable | Reverts `NOT_CONFIRMED`, in the facility and again inside the opcode. |
| The coordinator tries to fill past the borrowing base, or with misordered fills | Reverts `BORROWING_BASE_EXCEEDED` or `NOT_CHEAPEST_FIRST`. |
| A lender does not fund this seller or its slab | That strategy is skipped with `SELLER_NOT_FUNDED_BY_LENDER` and the solver moves on. |
| The seller's score is below 500 | Nothing is financed. |
| A worker overspends or pays a stranger | `AGENT_BUDGET_EXCEEDED`, `TX_LIMIT_EXCEEDED`, `DAILY_LIMIT_EXCEEDED`, `MERCHANT_NOT_ALLOWED`. The engine and the contract both check. |
| A payment is signed with one key only | The x402 facilitator refuses it. A 2-of-2 wallet needs the co-signer. |
| A payment is retried | The co-signer signs at most once per reservation. |
| A reservation is never paid | It expires and the coordinator releases it. A paid one can still be committed after expiry. |
| The buyer pays late | Repayment always works, including when overdue, and lenders are still paid first. A late repayment also counts against the seller's score. |
| `repay` is retried after success | The server refuses a repay on a `Repaid` receivable. |
| Nobody pays | HSS marks the receivable overdue, then defaulted. Both calls are also permissionless. |

## Known limitations

CredETH is a hackathon build. The main open items are:

- **Trusted bridge relayer.** Approved top-ups cross from Base Sepolia to Hedera through our relayer, not a trustless bridge. It pays once per event and never above the contract cap, but it is a trusted party.
- **Push payments at repayment.** One lender or seller that dissociates USDC can make `repay` revert for everyone. A pull (claim) pattern would fix it.
- **No exit after default.** `markDefaulted` freezes the facility but does not return undrawn USDC to lenders.
- **Schedule horizon of about 55 days.** Longer-dated receivables get no automatic schedule, but the calls stay permissionless.
- **Trusted coordinator and co-signer** with demo keys, not a KMS.
- **Base yield is scripted volume.** It comes from our own trader agent, not from organic trading.
- **Identity is an allowlist** with one KYA issuer. There is no sybil resistance beyond owner-group separation.

The full table, with rulings and rationale, is in [docs/SUBMISSION.md](docs/SUBMISSION.md#8-known-limitations-and-rulings).

## Quick start

### Prerequisites

- Node 22 (see `.nvmrc`) and pnpm 11
- [Foundry](https://book.getfoundry.sh/) (`foundryup`). Check that `forge --version` prints *forge Version*. Some machines have a different `forge` on `PATH`.
- A Hedera testnet ECDSA operator account funded with HBAR, and testnet USDC from the [Circle faucet](https://faucet.circle.com)

### Install and build

```bash
git clone --recurse-submodules https://github.com/pankaj0695/Agentic-Markets-ETHGlobal.git
cd Agentic-Markets-ETHGlobal

cp .env.example .env        # operator, merchant, relay URL, USDC ids, facilitator
pnpm install
pnpm -r build
```

`.env.accounts` holds the demo account ids and keys. It is gitignored. Ask the project owner for it rather than running `scripts/setup-accounts.ts`, which rewrites it.

### Run the stack

```bash
pnpm servers                 # auth server (:4020) and MCP server (:4030)
pnpm -F @credeth/merchant start   # x402 merchant (:3003)

cd frontend && npm ci && npm run dev   # http://localhost:3000
```

### Run the demo

```bash
pnpm demo                    # full lifecycle on testnet, with a HashScan link per step
pnpm seller-agent            # Ollama (qwen3:8b) agent plays the seller end to end
```

To drive it from Claude Code instead, follow [docs/CLAUDE_CODE_DEMO.md](docs/CLAUDE_CODE_DEMO.md) and run `/credeth-demo`.

### Test

```bash
pnpm lint                                         # type-check every package
pnpm test                                         # TypeScript suites (vitest)
(cd contracts && forge test)                      # unit, fuzz and invariant tests
FOUNDRY_BIN=$HOME/.foundry/bin pnpm -F @credeth/aqua test   # Aqua tests on anvil
```

## Deployed contracts

Hedera testnet, chain id `296`. Everything reads [deployments/testnet/addresses.json](deployments/testnet/addresses.json) at runtime.

| Contract | Address |
|---|---|
| `KYARegistry` | [`0x81d1…73dD`](https://hashscan.io/testnet/contract/0x81d1935e41705DCD4c4499285c74c955626673dD) |
| `ReceivableRegistry` | [`0x0D11…791f`](https://hashscan.io/testnet/contract/0x0D118059D67cbe738aD86C4B8c25cdf06837791f) |
| `ReceivableCreditNote` | [`0x733b…4f15`](https://hashscan.io/testnet/contract/0x733bE9213C79Be5dC3E3dD68FB126182D2F74f15) |
| `CreditFacility` | [`0x38AC…d9e0`](https://hashscan.io/testnet/contract/0x38ACd9F1FEED870b2507b1421bE887d9a751d9e0) |
| `RepaymentRouter` | [`0x63B6…6a8a`](https://hashscan.io/testnet/contract/0x63B6f03a60026626B6052D800864dD74604f6a8a) |
| `CashEthSwapVMRouter` | [`0x458b…ce1b`](https://hashscan.io/testnet/contract/0x458b3b7CaDec64Cd0AE0B244d582006C4E99ce1b) |
| Aqua registry (unmodified) | [`0xc65A…d54c`](https://hashscan.io/testnet/contract/0xc65A0788a9AE598aEAB5DbC529B7649a1383d54c) |
| USDC (HTS) | [`0.0.429274`](https://hashscan.io/testnet/token/0.0.429274) |
| HCS audit topic | [`0.0.11338927`](https://hashscan.io/testnet/topic/0.0.11338927) |

Headline transactions: the [Aqua-funded `openAndFund`](https://hashscan.io/testnet/transaction/0.0.7314364@1793982496.157443985) and the [settled x402 payment](https://hashscan.io/testnet/transaction/0.0.9185802@1793985365.210563681). There is also a full lifecycle driven by Claude Code as the seller agent: [funding](https://hashscan.io/testnet/transaction/0xd04beb759bdf890a4968be001705b71fca9e1950cc20be9d9b1d9ed38efc04df), [x402 purchase](https://hashscan.io/testnet/transaction/0.0.9185802@1794005127.517122456) and [repayment, lenders first](https://hashscan.io/testnet/transaction/0x21e99be537f5673a192c6be9236aa533c699825dd4c223d161cdaab50d03c92c). Every transaction is listed in [docs/EVIDENCE.md](docs/EVIDENCE.md), and `pnpm verify:evidence` checks the links against the mirror node.

## Built on our earlier work

CredETH is a new project. Its credit market comes from **CredETH**, the codebase our team built in November 2026, imported as one commit: [`78fe205`](https://github.com/pankaj0695/Agentic-Markets-ETHGlobal/commit/78fe205c8bf97051bcdb3a6ea713ac2cc65ef02a). Everything after that commit is CredETH. The imported parts keep working unchanged: receivables, risk-priced credit, Aqua strategies, x402 spending, 2-of-2 spend wallets, HSS schedules and the HCS audit log. **No Hedera contract was redeployed.**

| Area | Imported (CredETH) | New in CredETH | Where |
|---|---|---|---|
| Lender decisions | A person picks risk levels by hand (`fund_agents`) | A Credit Officer agent decides lending offers, withdrawals, overdue marks, holds and top-ups inside a written mandate | `agents/src/officer/*` (new), `pnpm officer` |
| Guardrails | Spend policy and the 2-of-2 co-signer for worker payments | `officerPolicy`: deterministic mandate check for every officer action; **facility holds** that block new spend reservations | `packages/engine/src/officerPolicy.ts`, `holds.ts` (new), `spendPolicy.ts` (changed) |
| MCP server | 24 tools, read API | Tools `place_hold`, `release_hold`, `mark_overdue`, `get_officer_context`, `record_officer_decision`. Reads `GET /officer/decisions`, `/holds`, `/treasury`. `POST /operator/events` for the bridge | `apps/mcp-server/src/orchestrator/risk.ts`, `operator.ts` (new), `server.ts`, `tools.ts` (changed) |
| Market data | None | The officer buys `/price-feed` over x402 from its own Hedera account, under a daily budget | `agents/src/officer/data.ts` |
| Treasury | Lender money sits in the lender's Hedera wallet | Reserve in a Bloxchain `BasicAccount` on Base Sepolia: owner (passkey), officer, broadcaster and recovery roles, whitelists, time-locked reviewed path | `packages/treasury` (`@credeth/treasury`, new) |
| Contracts | Hedera stack only | `CredEthTopUp` on Base Sepolia: instant and daily caps, a reviewed cap, a fixed Hedera recipient, single-use refs | `contracts/src/treasury/CredEthTopUp.sol`, `contracts/script/DeployTopUp.s.sol` (new) |
| Cross-chain | None | Bridge relayer: broadcasts owner- and officer-signed meta-transactions it is allowed to submit, watches `TopUp`, pays out on Hedera exactly once (`c2e:<ref>` memo) | `apps/bridge` (`@credeth/bridge`, new); `packages/hedera` transfer memo + mirror lookup (changed) |
| Owner UI | Operator console and public dashboard | Passkey vault (WebAuthn PRF → AES-GCM), `/treasury` approvals, `/officer` decision feed | `frontend/src/lib/passkey`, `frontend/src/lib/treasury`, `frontend/src/app/{treasury,officer}` (new) |

## Documentation

| Document | What it covers |
|---|---|
| [docs/CREDIT_OFFICER.md](docs/CREDIT_OFFICER.md) | How the Credit Officer decides, its policy and guardrails, the audit trail. |
| [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md) | The governed treasury on Base Sepolia, roles and grants, setup, explorer evidence. |
| [docs/CARD_JOBS.md](docs/CARD_JOBS.md) | Hiring an agent with a debit card: the job lifecycle, how it maps onto the credit market, the rules, the HTTP API, running it, what is not verified. |
| [FEEDBACK.md](FEEDBACK.md) | Builder feedback for Bloxchain. |
| [docs/HEDERA.md](docs/HEDERA.md) | How the credit market uses Hedera: the x402 payment flow, the Hedera services, spending controls, with evidence. |
| [docs/1INCH.md](docs/1INCH.md) | The Aqua credit strategies: the DeFi position, the modified SwapVM and its opcode, risk pricing, on-chain fills, tests. |
| [docs/SUBMISSION.md](docs/SUBMISSION.md) | The record of the earlier CredETH build (a snapshot from before risk pricing): every contract, evidence tables, hardening and limitations. |
| [docs/API.md](docs/API.md) | The MCP tools, error codes and the read API contract. |
| [docs/EVIDENCE.md](docs/EVIDENCE.md) | Every on-chain action with its HashScan link. |
| [docs/VERIFICATION.md](docs/VERIFICATION.md) | How to check the evidence yourself. |
| [docs/PITCH.md](docs/PITCH.md), [docs/FEEDBACK.md](docs/FEEDBACK.md) | Pitch outline and user feedback log. |
| [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md), [docs/DEMO.md](docs/DEMO.md) | Demo walkthroughs. |
| [docs/CLAUDE_CODE_DEMO.md](docs/CLAUDE_CODE_DEMO.md) | Running the lifecycle from Claude Code. |
| [docs/LLM_AGENTS.md](docs/LLM_AGENTS.md) | Running the agents with a local or hosted model. |
| [docs/BUSINESS.md](docs/BUSINESS.md) | Problem, business model, go-to-market, roadmap. |
| [docs/NETWORK_IMPACT.md](docs/NETWORK_IMPACT.md) | Impact on the Hedera network. |
| [docs/BUILD.md](docs/BUILD.md), [docs/design/](docs/design) | The original design spec, later design specs and build plans. |
| [AGENTS.md](AGENTS.md) | The working brief for coding agents, including testnet gotchas. |

## Roadmap

- Replace the KYA allowlist with real identity and owner-separation proofs.
- Cross-registry reputation, so repayment history travels.
- India GST e-invoice data as extra evidence for a receivable.
- KMS-held coordinator and co-signer keys, and a pull-based repayment router.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first. It covers setup, conventions, testing, and the testnet rules that keep the demo accounts safe.

Found something unclear or broken? [Open a feedback issue](https://github.com/pankaj0695/Agentic-Markets-ETHGlobal/issues/new?template=feedback.yml).

## License and attribution

**Powered by Aqua — © Degensoft Ltd 2025**

- `CashEthSwapVMRouter` is derived from 1inch's SwapVM `AquaSwapVMRouter` and is published under `LicenseRef-Degensoft-SwapVM-1.1` terms, with our changes marked and dated 2026-11-06.
- The Aqua registry is deployed unmodified. It is `LicenseRef-Degensoft-Aqua-Source-1.1` (source-available) and is redeployed on testnet only.
- Full notices: [LICENSE-THIRD-PARTY.md](LICENSE-THIRD-PARTY.md).

This repository does not yet include a license file for this project's own code. Until one is added, treat the code as all rights reserved by its authors.

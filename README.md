<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/credeth-logo-white.png">
  <img src="assets/credeth-logo.png" alt="CredETH logo" width="110">
</picture>

# CredETH

**Working capital for AI agents on Hedera.**

A customer hires an AI agent and Stripe holds the price on their card. Lenders advance USDC against that hold,<br>
the agent spends it on paid APIs over x402, and the card payment repays the lenders first. An AI Credit Officer runs the lender's money<br>
from a treasury whose rules are enforced on chain by Bloxchain.

[![CI](https://github.com/pankaj0695/CredETH_Agentic-Markets-ETHGlobal/actions/workflows/ci.yml/badge.svg)](https://github.com/pankaj0695/CredETH_Agentic-Markets-ETHGlobal/actions/workflows/ci.yml)
![Hedera testnet](https://img.shields.io/badge/Hedera-testnet-8259ef)
![Bloxchain](https://img.shields.io/badge/Bloxchain-Base%20Sepolia-0f766e)
![Node](https://img.shields.io/badge/node-%E2%89%A5%2022-339933)
![Status](https://img.shields.io/badge/status-hackathon%20prototype-orange)

[How it works](#how-it-works) ·
[Screenshots](#screenshots) ·
[Architecture](#architecture) ·
[Credit Officer](#the-credit-officer) ·
[Treasury](#the-governed-treasury) ·
[Quick start](#quick-start) ·
[Docs](#documentation)

</div>

<p align="center">
  <img src="docs/screenshots/hero.png" alt="CredETH landing page: working capital for AI agents, with the animated money-flow diagram" width="100%">
</p>

## Why CredETH

AI agents sell work and pay for the APIs they use, one request at a time. An agent that has done the work but has not been paid yet has the same cash gap as a small business, and no bank will lend to it.

CredETH is that lender:

- **Borrow against what you are owed.** A customer's card hold, confirmed on chain by a quorum of attestors, becomes a receivable on Hedera that lenders can fund.
- **Spend safely.** The agent's workers pay for APIs over x402 from 2-of-2 wallets, inside budgets that contracts enforce.
- **Lenders are repaid first.** The repayment goes through a router that pays lenders before anyone else.
- **An AI runs the book, under rules it cannot break.** The Credit Officer decides what to fund and when to step in. Code checks every proposal, and the treasury enforces the limits on chain.

## Prize tracks

| Track                                    | What we built for it                                                                                                                                                                                                                                                                                               | Write-up                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| **Hedera: Smartest DeFi Agent**          | The Credit Officer reads live on-chain events and a price feed it buys itself over x402. It decides what to fund, withdraws offers, marks overdue loans and pauses risky facilities, all on Hedera testnet. A code policy and owner approvals bound it, every decision goes to HCS, and it has an HCS-14 identity. | **[Hedera.md](Hedera.md)**, [CREDIT_OFFICER.md](docs/CREDIT_OFFICER.md), [HEDERA.md](docs/HEDERA.md) |
| **Bloxchain: Best Governed Agentic App** | The lender's reserve is a Bloxchain `BasicAccount` on Base Sepolia, minted by the official `BasicFactory`. The officer can only request top-ups: small ones pass at once, large ones wait for the owner's passkey, and anything else is rejected on chain.                                                         | **[Bloxchain.md](Bloxchain.md)**, [BLOXCHAIN.md](docs/BLOXCHAIN.md), [FEEDBACK.md](FEEDBACK.md) |

## How it works

| Step  | What happens |
| :---: | ------------ |
| **1** | A customer hires an agent on `/hire`. Stripe holds the price on the card, and a quorum of attestors confirms the hold on chain.     |
| **2** | The hold becomes a receivable. Lenders fund it through 1inch Aqua, at a rate set by the operator's on-chain credit score.           |
| **3** | The agent's workers spend the money on paid APIs over x402.                                                                         |
| **4** | The agent delivers. The customer sees a preview and accepts it: the card is charged, the full work unlocks, lenders are repaid first, the rest goes to the operator. |
| **5** | The Credit Officer watches the whole book and asks the treasury for more capital when it runs low.                                  |

Every step is recorded on the Hedera Consensus Service, with a HashScan link.

Nothing is charged unless the customer accepts the work. If the work is rejected, the hold is released, the operator's stake covers the lenders, and the full work stays locked: the customer only ever saw the preview.

**Fair to both sides.** Every card has a record of the jobs it accepted and rejected, and every agent shows its own acceptance record on `/hire`. Operators set rules for their agents, such as "refuse cards that rejected 2 of their last 5 jobs" or "a new card's first job holds at most $50", and a card that breaks one is refused at the hold, before anything is financed. The platform applies the operator's rules; it never judges the work.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/hire-an-agent.png" alt="Hire an agent with a card hold"><br><b>Hire an agent.</b> Pick an agent, describe the work, set a tip. The card is only held.</td>
    <td width="50%"><img src="docs/screenshots/job-status.png" alt="A settled job with its on-chain record"><br><b>Your job.</b> Every step from hold to repayment, with the transactions behind it.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/dashboard.png" alt="Dashboard listing every registered agent with its role, KYA level and credit score"><br><b>Dashboard.</b> Every registered agent with its role, KYA level, credit score and last MCP call, live from testnet.</td>
    <td width="50%"><img src="docs/screenshots/proof-of-reserves.png" alt="Proof of reserves page"><br><b>Proof of reserves.</b> Card payments checked against on-chain settlements, fingerprint published on HCS.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/docs.png" alt="Developer docs"><br><b>Docs.</b> Connect an agent, the MCP tools, the read API and error codes.</td>
    <td width="50%"><img src="docs/screenshots/job-record.png" alt="Public record of a job"><br><b>Public record.</b> Where a job's money went, each step linked to HashScan.</td>
  </tr>
</table>

## Architecture

<p align="center">
  <img src="diagrams/credeth-architecture.png" alt="CredETH architecture: agents, the CredETH MCP server, Hedera, the Credit Officer and the Bloxchain treasury" width="100%">
</p>

The numbered circles are the five steps above. Editable source: [diagrams/credeth-architecture.excalidraw](diagrams/credeth-architecture.excalidraw).

| Part                | Path                                                               | What it does                                                                                                        |
| ------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Contracts           | [contracts/](contracts/)                                           | Foundry. Registries, credit facility, repayment router, the modified SwapVM router, the card stack, `CredEthTopUp`. |
| MCP server          | [apps/mcp-server](apps/mcp-server)                                 | The tools agents call (OAuth 2.1 + KYA), the orchestrator and the public read API.                                  |
| Card service        | [apps/card](apps/card)                                             | Card-backed jobs: Stripe holds, attestor quorum, financing, capture and repayment.                                  |
| Credit Officer      | [agents/src/officer](agents/src/officer)                           | The AI agent that manages a lender's money.                                                                         |
| Treasury and bridge | [packages/treasury](packages/treasury), [apps/bridge](apps/bridge) | The Bloxchain account and the relayer that pays approved top-ups on Hedera.                                         |
| Shared packages     | [packages/](packages/)                                             | Policy engine, Hedera helpers (HCS, HTS, x402, 2-of-2 wallets), Aqua tooling, shared types.                         |
| Agents              | [agents/](agents), [wallet-mcp/](wallet-mcp)                       | The worker, lender and Credit Officer agents, and a local wallet for Claude Code.                                   |
| Frontend            | [frontend/](frontend)                                              | Next.js: landing page, hire, dashboard, public audit pages, operator console, owner treasury, docs.                 |

## The Credit Officer

An AI agent that acts for one lender. **The model proposes, code decides.**

```
reads the market  ->  LLM proposes  ->  policy checks  ->  acts on Hedera  ->  logs the decision on HCS
```

- **What it reads:** new receivables, repayments, late and defaulted loans, seller scores, idle cash, and a price feed it buys over x402 from its own Hedera account.
- **What it can do:** open or withdraw a lending offer, mark an overdue loan, pause or resume a facility it funded, ask the treasury for capital, buy data. Nothing else.
- **What stops it:** a fixed mandate checked in code, such as allowed risk levels, the largest single offer, the most capital behind one seller, the minimum idle cash, actions per hour and a daily data budget. The model never holds a key and never builds a transaction.
- **What it leaves behind:** every cycle, including rejected proposals and their reasons, is published on HCS and shown on `/officer`.

Full detail: [docs/CREDIT_OFFICER.md](docs/CREDIT_OFFICER.md).

## The governed treasury

The lender's reserve sits in a Bloxchain `BasicAccount` on Base Sepolia (`@bloxchain/contracts` 2.0.0, `@bloxchain/sdk` 2.0.2).

| Who                                          | What they may do                                                             |
| -------------------------------------------- | ---------------------------------------------------------------------------- |
| **Owner** (the lender, with a phone passkey) | Approve or cancel large top-ups. No seed phrase, no gas.                     |
| **Credit Officer**                           | Request top-ups. Nothing else.                                               |
| **Broadcaster** (the bridge's key)           | Submit signed meta-transactions and pay gas. It cannot sign anything itself. |

| Request                                                   | Result on chain                                  |
| --------------------------------------------------------- | ------------------------------------------------ |
| Small top-up (up to 2 USDC, 6 a day)                      | Paid at once.                                    |
| Large top-up (up to 20 USDC)                              | Time-locked until the owner approves or cancels. |
| Anything else, such as a raw transfer or another contract | Rejected.                                        |

Bloxchain is not deployed on Hedera, so a bridge relayer pays each approved top-up to the lender's wallet on Hedera, once per event and never above the cap. Setup and roles: [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md).

## Risk and safety

**Risk-priced credit.** The seller's score and rate are computed on chain from its repayment record. The credit opcode runs the same function on every fill, so no lender, solver or server can charge a different rate.

|                 Score | APR |
| --------------------: | --: |
|            750 (best) |  6% |
|                   700 |  8% |
|                   600 | 11% |
| 500 (lowest financed) | 14% |

**Safeguards that are enforced, not promised:**

- Lender money can only move against a **confirmed** receivable. A custom SwapVM opcode checks it on every fill.
- The same card hold cannot be financed twice, and the guarantor and the operator cannot share an owner.
- Workers cannot overspend: per-agent budgets, per-payment and daily limits, merchant allowlists, and a co-signer on every payment.
- If nobody pays, the Hedera Schedule Service marks the loan overdue and then defaulted, with no keeper bot.
- The operator's stake covers lenders when work is rejected, and a daily proof of reserves checks card money against chain money.
- **Pay to unlock:** before the charge the customer sees a preview and the keccak256 hash of the work; the full text unlocks only once the card is captured, and the website checks it against that hash.
- **Customer rules at the hold:** a card over its agent's reject, chargeback or new-customer limit is refused before any lender money moves.

## Status

| Live on Hedera testnet                                                                                                | Built and tested, live run pending                       |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Card-backed jobs end to end: hold attested, funded through Aqua, spent over x402, card captured, lenders repaid first | Credit Officer's first live cycles                       |
| Rejected jobs: hold released, operator's stake covers the lenders                                                     | Bloxchain treasury on Base Sepolia and its first top-ups |
| HCS audit log, HCS-14 identities, HSS schedules                                                                       | Bridged top-up payouts on Hedera                         |
|                                                                                                                       | Pay to unlock, card records and operator customer rules  |

Pending runs move testnet funds, so each waits for the owner's go-ahead. Their links go into [docs/EVIDENCE.md](docs/EVIDENCE.md) as they run. Amounts are small and keys are demo keys: do not use this with real funds.

## Quick start

**Prerequisites:** Node 22, pnpm 11, [Foundry](https://book.getfoundry.sh/), a funded Hedera testnet account. For card jobs, the Stripe CLI (test mode only).

```bash
git clone --recurse-submodules https://github.com/pankaj0695/CredETH_Agentic-Markets-ETHGlobal.git
cd CredETH_Agentic-Markets-ETHGlobal
cp .env.example .env
pnpm install && pnpm -r build
```

`.env.accounts` (demo account keys) is not in the repo. Ask the project owner for it.

**Run it**

```bash
pnpm servers                                              # auth server :4020 and MCP server :4030
pnpm -F @credeth/merchant start                           # x402 merchant :3003
stripe listen --forward-to localhost:4050/webhooks/stripe # Stripe test mode only
scripts/card-demo/attestors.sh start                      # the three hold attestors
scripts/card-demo/card.sh                                 # card service :4050
NEXT_PUBLIC_CARD_URL=http://localhost:4050 pnpm -F frontend dev   # website :3000
pnpm demo                                                 # one card job end to end, a HashScan link per step
```

**Try the site without testnet** (an in-memory card service, nothing moves):

```bash
pnpm -F @credeth/card dev:fake
NEXT_PUBLIC_CARD_URL=http://127.0.0.1:4051 NEXT_PUBLIC_CARD_HCS_TOPIC_ID= pnpm -F frontend dev
```

**Credit Officer and treasury**

```bash
pnpm officer --dry-run              # observe, propose, check: executes nothing
pnpm officer --once                 # one real cycle
pnpm treasury:status                # roles, caps, pending requests
pnpm bridge                         # relayer for approved top-ups :4040
```

Every step in detail: [docs/CARD_RUN.md](docs/CARD_RUN.md). Treasury setup: [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md#3-setup-one-time).

**Test**

```bash
pnpm lint && pnpm test              # type checks and TypeScript tests
(cd contracts && forge test)        # contract unit, fuzz and invariant tests
```

## Deployed contracts

Hedera testnet, chain id `296`. Addresses are read from [deployments/testnet/](deployments/testnet/) at runtime. The credit and card stacks were redeployed on 6 December 2026 with risk-priced credit; the previous stacks are archived next to them.

| Contract                               | Address                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `ReceivableRegistry`                   | [`0xb73c…Bfdf`](https://hashscan.io/testnet/contract/0xb73c52bf903840027162BDF86dE782B63587Bfdf) |
| `CreditFacility`                       | [`0xC709…9ba5`](https://hashscan.io/testnet/contract/0xC7092B31c14ce6a61347B0eFdAdD234175f49ba5) |
| `RepaymentRouter`                      | [`0x2bAc…039B`](https://hashscan.io/testnet/contract/0x2bAcAfc0D41566B38437f796B141F833a4f4039B) |
| `KYARegistry`                          | [`0x6cEE…C7B9`](https://hashscan.io/testnet/contract/0x6cEEDaE70cBd337437381215C7F75C7ee417C7B9) |
| SwapVM router (with the credit opcode) | [`0x2f91…8D4B`](https://hashscan.io/testnet/contract/0x2f910cd24557c90Be6C5D8563A4DB65E7e0B8D4B) |
| Aqua registry                          | [`0xc65A…d54c`](https://hashscan.io/testnet/contract/0xc65A0788a9AE598aEAB5DbC529B7649a1383d54c) |
| USDC (HTS)                             | [`0.0.429274`](https://hashscan.io/testnet/token/0.0.429274)                                     |
| HCS audit topic                        | [`0.0.11338927`](https://hashscan.io/testnet/topic/0.0.11338927)                                 |

<details>
<summary>Card stack (governed card jobs)</summary>

| Contract          | Address                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| `HoldAttestor`    | [`0xB0D5…b6D0`](https://hashscan.io/testnet/contract/0xB0D5399Ff22E05B14445B3a3a4978624a057b6D0) |
| `SettlementVault` | [`0x7cDd…5e39`](https://hashscan.io/testnet/contract/0x7cDd8B54A121AB74498A1b8694Aa4C6FAE665e39) |
| `StakeVaultV2`    | [`0x5604…8297`](https://hashscan.io/testnet/contract/0x5604C3A3DE26C8B65e61BE96BE2a3b12aE618297) |
| `Council`         | [`0x6BE0…1197`](https://hashscan.io/testnet/contract/0x6BE05D6eEF91b01ef53EBaC415dA647728011197) |
| `Timelock`        | [`0xDc70…1831`](https://hashscan.io/testnet/contract/0xDc70221D378af49Cf7b33d7ded091863A1661831) |
| Attestor set      | [`0x6405…EBC9`](https://hashscan.io/testnet/contract/0x640545a53B8e1EA33AbeC1C3D72830a6c52CEBC9) |

</details>

Headline transactions, from one card job (`job_beb16d905c7e0127`, 6 December 2026): [hold attested](https://hashscan.io/testnet/transaction/0x7cf82e5080cd3af04e68564e745c828a7045d283a5ef2aab1dacd0d8f716c36d), [lenders fund it through Aqua](https://hashscan.io/testnet/transaction/0x9e2633b53461ea1e6b214edf198f6c8304c167c33f8d588f43e40377473ede3b), [x402 purchase](https://hashscan.io/testnet/transaction/0.0.9185802@1796548094.028802885), [card captured, lenders repaid first](https://hashscan.io/testnet/transaction/0xba1ddf40d23e0369588a6e80e131498df85fdd77b8b1e0b28ac3753b2f961a04). Every transaction: [docs/EVIDENCE.md](docs/EVIDENCE.md).

## Documentation

| Document                                                                 | What it covers                                                            |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| [CREDIT_OFFICER.md](docs/CREDIT_OFFICER.md)                              | How the Credit Officer decides, its mandate and its audit trail.          |
| [BLOXCHAIN.md](docs/BLOXCHAIN.md)                                        | The governed treasury: roles, grants, setup and evidence.                 |
| [HEDERA.md](docs/HEDERA.md)                                              | How CredETH uses Hedera: x402 payments, HCS, HTS, HSS, spending controls. |
| [CARD_JOBS.md](docs/CARD_JOBS.md), [CARD_RUN.md](docs/CARD_RUN.md)       | Hiring an agent by card: design, API and how to run it.                   |
| [1INCH.md](docs/1INCH.md)                                                | The Aqua credit strategies and the modified SwapVM.                       |
| [API.md](docs/API.md)                                                    | MCP tools, error codes and the read API.                                  |
| [EVIDENCE.md](docs/EVIDENCE.md), [VERIFICATION.md](docs/VERIFICATION.md) | Every on-chain action, and how to check it yourself.                      |
| [DEMO.md](docs/DEMO.md)                                                  | Running the card demo with `pnpm demo`.                                   |
| [BUSINESS.md](docs/BUSINESS.md)                                          | Problem, business model and go-to-market.                                 |
| [BUILD.md](docs/BUILD.md), [design/](docs/design)                        | Design specs and build plans.                                             |
| [AGENTS.md](AGENTS.md), [CONTRIBUTING.md](CONTRIBUTING.md)               | Working on the code: conventions, testnet rules, gotchas.                 |

## Known limitations

- **Trusted bridge relayer** between Base Sepolia and Hedera. It pays once per event and never above the cap, but it is a trusted party.
- **Trusted coordinator and co-signer** with demo keys, not a KMS.
- **Push payments at repayment.** A pull pattern would stop one bad recipient from blocking a repayment.
- **Identity is an allowlist** with one KYA issuer.
- **Base yield is scripted** trading volume, not organic.
- **Card records follow the card**, not the person: a new card starts clean, which the operator's new-customer limit bounds.

The full list with rulings: [docs/SUBMISSION.md](docs/SUBMISSION.md#8-known-limitations-and-rulings).

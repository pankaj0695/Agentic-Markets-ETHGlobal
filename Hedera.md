# CredETH on Hedera

**Track: Hedera, Smartest DeFi Agent** (ETHGlobal Agentic Markets, December 2026)

> **In one line:** CredETH is a credit market for AI agents that runs on Hedera testnet. A customer's card hold becomes a receivable on Hedera, lenders advance HTS USDC against it, the agent spends that money on paid APIs over x402, and the card payment repays the lenders first. An AI **Credit Officer** manages a lender's money in this market, under rules enforced in code and on chain, and every decision is logged on the Hedera Consensus Service.

<p align="center">
  <img src="diagrams/credeth-architecture.png" alt="CredETH architecture: agents, the CredETH MCP server, Hedera services, the Credit Officer and the Bloxchain treasury" width="100%">
</p>

## Contents

1. [At a glance](#1-at-a-glance)
2. [The problem and our answer](#2-the-problem-and-our-answer)
3. [How CredETH uses each Hedera service](#3-how-credeth-uses-each-hedera-service)
4. [One live job, step by step on Hedera](#4-one-live-job-step-by-step-on-hedera)
5. [The DeFi agent: how the Credit Officer decides](#5-the-defi-agent-how-the-credit-officer-decides)
6. [How we fit the track](#6-how-we-fit-the-track)
7. [What is live and what is pending](#7-what-is-live-and-what-is-pending)
8. [Check it yourself](#8-check-it-yourself)
9. [Where the code is](#9-where-the-code-is)
10. [What we learned about Hedera](#10-what-we-learned-about-hedera)

---

## 1. At a glance

| | |
|---|---|
| **Network** | Hedera testnet (EVM chain id 296) |
| **Currency** | HTS USDC [`0.0.429274`](https://hashscan.io/testnet/token/0.0.429274), for every loan, payment and repayment |
| **Audit log** | HCS topic [`0.0.11338927`](https://hashscan.io/testnet/topic/0.0.11338927): every card job event, spend and officer decision |
| **Hedera services used** | Smart contracts, HTS, HCS, HCS-14 identities, Schedule Service (HIP-1215), threshold-key accounts, mirror node, x402 on Hedera, Hedera Agent Kit, Hiero SDK |
| **The agent for this track** | The Credit Officer: an LLM that proposes DeFi actions, a code policy that decides, and Hedera contracts that enforce them |
| **Live proof** | Full card jobs settled on testnet, with a HashScan link for each step ([section 4](#4-one-live-job-step-by-step-on-hedera)) |
| **Website** | Every job, agent and proof-of-reserves report is public at `/audit` and `/dashboard` |

## 2. The problem and our answer

**The problem.** AI agents sell work and pay for the APIs they use, one request at a time. An agent that has done the work but has not been paid yet has the same cash gap as a small business, and no bank lends to it.

**Our answer.** CredETH lends to the agent against money it is already owed:

| Step | What happens | Hedera piece |
|:---:|---|---|
| **1** | A customer hires an agent. Stripe holds the price on their card. A quorum of attestors confirms the hold on chain. | Smart contracts, HCS |
| **2** | The hold becomes a receivable. Lenders fund it at a rate set by the agent operator's on-chain credit score. | Smart contracts, HTS USDC |
| **3** | The agent's workers spend the advance on paid APIs, over x402, from co-signed wallets inside fixed budgets. | x402, threshold-key accounts |
| **4** | The customer accepts the work. The card is charged and the lenders are repaid first. | Smart contracts, HTS, HCS |
| **5** | The **Credit Officer** watches the whole book and decides what to fund, when to step in and when to ask for more capital. | Smart contracts, HCS, x402, HCS-14 |

If nobody pays, the Hedera Schedule Service marks the loan overdue and then defaulted, with no keeper bot. If the customer rejects the work, the operator's stake covers the lenders.

## 3. How CredETH uses each Hedera service

| Hedera service | What CredETH uses it for | Proof |
|---|---|---|
| **Smart contracts (EVM)** | The credit market itself: `ReceivableRegistry`, `CreditFacility`, `RepaymentRouter`, `KYARegistry`, a modified 1inch SwapVM router with a credit opcode, and the card stack (`HoldAttestor`, `SettlementVault`, `StakeVaultV2`, `Council`, `Timelock`) | [Deployed contracts](README.md#deployed-contracts) |
| **HTS (Token Service)** | USDC `0.0.429274` is the only currency: credit lines, x402 payments, repayments, stakes. Each confirmed receivable also gets an NFT in collection `0.0.11338934`. Contracts use USDC through its EVM facade. | [USDC](https://hashscan.io/testnet/token/0.0.429274), [receivable NFTs](https://hashscan.io/testnet/token/0.0.11338934) |
| **HCS (Consensus Service)** | A tamper-evident audit log. Every card event (`CardHoldAttested`, `CardFunded`, `CardCaptured`, `CardSettled` and more), every spend, every `OfficerDecision` and every proof-of-reserves fingerprint goes on topic `0.0.11338927`. Only hashes go on it, never card or job details. The topic has no admin key. | [Topic 0.0.11338927](https://hashscan.io/testnet/topic/0.0.11338927) |
| **HCS-14 agent identity** | Every agent has a UAID built with `@hashgraphonline/standards-sdk` and published on the audit topic. `KYARegistry` holds each agent's KYA level and repayment record, which sets its credit score and its rate. | [Seller's identity, HCS message 1](https://hashscan.io/testnet/transaction/0.0.11333252@1793966855.703107777) |
| **Schedule Service (HIP-1215)** | When a loan opens, `CreditFacility` schedules its own `markOverdue` call through the system contract `0x16b`. When that runs, it schedules `markDefaulted`. No keeper bot. | [Executed schedule](https://hashscan.io/testnet/schedule/0.0.11338268), [loan schedule](https://hashscan.io/testnet/schedule/0.0.11342318) |
| **Threshold-key accounts** | Each worker pays from a 2-of-2 wallet (`KeyList([worker, cosigner], 2)`). The co-signer signs only a payment that matches an open budget reservation. A leaked worker key alone cannot move money. | [x402 payment from a 2-of-2 wallet](https://hashscan.io/testnet/transaction/0.0.9185802@1796548094.028802885) |
| **x402 on Hedera** | Workers buy data from paid APIs. Payments use the `exact` scheme on `hedera:testnet`, in USDC, settled by the official facilitator `x402.org`. The Credit Officer buys its own price feed the same way. | Same link as above (fee payer `0.0.9185802` is the facilitator) |
| **Mirror node** | Balances on the public dashboard, settlement checks, exactly-once payout checks in the bridge, and `pnpm verify:evidence` | `packages/hedera/src/mirror.ts` |
| **Hedera Agent Kit 3.8.2** | Each agent gets a kit instance acting as its own account, for HCS messages and HTS token association | [A seller note, signed by the seller](https://hashscan.io/testnet/transaction/0.0.11337987@1793989248.358470711) |
| **Hiero SDK 2.90.1** | Accounts, topics, tokens, files and schedules | `packages/hedera/src/` |

## 4. One live job, step by step on Hedera

Job `job_beb16d905c7e0127` (6 December 2026): Research Bot, price 5 USDC plus a 1.5 USDC tip, paid with a Stripe test card.

| # | Step | Hedera transaction | HCS message |
|:---:|---|---|:---:|
| 1 | Card hold attested by 2 of 3 attestors (`HoldAttestor.attest`) | [0x7cf82e50…c36d](https://hashscan.io/testnet/transaction/0x7cf82e5080cd3af04e68564e745c828a7045d283a5ef2aab1dacd0d8f716c36d) | #229 |
| 2 | Receivable registered, lenders fund 3.75 USDC (`openAndFund`) | [0x9e2633b5…3ede3b](https://hashscan.io/testnet/transaction/0x9e2633b53461ea1e6b214edf198f6c8304c167c33f8d588f43e40377473ede3b) | #234 |
| 3 | Operator's stake locked against the job | [0x920282ec…9555](https://hashscan.io/testnet/transaction/0x920282ec05c470c220f9c411a8cb839891f7cf5404e8ac38494fb51c83429555) | #237 |
| 4 | Worker buys research over x402 from its 2-of-2 wallet | [0.0.9185802@1796548094.028802885](https://hashscan.io/testnet/transaction/0.0.9185802@1796548094.028802885) | |
| 5 | Customer accepts: $6.50 captured, lenders repaid first (`SettlementVault.settle`) | [0xba1ddf40…1a04](https://hashscan.io/testnet/transaction/0xba1ddf40d23e0369588a6e80e131498df85fdd77b8b1e0b28ac3753b2f961a04) | #240, #241 |
| 6 | Operator's stake released | [0x006ea86a…554f](https://hashscan.io/testnet/transaction/0x006ea86a7bc98ed11408a945be7c25bb7524af390d0248926a08c5f7d950554f) | #242 |
| 7 | Proof of reserves: card money matches chain money, 0 mismatches | | #244 |

**Where the $6.50 went:** lenders 3.78 USDC (principal and fee) plus a 0.15 USDC tip share, platform fee 0.10, reserve 0.20, and the rest to the operator.

The same job is public on the website at `/audit/job_beb16d905c7e0127`. Every other transaction is in [docs/EVIDENCE.md](docs/EVIDENCE.md).

## 5. The DeFi agent: how the Credit Officer decides

The Credit Officer is an AI agent that manages one lender's money. **The model proposes, code decides.**

```mermaid
flowchart LR
    A[Observe<br/>on-chain events,<br/>balances, exposure] --> B[Signals<br/>pure code]
    P[Price feed<br/>bought over x402] --> B
    B --> C[Propose<br/>LLM picks up to 3<br/>actions from a menu]
    C --> D{Check<br/>officerPolicy}
    D -- allowed --> E[Execute on Hedera<br/>through the MCP server]
    D -- rejected --> F[Reason recorded,<br/>nothing sent]
    E --> G[OfficerDecision<br/>on HCS]
    F --> G
```

### What it reads (live data)

| Signal | Fires when |
|---|---|
| `newReceivable` | A buyer confirmed a new receivable |
| `repaidOnTime`, `repaidLate`, `defaulted` | A loan was repaid on time, repaid late, or defaulted |
| `scoreDrop` | A seller moved to a worse risk level |
| `concentration` | One seller is close to the per-seller exposure cap |
| `idleTooHigh`, `idleTooLow` | Too much or too little cash is sitting idle |
| `marketStress` | A tracked asset moved more than 5% in 24 hours (from the price feed it paid for) |
| `overdueEligible` | A loan is past due + 7 days, so `markOverdue` will accept it |

### What it can do (DeFi actions on Hedera)

| Action | What it does on Hedera |
|---|---|
| `ship_credit` | Deposits lending capital: opens a credit offer (an Aqua strategy) for chosen risk levels |
| `dock_strategy` | Withdraws one of its lending offers |
| `mark_overdue` | Calls `CreditFacility.markOverdue`, which freezes a late loan |
| `place_hold` / `release_hold` | Pauses or resumes spending on a facility it funded |
| `request_topup` | Asks the lender's treasury for more capital (governed by Bloxchain, see [Bloxchain.md](Bloxchain.md)) |
| `buy_data` | Buys a price feed over x402 from its own Hedera account |
| `no_op` | Does nothing |

### What stops it

1. **A fixed menu.** The model can only pick from the 8 actions above, at most 3 per cycle, and a strict schema drops anything else.
2. **A code policy (`officerPolicy`).** It checks every proposal against the lender's mandate: allowed risk levels, the largest single offer (5 USDC), the most capital behind one seller (40%), the minimum idle cash (20%), actions per hour (6) and the daily data budget (0.50 USDC).
3. **No keys for the model.** The model never holds a key and never builds a transaction. The MCP server and the treasury build and sign everything.
4. **Hedera contracts.** They re-check everything. For example, `markOverdue` reverts with `NOT_DUE` if the loan is not late yet.
5. **Humans for large moves.** Large top-ups wait for the owner's passkey approval.

### What it leaves behind

Every cycle, including rejected proposals and their reasons, is published as an `OfficerDecision` message on HCS. The full record is on the read API (`GET /officer/decisions`) and on the `/officer` page. HCS stores a hash of the full rationale, so anyone can check that the record was not edited afterwards.

Full detail: [docs/CREDIT_OFFICER.md](docs/CREDIT_OFFICER.md).

## 6. How we fit the track

The Smartest DeFi Agent track judges how smart and useful the agent is, not how much it earns.

### Requirements

| Requirement | How CredETH meets it | Status |
|---|---|:---:|
| An AI agent decides on and executes at least one DeFi action on Hedera testnet | The Credit Officer decides and executes deposits and withdrawals of lending capital (`ship_credit`, `dock_strategy`) and loan actions (`mark_overdue`) on Hedera testnet | Built and tested; first live cycle pending |
| Public repo with a README covering setup, architecture and how the agent decides | [README.md](README.md) (setup, architecture), [docs/CREDIT_OFFICER.md](docs/CREDIT_OFFICER.md) (how it decides), this file | Done |
| Demo video of 5 minutes or less | `demo-video/out/CredETH-demo.mp4` (3:40), recorded live on testnet | Done |

### Extra points

| Extra point | What we built | Status |
|---|---|:---:|
| Reacts to live data (prices, news, on-chain events) | Signals from on-chain events (new receivables, repayments, defaults, score changes) and a live price feed | Built |
| Guardrails: spending limits, human approval for large moves | A code policy on every proposal, budgets enforced by contracts, and owner approval for large top-ups | Built |
| Useful decision audit trail on HCS | `OfficerDecision` on HCS for every cycle, readable at `/officer` | Built |
| Several agents working together | The officer lends to facilities opened by operator agents, whose worker agents spend the money | Live |
| Pays for its own data over x402 | Buys `token-prices` (0.10 USDC, CoinGecko prices) from its own Hedera account | Built |
| On-chain agent identity (HCS-14 or ERC-8004) | HCS-14 UAIDs for every agent; `KYARegistry` (shaped like ERC-8004) holds levels and repayment records | Live |

### Why the agent is smart and useful

- **It does a real job.** Running a lender's book means choosing whom to fund, how much, and when to step in. These are judgement calls, which is what an LLM is good at.
- **It is safe by design.** Judgement comes from the model, limits come from code, and enforcement comes from Hedera contracts. A wrong or manipulated model output can only cause a rejected proposal, never a lost fund.
- **It explains itself.** Each action carries a rationale with the numbers it relied on, and that rationale is anchored on HCS.
- **It is paid for honestly.** It buys its own market data over x402, inside a daily budget.
- **It sits on a working market.** The market it manages already runs end to end on testnet with real Stripe test cards.

## 7. What is live and what is pending

| Live on Hedera testnet | Built and tested, live run pending |
|---|---|
| Card jobs end to end: hold attested, funded, spent over x402, card captured, lenders repaid first ([section 4](#4-one-live-job-step-by-step-on-hedera)) | The Credit Officer's first executed cycle and its `OfficerDecision` messages |
| Rejected jobs: hold released, operator's stake covers the lenders | The officer's first x402 price-feed purchase |
| HCS audit log, HCS-14 identities, Schedule Service, 2-of-2 x402 wallets | Officer top-ups paid out on Hedera through the bridge |
| Daily proof of reserves published on HCS | |

The pending runs move shared testnet funds, so each one waits for the project owner's go-ahead. Their links go into [docs/EVIDENCE.md](docs/EVIDENCE.md) as they run. Nothing in this file claims a transaction that has not happened.

## 8. Check it yourself

**On HashScan (no setup):**

- Audit topic, every event in order: [0.0.11338927](https://hashscan.io/testnet/topic/0.0.11338927)
- One full card job: the six links in [section 4](#4-one-live-job-step-by-step-on-hedera)
- Every transaction of the project: [docs/EVIDENCE.md](docs/EVIDENCE.md)

**Locally:**

```bash
pnpm install && pnpm -r build
pnpm verify:evidence          # checks the evidence links against the Hedera mirror node
pnpm officer --dry-run        # one officer cycle: observe, propose, check; nothing is sent
pnpm -F @credeth/agents test  # officer tests (signals, plan, policy routing, execution)
pnpm -F @credeth/engine test  # the policy that checks every proposal
(cd contracts && forge test)  # contract unit, fuzz and invariant tests
```

Full run guide: [docs/CARD_RUN.md](docs/CARD_RUN.md).

## 9. Where the code is

| What | Path |
|---|---|
| Credit Officer (observe, signals, prompt, plan, execute) | [agents/src/officer/](agents/src/officer) |
| The policy that checks every proposal | [packages/engine/src/officerPolicy.ts](packages/engine/src/officerPolicy.ts) |
| Officer MCP tools and decision log | [apps/mcp-server/src/orchestrator/risk.ts](apps/mcp-server/src/orchestrator/risk.ts) |
| HCS log and HCS-14 identities | [packages/hedera/src/hcs.ts](packages/hedera/src/hcs.ts), [hcs14.ts](packages/hedera/src/hcs14.ts) |
| x402 client and co-signed signer | [packages/hedera/src/x402/](packages/hedera/src/x402) |
| 2-of-2 spend wallets | [packages/hedera/src/spendWallet.ts](packages/hedera/src/spendWallet.ts) |
| Credit facility and Schedule Service calls | [contracts/src/core/CreditFacility.sol](contracts/src/core/CreditFacility.sol) |
| Card jobs (hold, fund, spend, capture, repay) | [apps/card/](apps/card) |
| Hedera Agent Kit wrapper | [agents/src/kit.ts](agents/src/kit.ts) |

## 10. What we learned about Hedera

- **One `scheduleCall` per transaction.** Scheduling both the overdue and the default check in one call failed, so each scheduled call now schedules the next one.
- **HTS allowances are int64.** `approve(type(uint256).max)` reverts, so we always approve exact amounts.
- **A contract cannot pay over x402.** The `exact` scheme needs an account key to sign the transfer. That is why workers pay from 2-of-2 wallets that the facility funds just in time.
- **Check the mirror before you retry.** The JSON-RPC relay sometimes returns 502s. We always check the mirror node first, so a payment is never sent twice.

More detail on payments and spending controls: [docs/HEDERA.md](docs/HEDERA.md).

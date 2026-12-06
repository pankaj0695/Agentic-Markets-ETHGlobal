# CredETH on Bloxchain

**Track: ParticleCS, Best Governed Agentic App with Bloxchain Protocol** (ETHGlobal Agentic Markets, December 2026)

> **In one line:** CredETH's AI Credit Officer manages a lender's money, but it cannot take that money. The lender's reserve sits in a Bloxchain `BasicAccount`, and the officer's key can do exactly one thing there: **request a top-up**. Small top-ups pass at once under caps, large ones wait for the owner's phone passkey, and **anything else is rejected on chain**.

<p align="center">
  <img src="diagrams/credeth-architecture.png" alt="CredETH architecture: the Credit Officer asks the Bloxchain governed treasury for capital; small top-ups pass, large ones wait for the owner, anything else is rejected on chain" width="100%">
</p>

## Contents

1. [At a glance](#1-at-a-glance)
2. [Why an AI treasury needs governance](#2-why-an-ai-treasury-needs-governance)
3. [How CredETH uses Bloxchain](#3-how-credeth-uses-bloxchain)
4. [Allowed, held and rejected](#4-allowed-held-and-rejected)
5. [The owner's approval: a passkey, no gas](#5-the-owners-approval-a-passkey-no-gas)
6. [From Base Sepolia to Hedera: the bridge](#6-from-base-sepolia-to-hedera-the-bridge)
7. [How we fit the track](#7-how-we-fit-the-track)
8. [What is live and what is pending](#8-what-is-live-and-what-is-pending)
9. [Set it up and check it](#9-set-it-up-and-check-it)
10. [Where the code is](#10-where-the-code-is)
11. [Our feedback for Bloxchain](#11-our-feedback-for-bloxchain)

---

## 1. At a glance

| | |
|---|---|
| **Network** | Base Sepolia (chain id 84532), an officially supported Bloxchain network |
| **Packages** | `@bloxchain/contracts` **2.0.0** and `@bloxchain/sdk` **2.0.2** (exact versions) |
| **Governed account** | One `BasicAccount` per lender treasury, minted through the official `BasicFactory` |
| **Official addresses** | `BasicFactory` [`0xd0B7…8Da8`](https://sepolia.basescan.org/address/0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8), `BasicAccount` implementation [`0xcD82…7402`](https://sepolia.basescan.org/address/0xcD82b509a099B69e612eBC8c20bBe9f900b17402), read from the SDK's `official-deployed-addresses.json`, never typed by hand |
| **The agent** | The Credit Officer, an LLM agent that runs a lender's book on Hedera ([Hedera.md](Hedera.md)) |
| **Our one contract** | `CredEthTopUp`: the only contract the officer may reach, with the spend caps in it |
| **Human control** | The owner approves or cancels large requests with a passkey on their phone |
| **Feedback** | [FEEDBACK.md](FEEDBACK.md) in the repo root |

## 2. Why an AI treasury needs governance

The Credit Officer is useful because it acts on its own: it funds loans, steps in on late ones and asks for capital when cash runs low. That same autonomy is the risk. A model can be wrong, and a model's key can leak.

So the question is not "do we trust the model?" but **"what is the worst its key can do?"** With Bloxchain, the answer is fixed on chain:

| If the officer's key... | Bloxchain's answer |
|---|---|
| asks for a small top-up within the caps | Paid at once |
| asks for a large top-up | Held, time-locked, until the owner approves or cancels |
| tries to send USDC to itself | **Rejected on chain** (no permission for `transfer`) |
| tries to call any other contract | **Rejected on chain** (target not whitelisted) |
| tries to approve its own large request | **Impossible** (nobody holds that permission) |
| tries to change the account's rules | **Rejected on chain** (no config permissions) |

The model decides *when* to ask. Bloxchain decides *what is possible*.

## 3. How CredETH uses Bloxchain

### Roles

| Role | Who holds it | What it may do |
|---|---|---|
| `OWNER` | The lender, through a passkey vault on their phone | Approve or cancel large top-ups; sign the USDC allowance and setup batches |
| `BROADCASTER` | The bridge's broadcaster key | Submit meta-transactions that others signed, and pay gas. It cannot sign anything itself. |
| `RECOVERY` | A separate recovery address | Bloxchain's recovery role (unused in the demo) |
| `CASH2ETH_OFFICER` (runtime role, max 2 wallets) | The Credit Officer's treasury key | **Request top-ups. Nothing else.** |

### Function grants

| Function | Officer | Owner | Broadcaster | Allowed target |
|---|---|---|---|---|
| `topUpInstant(amount, ref)` | sign request-and-approve | none | execute | `CredEthTopUp` only |
| `topUpReviewed(amount, ref)` | request (time-locked) | sign approve or cancel | execute approve or cancel | `CredEthTopUp` only |
| `approve(spender, amount)` on USDC | none | sign | execute | USDC only |

The officer never gets `transfer`, `approve` or any config function. The roles also split **who signs** from **who submits**: the officer and the owner sign, and only the broadcaster submits.

### `CredEthTopUp`: the caps

A Bloxchain whitelist says *which* contract a role may call, not *how much*. So the amount limits live in our small contract:

| Limit | Default | Enforced by |
|---|---|---|
| One instant top-up | at most **2 USDC** (`SMALL_CAP`) | `CredEthTopUp` |
| Instant top-ups per UTC day | at most **6 USDC** (`DAILY_CAP`) | `CredEthTopUp` |
| One reviewed top-up | at most **20 USDC** (`LARGE_CAP`) | `CredEthTopUp` |
| Everything the officer can ever move | the account's **exact** USDC allowance to `CredEthTopUp` (never unlimited) | USDC allowance |
| Where the money goes | a fixed reserve address and a fixed Hedera recipient | `CredEthTopUp` |
| Replays | each decision reference (`ref`) works once | `CredEthTopUp` |
| Who may call it | only the treasury account | `CredEthTopUp` |

The caps are small because testnet balances are small. The officer refuses to start if its own mandate disagrees with the caps of the deployed contract, so the AI's policy and the chain cannot drift apart.

## 4. Allowed, held and rejected

```mermaid
flowchart TD
    O[Credit Officer<br/>decides it needs capital] --> P{officerPolicy<br/>in code}
    P -- above 20 USDC --> R0[Rejected before sending]
    P -- up to 2 USDC --> I[Officer signs a<br/>request-and-approve<br/>meta-transaction]
    P -- 2 to 20 USDC --> T[Officer sends a<br/>time-locked request]
    I --> B1[Broadcaster submits]
    B1 --> A[BasicAccount checks role,<br/>function and target]
    A --> C[CredEthTopUp.topUpInstant<br/>checks caps]
    C --> E[TopUp event: paid at once]
    T --> PEN[PENDING<br/>waits for the owner]
    PEN -- passkey: approve --> C2[CredEthTopUp.topUpReviewed]
    PEN -- passkey: cancel --> X[Cancelled]
    C2 --> E2[TopUp event]
    E --> BR[Bridge pays USDC<br/>on Hedera]
    E2 --> BR
    Z[Officer key tries a raw<br/>transfer or another contract] --> RJ[Rejected on chain<br/>by Bloxchain]
```

| Outcome | Example | Enforced where |
|---|---|---|
| **Allowed** | Instant top-up of 2 USDC | Bloxchain (role, function, target) and `CredEthTopUp` (caps) |
| **Held** | Reviewed top-up of 15 USDC: stays PENDING until the owner acts | Bloxchain time-locked request |
| **Cancelled** | The owner cancels a reviewed request from their phone | Bloxchain meta-cancel |
| **Rejected** | Officer key tries `USDC.transfer(officer, 5)` | Bloxchain: no permission |
| **Rejected** | Officer key tries a contract that is not whitelisted | Bloxchain: target not whitelisted |

## 5. The owner's approval: a passkey, no gas

The owner never sends a transaction, never needs gas and never handles a seed phrase.

| # | What happens |
|:---:|---|
| 1 | The `/treasury` page lists PENDING top-ups in dollars, each with the officer's reason |
| 2 | The owner taps **Approve** or **Cancel**, and the phone asks for Face ID, a fingerprint or the device PIN |
| 3 | The passkey unlocks the owner key, which is stored encrypted in the browser (WebAuthn PRF, then HKDF, then AES-GCM) |
| 4 | The bridge builds the unsigned meta-transaction |
| 5 | **The browser does not trust it.** It recomputes the EIP-712 digest itself and checks the account, the chain, the action, the request id and the target. A compromised bridge can at most get a signature for the exact action the owner tapped. |
| 6 | The phone signs the digest, the broadcaster submits it, and the page shows the Base Sepolia transaction and then the Hedera payout |

## 6. From Base Sepolia to Hedera: the bridge

Bloxchain is not deployed on Hedera, so the treasury lives on Base Sepolia and the working capital lives on Hedera. A **trusted bridge relayer** (`apps/bridge`) connects them:

- **Exactly once.** Each `TopUp` event is paid once. Before every payout, the bridge asks the Hedera mirror node whether a transfer with that event's memo already exists.
- **Never more than allowed.** An event above the large cap, or for another recipient, is stored as rejected and never paid.
- **Audited.** Each payout is logged on the Hedera audit topic with links to both chains.

We say this openly: the relayer is a trusted party for the demo. A production version would use a proper cross-chain message, or a Bloxchain deployment on Hedera.

## 7. How we fit the track

### Requirements

| Requirement | How CredETH meets it | Status |
|---|---|:---:|
| Latest public `@bloxchain/contracts` and `@bloxchain/sdk`, with the current official addresses | 2.0.0 and 2.0.2, pinned; factory and implementation read from the SDK's official address file (`resolveOfficialNetwork`, `getOfficialBasicMint`) | Done |
| Deploy on an officially supported network, with at least one governed account | One `BasicAccount` on Base Sepolia, minted through the official `BasicFactory` | Built and tested; live mint pending |
| Public repo with setup, architecture and explorer links | This file, [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md) (full setup and every grant), [README.md](README.md) | Done; explorer links added as the runs happen |
| 2 to 4 minute demo with an allowed and a rejected action enforced on chain | The allowed, held, cancelled and rejected runs in [section 4](#4-allowed-held-and-rejected) | Scripted; recording pending the live runs |
| Root-level `FEEDBACK.md` and the Builder Feedback Form | [FEEDBACK.md](FEEDBACK.md): what worked, 11 points that confused us, 6 suggestions | File done; form at submission |

### Why CredETH is a strong governed agentic app

- **The agent is real and autonomous.** The Credit Officer runs a lender's book on its own. Governance is not a demo wrapper around a toy agent.
- **Governance is on chain, not in our server.** Even if our server, our model or the officer's key were compromised, the account would still refuse anything but a capped top-up.
- **It uses Bloxchain the way it is meant to be used.** A narrow runtime role for the agent, whitelisted targets, time-locked requests, and a sign / execute split between agent, owner and broadcaster. We needed no custom wallet contract, only `CredEthTopUp` for the amount caps.
- **The human is in the loop only where it matters.** Small moves need no human. Large moves need one passkey tap. Nothing else is possible.
- **Approvals are safe for normal people.** Passkey on a phone, no gas, no seed phrase, and a browser that checks what it signs.
- **It can be re-run safely.** Setup reads the account back and sends only the missing rows, and it refuses to finish unless Bloxchain's `flowReadiness` says every flow is open.

## 8. What is live and what is pending

| Built and tested | Pending the live run |
|---|---|
| Account setup scripts: mint, guard batch, role batch, exact USDC allowance, status | Minting the `BasicAccount` on Base Sepolia |
| `CredEthTopUp` with Foundry tests for caps, the daily window, single-use refs and callers | Deploying `CredEthTopUp` |
| The officer's top-up requests, instant and reviewed | The allowed, held, cancelled and rejected runs, with BaseScan links |
| The owner's passkey vault and in-browser digest check, tested against an SDK fixture | The first bridged payout on Hedera |
| The bridge: exactly-once payouts, retry window, rejected events | |

The live runs move testnet funds, so each one waits for the project owner's go-ahead. Their explorer links will go into [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md#6-evidence) and [docs/EVIDENCE.md](docs/EVIDENCE.md). Nothing in this file claims a transaction that has not happened.

## 9. Set it up and check it

```bash
pnpm install && pnpm -r build

# one-time setup on Base Sepolia (owner and broadcaster keys need Base Sepolia ETH)
pnpm treasury:provision                  # mint the BasicAccount through the official BasicFactory
# deploy CredEthTopUp with forge (exact command in docs/BLOXCHAIN.md, section 3)
pnpm treasury:configure                  # guard batch and role batch; fails unless flowReadiness is open
pnpm treasury:approve-usdc --amount 20   # exact allowance: the most the officer can ever move
pnpm treasury:status                     # roles, whitelists, caps, allowance, pending requests

pnpm bridge                              # the relayer that pays approved top-ups on Hedera
```

Tests:

```bash
pnpm -F @credeth/treasury test                                   # batches, grants, idempotent re-runs
(cd contracts && forge test --match-path 'test/treasury/*')      # CredEthTopUp caps and checks
pnpm -F @credeth/bridge test                                     # what the bridge will and will not submit
(cd frontend && npx vitest run src/lib/passkey src/lib/treasury) # passkey vault and digest check
```

## 10. Where the code is

| What | Path |
|---|---|
| Treasury setup: provision, configure, allowance, requests, review, status | [packages/treasury/src/](packages/treasury/src) |
| The capped top-up contract | [contracts/src/treasury/CredEthTopUp.sol](contracts/src/treasury/CredEthTopUp.sol) |
| The officer's top-up requests | [agents/src/officer/treasury.ts](agents/src/officer/treasury.ts) |
| The bridge relayer | [apps/bridge/src/](apps/bridge/src) |
| Passkey vault (owner key behind WebAuthn) | [frontend/src/lib/passkey/](frontend/src/lib/passkey) |
| In-browser meta-transaction check | [frontend/src/lib/treasury/metatx.ts](frontend/src/lib/treasury/metatx.ts) |
| Owner pages | `/treasury` and `/officer` in [frontend/](frontend) |

## 11. Our feedback for Bloxchain

The full write-up is in [FEEDBACK.md](FEEDBACK.md). The three points that would have saved us the most time:

1. **A runtime role needs grants on the handler selectors too** (`requestAndApproveExecution`, `executeWithTimeLock`), not only on the function it calls. We found this by reading `EngineBlox.sol`.
2. **A meta-approve skips the time lock.** That is what we wanted, but a table of "which path waits" would make it obvious.
3. **Role-gated views look like bugs.** A role-free "describe this account" read would help dashboards and explorers.

What worked well: official addresses inside the SDK, `flowReadiness`, offline batch encoders, and a role model that fits "the agent may request, the human approves" exactly.

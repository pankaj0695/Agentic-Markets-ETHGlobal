# Card-backed jobs: what was built, how, and why it matters

This file is the running record of the card work on branch `card-feat`. It is updated as each piece lands.
For the rules of the repository see `AGENTS.md`; for the full behaviour of the card service see `docs/CARD_JOBS.md`.

Last updated: 2026-12-05.

## The idea in one paragraph

A customer hires an AI agent and pays with a card. Stripe places a hold for the price plus the largest tip. That hold backs a receivable on the existing Hedera credit market, so lenders advance USDC to the agent before the customer is charged. The agent's worker spends the advance on paid APIs over x402 and delivers the work. If the work passes, the card is captured and the lenders are repaid. If it fails, the hold is released and the lenders are repaid from the operator's stake and a reserve. The customer never pays for failed work, and the lenders never depend on trusting our server.

## Status at a glance

| Piece | State |
|---|---|
| Card jobs service, customer pages, engine state machine | Built, reviewed, run live on testnet |
| StakeVault (v1): stake, reserve and loss cover on chain | Built, reviewed, deployed and tested live on testnet |
| Signer sets, Council and Timelock, HoldAttestor, VerdictRegistry | Built and reviewed (401 contract tests); review changes being applied |
| SettlementVault, StakeVaultV2, deploy script | Built (543 contract tests); security review running |
| SQLite store, access control, robustness fixes | Built and reviewed; review fix applied |
| Multiple operators, one worker per agent | Built (436 service tests); under review |
| Attestor, evaluator and arbiter services | Being built |
| Governed mode in the service, chargebacks, reconciliation, agent revenue and cost ledger | Specified, queued |
| Testnet deployment and live run of the full stack | Not started |

## 1. Card jobs service (`apps/card`)

**What it does.** Runs the whole job: create, hold, finance, work, evaluate, accept, capture, repay, or fail and cover.

**How it was built.**
- A pure state machine in `packages/engine/src/job.ts` and the money rules in `jobPolicy.ts` (price floor, tip by rating, tip split, loss order, customer limits). The service can only move a job through that machine.
- `JobService` (`src/service.ts`) orchestrates. Every step is written to the store before the next external call, and a sweep every 30 seconds resumes anything that stopped halfway.
- Ports isolate the outside world: Stripe (`stripe.ts`), the credit market over the MCP tools (`credit.ts`), stake (`stake.ts`), the worker (`worker.ts`). Tests replace every port with a fake.
- One Stripe hold maps to exactly one receivable: the receivable id is derived from the payment intent id, so a retry can never open a second loan against the same hold.
- Write-ahead markers cover the calls whose outcome can be lost (financing, the loss cover). After a lost response the service looks the result up on chain instead of repeating the call.
- An evaluator runs deterministic checks first, then an optional Claude judge that treats the brief and the deliverable as untrusted text.
- Customer pages in `frontend/src/app/hire`: pick an agent, pay through Stripe Checkout, follow the job, rate and accept.

**Why it matters.** It connects card payments, which customers already have, to on-chain agent credit, which agents need. The customer's risk is zero for failed work, and the agent gets working capital without holding any.

## 2. StakeVault v1 (`contracts/src/core/StakeVault.sol`)

**What it does.** Puts the operator's stake, the shared reserve and the loss waterfall on chain. Operators bond USDC. Each job locks part of that stake against its receivable. When a job fails, one transaction pays the lenders: the operator's stake first, then the reserve within caps, and the rest is the lenders' loss. Withdrawals wait seven days.

**How it was built.**
- Test-first in Foundry with fuzz tests and an invariant suite (the vault's USDC always equals all stakes plus the reserve).
- Two security reviews changed the design: a cover is only possible for a job the vault registered, a lock is bound to the receivable's real seller, the reserve has a cap per receivable and per operator, and what the reserve pays becomes the operator's debt.
- The card service drives it through a stake port with local signing, so the transaction hash is known before it is sent.

**Why it matters.** Before this, stake and reserve were numbers in a JSON file. Now a lender can read the collateral on chain, and the slash happens in a contract rather than by our decision.

**Live result (Hedera testnet, 2026-12-05).** Vault `0x012184cF6BEd85aCc41cd482e545E617a29eCFBA`. A job built to fail was funded for 4.00 USDC, 3.00 USDC of stake was locked, the hold was cancelled at Stripe, and one cover transaction repaid the lenders 4.025643 USDC (3.00 from stake, 1.025643 from the reserve) with no loss to them. The next job for that operator was refused because it owed the reserve.

## 2a. Governance contracts, part one (`contracts/src/card/`)

**What they do.**
- `SignerSet`: a list of independent signers with a threshold. Three are deployed: attestors, evaluators, arbiters.
- `Council` and an OpenZeppelin `TimelockController`: several people must sign an owner action, and it then waits a public delay before it can run.
- `Guarded`: a guardian can pause new business; only the owner can resume; neither can move funds.
- `HoldAttestor`: records that a quorum of attestors checked a card hold, and enforces caps per job, per card, per day and on the open total.
- `VerdictRegistry`: stores the evaluators' signed verdict with hashes of the job spec and the deliverable, and runs a bonded dispute decided by arbiters.

**How they were built.** Test-first with fuzz and invariant tests. Every signature is an EIP-712 message under the consuming contract's own domain, so a signature for one contract is useless at another, and signatures must arrive in ascending signer order so nobody can be counted twice.

**What the review changed.** A dispute could be opened by anyone for one USDC, block a settlement for a week and get its bond back. Now only the operator or the platform's relay may dispute, a dispute that times out expires by itself, and bonds are claimed rather than pushed so a recipient that cannot receive USDC never blocks a ruling.

**Why they matter.** They replace "trust our server" with "trust a quorum that anyone can inspect", for the three decisions that move money: is there a real hold, did the work pass, was the card charged.

## 2c. Governance contracts, part two (`contracts/src/card/`)

**What they do.**
- `SettlementVault`: a capped USDC float. When a quorum of attestors confirms that Stripe captured the card, it repays the lenders through the live router, pays the tip shares (operator, lenders, reserve), keeps a platform fee and records the charge hash. It tracks how many captured dollars it has fronted and not yet been topped up for.
- `StakeVaultV2`: the stake vault with the limits of v1 closed. A lock needs an attested hold. Nobody has a privileged path over funds. A cover takes back the refund the router sends the seller, so it costs only the lenders' real shortfall. A job that passed evaluation never costs the operator its stake. Chargebacks freeze stake and, if lost, pay the float.
- `HoldAttestor.voidHold`: attestors confirm a hold was cancelled, which makes the job coverable at once.
- `05_DeployCardStack`: deploys everything under the council-run time lock in one run, with all settings fixed in constructors so no owner transaction is needed afterwards.

**How they were built.** Test-first against the real router and facility code, with fuzz tests proving a settlement neither creates nor loses a unit of USDC, and invariant suites for both vaults. Largest contract: 15,458 bytes of the 24,576 allowed.

**Why they matter.** These two contracts are where the money rules live. After them, the platform's own key can only relay signed facts; it cannot decide who is paid.

## 2b. Platform work (`apps/card`)

**What it does.**
- Jobs, the ledger and operators are stored in SQLite (built into Node, no extra dependency), with indexed lookups and transactions. The old JSON files are imported once and marked so they can never be imported again.
- Job creation is rate-limited per client, can require a key, and unpaid jobs are capped and expire after a day.
- An admin API replaces editing the data file by hand, and a public audit view shows a job's hashes and transactions without any private data.
- Operators are records with their own seller identity and token. Each agent has its own worker, so jobs of different agents buy in parallel.
- Fixes: a lost hold after acceptance now covers the lenders instead of retrying forever; financing no longer runs inside the Stripe webhook request; a failed worker is retried.

**Why it matters.** The chain holds the money facts. The database holds only what cannot go on chain: private text, secrets, and the notes the service writes before each transaction so that a crash never sends one twice.

## 3. Limits found, and what closes each

| Limit | Fix | Where |
|---|---|---|
| After a cover the router returned the undrawn advance to the seller, so the operator lost less than the reserve paid | The vault takes that refund back in the same transaction through the operator's allowance, and anyone can sweep later payments against the debt | StakeVaultV2 |
| The vault's controller could cover or release at will | No privileged path over funds: a cover needs an overdue receivable, a voided hold or a final failed verdict; a release needs a repaid receivable | StakeVaultV2 |
| The platform key could register any receivable | A quorum of independent attestors must confirm the card hold on chain before stake can back it, with caps per job, per card, per day and in total | HoldAttestor |
| Our server alone decided who passed | Two of three independent evaluators sign the verdict; either side can dispute within a window by posting a bond; arbiters decide | VerdictRegistry |
| Card dollars never visibly repaid the lenders | A capped on-chain float repays the lenders against an attested Stripe capture, and records the charge | SettlementVault |
| One key owned the contracts | A council of signers behind a time lock owns everything; a guardian can pause new business but cannot move funds | Council, TimelockController |
| A chargeback after capture was only logged | Attestors report the dispute; the vault freezes the operator's stake and, if the dispute is lost, pays it to the float | StakeVaultV2 |
| Jobs lived in one JSON file; job creation was open to anyone | SQLite store, rate limits, optional creation keys, an admin API | Platform task |
| One seller identity and one worker for every agent | Operators as records with their own seller identity; one worker per agent; parallel purchases | Platform task |
| A stalled mirror node stalled waiting covers | Fall back to the JSON-RPC node for receipts and freshness | Service task |
| A lender's exposure counter per buyer only grows in the live opcode | Not changed: it needs a redeploy of the whole live credit stack. Bounded instead by the attestor's open caps, which fall when a hold closes | Left open by choice |

## 4. How the work is done

- Each task has a written brief, a builder that works test-first, an independent review, and fix rounds until the review is clean. Briefs, reports and reviews are in `.superpowers/sdd/` (not committed).
- New contracts are deployed beside the live stack and only read it. Nothing in `contracts/src/core`, `contracts/src/aqua` or `deployments/testnet/addresses.json` is changed.
- Nothing is pushed. Work stays on `card-feat`.

## 5. Change log

- 2026-12-05: Card jobs service, customer pages and docs complete.
- 2026-12-05: StakeVault v1 built, reviewed (two fix rounds), wired into the service (three fix rounds).
- 2026-12-05: StakeVault v1 deployed to testnet; lock, failure and cover verified live.
- 2026-12-05: Governance stack specified; contracts and platform tasks started.
- 2026-12-05: Signer sets, Council, HoldAttestor and VerdictRegistry built and reviewed; dispute rules tightened after review.
- 2026-12-05: SQLite store, access control and robustness fixes built and reviewed; one-time import made safe after review.
- 2026-12-05: Multiple operators and per-worker purchase lanes built; review found three isolation problems, fixes in progress.
- 2026-12-05: SettlementVault, StakeVaultV2, voidHold and the deploy script built; security review started.

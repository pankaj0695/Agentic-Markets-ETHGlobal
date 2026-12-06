# Card-backed jobs: what was built, how, and why it matters

This file is the running record of the card work on branch `card-feat`. It is updated as each piece lands.
For the rules of the repository see `AGENTS.md`; for the full behaviour of the card service see `docs/CARD_JOBS.md`.

Last updated: 2026-12-06.

## The idea in one paragraph

A customer hires an AI agent and pays with a card. Stripe places a hold for the price plus the largest tip. That hold backs a receivable on the existing Hedera credit market, so lenders advance USDC to the agent before the customer is charged. The agent's worker spends the advance on paid APIs over x402 and delivers the work. If the work passes, the card is captured and the lenders are repaid. If it fails, the hold is released and the lenders are repaid from the operator's stake and a reserve. The customer never pays for failed work, and the lenders never depend on trusting our server.

## Status at a glance

| Piece | State |
|---|---|
| Card jobs service, customer pages, engine state machine | Built, reviewed, run live on testnet |
| StakeVault (v1): stake, reserve and loss cover on chain | Built, reviewed, deployed and tested live on testnet |
| Signer sets, Council and Timelock, HoldAttestor, VerdictRegistry | Built, reviewed, deployed to testnet |
| SettlementVault, StakeVaultV2, deploy script | Built, reviewed three times (572 contract tests), deployed to testnet |
| SQLite store, access control, robustness fixes | Built and reviewed; review fix applied |
| Multiple operators, one worker per agent | Built and reviewed; three isolation findings fixed |
| Attestor, evaluator and arbiter services | Built and reviewed twice; all findings fixed |
| Governed mode in the service | Built and run live; two review rounds, all Critical and Important findings fixed; last fix being re-checked |
| Chargebacks, reconciliation, governance CLI, agent revenue and cost ledger | Built and reviewed twice (764 service tests); ledger and reserves report verified live |
| Financing-only redesign (no work verification, four loopholes closed) | Built, contract change reviewed, redeployed to testnet; accept and reject run live (section 2j) |
| Frontend: who checked the job, dispute button, public audit page | Built and reviewed (424 frontend tests, production build clean) |
| Testnet deployment of the full stack | Done (block 43970397), wiring checked on chain |
| Live run of the full stack | Passing job and failing job run end to end on testnet; dispute run blocked by lender caps (see 2f) |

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

**What the security review changed.** It found no way to take funds with forged signatures, through the relayer or with one bad signer. It found four ways a dishonest operator could make the reserve overpay, all now closed: a covered job can never be settled afterwards; a refund the vault could not take back becomes the operator's debt; the protection for passed jobs needs a final verdict; and only the relayer can lock, for the full funded amount or all free stake. A capture confirmation also expires after six hours.

## 2d. Signer services (`apps/card/src/signers/`)

**What they do.** Three small independent services, each with its own key and its own view of the facts.
- The attestor reads Stripe itself and signs four statements: a hold exists, a hold was cancelled, a card was captured, a chargeback was opened, won or lost.
- The evaluator checks the job spec against the commitment in the on-chain receivable, judges the delivered work itself and signs a verdict.
- The arbiter re-judges a disputed job and signs a ruling bound to that dispute.
- A collector asks all signers in parallel, checks every signature and assembles exactly the quorum the contract will accept.

**How they were built.** The signed message formats are defined once in `packages/shared` and were compared character by character with the Solidity. A signer never trusts the caller's numbers: amounts come from Stripe and the chain.

**What the security review changed.** An attestor now refuses a refunded or disputed charge. Each signer remembers its first decision per job, so nobody can ask again until the answer suits them. The seller must sign the hash of what it delivered, so the service cannot feed evaluators different text. Signers load only their own environment file, so the service they check cannot read their keys.

**Why they matter.** The contracts are only as honest as the facts signed into them. These services are where "independent" is made real.

## 2e. Testnet deployment of the governance stack

All nine contracts were deployed in one run on Hedera testnet (chain 296, block 43970397), beside the live credit stack. The record is `deployments/testnet/card-stack.json`.

| Contract | Address |
|---|---|
| Council | `0xD5d977E6703f76AC8387f8Ea863797CFf8F2f7e9` |
| Timelock (owner of everything) | `0xEc0B4735267D97EbB09B08EFbc0F1dD2205E59F9` |
| Attestor set | `0xee17EF95A5959F00A73d59Da3D99a62F26CDD82C` |
| Evaluator set | `0x44C4d6718EcE3D1cC888e6Eb0020BCc6fd247C59` |
| Arbiter set | `0xc5b12967Ff468897f090e51311D084ac38f40Ad7` |
| HoldAttestor | `0xfb172aE6537caec7558414c8edfba03ee6936224` |
| VerdictRegistry | `0xe11Ba28e6c81Cd53aea1bC701307a07F0Aea9f6b` |
| SettlementVault | `0xb86Ca7Be3B9d16229f46bf24B693Ec9A251977d8` |
| StakeVaultV2 | `0xB308a3dEC6AEb21453dCCA5956d912dFD6564EB4` |

- **Roles:** the council is three demo identities with a threshold of two; each signer set is two of three, with keys generated for this deployment and kept in a git-ignored file. The relayer (vault controller and the customer's dispute relay) is the co-signer identity; the guardian can only pause.
- **Testnet timings:** time lock 120 seconds, dispute window 300 seconds, ruling timeout one hour, stake withdrawal delay one day. These are short so a demo can show a dispute; production values would be days.
- **Checked on chain after deploying:** owners, controller, the cross-references between the four contracts, the live router address, fee, thresholds and delays all read back as intended.
- **Why it matters:** the claims in section 3 are now verifiable by anyone on HashScan, not only in tests.

## 2f. Live run of the governed stack (testnet, 2026-12-05)

Run with nine real signer processes (three attestors, three evaluators, three arbiters), Stripe in test mode and the deployed contracts. Funding: the seller bonded 3 USDC of stake and approved the vault for 20 USDC; the reserve got 5 USDC and the settlement float 15 USDC; the relayer got 2 USDC for dispute bonds.

| Step | Passing job `job_428cfd4e06f4538e` | Failing job `job_6c31741726b50b57` |
|---|---|---|
| Hold attested by 2 of 3 attestors | `0x2707a57cf471539a00c72fc31aaa7f0216f01cce837d2a1c7c040c594ba11f8c` | `0x235f48d8781ba60ce86fd8d1fefd53b8fc8b1e7d2685ecff4e90af02f28484d7` |
| Lenders fund 4 USDC, stake locked | lock `0x6907e4bcb904545295f4f8e4704bb01630a4e4bc82a10c5a61fdd6263f642e39` (3 USDC) | lock `0xb9912477e887be3d3005a36be25f5f3773f3f10b6caa687d99667a185c955847` (2 USDC) |
| Verdict by 2 of 3 evaluators | Pass, `0x5babaa96ba4eb93d1981bd6ce6557f1ea8c226e242adb982d9b70acc40c6c129` | Fail, `0x8cb7c2b9cb2fd8de07334ebfd238aaef203ebbe3127fedfd07b2d14ef510b9d7` |
| Outcome | Card captured ($5 + $1.50 tip); settlement vault repaid the lenders 4.023671 USDC, kept a 0.10 fee, sent 0.15 of the tip to lenders and 0.20 to the reserve: `0x10816bd1373f6d2e40ddc2640800de887160ec3d7992ea84b73759440c837d73`; stake released, hold closed | After the 300 second dispute window the card hold was cancelled, the attestors voided it on chain (`0x7244904933d113a1f66a59a76934c400a28f7370400130e6bc4bd4799351ab4e`) and the vault covered the lenders: the seller's refund (1.75 USDC) was taken back through its allowance, its stake fell from 3.0 to 2.739151 USDC, and the reserve paid nothing |

- **Why it matters:** this is the proof that the governance design works outside tests: no single key decided either outcome, and the failing operator, not the lenders or the reserve, bore the loss.
- **Not run live:** a customer dispute with an arbiter ruling, a chargeback, and a cover that draws on the reserve.
- **What stopped the dispute run:** the lenders would not fund a third job. Every card job has the same buyer on chain (the guarantor), and each lender strategy caps its lifetime exposure per buyer; that counter never falls in the live credit contracts. Lender A has reached its cap and lender B's strategy is spent. New card jobs need either a lender to ship a strategy with more room, or a new guarantor identity. Both change the live demo set-up, so they wait for the owner.
- **Gas:** the coordinator account needed 10 test HBAR from the KYA issuer account to open facilities after paying for the deployment.

## 2g. Frontend for governed jobs (`frontend/`)

- **What:** the customer's job page now shows who checked the job (how many attestors confirmed the card hold, the evaluators' verdict, any dispute, how the money was settled or covered), each with a HashScan link. A "Dispute this result" button appears while the verdict can still be disputed. A new public page, `/audit/<job id>`, shows the same record, the job's history and the contracts with what each enforces; it needs no login.
- **How:** types brought in line with the service's real responses, new client calls for the dispute and the audit views, one shared component for both pages; built test-first and reviewed, with the review's wording and polish issues fixed.
- **Why it matters:** a customer or a judge can verify a job's outcome without trusting us or reading logs.
- **To deploy:** the frontend's origin must be listed in the card service's `CARD_CORS_ORIGINS`.

## 2h. Chargebacks, reconciliation, governance CLI and the agent ledger (`apps/card`, `scripts/card-governance.ts`)

- **Agent revenue and cost ledger:** one entry per finished job and agent: what the operator earned (price and tip share), what it cost (each paid API purchase, the lenders' fee, the platform fee, any stake lost to a chargeback), the net, and the transaction that proves each line. Anything that cannot be proven is listed as unproven, never estimated. Stored in the database, served at `GET /audit/agents/:id/ledger`, and published to a Hedera Consensus Service topic when `CARD_HCS_TOPIC_ID` is set. The live failed job shows a net of minus 0.260849 USDC for its operator. *Why:* it shows whether an agent is actually profitable, with evidence; the Hedera "Most Profitable Agent" track asks for exactly this.
- **Reconciliation and proof of reserves:** a daily report (also `pnpm card:reconcile`) of the float, the stake vault, open holds and what lenders are still owed, and every card capture of the last 30 days against its on-chain settlement, with mismatches. Two lists make stranded money visible: jobs covered and then captured, and jobs captured and later failed. Served at `GET /audit/reserves`; its hash is published to the topic. *Why:* card dollars and on-chain dollars are two ledgers; this is the check that they agree.
- **Chargebacks:** in governed mode a Stripe dispute is reported to the vault by the attestors' quorum; the operator's stake is frozen and, if the dispute is lost, pays the float back. *Why:* the operator who took the job bears the chargeback, not the lenders.
- **Governance CLI (`pnpm card:gov`):** propose, sign, send and execute owner changes through the council and the time lock; shows members, threshold and pending operations. *Why:* without it the council that owns the contracts could not practically change a cap or a fee.
- **How:** built test-first on fakes and an in-memory chain; the council message format is pinned against values computed independently. None of this has run against the live stack yet.

## 2i. Financing-only redesign (2026-12-06): the layer funds agents, it does not judge their work

The owner's direction: this project is agent financing, not work evaluation. The stack was changed so that no third party judges a delivery.

- **What the layer needs to know:** only two facts, both confirmed on chain by the attestors who read Stripe: the card was captured (lenders are repaid from the card money) or the hold is gone without a capture (lenders are repaid from the operator's unspent advance and stake, then the reserve).
- **Flow:** customer pays by card hold, attestors confirm it, lenders fund the agent, the agent delivers. The customer accepts (or stays silent until the deadline) and the card is captured, or rejects (`POST /jobs/:id/reject`) and the hold is released. Works for any kind of agent with no new code.
- **Lenders are backed by stake, not by quality:** a job is refused at creation unless the operator's free stake covers the largest possible advance plus a fee buffer.
- **Loopholes closed in the contracts:**

| Loophole | Fix |
|---|---|
| Chargebacks arrive weeks later, after an operator could withdraw its stake | Withdrawals are held for a period after the operator's last settled job (`WITHDRAW_HOLD`; 10 minutes on testnet for the demo, about 120 days in production) |
| A short float could leave a paid job unsettled, go overdue, and get an honest operator's stake cut | An attested capture can be noted on chain without moving money (`noteCapture`); the vault then leaves the operator's stake alone for 7 days while the float is refilled |
| Lenders' fee was not covered by the lock, so failed jobs bled the reserve | The lock is the advance plus a buffer (`LOCK_BUFFER_BPS`, 5%) |
| An advance could exceed the operator's stake | Under-staked jobs are refused at creation and again before the guarantor signs |

- **Left open, by design or for later:** a customer can reject good work for free (the operator's commercial risk); all three attestor keys are run by us today; a small race remains between funding and the stake lock (closing it needs the lock inside the funding transaction).
- **Verdict mode** (evaluators, arbiters, disputes) stays in the code as an option; this deployment has it off.
- **How:** contracts, service and docs built in parallel by separate agents against an interface fixed up front; the contract change was reviewed before the redeploy and two findings fixed (a noted capture must respect a verdict when verdicts are on; the shield is limited to 7 days). 598 contract tests, 764 service tests.
- **Deployed (chain 296, block 43974674), record `deployments/testnet/card-stack.json`** (the first stack's record is kept as `card-stack-v1-verdicts.json`):

| Contract | Address |
|---|---|
| Council | `0x8D813d9199E8311dd4f1848ABF31cc5E04030598` |
| Timelock | `0x5004C9679eF08D84D120030f0d35819A16d37371` |
| Attestor set | `0x43F0D9Ad4Df58212B8a17CeE3BbcAb74De5894DB` |
| HoldAttestor | `0x99f9B42c0451c350781F901bd8877b8EDfD97486` |
| SettlementVault | `0x127A4ACeCeF5760E9768a9ce3D261c84CD78E734` |
| StakeVaultV2 | `0x0C17a6E314E2998cB516a9ae28D71b3D183B5D79` |
| VerdictRegistry (deployed, not wired) | `0x59fB27189aBb213379462057dB5Dd22440755ecD` |

- **Funds left in the first stack:** 2.739151 USDC of seller stake (withdrawable after its one-day delay), 5.2 USDC reserve and 8.55 USDC float (recoverable by the council through the time lock with `pnpm card:gov`).
- **Lender liquidity:** `pnpm card:liquidity` ships one extra credit strategy for a lender with a larger per-buyer cap, without touching existing strategies; this is the workaround for the per-buyer exposure limit in the live credit contracts.
- **Frontend:** owned by Pankaj from here; `docs/FRONTEND_NOTES.md` describes the screens and the API for him.

## 2j. Live run of the financing-only stack (testnet, 2026-12-06)

Run on the redeployed stack with three attestors only (no evaluators or arbiters), Stripe in test mode, financing through the newly shipped lender strategy, and the Hedera audit topic switched on.

| Step | Accepted job `job_cefd67b4f8014c09` | Rejected job `job_b059bfa1406995eb` |
|---|---|---|
| Hold attested by 2 of 3 attestors | `0xc5f2f16f9a80252501af5bc7c35639d4725ffdc57ecdfeed08742ef7cfa933ee` | on the audit topic, sequence 216 |
| Lenders fund 4 USDC; stake locked with the 5% buffer | 4.2 USDC locked | 4.2 USDC locked, `0x282e20b07a050d4ddc27716cfb0567fcd83e5823f86c1f670cfa7de03099d281` |
| Customer's decision | Accepted: card captured ($5 + $1.50 tip) | Rejected: card never charged |
| Outcome | Settlement vault repaid lenders 4.019726 USDC, kept a 0.10 fee, 0.15 of the tip to lenders and 0.20 to the reserve: `0x663ba114b4e8eb6aadf3f21edebb2c67ef97f1ca20f9e578042d80d885e5f084`; stake released, hold closed | Hold voided on chain (`0xe6e0ca63206f822e557b2918cbd2fc2734de6db0e546052b0bd0c265a2e183ac`), lenders covered: 3.75 USDC of unspent advance taken back through the operator's allowance, stake cut from 6.0 to 5.730274 USDC, reserve untouched |
| Operator's ledger entry | net +5.830274 USDC | net -0.269726 USDC (its data purchase and the lenders' fee) |

- **Audit trail on Hedera Consensus Service:** topic `0.0.11338927` now carries both sides of each job, interleaved by time: the credit side from the MCP server (receivable uploaded, confirmed, NFT minted, facility funded, spend reserved and committed) and the card side from the card service (`CardHoldAttested`, `CardFunded`, `CardStakeLocked`, `CardCustomerRejected`, `CardHoldVoided`, `CardCovered`, and the settlement events for the accepted job). The job's public audit view lists the sequence numbers. It is enabled by setting `CARD_HCS_TOPIC_ID`; for this run it was set in the run script only, not in `.env`.
- **What the run showed about operations:** gas is the fragile part. The coordinator (opens facilities) and the relayer (sends card-stack transactions) each ran out of test HBAR once; the service waited and completed the cover by itself after the top-up. Test HBAR across the demo accounts is now low (2.5 to 10 per account) and needs a faucet refill before a longer demo.
- **Not run live on this stack:** a chargeback, the captured shield (settlement with a short float), and the withdrawal hold. All three are covered by contract and service tests only.

## 2k. Frontend for financing-only card jobs (`frontend/`, 2026-12-06)

- **What:** the customer pages speak financing-only mode (the customer is the judge: no "checks" in the promise or the steps; every failure code in the agreed wording; countdowns to the agent's deadline and the accept-by time; a funded `released` job stays open until the stake covers the lenders). The public job record shows where the money went (amount advanced; finance, stake lock, repay, tip, cover and release transactions; receivable id and hold fingerprint) and the job's HCS messages. New public pages: `/audit/reserves` (proof of reserves: books-balance badge, obligations against stake, float and open holds, each mismatch in plain words, card payments against settlements, the report digest), `/audit/agents` and `/audit/agents/<id>` (each agent's proven profit and loss, a HashScan proof per line, unproven figures in plain view). `/operator` shows an operator, with its pasted token (kept in the tab only), its stake (staked, free, locked, frozen, debt, a withdrawal request), whether each of its agents can take a new job and why not, and its jobs; the stake comes from a new operator route, `GET /operator/stake`, which reads the vault once and applies the same stake checks a hire runs. A shared header links them; the landing page links Hire and Reserves.
- **How:** client types match the service's responses (`frontend/src/lib/hire/api.ts`); every page was run against the service's real HTTP code through `pnpm -F @credeth/card dev:fake` (in-memory fakes, nothing moves), which found and fixed wording issues; 472 frontend tests and 784 card service tests, `next build` clean.
- **Why it matters:** a judge can follow a job from card hold to lender repayment, check that card dollars and chain dollars agree, and see whether an agent makes money, all without signing in.
- **To run against testnet:** `NEXT_PUBLIC_CARD_URL` (default `http://localhost:4050`) and the card service's `CARD_CORS_ORIGINS` must include the frontend origin. HCS links use topic `0.0.11338927` unless `NEXT_PUBLIC_CARD_HCS_TOPIC_ID` says otherwise.
- **Not built:** card jobs in the `/admin` console.

## 2l. CredETH redesign (`frontend/`, 2026-12-06, branch `feat/frontend-redesign`)

- **What:** one dark "ember glass" look across the site, named CredETH throughout (the logo goes home; the old CredETH landing, its sections and the light theme are gone). The landing page has a hero with fire waves, an animated money-flow diagram (card hold or invoice, six steps, packets moving along the active paths, a red fail-safe step, every step logged on Hedera), one "three sides" section, and a "What are we building today?" panel whose ideas prefill `/hire?brief=`. A shared glass nav (`SiteNav`) heads the landing, hire, audit, operator, dashboard and owner pages. The dashboard, owner pages and admin sign-in use glass panels, light headings and white pill buttons. Copy was cut to what each page needs, and no page uses an em or en dash.
- **How:** tokens in `globals.css` (`--accent`, `--grad-ember`, `--glass`, `--radius`); shared pieces in `components/ui/ui.module.css`; the diagram is data (`components/landing/flow.ts`) plus SVG `animateMotion`, and holds still under reduced motion. 369 frontend tests (new ones for the landing page and diagram), eslint, tsc and `next build` clean; checked in the browser at desktop and phone widths.
- **Why it matters:** a judge sees what the platform does in the first screen, and every page looks like the same product.

## 2m. Card-only, and the risk-pricing redeploy (2026-12-06)

- **What:** CredETH finances card-backed jobs only. Removed: the invoice document tools (`upload_invoice_document`, `get_invoice_document`, `GET /invoices/:keccak`, HFS copies and the Ollama field extractor), the invoice demo runner and its PDFs, the `seller-agent/` LLM package, the Claude Code invoice demo, and the invoice field check in `@credeth/engine`. `upload_receivable` now requires a `detailsCommitment` (for a card job, the job commitment). `pnpm demo` runs one card job end to end (`scripts/card-demo/demo.sh`). The website, README, docs, pitch and architecture diagram tell the card story only; the submission record and evidence keep the invoice-era history with a note.
- **Redeploy:** the testnet core stack still ran the fixed-tier opcode while the code expected risk-priced slabs, so lender discovery failed (`/agents` and `/lenders` returned 500, the officer could not run). With the owner's go-ahead the old strategies were docked, allowances zeroed, the stack archived (`deployments/testnet/archive-2026-11-07-risk-pricing.json`), and the core stack redeployed and rewired with the c2 to c5 scripts. The card stack holds the registry, facility and router as immutable addresses, so it was redeployed next to the new core with the same council, signer sets and parameters (old record: `archive-2026-12-06-card-stack.json`).
- **Why it matters:** one clear product for the demo, and every core feature (discovery, funding, officer, card jobs) runs against contracts that match the code.
- **Live run:** the card stack was funded (operator bond 5 USDC, settlement float 7 USDC), lender A shipped a 20 USDC card liquidity strategy (`pnpm card:liquidity`, which now honours `AQUA_FROM_BLOCK` to skip the 1.3M-block Aqua log scan), and `pnpm demo` settled `job_beb16d905c7e0127` end to end; `pnpm card:reconcile` matched it (HCS #244). Transactions in `docs/EVIDENCE.md` ("Card-only redeploy 2026-12-06", "Card demo 2026-12-06"); the README screenshots were retaken from that live run.

## 2n. Demo video (`demo-video/`, 2026-12-06)

- **What:** a product demo in Remotion (3:40 since the pay-to-unlock re-recording) (1920×1080, 30 fps, no audio) built from live footage of the website on Hedera testnet with Stripe in test mode, plus a timestamped voiceover script (`demo-video/script/CredETH-voiceover-script.pdf`). Scenes: cold open, the problem, the idea (landing page), hire and Stripe hold, attest and fund (customer and operator dashboard side by side), the agent's x402 spending, accept with the money split, proof (lender positions, public job record, proof of reserves), a second job rejected and covered by the operator's stake, under the hood, close.
- **How:** `demo-video/recorder/` drives headless Chrome over the DevTools protocol, records screencast frames with timestamps and markers (a drawn cursor, smooth scrolls, Stripe's cross-origin card fields filled through OOPIF sessions), and `encode.mjs` turns them into constant-rate MP4s with Remotion's ffmpeg. The scenes read cut points from the markers, so a re-take re-times itself. `node script/build.mjs` rebuilds the PDF from the composition lengths.
- **Live jobs:** `job_63e18e6ad0a3d75e` (5 stars, $6.50 captured, settled), `job_4d0fa0292d430e12` (rejected, released, covered by stake); `pnpm card:reconcile` matched all 3 captures (HCS #290). The settlement float was topped up from lender D twice (7 USDC each) with the owner's go-ahead: each accepted job needs price + tip in the float.
- **Re-recorded for pay to unlock (2026-12-06, 3:40):** against the hosted backend on the VM, with the frontend built locally. `job_62067836692f8ef1` (preview, 5 stars, $6.50 captured, full report unlocked with its hash checked, settled) and `job_3b8b27cce5450122` (preview, rejected, released, covered by stake, work stayed locked); reconciliation matched all 4 captures. Funds moved with the owner's go-ahead: 7 USDC from lender B to the settlement float (lender D had none), 10 HBAR from lender D to COORDINATOR (out of gas for `open_facility`). One recording attempt left `job_f32fcb526fe3ba87` without its customer token; its Stripe test hold was cancelled so it closed `HOLD_LOST` with nothing funded.
- **Edited 2026-12-06 (no new jobs):** the cold open names Hedera, ParticleCS Bloxchain, x402 and Stripe; the Under the hood Aqua tile became a ParticleCS Bloxchain tile; the speed badge on sped-up footage is gone.
- **Why it matters:** the hackathon submission needs a demo that shows the whole flow live, both the happy path and the failure path.

## 2o. Hosted backend on Google Cloud (`deploy/gcp/`, 2026-12-06)

- **What:** the whole backend except the frontend runs on one Compute Engine VM (`credeth-backend`, project `codecell-vesit`, asia-south1, static IP 34.100.202.7). It uses Docker Compose with one image for every service. Caddy serves HTTPS on `api.`, `auth.`, `card.` and `bridge.34-100-202-7.sslip.io`. The local card DB, MCP data and attestor decision records were moved to the VM, and a test-mode Stripe webhook endpoint replaces `stripe listen`. The frontend goes to Vercel (env vars in `deploy/gcp/README.md`).
- **How:** `deploy/gcp/deploy.sh` (config, code, secrets, state, up, logs) ships the source by tar and builds on the VM. Secrets live in `/opt/credeth/secrets` (root, 600) and are mounted where the dotenv loader reads them. `render-env.sh` writes the attestor env files and the card service's env as `attestors.sh` and `card.sh` do. The public hostnames are Docker network aliases of the Caddy container, so token issuers and audiences match without leaving the VM.
- **Fixed 2026-12-06:** the card service's research worker buys from `http://localhost:3003/catalog`, but on the VM only the MCP container shared the merchant's network, so every card job's worker failed (`no offer for "research"`). A second copy of the stateless demo merchant (`card-merchant`, `network_mode: service:card`) fixes it. The hashio relay sometimes answers `FAIL_INVALID` on reads; job creation then answers `STAKE_UNAVAILABLE` for that moment.
- **Off for now:** the bridge (`--profile treasury`), because `deployments/base-sepolia/treasury.json` and `topup.json` do not exist yet; the treasury is still unprovisioned. The Credit Officer (`--profile officer`), because `.env` has no `ANTHROPIC_API_KEY`. A dry run on the VM read 4 new receivables and idle cash at 81%, then no-oped for lack of a model.
- **Why it matters:** judges and the Vercel site need a backend that stays up without a laptop.

## 2p. Pay to unlock and reputation on both sides (`packages/engine`, `apps/card`, `frontend/`, 2026-12-06)

- **What:** two answers to "a customer can take the work and reject it for free", without anyone judging the work. **Pay to unlock:** before the card is charged the customer sees a preview, the keccak256 hash and the length of the work; the full text appears only once the card is captured (accept, or silence until `acceptBy`), and the job page re-hashes it to show it matches. A rejected job keeps only the preview. **Reputation on both sides:** every card has a record (decided, accepted, rejected, chargebacks), keyed by its Stripe fingerprint, shown to the customer on the job page and to the operator on each job; every agent shows its own record on `/hire`. Operators set rules per agent (refuse cards that rejected N of their last M jobs, refuse cards with chargebacks, cap a new card's first job), and a card that breaks one is refused at the hold, before anything is financed.
- **How:** `previewOf` and `isDeliverableUnlocked` (`packages/engine/src/unlock.ts`); `customerRecordOf` and `checkCustomerRules` (`packages/engine/src/customerRecord.ts`). The card service checks the rules in `onHoldPlaced` after the customer limits and refuses with `CUSTOMER_REJECTS_TOO_MANY`, `CUSTOMER_CHARGEBACKS` or `NEW_CUSTOMER_LIMIT`. Rules come from the agent's config (`customerRules`) or the `agent_rules` table (schema 8), set with `PUT /operator/agents/:id/rules`. A delivery may carry its own `preview` (at most 2,000 characters). Frontend: the locked preview and hash check on the job page, agent records and rules on `/hire`, a rules form and a Customer column on `/operator`, and a "Pay to unlock & records" section on `/docs`. Tests: `fairPlay.test.ts` (14), `unlock.test.ts` and `customerRecord.test.ts` (14).
- **Why it matters:** rejecting no longer gets a customer the work for free, and a customer who rejects often can be refused by the operators who choose to. The platform stays a financing layer: it shows facts and applies each operator's own rules.

## 2q. Web-data agents (`apps/merchant`, `apps/card`, `frontend/`, 2026-12-06)

- **What:** four more hireable agents on `/hire` and `/audit/agents`, each doing useful work from live data with no LLM: Page Digest ($5, a page's outline, key points, keywords and links), SEO Auditor ($6, 12 checks with fixes), Site Compare ($7, two or three pages side by side) and Crypto Price Snapshot ($5, CoinGecko prices and 24h change). SEO Auditor and Site Compare ship with customer rules (section 2p).
- **How:** the merchant sells four new x402 services (`apps/merchant/src/webTools.ts`: SSRF-guarded fetch, HTML parsing, term-frequency key sentences, the reports). An agent names the service its worker buys (`service`), a hint for the brief (`briefHint`) and whether the brief needs a link (`needsLink`, refused with `BAD_BRIEF` before any hold). The research worker buys `serviceFor(job)` and titles the report after it; a body with a `report` string is delivered as that text. Agents load from `CARD_AGENTS_FILE` (`apps/card/catalog/web-agents.json`), set in `deploy/gcp/docker-compose.yml`. The hire page shows the hint and checks for the link. Tests: `webTools.test.ts`, and new cases in the card config, service and worker tests.
- **Limit:** each job still needs the operator's free stake on the StakeVault; with about 2.7 USDC bonded, new jobs are refused until the operator tops it up.
- **Why it matters:** the catalogue shows agents a customer would actually hire, across several domains, all financed the same way.

## 2r. Responsive website (`frontend/`, 2026-12-06)

- **What:** every page fits and reads well from 360px phones through tablets to wide desktops, with no sideways page scroll.
- **How:** CSS only, plus a few class names. The site nav keeps its buttons at the right edge, puts "Hire an agent" in the phone menu, and the menu icon becomes a close icon (Escape closes it). On the landing page, the "three sides" cards go to two columns on tablets with their headings aligned, ideas sit in rows on phones, and the footer stacks. The hero diagram gets a taller stage on phones: its SVGs use `preserveAspectRatio="none"` and nodes are clamped inside the edges with `--node-inset`. Tables drop less important columns as the screen narrows: registered agents in `/dashboard` (`pickTable`), agents in `/admin` (`agentsTable`) and the proof-of-reserves table (`reservesTable`). Long addresses and job IDs wrap on `/audit/[id]`, `/audit/reserves` and in the docs key-value rows. As a safety net, `body` has `overflow-x: clip`.
- **Why it matters:** judges and customers open the links on phones; the hire flow, dashboard and audit pages now work there.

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
| A lender's exposure counter per buyer only grows in the live opcode | Not changed: it needs a redeploy of the whole live credit stack. This limit is binding in practice: all card jobs share one buyer, so lenders stop funding once their per-buyer cap is used (seen live, section 2f). Until the credit contracts are redeployed, lenders must ship strategies with larger caps or the guarantor must be rotated | Open |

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
- 2026-12-05: SettlementVault, StakeVaultV2, voidHold and the deploy script built; security review found four reserve-overpayment paths, all fixed.
- 2026-12-05: Signer services built; review found one critical and five important issues, all fixed.
- 2026-12-05: Contracts and platform branches merged on `card-feat`; service integration started.
- 2026-12-05: Contract and signer re-reviews passed; governance stack deployed to testnet and its wiring verified on chain.
- 2026-12-05: Governed mode built and reviewed; passing and failing jobs run end to end on testnet with real signers; lender per-buyer caps found to block further jobs.
- 2026-12-05: Frontend for governed jobs built and reviewed: who-checked block, dispute button, public audit page.
- 2026-12-05: Governed-mode review fixes landed (two rounds); chargebacks, reconciliation, governance CLI and the agent ledger built, review running.
- 2026-12-06: Financing-only redesign: verdicts optional and off, customer accept or reject, withdrawal hold, captured shield, lock buffer, under-staked refusal; stack redeployed; lender liquidity script added; frontend handed to Pankaj with `docs/FRONTEND_NOTES.md`.
- 2026-12-06: Lender strategy with a larger per-buyer cap shipped; accepted and rejected jobs run end to end on the financing-only stack; card events published to the Hedera audit topic; financing-only review fixes landed (779 service tests).
- 2026-12-06: Run guide for other laptops (`docs/CARD_RUN.md`), portable helper scripts (`scripts/card-demo/`: attestors, card service, command-line job, status) and usage instructions in `CLAUDE.md`.
- 2026-12-06: Frontend for financing-only card jobs: customer pages reworded, public record extended, proof of reserves, agent profit and loss, operator jobs page; in-memory `dev:fake` card service for frontend work; on branch `feat/card-frontend`.
- 2026-12-06: Operators see their own stake: `GET /operator/stake` (vault position, and whether each agent can take a job) and stake tiles on `/operator`.
- 2026-12-06: CredETH frontend redesign: ember glass look, animated money-flow hero, CredETH landing removed, dashboard and owner pages restyled, copy trimmed; on branch `feat/frontend-redesign`.
- 2026-12-06: Project renamed to CredETH everywhere (site, packages `@credeth/*`, MCP servers, docs, diagrams). Kept as they were, because they are fixed on chain, in protected code or in live services: contracts in `src/core` and `src/aqua`, the "CashETH SwapVM" EIP-712 domain, the treasury role and operation names, the UAID registry `casheth` and the registered agent names, the ReceivableCredit storage slot, the passkey vault labels and the live `casheth-paid-apis` service. The old `CASHETH_LLM_*` variables are still read.
- 2026-12-06: CredETH shield logo (black and white originals in `assets/`, web copies in `frontend/public/`) used in the site nav, footer, admin and docs headers, the favicon, the hero diagram core, the README and the architecture diagrams; the old logos removed. Repo tidied: design specs and build plans moved from `docs/superpowers/` to `docs/design/`, the pre-rename `diagrams/architecture-hedera.png` dropped, a stray scratch report untracked.
- 2026-12-06: `BUILD.md`, `CREDETH_BUILD.md` and `frontend-notes.md` moved into `docs/` (the last as `docs/FRONTEND_NOTES.md`), with every reference updated, so the repo root holds only the standard files.
- 2026-12-06: One architecture diagram (`diagrams/credeth-architecture.excalidraw`, with SVG and PNG) replaces the Hedera and Aqua diagrams: five numbered steps, large text, Hedera as the core block and the Bloxchain governed treasury as the second; shown in the README, HEDERA, BLOXCHAIN, 1INCH, BUILD and SUBMISSION docs.
- 2026-12-06: README rewritten for the current system (Hedera Smartest DeFi Agent and Bloxchain tracks, invoice and card-hold borrowing, Credit Officer, governed treasury, live vs pending status) with UI screenshots in `docs/screenshots/`; pushed to `main`.
- 2026-12-06: Card-only: invoice tools, invoice demo, seller-agent and invoice docs removed; `pnpm demo` runs a card job; website, docs, README and diagram rewritten; core and card stacks redeployed with risk pricing (section 2m).
- 2026-12-06: First card job on the redeployed stacks settled live; evidence sections, README headline transactions and all seven screenshots updated from it; docs page overview reworded for card jobs.
- 2026-12-06: Demo video recorded live and rendered (`demo-video/out/CredETH-demo.mp4`, 3:20) with a timestamped voiceover script PDF.
- 2026-12-06: AGENTS.md names the current prize targets (Hedera Smartest DeFi Agent, Bloxchain Best Governed Agentic App) and keeps the Mumbai ones as history; demo video sources committed, with the vendored Remotion agent skills ignored (`demo-video/skills-lock.json` records them).
- 2026-12-06: Backend hosted on a GCE VM in codecell-vesit (`deploy/gcp/`): auth, MCP, card, three attestors and the demo merchant behind Caddy HTTPS; local state moved over; Stripe test webhook registered; bridge and officer staged but off (no treasury, no Anthropic key).
- 2026-12-06: Pay to unlock (preview and hash before the charge, full work after) and reputation on both sides (card records, agent records, operator customer rules checked at the hold); docs, README, diagram and demo video updated (section 2p).
- 2026-12-06: Web-data agents (Page Digest, SEO Auditor, Site Compare, Crypto Price Snapshot) built on new x402 merchant services, deployed to the hosted backend.
- 2026-12-06: Demo video edited: ParticleCS Bloxchain on the cold open and Under the hood, speed badges removed.
- 2026-12-06: Website points at the hosted backend everywhere (`frontend/src/lib/endpoints.ts`): docs Quickstart, Connect an agent, Read API and Configuration show the deployed URLs; local runs override with `NEXT_PUBLIC_*_URL`.
- 2026-12-06: `casheth-paid-apis/` removed from the repo: nothing builds or imports it. Its Cloud Run service no longer answers (404 on every path), so the Credit Officer's default `OFFICER_DATA_URL` needs another price feed before the officer runs; the card flow does not use it.
- 2026-12-06: Credit Officer price feed switched to the CredETH merchant's `token-prices` (0.10 USDC, CoinGecko), which now also returns `asOf` and `prices`; the merchant is public at `https://merchant.34-100-202-7.sslip.io` (a third, public copy in `deploy/gcp/`).
- 2026-12-06: Website made responsive across phone, tablet and desktop widths (section 2r); checked with headless Chrome at 360, 768, 1024 and 1440px.
- 2026-12-06: Root-level `Hedera.md` and `Bloxchain.md` for the judges: how CredETH uses each service, the track requirements with honest live or pending status, a live job step by step, and how to check it; linked from the README prize tracks.

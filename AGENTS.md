# AGENTS.md — context for coding agents working on CredETH

Read this before touching the repo. It is written for AI coding agents (Claude Code, Cursor, Codex, etc.) and for humans who have not seen the codebase. `README.md` is the public overview, `docs/SUBMISSION.md` is the detailed hackathon record, and this file is the working brief. Human contributors: see `CONTRIBUTING.md`.

## 1. What CredETH is

CredETH is agent working capital on **Hedera testnet** (chain id 296). The base (credit market, x402 spending, Aqua strategies) was built for ETHGlobal Mumbai (Nov 2026), where it targeted Hedera "AI Agents That Pay (x402)" and 1inch "Build an Aqua App" (`docs/1INCH.md`). The current submission is ETHGlobal Agentic Markets (Dec 2026), with two prize targets: **Hedera "Smartest DeFi Agent"** (the Credit Officer: `docs/CREDIT_OFFICER.md`, `docs/HEDERA.md`) and **Bloxchain "Best Governed Agentic App"** (the governed treasury: `docs/BLOXCHAIN.md`, `FEEDBACK.md`).

CredETH is **card-only**: the only receivable is a customer's card hold (invoice financing, invoice documents and the invoice demo were removed on 2026-12-06; design in `docs/design/2026-12-06-card-only-design.md`). The flow:

1. A customer hires an agent on `/hire` (`apps/card`). Stripe (test mode) holds the price on the card, and a quorum of attestors confirms the hold on chain (`HoldAttestor`).
2. The card service, as the operator's **seller** identity (`CARD_SELLER`), uploads the receivable through the MCP server with the job commitment as `detailsCommitment`; the **guarantor** (`CARD_GUARANTOR`, the buyer role) signs the EIP-712 confirmation (domain `AgentReceivables` / `1`) and it is registered in `ReceivableRegistry` (duplicate, signature, payee, term, nonce, currency, KYA-level and self-dealing checks are on-chain).
3. The coordinator scores the seller from its own on-chain record (`packages/engine` `scoreReceivable` + `pricing.ts`, mirrored on-chain by `RiskPricing.sol`), discovers lender strategies on our redeployed **1inch Aqua** registry, solves (strategies that fund the seller's risk slab, largest first), and calls `CreditFacility.openAndFund`, which mints receivable credit notes (RCN) and fills the lenders' strategies through our **modified SwapVM router** (custom `ReceivableCredit` opcode). The facility ends up holding USDC.
4. The operator sets per-worker budgets.
5. **Worker agents** spend through **x402** (`exact` scheme, facilitator `https://x402.org/facilitator`) from 2-of-2 co-signed spend wallets: reserve → pay → commit. The co-signer (engine policy) only signs payments that match an open reservation.
6. A scripted **trader agent** swaps against the lenders' base-yield strategies so swap fees exist ("scripted volume").
7. Hedera Schedule Service (HSS) flips the receivable to overdue / defaulted on time with no cron. **One `scheduleCall` per transaction** is a hard Hedera rule (we hit it: see docs/SUBMISSION.md §8 and `docs/EVIDENCE.md` "C4 redeploy").
8. The agent delivers and the customer accepts (or stays silent until the deadline): the card is captured and `RepaymentRouter` repays lenders principal + fee first, the operator the remainder; reputation counters update in `KYARegistry`. A rejected job releases the hold and the operator's stake (`StakeVaultV2`) covers the lenders.

**CredETH (ETHGlobal Agentic Markets, Dec 2026)** extends this: a **Credit Officer** LLM agent (`agents/src/officer`) acts for one lender. Each cycle it observes, proposes actions from a fixed menu, has every proposal checked by the deterministic `officerPolicy`, executes only the allowed ones and records the decision on HCS. A **Bloxchain treasury** on Base Sepolia (`packages/treasury`, `CredEthTopUp`) holds the lender's reserve: the officer can request top-ups only, small ones instantly, large ones as time-locked requests that the owner approves or cancels with a **passkey** in the frontend. A trusted **bridge relayer** (`apps/bridge`) pays approved top-ups out on Hedera exactly once. Decision D10 changed (`docs/BUILD.md` §2): receivable approval and pricing stay deterministic, but capital allocation and risk actions are decided by the officer inside `officerPolicy`. Brand: **CredETH** in docs and UI; package names `@credeth/*`, env variables and paths stay. Spec: `docs/CREDETH_BUILD.md`; write-ups: `docs/CREDIT_OFFICER.md`, `docs/BLOXCHAIN.md`, `FEEDBACK.md`.

Lenders are a **shared liquidity** story (never say "pool"): one wallet backs a base-yield strategy (USDC/tUSDT constant product, 30 bps) and a credit strategy that names the risk slabs it funds (low 700-750 / medium 600-699 / high 500-599) and optionally up to 3 sellers. The rate is not the lender's: the opcode computes the seller's score and APR (6% at 750 to 14% at 500, linear) on every fill. The core stack was redeployed on 2026-12-06 with the risk-pricing opcode (`scripts/c4-redeploy-prepare.ts` then the c2–c5 scripts); the previous stack is in `deployments/testnet/archive-2026-11-07-risk-pricing.json`.

## 2. Repository layout

| Path | Package | Role |
|---|---|---|
| `contracts/` | Foundry | `src/core/*` (KYARegistry, ReceivableRegistry, ReceivableCreditNote, CreditFacility, RepaymentRouter, CashEthTaker, TestStablecoin, `libs/RiskPricing`), `src/aqua/*` (ReceivableCredit opcode, CashEthSwapVMRouter, CashEthOrderBuilder), `src/hedera/*` (HTS/HSS interfaces), `script/*` deploy scripts, `test/*` (about 190 tests incl. fuzz + invariants). Submodules in `lib/` (aqua, swap-vm, solidity-utils, OZ, forge-std). |
| `packages/shared` | `@credeth/shared` | env loading, ABIs (`src/abis`, regenerated by `pnpm abi:sync`), `loadAddresses()`, EIP-712 helpers, error codes, auth assertion signer, role → scope map. |
| `packages/hedera` | `@credeth/hedera` | Hiero SDK helpers: accounts, HTS tokens, HCS topics, HCS-14 UAIDs, NFTs, 2-of-2 spend wallets, x402 client + co-signed signer, mirror-node queries, viem client with Hashio retries. |
| `packages/engine` | `@credeth/engine` | pure policy: credit score, spend policy (`checkSpend`), co-signer policy (`approvePayment`), event store, idempotency ledger. |
| `packages/treasury` | `@credeth/treasury` | CredETH: Bloxchain SDK wrapper for the Base Sepolia treasury: `provision` (mint through the official `BasicFactory`), guard and role batches (`batches.ts`, pure data), `configure` (sends only missing rows, requires `flowReadiness` open), officer requests (instant / reviewed), owner approve / cancel builders, exact USDC allowance, `treasuryStatus`, meta-tx `toWire` / `fromWire`. CLIs `pnpm treasury:provision|configure|status|approve-usdc`. |
| `packages/aqua` | `@credeth/aqua` | lender order builder (all bytes built on-chain via `CashEthOrderBuilder` eth_calls), ship/dock, strategy discovery from Aqua logs, slab presets, solver (seller's slab and seller list, largest strategy first). Anvil-backed tests need Foundry. |
| `apps/auth-server` | OAuth 2.1 authorization server (port 4020): JWT-bearer grant gated by on-chain KYA level (the assertion's UAID must match the registry), ES256 tokens, `aud` = MCP resource URL. The authorization-code + PKCE demo grant (a seller-only sign-in page, `apps/auth-server/src/consentPage.ts`) is served only with `AUTH_DEMO_GRANT=true`. Both servers bind to `HOST` (default `127.0.0.1`). |
| `apps/mcp-server` | MCP server (port 4030, Streamable HTTP, `@modelcontextprotocol/sdk`): protected-resource metadata, bearer auth, 27 tools (incl. `whoami` and the seller-driven `request_buyer_confirmation` / `buy_with_credit` / `settle_receivable`; `upload_receivable` requires a `detailsCommitment`), orchestrator (`src/orchestrator/*`), live chain adapter (`src/live.ts`), **read API** (`GET /events`, `/agents`, `/lenders`, `/receivables/:id`, `/health`, no auth). Contract: `docs/API.md`. |
| `apps/bridge` | `@credeth/bridge` | CredETH bridge relayer (port 4040, `pnpm bridge`): the treasury's broadcaster for an allow-listed set of signed meta-transactions (`POST /meta/submit`, `POST /meta/build`), `GET /status`, and a `TopUp` watcher that pays each event once on Hedera (`c2e:<ref>` memo, mirror check before every payout). Records events at the MCP server's `POST /operator/events`. |
| `apps/merchant` | x402-paywalled service (port 3003): `/research` costs 0.25 USDC, `/catalog`. |
| `apps/card` | `@credeth/card` | Card-backed jobs (port 4050, `pnpm card`): a customer's Stripe hold backs a receivable on the credit market, a research worker spends the advance, and the customer's decision (accept, or silence until the deadline, captures; reject releases the hold) decides the capture; evaluators are an optional verdict mode, off on testnet. `JobService` (`src/service.ts`) drives the engine's job state machine (`packages/engine/src/job.ts`, money rules in `jobPolicy.ts`); `src/live.ts` wires Stripe, the MCP agents and Hedera. Customer pages: `frontend/src/app/hire`. Write-up: `docs/CARD_JOBS.md`. |
| `casheth-paid-apis/` | (not a workspace package) | Teammate's standalone x402 merchant (Express, plain JS, own `package-lock.json`), live on Cloud Run: `/price-feed`, `/web-scrape`, `/llm-summary`, and a rogue-payee `/premium-data`. Do not edit it; the worker buys from it as an external merchant (`docs/API.md` section 6). |
| `agents/` | `@credeth/agents` | `AgentClient` (discovers auth, gets a token, connects MCP), seller / buyer / worker / lender / trader agents, `pnpm -F @credeth/agents buy` (worker CLI, ours or external merchants), Hedera Agent Kit wrapper (`kit.ts`). CredETH: the Credit Officer in `src/officer/*` (`pnpm officer [--once\|--watch <s>\|--dry-run]`): observe, signals, LLM plan, `officerPolicy`, execute, `record_officer_decision`; x402 price-feed buyer (`data.ts`); treasury port (`treasury.ts`). |
| `wallet-mcp/` | `@credeth/wallet-mcp` | Optional local stdio MCP wallet for a non-custodial buyer: holds the buyer's (or a lender's) key, signs the EIP-712 confirmation, sends allowlisted calldata with capped exact approvals. The card demo does not use it. |
| `scripts/` | one-off testnet scripts per checkpoint (`c2-*`, `c3-*`, `c4-*`, `c5-*`), `abi-sync.ts`, `verify-evidence.ts` (`pnpm verify:evidence`). **Never run `setup-accounts.ts` again**: it rewrites `.env.accounts` destructively. |
| `deployments/testnet/` | `addresses.json` (the live contract addresses; everything reads this at runtime), `strategies.json`, `facility.json`, `spend-wallets.json`, per-checkpoint records, `archive-2026-11-06-redeploy.json` (first deployment). |
| `docs/` | `HEDERA.md` and `1INCH.md` (per-track write-ups with evidence), `SUBMISSION.md` (pre-risk-pricing snapshot of the full record), `EVIDENCE.md` (every HashScan link per checkpoint), `API.md` (MCP + read API contract), `DEMO.md` / `DEMO_SCRIPT.md`, `VERIFICATION.md`, `design/` (build plans with rulings, and design specs). |
| `frontend/` | Next.js app: landing and docs pages, the `/admin` console and the public `/dashboard` (one agent's console per role: seller, buyer, lender, worker), all on the read API. CredETH owner pages: `/treasury` (passkey approvals) and `/officer` (decision feed), with `src/lib/passkey` (WebAuthn PRF vault) and `src/lib/treasury` (bridge client, in-browser EIP-712 digest check). See §6. |
| `contracts/src/treasury`, `deployments/base-sepolia/` | CredETH: `CredEthTopUp.sol` (Base Sepolia; the only contract the officer may reach: instant, daily and reviewed caps, fixed recipient, single-use refs), `script/DeployTopUp.s.sol`; records `treasury.json` and `topup.json`. `deployments/testnet/officer.json` holds the officer's HCS-14 identity. |

## 3. Running things

Prerequisites: Node 22, pnpm, Foundry (`foundryup`; on some machines `forge` on PATH is Atlassian's CLI, check `forge --version` prints "forge Version"). Secrets live in gitignored `.env` (operator, merchant, USDC ids, facilitator URL) and `.env.accounts` (every demo account, key, EVM address, UAID, topic/NFT ids, spend wallets). Copy `.env.example` and ask the project owner for the real files; never commit them, never print keys.

```bash
pnpm install
pnpm -r build
pnpm -r test                       # TS suites; the aqua anvil project needs FOUNDRY_BIN=<dir with forge/anvil>
cd contracts && forge test         # about 190 tests
pnpm -F @credeth/auth start        # :4020  (AUTH_DEMO_GRANT=true adds a seller sign-in page for MCP clients)
pnpm -F @credeth/mcp start         # :4030  (AGENT_KEYS_IN_PROCESS=true, or a role list such as seller,worker, lets the server sign for demo agents)
pnpm -F @credeth/merchant start    # :3003
pnpm demo                          # one card job end to end (needs every service up, docs/CARD_RUN.md)
pnpm officer --dry-run             # CredETH Credit Officer: observe, propose, check (nothing executed)
pnpm treasury:status               # CredETH treasury on Base Sepolia (needs TREASURY_* / BASE_* in .env)
pnpm bridge                        # :4040 CredETH bridge relayer
```

Deploys go through the Hashio relay with `forge script ... --rpc-url https://testnet.hashio.io/api --broadcast --legacy --slow --skip-simulation --gas-estimate-multiplier 130`. Do not redeploy contracts unless the owner asks: the facility address is immutable in the router, repayment router and taker, and every `wire()` is one-shot, so a facility change means redeploying the whole core stack and re-shipping strategies.

## 4. Hedera and 1inch facts that bit us (verified on testnet)

- HTS USDC facade `0x0000000000000000000000000000000000068cDa` (token `0.0.429274`, 6 decimals). `approve(type(uint256).max)` **reverts** (int64 allowances): always approve exact amounts. HTS `approve` needs ~730k gas; estimate can fail, pass an explicit 1M.
- Contracts that receive HTS tokens must associate (`IHRC719.associate()` in constructors). EVM-created contracts auto-associate.
- HSS `scheduleCall` (`0x16b`): **one per transaction**; a scheduled call may schedule the next; a scheduled call runs ~1 s before its expiry so we schedule at threshold + 5 min; the horizon is ~62 days.
- Hashio relay: intermittent 502 and "Failed to save transaction to pool". Retry, but check the mirror node before retrying anything that may have landed (never double-pay). `eth_getLogs` ranges must be ≤ 1,000 blocks. `eth_call` ignores a contract `from`, so dry-run through the real caller.
- Aqua is non-custodial: shipping a strategy does not move funds; lenders keep USDC in their wallet and the router pulls at fill time. One lender balance backs several strategies, so allowances must be raised additively.
- Our SwapVM router drops `XYCConcentrateSwap` to fit EIP-170 (23,759 B runtime). License: `LicenseRef-Degensoft-SwapVM-1.1`, attribution line "Powered by Aqua — © Degensoft Ltd 2025" (see `LICENSE-THIRD-PARTY.md`).

### Bloxchain (CredETH treasury, Base Sepolia) facts

- Mint through `BasicFactory` with `resolveOfficialNetwork` / `getOfficialBasicMint` and `basicFactorySendGasLimit`; the mint must be sent **directly by the owner EOA** (it needs Base Sepolia ETH). The owner key is then moved into the passkey vault (`/treasury` → Advanced).
- EngineBlox checks permission on the execution selector **and** on the handler selector (`requestAndApproveExecution`, `executeWithTimeLock`): a runtime role needs grants on both. Runtime-registered selectors must self-reference in `handlerForSelectors`.
- One grant cannot hold a meta-sign and a meta-execute action (`ConflictingMetaTxPermissions`): signers sign, the broadcaster submits. A meta-approve skips the time lock.
- `initialize` registers `transfer` but not `approve`; registry views are role-gated (read with the owner as `account`); handler grants cannot be revoked (remove the wallet instead).
- `readInnerOutcomes` returns terminal records only; a PENDING request's id comes from `txIdFromReceipt`. Protocol 1.1.0 request-and-approve meta-txs sign `txId 0`.
- The browser signs the raw EIP-712 digest (`account.sign({ hash })`, never `personal_sign`) and only after recomputing it (`frontend/src/lib/treasury/metatx.ts`).

## 5. Conventions

- **Real on-chain only.** No mock data in production paths. Fakes are fine inside unit tests.
- Small, readable functions; reuse `packages/*` helpers instead of copying; comments only where the why is non-obvious.
- TypeScript strict, ESM, vitest. Solidity 0.8.30, via-IR, tests in Foundry.
- Commits: small and meaningful, conventional prefixes (`feat(mcp): …`, `fix(contracts): …`, `docs: …`). **No `Co-Authored-By` trailers.** `main` is pushed after every ~5 commits.
- Every on-chain action gets a HashScan link in `docs/EVIDENCE.md`; `pnpm verify:evidence` checks them against the mirror node.
- Error codes are a typed union in `packages/shared/src/errors.ts` (+ MCP-side codes in `apps/mcp-server`); keep `docs/API.md` in sync.
- Known limitations and the controller's rulings are listed in docs/SUBMISSION.md §8 and `.superpowers/sdd/2026-11-06-casheth-build/progress.md` (gitignored, local). Read them before "fixing" something that was deliberately deferred.

## 6. Frontend integration (for the frontend teammate's agents)

- The backend contract for the UI is **`docs/API.md` section 4** (read API, no auth): `GET /events` (audit events, newest last), `GET /agents` (per-agent stats: level, score, slab and rate, on-time %, receivables funded/repaid/defaulted, spend by merchant, lender return), `GET /lenders` (capital, lent, idle, slabs and sellers, base/credit/blended APR, extra earned over farming, open strategy hashes), `GET /receivables/:id` (state, funded, lenders owed). All amounts are USDC units as strings (6 decimals).
- Server: `apps/mcp-server` on `http://localhost:4030`. Set `CORS_ORIGINS` to the frontend origin (default `http://localhost:3000`).
- A first integration pass already exists on local branch `worktree-agent-a7984410bf7de54ed` (also pushed as `origin/feat/frontend-integration`): merge of `feat/nextjs-frontend` into main, `frontend/` added to the pnpm workspace as `@credeth/frontend`, an API client with the exact `API.md` types, the landing-page `LiveConsole` wired to `/events` + `/receivables/:id` with 5-second polling and static fallback, 43 passing tests. Build on it or redo it; do not change the backend read API shapes without updating `docs/API.md` and the MCP server tests.
- `/admin` (password-protected operator console) and `/dashboard` (public, no sign-in, follows one agent by address or UAID) cover agent stats, lender yield and slabs, and HashScan evidence links. Credit scores are on the engine's 0-750 scale (`frontend/src/lib/admin/format.ts` `scoreBand`), never out of 100. Keep the design system; add pages rather than rewriting.
- The frontend `tsconfig` targets ES2017: no BigInt literals; use string math or bump the target deliberately.

## 7. Things not to do

CredETH ground rules (`docs/CREDETH_BUILD.md` §4) apply on top of the list below: no Hedera contract redeploys (`contracts/src/core`, `contracts/src/aqua` and `deployments/testnet/addresses.json` stay untouched); real data only; **ask before the first live run** of anything that moves USDC or HBAR (officer ships, x402 data purchases, bridge transfers, the treasury allowance, the choice of bridge reserve account); exact approvals on both chains; **the LLM never holds keys and never builds calldata**; every officer cycle is recorded; do not edit `casheth-paid-apis/`.

- Do not re-run `scripts/setup-accounts.ts` (destroys `.env.accounts`).
- Do not redeploy or re-wire contracts, dock strategies, or move USDC/HBAR between demo accounts without the owner's go-ahead. Balances are tight and every step is recorded as evidence.
- Do not approve max allowances, do not call `openAndFund` with two schedules, do not write `test: true` probes to the production HCS topic.
- Do not push worktree branches as `main`; do not force-push.
- Do not add dashboards or new frontend pages into the backend apps; the UI lives in `frontend/`.

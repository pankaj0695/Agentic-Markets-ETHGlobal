# CREDETH_BUILD.md: build spec for CredETH (Agentic Markets)

**For coding agents (Claude Code, Cursor, Codex):** this file is an implementation spec for the existing CredETH
repository. Read `AGENTS.md` first, then work through the work packages in section 7 **in order**. Each package lists
the files to create or change, the code shape, the tests, the acceptance check and the commit message. Do not skip
the acceptance checks. Stop and ask the owner wherever this file says **ASK**.

**For humans:** section 1 to 5 explain the product and the design. Section 9 is the weekend schedule, section 10 the
demo scripts, section 11 the submission checklist.

> File name: this file is deliberately not called `Build.md`. On macOS (case-insensitive disk) `Build.md` would
> overwrite the existing `BUILD.md`, which documents the original CredETH build and must stay.

---

## Contents

1. [What CredETH is](#1-what-credeth-is)
2. [Prize targets and their exact rules](#2-prize-targets-and-their-exact-rules)
3. [CredETH vs CredETH](#3-credeth-vs-credeth)
4. [Ground rules for this build](#4-ground-rules-for-this-build)
5. [Architecture](#5-architecture)
6. [Decisions](#6-decisions)
7. [Work packages](#7-work-packages)
8. [Configuration](#8-configuration)
9. [Schedule and owners](#9-schedule-and-owners)
10. [Demo scripts](#10-demo-scripts)
11. [Submission checklist](#11-submission-checklist)
12. [Verify before use](#12-verify-before-use)
13. [Roadmap after the hackathon](#13-roadmap-after-the-hackathon)

---

## 1. What CredETH is

**One line:** an autonomous **Credit Officer** agent manages a lender's money on Hedera, funding AI-agent businesses
against their invoices and stepping in before loans go bad, while a **governed treasury** makes sure the agent can
never move more than its owner allowed.

CredETH is CredETH plus three things:

1. **Credit Officer agent (Hedera).** An AI agent that acts for a lender. It reads live on-chain data (repayments,
   overdue receivables, seller scores, idle capital, yield) and paid market data bought over x402, then decides and
   executes real DeFi actions on Hedera: ship or resize credit strategies on Aqua, withdraw from weakening sellers,
   mark overdue receivables on chain, put a spending hold on a facility it funded, and request more capital from the
   treasury. Every proposal goes through a deterministic guardrail policy, and every decision is logged to HCS.
2. **Governed treasury (Bloxchain, Base Sepolia).** The lender's reserve lives in a Bloxchain `BasicAccount`. The
   Credit Officer holds a narrow role: it can request small top-ups instantly and large top-ups only as time-locked
   requests that the owner approves or cancels. Anything else (a raw USDC transfer, an unlisted contract) is rejected
   on chain.
3. **No-crypto owner experience.** The owner signs in with a phone **passkey** (no seed phrase, no extension, no gas),
   sees balances in dollars, and approves or cancels the agent's large requests with one tap.

Everything from CredETH keeps working unchanged: receivables, risk-priced credit, Aqua strategies, x402 spending,
2-of-2 spend wallets, HSS schedules, HCS audit.

---

## 2. Prize targets and their exact rules

### 2.1 Hedera: Smartest DeFi Agent ($4,000 / $2,000 / $1,000)

Judged on how smart and useful the agent is, not how much it makes.

| Requirement | How CredETH meets it | Work package |
|---|---|---|
| An AI agent decides on and executes at least one DeFi action on Hedera testnet (trade, order, deposit, repayment or vote) | The Credit Officer ships and docks Aqua credit strategies (deposit / withdraw of lending capital) and calls `CreditFacility.markOverdue` | WP3, WP4 |
| Public GitHub repo, README covering setup, architecture and **how the agent makes its decisions** | `docs/CREDIT_OFFICER.md` + README section | WP10 |
| Demo video, 5 minutes or less, the agent making a decision and acting on it | Section 10.1 | WP10 |

| Extra point | How | WP |
|---|---|---|
| Reacts to live data (oracle prices, news, on-chain events) | Mirror-node and read-API events (new receivables, repayments, overdue), x402 price feed | WP3, WP5 |
| Guardrails: spending limits or human approval for large moves | `officerPolicy` caps + Bloxchain time-locked requests approved by the owner | WP1, WP6-WP9 |
| Useful decision audit trail on HCS | `OfficerDecision` messages on the CredETH audit topic, readable at `/officer/decisions` | WP2, WP3 |
| Multiple agents coordinating or competing | Officer acts on facilities opened by seller agents; optional second officer for lender B with a different mandate | WP3 |
| Pays for its own data via x402 | The officer's own Hedera account buys `/price-feed` from the live `casheth-paid-apis` service | WP5 |
| On-chain agent identity (ERC-8004 or HCS-14) | Officer gets an HCS-14 UAID and a `KYARegistry` entry (existing helpers) | WP3 |

### 2.2 ParticleCS: Best Governed Agentic App with Bloxchain Protocol ($1,000 / $500 / $250)

| Requirement | How | WP |
|---|---|---|
| Latest public `@bloxchain/contracts` and `@bloxchain/sdk`, current official deployment addresses | Mint through `BasicFactory` on **Base Sepolia (84532)** using `official-deployed-addresses.json` from the package | WP7 |
| Deploy on an officially supported network with at least one governed account | One `BasicAccount` per lender treasury | WP7 |
| Public repo (setup, architecture, explorer / tx links) | `docs/BLOXCHAIN.md` | WP10 |
| 2-4 minute demo video with **both an allowed and a rejected action enforced on chain** | Section 10.2 | WP10 |
| Root-level `FEEDBACK.md`, Bloxchain Builder Feedback Form filled in, completion noted in the submission | WP10 | WP10 |

Bloxchain is not deployed on Hedera, so the treasury lives on Base Sepolia and a CredETH bridge relayer moves approved
top-ups to Hedera (WP8). Say this openly in the README: it is a trusted relayer for the demo.

---

## 3. CredETH vs CredETH

| Area | CredETH (today) | CredETH (this build) |
|---|---|---|
| Lender | Picks risk slabs by hand through `fund_agents` | Credit Officer agent decides slabs, size, exits and holds, inside a written mandate |
| Credit approval of a receivable | Deterministic score on chain (`RiskPricing`) | **Unchanged** |
| Spending controls | Budgets, per-tx and daily limits, merchant allow-list, 2-of-2 co-signer | Same, plus a **facility hold** the officer can place on facilities it funded |
| Human control | None after a facility opens | Owner approves or cancels large treasury moves; holds are visible and releasable |
| Where lender money sits | Lender's Hedera wallet | Reserve in a Bloxchain treasury on Base Sepolia, working capital on Hedera |
| Sign-in | Keys and OAuth for agents | Passkey for the human owner |
| Contracts on Hedera | Live stack in `deployments/testnet/addresses.json` | **No redeploy.** All Hedera changes are off-chain code plus normal transactions |
| New contracts | None | `CredEthTopUp` on Base Sepolia only |

Agent autonomy stays: worker and seller agents spend and borrow on their own exactly as today, and the lender side
becomes autonomous too. Humans only step in above set thresholds.

---

## 4. Ground rules for this build

Everything in `AGENTS.md` sections 4, 5 and 7 still applies. In addition:

1. **No Hedera contract redeploys.** The core stack is immutable-wired. Do not touch `contracts/src/core`,
   `contracts/src/aqua` or `deployments/testnet/addresses.json`.
2. **Real data only.** No simulated balances, decisions or payments in production paths. Fakes only inside unit tests.
3. **ASK before the first live run** of anything that moves USDC or HBAR between demo accounts (WP5 data purchases,
   WP8 bridge transfers, officer strategy ships). Balances are tight and every move becomes evidence.
4. **Exact approvals only**, on both chains. Never `type(uint256).max`.
5. **The LLM never holds keys and never builds calldata.** It proposes actions from a fixed menu as JSON; code
   validates, applies the policy and executes.
6. **Every officer cycle is auditable:** proposal, policy verdict, executed tx hashes, all recorded.
7. Commits: small, conventional prefixes, authored by the repo owner's git identity, **no `Co-Authored-By` or AI
   attribution trailers**. Push `main` after about every 5 commits, never force-push.
8. Frontend rules from `AGENTS.md` section 6: add pages, keep the design system, `tsconfig` targets ES2017 (no BigInt
   literals in the frontend).
9. Branding: the product name in README, docs and UI copy becomes **CredETH**. Package names (`@credeth/*`), env
   variables and file paths stay as they are.

---

## 5. Architecture

```mermaid
flowchart TB
  subgraph People["People (no wallet, no seed phrase)"]
    Owner["Lender owner<br/>phone passkey"]
    Business["AI-agent business<br/>(existing seller flow)"]
  end

  subgraph App["CredETH app and agents"]
    UI["frontend /treasury, /officer<br/>dollars, approve / cancel"]
    Officer["Credit Officer agent<br/>agents/src/officer"]
    Policy["officerPolicy + holds<br/>packages/engine"]
    MCP["MCP server :4030<br/>new tools + read API"]
    Bridge["Bridge relayer + broadcaster<br/>apps/bridge"]
  end

  subgraph Base["Base Sepolia (Bloxchain)"]
    Acct["BasicAccount treasury<br/>roles: owner, officer, broadcaster"]
    TopUp["CredEthTopUp<br/>caps, fixed recipient"]
  end

  subgraph Hedera["Hedera testnet (unchanged contracts)"]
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

The Excalidraw version shared earlier also shows this layout (drop the ENS box: ENS is out of scope).

### 5.1 Components

| Component | Location | New or changed | Role |
|---|---|---|---|
| Officer policy | `packages/engine/src/officerPolicy.ts` | new | Deterministic guardrails over every proposed action |
| Facility holds | `packages/engine/src/holds.ts` + `spendPolicy.ts` | new + changed | A held facility rejects new `reserve_spend` |
| MCP tools | `apps/mcp-server/src/orchestrator/risk.ts`, `tools.ts` | new + changed | `place_hold`, `release_hold`, `mark_overdue`, `get_officer_context` |
| Read API | `apps/mcp-server/src/server.ts`, `stats.ts` | changed | `/officer/decisions`, `/holds`, `/treasury` |
| Credit Officer | `agents/src/officer/*` | new | Observe, propose (LLM), check, act, log |
| x402 data buyer | `agents/src/officer/data.ts` | new | Officer's own Hedera account pays for `/price-feed` |
| Top-up contract | `contracts/src/treasury/CredEthTopUp.sol` | new | The only thing the officer may call from the treasury |
| Treasury package | `packages/treasury` (`@credeth/treasury`) | new | Bloxchain SDK wrapper: provision, configure, request, approve, cancel, read |
| Bridge relayer | `apps/bridge` (`@credeth/bridge`) | new | Broadcaster for meta-txs, watches `TopUp` events, pays out on Hedera |
| Owner UI | `frontend/src/app/treasury`, `frontend/src/app/officer`, `frontend/src/lib/passkey` | new | Passkey vault, approvals, decision feed |

---

## 6. Decisions

| # | Decision | Why |
|---|---|---|
| D10 (changed) | **Receivable approval and pricing stay deterministic** (score and APR on chain). **Capital allocation and risk actions are decided by the Credit Officer agent** inside `officerPolicy` limits. | Keeps the on-chain credit guarantee while letting the agent make the decisions the Hedera prize judges |
| D11 | The LLM picks from a **fixed action menu** and returns JSON validated by zod. Unknown or malformed actions are dropped and logged. | No free-form calldata, no prompt-injection path to funds |
| D12 | The officer acts **for one lender account** (lender A in `.env.accounts`) with that lender's key held in process (`LENDER_KEYS_IN_PROCESS=true`). A second officer for lender B is optional. | Reuses the existing lender role, scopes and `fund_agents` path |
| D13 | A **hold** is enforced off chain by the engine on the `reserve_spend` path, which every worker payment already goes through. Only a lender with an open position in that facility can place one. | No Hedera redeploy needed; the co-signer already refuses payments without a reservation |
| D14 | The treasury is a Bloxchain `BasicAccount` on **Base Sepolia**. The officer can only call `CredEthTopUp`. Small top-ups run instantly; large ones are time-locked requests the owner approves (meta-tx) or cancels. | Matches Bloxchain's request → hold → review model and its "allowed vs rejected" demo rule |
| D15 | `CredEthTopUp` has a **fixed Hedera recipient** (the officer's lender wallet) and on-chain caps. | A whitelist is not a spend limit (Bloxchain docs): the caps and fixed recipient live in our contract |
| D16 | The Base Sepolia → Hedera move is a **trusted relayer** that pays out from a CredETH reserve on Hedera, idempotent per event. | No supported bridge between the two testnets; stated openly in the README |
| D17 | The owner's Bloxchain key is an EOA generated in the browser and **encrypted with a key derived from the passkey (WebAuthn PRF)**. Without PRF support, the vault falls back to a passkey-gated session key. | Bloxchain meta-tx signing needs an ECDSA EOA; the owner still never sees a seed phrase |

---

## 7. Work packages

Order: WP1 → WP2 → WP3 (can start in parallel with WP6) → WP4 → WP5 → WP6 → WP7 → WP8 → WP9 → WP10.
Run `pnpm -r build && pnpm -r test` after every package; `cd contracts && forge test` after WP6.

---

### WP1. Engine: facility holds and the officer policy

**Goal:** pure, tested policy code with no I/O.

**1a. Holds** — create `packages/engine/src/holds.ts`:

```ts
export type Hold = {
  facilityId: `0x${string}`;
  placedBy: `0x${string}`;      // lender address
  reason: string;               // short, human readable
  evidence: string[];           // tx hashes, receivable ids, HCS sequence numbers
  placedAt: number;             // unix seconds
  expiresAt?: number;           // optional auto-release
};

export class HoldStore {
  constructor(private readonly file?: string) {}   // JSON persistence; in-memory when undefined
  place(h: Hold): void;                             // idempotent per (facilityId, placedBy)
  release(facilityId: `0x${string}`, by: `0x${string}`): boolean;
  isHeld(facilityId: `0x${string}`, now: number): boolean;   // ignores expired holds
  list(now: number): Hold[];
}
```

Persistence: same pattern as the existing `EventStore` / `IdempotencyLedger` (read them first and copy their file
handling). Default file `data/holds.json` under the MCP server's data directory.

**1b. Spend policy** — in `packages/engine/src/spendPolicy.ts` add `onHold: boolean` to `CheckSpendInput` and, right
after the `paused` check:

```ts
if (input.onHold) return { ok: false, code: "FACILITY_ON_HOLD" };
```

Add `"FACILITY_ON_HOLD"` and the officer codes below to `ERROR_CODES` in `packages/shared/src/errors.ts`:
`FACILITY_ON_HOLD`, `HOLD_NOT_ALLOWED`, `OFFICER_POLICY_REJECTED`.

**1c. Officer policy** — create `packages/engine/src/officerPolicy.ts`:

```ts
export type OfficerAction =
  | { kind: "ship_credit"; slabs: ("low" | "medium" | "high")[]; sellers?: `0x${string}`[]; creditUsdc: bigint; rationale: string }
  | { kind: "dock_strategy"; strategyHash: `0x${string}`; rationale: string }
  | { kind: "place_hold"; facilityId: `0x${string}`; reason: string; evidence: string[]; rationale: string }
  | { kind: "release_hold"; facilityId: `0x${string}`; rationale: string }
  | { kind: "mark_overdue"; receivableId: `0x${string}`; rationale: string }
  | { kind: "request_topup"; amountUsdc: bigint; rationale: string }
  | { kind: "buy_data"; service: "price-feed"; rationale: string }
  | { kind: "no_op"; rationale: string };

export type Mandate = {
  allowedSlabs: ("low" | "medium" | "high")[];
  maxActionUsdc: bigint;          // per ship_credit
  maxSellerShareBps: number;      // max share of the lender's capital behind one seller
  minIdleBps: number;             // keep at least this share of capital idle in the wallet
  maxActionsPerHour: number;
  dataBudgetDailyUsdc: bigint;    // x402 data spend
  instantTopUpUsdc: bigint;       // must equal CredEthTopUp.smallCap
  reviewedTopUpUsdc: bigint;      // must equal CredEthTopUp.largeCap
};

export type OfficerContext = {
  now: number;
  capital: bigint;                // wallet USDC + USDC committed to open credit strategies
  idle: bigint;                   // wallet USDC not backing any strategy
  exposureBySeller: Record<string, bigint>;
  openStrategies: { strategyHash: `0x${string}`; kind: "credit" | "base"; slabs?: string[] }[];
  overdueEligible: `0x${string}`[];   // receivables past dueDate + 7 days and still Financed
  positionsByFacility: Record<string, bigint>;  // facilities where this lender has a position
  heldFacilities: string[];
  actionsLastHour: number;
  dataSpentToday: bigint;
};

export type Verdict =
  | { ok: true; action: OfficerAction; route?: "instant" | "reviewed" }
  | { ok: false; action: OfficerAction; reason: string };

export function checkOfficerAction(a: OfficerAction, m: Mandate, c: OfficerContext): Verdict;
```

Rules (each one a unit test):

| Action | Rejected when |
|---|---|
| any | `actionsLastHour >= maxActionsPerHour` (except `no_op`) |
| `ship_credit` | a slab outside `allowedSlabs`; `creditUsdc > maxActionUsdc`; `idle - creditUsdc < capital * minIdleBps / 10000`; any named seller would exceed `maxSellerShareBps`; more than 3 sellers |
| `dock_strategy` | the strategy is not one of this lender's open strategies |
| `place_hold` | no position in the facility; facility already held; empty `evidence` |
| `release_hold` | facility not held by this lender |
| `mark_overdue` | id not in `overdueEligible` |
| `request_topup` | `amountUsdc > reviewedTopUpUsdc`; route = `instant` when `<= instantTopUpUsdc`, else `reviewed` |
| `buy_data` | `dataSpentToday + price > dataBudgetDailyUsdc` (price passed in by the caller) |

Export everything from `packages/engine/src/index.ts`.

**Tests:** `holds.test.ts`, `officerPolicy.test.ts` (one test per row above, plus a happy path per action),
extend `spendPolicy.test.ts` with the hold case.

**Acceptance:** `pnpm -F @credeth/engine test` passes.

**Commits:** `feat(engine): facility holds block new spend reservations`,
`feat(engine): officer policy checks every credit officer action`.

---

### WP2. MCP server: risk tools, holds on the spend path, read API

**2a. Wire holds into `reserve_spend`** (`apps/mcp-server/src/orchestrator/spend.ts`): pass
`onHold: o.holds.isHeld(id, Number(now))` into `checkSpend`. A rejection is already recorded as `SpendRejected` by
the existing `rejected()` helper. Add `holds: HoldStore` to the `Orchestrator` type
(`orchestrator/types.ts`) and construct it in `apps/mcp-server/src/index.ts` / `live.ts` the same way the event store
is constructed.

**2b. New orchestrator module** `apps/mcp-server/src/orchestrator/risk.ts`:

```ts
export async function placeHold(o, caller, input: { id: string; reason: string; evidence: string[]; expiresInHours?: number });
export async function releaseHold(o, caller, input: { id: string });
export async function markOverdue(o, caller, input: { id: string });
export async function officerContext(o, caller): Promise<OfficerContextDto>;
```

- `placeHold`: `bytes32(id)`; require `(await o.chain.position(id, caller.agent)).principal > 0` (use the existing
  `CreditFacility.position(id, maker)` read; check the field name in `ICreditFacility.sol`), else
  `fail("HOLD_NOT_ALLOWED", ...)`. Store the hold, `record(o, { type: "HoldPlaced", ... })`.
- `releaseHold`: only the lender that placed it; `record(o, { type: "HoldReleased", ... })`.
- `markOverdue`: send `CreditFacility.markOverdue(id)` from the **caller's own key** when the server holds it
  (`o.chain.holdsKey(caller.agent)`), else from the coordinator. Map `NOT_DUE` to a clear tool error. Record
  `type: "MarkedOverdue"` with the tx hash and HashScan link (`txLink`).
- `officerContext`: one call that returns everything the officer needs as strings (amounts in USDC units, 6
  decimals): lender wallet USDC, open strategies (from `o.aqua.discover()` filtered by maker), positions per facility,
  exposure per seller, receivables eligible for `markOverdue` (status Financed and `now >= dueDate + 7 days`),
  holds, base / credit / blended APR from the existing `/lenders` stats code. Reuse functions in `stats.ts`; do not
  duplicate the math.

**2c. Register tools** in `apps/mcp-server/src/tools.ts` (follow the `fund_agents` entry exactly):

| Tool | Roles | Scope | Mutating | Input |
|---|---|---|---|---|
| `place_hold` | lender | `risk:write` | yes | `id` (hex32), `reason` (string ≤ 200), `evidence` (string[] 1..10), `expiresInHours?` (1..168) |
| `release_hold` | lender | `risk:write` | yes | `id` |
| `mark_overdue` | lender, seller, buyer | `risk:write` for lender; reuse existing scopes for others only if trivial, otherwise lender only | yes | `id` |
| `get_officer_context` | lender | `stats:read` | no | none |

Add `"risk:write"` to the Lender row in `packages/shared/src/auth.ts` `ROLE_SCOPES` and update `auth.test.ts`
(`scopesForRole(4, 2)` contains `risk:write`; roles 1-3 do not). Add `get_officer_context` to `READ_ONLY_TOOLS` in
`agents/src/llm/tools.ts`.

**2d. Audit event types:** add `HoldPlaced`, `HoldReleased`, `MarkedOverdue`, `OfficerDecision`, `DataPurchased`,
`TreasuryTopUpRequested`, `TreasuryTopUpApproved`, `TreasuryTopUpCancelled`, `TreasuryTopUpBridged` to the
`AuditType` unions in `packages/engine/src/events.ts` and `packages/hedera/src/hcs.ts`. Respect
`MAX_AUDIT_MESSAGE_BYTES` (1024): HCS gets ids, amounts, hashes and a `rationaleHash` (keccak256 of the full text),
never the full rationale.

**2e. Read API** (`apps/mcp-server/src/server.ts`, no auth, same CORS as today):

- `GET /officer/decisions?limit=50`: newest first; each item `{ cycleId, at, proposals[], verdicts[], executed[{ action, txHash, hashscan }], rationale, rationaleHash, hcsSequence }`.
  Source: the `OfficerDecision` events in the event store (the officer posts them through a new
  `POST /officer/decisions` endpoint authenticated with the officer's bearer token, scope `risk:write`; or, simpler,
  through a `record_officer_decision` MCP tool. Pick the tool: it reuses auth.)
- `GET /holds`: active holds.
- `GET /treasury`: proxied from the bridge app (WP8) `GET /status`; if the bridge is down return `{ available: false }`.

Update `docs/API.md` sections 3 and 4 with the new tools, codes and endpoints.

**Tests:** extend `tools.test.ts` (scope gating, `HOLD_NOT_ALLOWED`, hold blocks `reserve_spend` with
`FACILITY_ON_HOLD`, `mark_overdue` maps `NOT_DUE`), `stats.test.ts` for `officerContext` shapes.

**Acceptance:** all MCP server tests pass; `curl localhost:4030/holds` returns `[]` on a fresh start.

**Commits:** `feat(mcp): facility holds checked on reserve_spend`, `feat(mcp): place_hold, release_hold and mark_overdue tools`,
`feat(mcp): officer context tool and officer read endpoints`, `docs(api): officer tools and endpoints`.

---

### WP3. Credit Officer agent

**Goal:** a loop that observes, asks the model for a plan, filters it through the policy, executes allowed actions and
logs everything.

**Files** (all new, in `agents/src/officer/`):

| File | Content |
|---|---|
| `mandate.ts` | `loadMandate(env)`: reads `OFFICER_*` env vars (section 8) into `Mandate`; validates `instantTopUpUsdc` / `reviewedTopUpUsdc` against the deployed `CredEthTopUp` caps when `TOPUP_ADDRESS` is set |
| `observe.ts` | `observe(client, data)`: calls `get_officer_context`, reads `/events` since the last cycle, merges the latest paid price-feed sample (WP5), returns `{ context: OfficerContext, signals: Signal[] }` |
| `signals.ts` | Pure feature extraction: `newReceivable`, `repaidOnTime`, `repaidLate`, `defaulted`, `overdueEligible`, `scoreDrop` (slab moved down), `concentration` (seller share > 80% of the cap), `idleTooHigh` (idle > 2× `minIdleBps`), `idleTooLow`, `marketStress` (price feed move > `OFFICER_STRESS_BPS` in 24 h) |
| `prompt.ts` | System prompt and the JSON schema of the action menu (section 7.3.1) |
| `plan.ts` | `propose(model, situation): OfficerAction[]` using `createModel(selectProvider(env))` from `agents/src/llm/provider.ts`; parse with zod; drop invalid items with a logged reason; cap at 3 actions per cycle |
| `execute.ts` | Executes allowed actions: `ship_credit` → MCP `fund_agents`; `dock_strategy` → `close_strategy`; `place_hold` / `release_hold` / `mark_overdue` → WP2 tools; `request_topup` → `@credeth/treasury` (WP7); `buy_data` → WP5. Idempotency keys = `officer:${cycleId}:${index}` |
| `log.ts` | Builds the `OfficerDecision` record, calls `record_officer_decision` |
| `run.ts` | `runCycle()` and `watch(intervalSec)`; stops on `SIGINT` after finishing the current cycle |
| `bin.ts` | CLI: `pnpm -F @credeth/agents officer [--once] [--watch 60] [--dry-run]` |

Add the script `"officer": "tsx src/officer/bin.ts"` to `agents/package.json` and `"officer": "pnpm -F @credeth/agents officer"`
to the root `package.json`.

**3.1 Cycle**

```
observe → signals → (no signals and last cycle < 10 min ago) ? skip
        → propose (LLM) → for each: checkOfficerAction → allowed? execute : record rejection
        → record OfficerDecision (proposals, verdicts, tx hashes, rationale hash) → sleep
```

`--dry-run` runs observe, propose and policy, prints the decision, executes nothing and records nothing.

**3.2 Fallback:** when no model is available (`NoProviderError`) the cycle records `no_op` with
`rationale: "model unavailable"`. It never falls back to a hard-coded plan, so every executed action came from a model
decision.

**3.3 Identity:** at first start, if the officer's lender account has no HCS-14 profile, publish one with the existing
`publishProfile` / `buildUaid` helpers (`packages/hedera/src/hcs14.ts`), `role: "lender"`, name
`Cash2ETH Credit Officer`. Store the UAID in `deployments/testnet/officer.json`. The lender's existing `KYARegistry`
entry is reused (do not register a new KYA agent).

**3.4 Optional second officer:** `OFFICER_ACCOUNT=lenderB` with a different mandate (for example `allowedSlabs=low`)
gives the "multiple agents competing" extra point: both ship strategies, the solver fills the larger one first.

#### 7.3.1 Prompt and action menu

System prompt (`prompt.ts`), keep it short and concrete:

```
You are the Credit Officer for one lender on CredETH. You manage working capital that funds AI-agent businesses
against invoices on Hedera. Your goals, in order: 1) avoid losses, 2) keep capital earning more than plain farming,
3) keep enough idle cash for new good receivables.
You get a situation report as JSON. Reply with JSON only: {"actions":[...]} with at most 3 actions from this menu:
ship_credit {slabs, sellers?, creditUsdc, rationale}
dock_strategy {strategyHash, rationale}
place_hold {facilityId, reason, evidence[], rationale}
release_hold {facilityId, rationale}
mark_overdue {receivableId, rationale}
request_topup {amountUsdc, rationale}
buy_data {service:"price-feed", rationale}
no_op {rationale}
Amounts are decimal USDC strings. Every rationale names the numbers it relies on. A policy checks your actions and
rejects any that break the mandate, so stay inside it.
```

Situation report: the `OfficerContext` (amounts as decimal strings), the mandate, the signals with their numbers, the
last 5 decisions with their verdicts (so the model learns from rejections), and the latest price-feed sample.

**Tests** (`agents/src/officer/*.test.ts`): signal extraction from recorded `/events` fixtures; `plan.ts` with a fake
`ChatModel` returning valid, invalid and oversized plans; `execute.ts` with a fake MCP client asserting tool names,
arguments and idempotency keys; a full `runCycle` with fakes where one proposal is rejected by the policy and one
executed.

**Acceptance:** `pnpm officer --once --dry-run` against the live servers prints a decision with real numbers.
**ASK** before the first run without `--dry-run`. After it: one `fund_agents` or `close_strategy` transaction on
HashScan, the `OfficerDecision` message on the HCS topic, and the same decision at `GET /officer/decisions`.

**Commits:** `feat(agents): credit officer observes and extracts signals`, `feat(agents): credit officer proposes actions with an LLM`,
`feat(agents): credit officer executes policy-approved actions`, `feat(agents): officer decisions recorded on HCS`.

---

### WP4. Officer actions on Hedera (verify the DeFi path end to end)

No new code beyond WP2/WP3; this package is the live checklist.

1. Start servers: `pnpm servers` (or auth, mcp with `LENDER_KEYS_IN_PROCESS=true`, merchant).
2. `pnpm officer --once` with a mandate that allows `low` and `medium` and `OFFICER_MAX_ACTION_USDC=5`.
3. Confirm on HashScan: the strategy ship (approve exact amount + ship) or dock.
4. Wait for (or pick from `deployments/testnet` records) a receivable past `dueDate + 7 days`; let the officer call
   `mark_overdue`. If none is eligible during the event, record that in `docs/EVIDENCE.md` and show the policy
   rejecting an ineligible one instead.
5. Place a hold on a facility lender A funded; run `pnpm -F @credeth/agents buy` for a worker of that facility and see
   `FACILITY_ON_HOLD`; release the hold; the same buy goes through.
6. Append every HashScan link to `docs/EVIDENCE.md` under a new heading `CredETH (Agentic Markets)`; run
   `pnpm verify:evidence`.

**Commit:** `docs(evidence): credit officer actions on testnet`.

---

### WP5. Paid data over x402

**Goal:** the officer pays for its own market data from its own Hedera account.

Create `agents/src/officer/data.ts`:

```ts
export async function buyPriceFeed(opts: {
  url: string;                 // OFFICER_DATA_URL, default the live casheth-paid-apis /price-feed
  accountId: string;           // officer's Hedera account
  privateKey: string;          // from .env.accounts, never logged
  maxPriceUnits: bigint;       // refuse if the 402 asks for more
}): Promise<{ sample: PriceSample; transactionId: string; priceUnits: bigint }>;
```

Use `createClientHederaSigner` and `createX402Fetch` / `payX402` from `@credeth/hedera` (see
`packages/hedera/src/x402/client.ts`). Read the 402 requirements first (`discoverServices` / `priceUnits` in
`packages/hedera/src/x402/discover.ts`) and refuse above `maxPriceUnits`. Record `DataPurchased` with the Hedera
transaction id and HashScan link. Count it in `dataSpentToday`.

`casheth-paid-apis` is an external merchant (a teammate's service on Cloud Run, not in this repo). The parser follows
its live `/price-feed` response, recorded in `agents/src/officer/data.test.ts`.

**Tests:** parser on a recorded response; refusal above the cap (fake fetch).

**Acceptance:** one settled purchase on HashScan from the officer's account. **ASK** before the first live purchase.

**Commit:** `feat(agents): credit officer buys its price feed over x402`.

---

### WP6. `CredEthTopUp` contract (Base Sepolia)

**Goal:** the only target the officer may call from the treasury, with on-chain caps and a fixed recipient.

Create `contracts/src/treasury/CredEthTopUp.sol` (Solidity 0.8.30, same foundry project, OpenZeppelin from `lib/`):

```solidity
contract CredEthTopUp {
    IERC20 public immutable USDC;
    address public immutable ACCOUNT;          // the Bloxchain BasicAccount; only caller
    address public immutable RESERVE;          // bridge custody address on Base Sepolia
    address public immutable HEDERA_RECIPIENT; // officer's lender wallet EVM address on Hedera (fixed)
    uint256 public immutable SMALL_CAP;        // per instant top-up
    uint256 public immutable DAILY_CAP;        // instant top-ups per UTC day
    uint256 public immutable LARGE_CAP;        // per reviewed top-up

    mapping(uint256 day => uint256) public instantSpent;
    mapping(bytes32 ref => bool) public usedRef;

    event TopUp(bytes32 indexed ref, address indexed hederaRecipient, uint256 amount, bool reviewed);

    error NOT_ACCOUNT(); error ZERO_AMOUNT(); error OVER_SMALL_CAP(); error OVER_DAILY_CAP();
    error OVER_LARGE_CAP(); error REF_USED();

    function topUpInstant(uint256 amount, bytes32 ref) external;   // amount <= SMALL_CAP and daily cap
    function topUpReviewed(uint256 amount, bytes32 ref) external;  // amount <= LARGE_CAP
}
```

Both functions: `msg.sender == ACCOUNT`, `amount > 0`, ref unused, then `USDC.safeTransferFrom(ACCOUNT, RESERVE, amount)`
and emit `TopUp`. The account must first approve this contract for an **exact** total (done by the owner through
Bloxchain in WP7; that allowance is the total budget the officer can ever move).

**Tests** `contracts/test/treasury/CredEthTopUp.t.sol` with a mock ERC20: only the account; caps; daily reset across
a `vm.warp` of one day; ref replay; event fields; allowance exhaustion reverts.

**Deploy script** `contracts/script/DeployTopUp.s.sol` reading `ACCOUNT`, `RESERVE`, `HEDERA_RECIPIENT`, caps and
`BASE_USDC` from env; broadcast to Base Sepolia:

```bash
forge script script/DeployTopUp.s.sol --rpc-url $BASE_SEPOLIA_RPC --broadcast
```

Write the address to `deployments/base-sepolia/treasury.json` (`{ chainId: 84532, account, topUp, usdc, reserve, hederaRecipient, caps, deployedBlock }`).
The account must exist first (WP7 step 1), so deploy order is: mint account → deploy TopUp → configure guards and roles.

**Acceptance:** `forge test --match-path test/treasury/*` passes; the contract is verified on the Base Sepolia
explorer (`forge verify-contract`).

**Commits:** `feat(contracts): CredEthTopUp with capped instant and reviewed top-ups`, `chore(deployments): CredEthTopUp on Base Sepolia`.

---

### WP7. `@credeth/treasury`: the Bloxchain integration

**Goal:** one package that provisions and operates the governed treasury with the official SDK.

Create `packages/treasury` (add to `pnpm-workspace.yaml` if packages are not globbed), dependencies pinned to exact
versions: `@bloxchain/sdk`, `@bloxchain/contracts`, `viem`. Read the SDK's own docs in the package
(`docs/getting-started.md`, `docs/guard-controller.md`, `docs/runtime-rbac.md`, `docs/meta-transactions.md`,
`docs/five-things-the-revert-will-teach-you.md`) before coding: they describe reverts you will otherwise hit.

**Files**

| File | Content |
|---|---|
| `src/clients.ts` | viem public / wallet clients for Base Sepolia from `BASE_SEPOLIA_RPC`; wallet clients for broadcaster, officer and (scripts only) owner keys |
| `src/provision.ts` | Mint with `BasicFactory.cloneBlox({ initialOwner, broadcaster, recovery, timeLockPeriodSec: 86_400n })`, using `resolveOfficialNetwork(official, 84532)`, `getOfficialBasicMint(network)`, `basicFactorySendGasLimit(network)`; read the address with `cloneAddressFromReceipt`. **The mint must be a direct EOA call** (getting-started §5, M-1). Idempotent: if `deployments/base-sepolia/treasury.json` has an account and `assertOwnedAccount` passes, skip |
| `src/configure.ts` | One guard-config batch and one role-config batch (below), each a meta-tx signed by the owner and submitted by the broadcaster (`guardConfigBatchRequestAndApprove`, `roleConfigBatchRequestAndApprove`). Then `flowReadiness` must report every flow open; fail loudly otherwise |
| `src/requests.ts` | `requestInstantTopUp(amount, ref)` (officer signs, broadcaster submits `requestAndApproveExecution`); `requestReviewedTopUp(amount, ref)` (officer calls `executeWithTimeLock` directly; read the tx id with `txIdFromReceipt`) |
| `src/review.ts` | `pendingTopUps()` via `BaseStateMachine.getPendingTransactions` + decode; `buildApproval(txId)` and `buildCancellation(txId)` return the unsigned meta-tx for the owner to sign in the browser; `submitSigned(signed)` for the broadcaster |
| `src/index.ts` | Exports |
| `src/bin/*.ts` | CLIs: `treasury:provision`, `treasury:configure`, `treasury:status`, `treasury:approve-usdc` |

**Guard-config batch** (GuardController, `GuardConfigActionType`):

1. `REGISTER_FUNCTION("topUpInstant(uint256,bytes32)", "CASH2ETH_TOPUP_INSTANT", [SIGN_META_REQUEST_AND_APPROVE, EXECUTE_META_REQUEST_AND_APPROVE])`
2. `REGISTER_FUNCTION("topUpReviewed(uint256,bytes32)", "CASH2ETH_TOPUP_REVIEWED", [EXECUTE_TIME_DELAY_REQUEST, EXECUTE_TIME_DELAY_APPROVE, <meta-approve sign action>, <meta-approve execute action>, <cancel action>])`
3. `ADD_TARGET_TO_WHITELIST(selector(topUpInstant), topUp)` and the same for `topUpReviewed`
4. `ADD_TARGET_TO_WHITELIST(selector(approve(address,uint256)), BASE_USDC)` (check first whether `initialize` already
   registered the `approve` schema; `transfer` is pre-registered per getting-started §7)

The exact `TxAction` names for "meta-approve an existing request" and "cancel" are **not** in this spec: read the
`TxAction` enum in `@bloxchain/sdk` and the guard-controller doc (`approveTimeLockExecutionWithMetaTx` is the
meta approve entrypoint; it skips the release-time wait by design).

**Role-config batch** (RuntimeRBAC, `RoleConfigActionType`):

| Wallet | Role | Grants (use `encodeAddFunctionToRole`; let `resolveHandlerForSelectors` pick handlers) |
|---|---|---|
| Officer EOA (`TREASURY_OFFICER_KEY`) | `CASH2ETH_OFFICER` (new, maxWallets 2) | `topUpInstant`: `SIGN_META_REQUEST_AND_APPROVE`; `topUpReviewed`: `EXECUTE_TIME_DELAY_REQUEST` |
| Owner (passkey vault EOA) | OWNER (protected) | `topUpReviewed`: meta-approve sign + cancel; `approve` on USDC: `SIGN_META_REQUEST_AND_APPROVE` |
| Relayer EOA | BROADCASTER (protected) | `topUpInstant`: `EXECUTE_META_REQUEST_AND_APPROVE`; `topUpReviewed`: meta-approve execute; `approve`: `EXECUTE_META_REQUEST_AND_APPROVE` |
| Team EOA | RECOVERY (protected) | none beyond defaults |

The officer never gets `transfer`, `approve` or any other selector. A wallet cannot hold both the sign and execute
meta actions for the same selector (`ConflictingMetaTxPermissions`), which is why the broadcaster executes.

**One-time owner allowance:** `treasury:approve-usdc --amount 40` builds a request-and-approve meta-tx for
`USDC.approve(topUp, 40e6)` that the owner signs (script key for setup, passkey vault in the UI) and the broadcaster
submits. That allowance caps everything the officer can ever move.

**Tests:** unit tests for batch encoding (compare with SDK encoders) and for decoding pending top-ups; a live smoke
test behind `TREASURY_LIVE=1` that runs `flowReadiness` against the deployed account.

**Acceptance:** `pnpm -F @credeth/treasury treasury:status` prints owner, broadcaster, recovery, time lock, roles,
whitelists, the USDC allowance to TopUp and `flowReadiness: open` for both top-up flows.

**Commits:** `feat(treasury): provision a Bloxchain BasicAccount on Base Sepolia`, `feat(treasury): guard and role batches for capped top-ups`,
`feat(treasury): officer top-up requests and owner review helpers`.

---

### WP8. `apps/bridge`: broadcaster and Base Sepolia → Hedera relayer

**Goal:** submit signed meta-txs, watch `TopUp` events, pay out on Hedera exactly once per event.

Create `apps/bridge` (`@credeth/bridge`, Express, port **4040**, `HOST` default `127.0.0.1`, CORS like the MCP server):

| Endpoint | Purpose |
|---|---|
| `POST /meta/submit` | Body: a signed meta-tx from the owner's browser (`approve` or `cancel` of a reviewed top-up, or the USDC allowance). Validates the target is the configured account and the handler is one of the allowed selectors, then submits as broadcaster. Returns the tx hash |
| `GET /status` | Account address, USDC balance and allowance to TopUp, pending reviewed requests (decoded: amount, ref, requested by, release time), last 20 bridged top-ups with both explorer links |

**Watcher** (`src/watch.ts`): poll `TopUp` logs on Base Sepolia every 10 s from the last processed block (persist in
`data/bridge.json`). For each event key `txHash:logIndex` not yet processed:

1. Check the Hedera recipient equals `HEDERA_RECIPIENT` from `treasury.json`.
2. Send the same USDC amount on Hedera from the bridge reserve account with `transferUsdc` from `@credeth/hedera`.
3. Before any retry, check the mirror node for a transfer with the same memo `c2e:${ref}` (AGENTS.md: never double-pay).
4. Record `TreasuryTopUpBridged` (Base tx, Hedera tx id, amount) to the event store and HCS via the MCP server's
   `record` path (expose a small authenticated MCP tool `record_bridge_event` with an operator-only scope, or have the
   bridge publish directly with `publishAudit`; prefer the MCP tool so all events stay in one store).

**ASK** which Hedera account is the bridge reserve and how much USDC it may hold before the first live run.

**Tests:** idempotency (same event twice → one transfer), memo check on retry, rejection of a meta-tx for a foreign
target.

**Acceptance:** an instant top-up of 2 USDC on Base Sepolia arrives in the officer's Hedera wallet; both links appear
in `GET /status`.

**Commits:** `feat(bridge): broadcaster endpoint for owner-signed meta-transactions`, `feat(bridge): relay TopUp events to Hedera once per event`.

---

### WP9. Owner app: passkey vault, treasury and officer pages

Add dependencies to `frontend/package.json`: `viem` and `@bloxchain/sdk` (exact versions as in WP7).

**9a. Passkey vault** `frontend/src/lib/passkey/vault.ts`:

- `createVault()`: `navigator.credentials.create` with a platform authenticator and the `prf` extension; generate a
  secp256k1 private key with viem `generatePrivateKey()`; derive an AES-GCM key from the PRF output (HKDF);
  encrypt the private key; store `{ credentialId, ciphertext, iv, address }` in IndexedDB. Show the owner address only
  on an "advanced" toggle.
- `unlock()`: `navigator.credentials.get` with the same PRF salt → decrypt → return a viem `LocalAccount` kept in
  memory for 5 minutes.
- Fallback when PRF is unsupported (`getClientExtensionResults().prf?.enabled !== true`): store the key encrypted
  with a random key kept in `sessionStorage`, gated by a passkey assertion, and show a notice that the vault is
  device-session only. Wrap every storage call in try/catch.
- The owner address from the vault is the `initialOwner` used in WP7 provisioning. For the hackathon, create the vault
  first, then run `treasury:provision --owner <address>`.

**9b. `/treasury` page** (`frontend/src/app/treasury/page.tsx`):

- Plain language: "Your reserve", "Sent to your Credit Officer", "Waiting for your approval".
- Data from `GET /treasury` (via the MCP server proxy) every 5 s.
- Each pending reviewed top-up shows amount in dollars, the officer's rationale (looked up by `ref` in
  `/officer/decisions`), and **Approve** / **Cancel** buttons. On click: `unlock()` (passkey prompt), build the
  unsigned meta-tx with `@credeth/treasury`'s `buildApproval` logic (port the pure builder into
  `frontend/src/lib/treasury/` if importing the package into Next is awkward), sign the raw digest (not
  `personal_sign`, see the meta-transactions doc), `POST /meta/submit`, show both explorer links.

**9c. `/officer` page** (`frontend/src/app/officer/page.tsx`): timeline from `GET /officer/decisions`: what the officer
saw (signals), what it proposed, what the policy allowed or rejected and why, links to HashScan and the HCS message.
Active holds from `GET /holds` with who placed them and the evidence.

**9d. Copy:** rename visible "strategy" to "lending offer", "dock" to "withdraw", "slab" to "risk level" on these new
pages only. Brand name in the header: CredETH.

**Tests:** vitest + Testing Library for both pages with mocked fetch (pending list, approve click calls submit, rejected
decision shows its reason); unit tests for the vault's encrypt / decrypt with a fake PRF output.

**Acceptance:** on a phone or laptop with a platform passkey: create vault → see pending request → approve with
fingerprint / Face ID → request executes on Base Sepolia → bridged amount appears on Hedera.

**Commits:** `feat(frontend): passkey vault for the treasury owner`, `feat(frontend): treasury approvals page`,
`feat(frontend): credit officer decision feed`.

---

### WP10. Docs, feedback, demos, evidence

1. `README.md`: new top section "CredETH (ETHGlobal Agentic Markets)" with the one-liner, the mermaid diagram from
   section 5, a **"What existed before / what is new"** table (link the baseline commit `e59be2e` and list new
   packages and files), setup, and the prize sections below.
2. `docs/CREDIT_OFFICER.md`: how the officer decides (signals, prompt, action menu, policy table, examples of an
   allowed and a rejected proposal with the real decision JSON from `/officer/decisions`), guardrails, audit trail,
   HashScan links.
3. `docs/BLOXCHAIN.md`: account address, roles and grants table, whitelists, caps, `flowReadiness` output, explorer
   links for: mint, guard batch, role batch, allowance, one allowed instant top-up, one reviewed request + owner
   approval, one cancellation, and **the rejected action** (section 10.2).
4. `FEEDBACK.md` at the repo root (Bloxchain requires it): what worked, what was confusing (fill in from real
   friction while building: the three locks, handler self-reference, meta vs direct approval delay, anything else you
   hit), suggestions. Then submit the Bloxchain Builder Feedback Form with the repo URL and the `FEEDBACK.md` link,
   and mention it in the ETHGlobal submission text.
5. `AGENTS.md`: update decision D10 (section 6), add the new packages to the layout table, add the new ground rules
   from section 4.
6. `docs/EVIDENCE.md`: every new on-chain action, both chains; `pnpm verify:evidence` for the Hedera ones.
7. Record the two demo videos (section 10).

**Commits:** `docs: CredETH overview and what changed`, `docs: credit officer decision model`, `docs: Bloxchain treasury setup and evidence`,
`docs: FEEDBACK.md for Bloxchain`.

---

## 8. Configuration

Add to `.env.example` (never commit real values):

```bash
# Credit Officer (agents/src/officer)
OFFICER_ACCOUNT=lenderA                 # which .env.accounts lender the officer acts for
OFFICER_ALLOWED_SLABS=low,medium
OFFICER_MAX_ACTION_USDC=5
OFFICER_MAX_SELLER_SHARE_BPS=4000
OFFICER_MIN_IDLE_BPS=2000
OFFICER_MAX_ACTIONS_PER_HOUR=6
OFFICER_DATA_BUDGET_DAILY_USDC=0.50
OFFICER_DATA_URL=                       # x402 price feed; default the hosted merchant's /token-prices (agents/src/officer/data.ts)
OFFICER_STRESS_BPS=500
OFFICER_INTERVAL_SEC=60
CREDETH_LLM_PROVIDER=                   # ollama | anthropic (existing variable)

# Treasury (packages/treasury, apps/bridge)
BASE_SEPOLIA_RPC=https://sepolia.base.org
BASE_USDC=                              # Circle testnet USDC on Base Sepolia: VERIFY at developers.circle.com
TREASURY_BROADCASTER_KEY=
TREASURY_OFFICER_KEY=
TREASURY_RECOVERY_ADDRESS=
TREASURY_OWNER_ADDRESS=                 # from the passkey vault
TOPUP_SMALL_CAP_USDC=2
TOPUP_DAILY_CAP_USDC=6
TOPUP_LARGE_CAP_USDC=20
BRIDGE_PORT=4040
BRIDGE_RESERVE_ACCOUNT=                 # Hedera account that pays bridged top-ups (ASK)
```

Caps are small on purpose: testnet balances are tight. `OFFICER_*` top-up values are read from the deployed contract
so the policy and the contract can never disagree.

New deployment records: `deployments/base-sepolia/treasury.json`, `deployments/testnet/officer.json`.

---

## 9. Schedule and owners

Deadline: **Sunday 6 Dec, 10:30 PM IST** (submissions due). Times are IST.

| When | Person 1 (agent) | Person 2 (backend) | Person 3 (treasury) | Person 4 (frontend + docs) |
|---|---|---|---|---|
| Fri evening | WP3 skeleton: observe, signals, prompt | WP1 holds + officer policy | WP7 provision on Base Sepolia, get testnet ETH and USDC | WP9a passkey vault |
| Sat morning | WP3 plan + execute with fakes | WP2 tools, scopes, read API | WP6 contract + tests, deploy | WP9c officer page on mock data |
| Sat afternoon | WP5 x402 data | WP2 tests, `record_officer_decision` | WP7 guard + role batches, `flowReadiness` open | WP9b treasury page |
| Sat night | WP4 first live officer cycle (**ASK**) | Support WP4, evidence | WP8 bridge + live instant top-up (**ASK**) | Wire pages to live endpoints |
| Sun morning | Second officer (optional), tune prompt | `docs/EVIDENCE.md`, `verify:evidence` | Reviewed request + approve + cancel + rejected action | README, `docs/BLOXCHAIN.md`, `FEEDBACK.md` |
| Sun afternoon | Record Hedera video | `docs/CREDIT_OFFICER.md` | Record Bloxchain video | Submission text, feedback form |
| Sun 8 PM | **Freeze code.** Only docs and submission after this | | | |

If behind on Saturday night: cut the second officer, then the `/officer` page polish, then WP9a's PRF path (keep the
fallback). Never cut the policy, the HCS log or the rejected-action evidence.

---

## 10. Demo scripts

### 10.1 Hedera, Smartest DeFi Agent (≤ 5 minutes)

1. **0:00** Problem in one sentence: lending to AI-agent businesses needs a credit officer that never sleeps but can't
   run off with the money.
2. **0:30** `/officer` page: the officer's identity (HCS-14 UAID) and mandate.
3. **1:00** Live cycle in the terminal (`pnpm officer --once`): it buys the price feed over x402 (HashScan link), reads
   a new receivable from a seller with a strong score, proposes `ship_credit` for the `low` slab. Policy allows it.
   HashScan: the Aqua ship.
4. **2:00** A seller pays late (or a receivable passes due + 7 days): the officer proposes `mark_overdue` and
   `place_hold` with the evidence. Show the on-chain overdue transaction and a worker's `reserve_spend` failing with
   `FACILITY_ON_HOLD`.
5. **3:00** The officer proposes a ship bigger than the mandate: the policy rejects it, the rejection and its reason
   are on HCS and on the page. "The AI decides, the policy bounds it."
6. **3:45** Idle capital low: the officer requests a large top-up; it waits for the owner (cut to 10.2 footage or show
   the pending item).
7. **4:30** Wrap: decisions, policy verdicts and transactions are all on HCS; link the repo and docs.

### 10.2 Bloxchain, governed agentic app (2-4 minutes)

1. **0:00** The treasury account on the Base Sepolia explorer; roles table: owner (passkey), officer, broadcaster,
   recovery.
2. **0:30** **Allowed:** officer requests an instant top-up of 2 USDC → executes through the broadcaster → `TopUp`
   event → bridged to Hedera (both links).
3. **1:15** **Held:** officer requests 15 USDC through the reviewed path → status pending. Owner opens `/treasury` on a
   phone, taps Approve, Face ID / fingerprint → executes.
4. **2:00** **Rejected on chain:** the officer key tries `requestAndApproveExecution` for `USDC.transfer(officer, 5e6)`
   → reverts (`NoPermission`); then tries a non-whitelisted target → reverts (`TargetNotWhitelisted`). Show both failed
   transactions on the explorer. (Run both before recording and confirm the revert reasons; if a failing inner call
   is recorded as a failed status instead of reverting, show that status instead.)
5. **3:00** Cancel: a second reviewed request cancelled by the owner. Wrap: no single key, agent or human, can move
   the reserve alone beyond the caps.

---

## 11. Submission checklist

- [ ] Public repo, README "what existed before / what is new" with the baseline commit `e59be2e`
- [ ] Hedera: officer executed at least one DeFi action on testnet, HashScan links in README and `docs/EVIDENCE.md`
- [ ] Hedera: `docs/CREDIT_OFFICER.md` explains how the agent decides
- [ ] Hedera: video ≤ 5 min uploaded
- [ ] Bloxchain: account minted through the official `BasicFactory` on Base Sepolia, addresses in `docs/BLOXCHAIN.md`
- [ ] Bloxchain: allowed and rejected actions, both with explorer links
- [ ] Bloxchain: video 2-4 min uploaded
- [ ] Bloxchain: root `FEEDBACK.md`, feedback form submitted, mentioned in the submission text
- [ ] ETHGlobal form: prizes selected (Hedera Smartest DeFi Agent, ParticleCS), sponsor count ≤ 3
- [ ] `pnpm -r test`, `forge test` green on `main`; no secrets in git (`git log -p | grep -i private` clean)

---

## 12. Verify before use

These were not confirmed while writing this spec. Check each before relying on it:

1. **Base Sepolia USDC address** and faucet (Circle developer docs). Put it in `BASE_USDC`.
2. **Bloxchain `TxAction` names** for meta-approving and cancelling an existing time-locked request, and the
   GuardController cancel entrypoint name (SDK enum and `docs/guard-controller.md`, `docs/api-reference.md`).
3. Whether `BasicAccount.initialize` already registers `approve(address,uint256)` (only `transfer` is documented as
   pre-registered).
4. Whether a reverting target call inside a Bloxchain execution reverts the whole transaction or records a failed
   status (matters for how the rejected action looks in the video).
5. The live `casheth-paid-apis` URL, `/price-feed` price and response shape (an external service, not in this repo).
6. Whether ETHGlobal lets one project win two Hedera prizes (only relevant if you also try Most Profitable Agent).
7. `CreditFacility.position(id, maker)` field names in `ICreditFacility.sol` before writing `placeHold`.

---

## 13. Roadmap after the hackathon

- **Bank card as a second signer** (Tap2ETH pattern): the EMV chip's bank-loaded RSA key signs approvals; verified on
  chain with the modexp precompile (available on Hedera's EVM). Needs a native Android app for NFC card commands.
- **Owner treasury on Hedera** once a governance stack runs there, removing the bridge.
- **HTS KYC and freeze keys** on a CredETH credit-note token so only verified lenders can hold positions.
- **Withdrawals** from Hedera back to the treasury (reverse bridge) and a business-side treasury for borrowers.
- **Fiat on and off ramps** through a regulated partner for owners who never touch crypto.
- **ENS names** for public, portable agent credit records, if CredETH opens to other platforms.

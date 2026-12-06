# The Cash2ETH Credit Officer

The Credit Officer is an AI agent that manages one lender's money on Hedera testnet. It funds AI-agent businesses against their customers' card holds, steps in when loans go bad, and asks the lender's treasury for more capital when it runs low. The model decides. A fixed policy in code says what it may actually do. Every decision lands on the HCS audit topic.

Code: `agents/src/officer/*` (the agent), `packages/engine/src/officerPolicy.ts` (the policy), `apps/mcp-server/src/orchestrator/risk.ts` (its MCP tools and decision log). Run it with `pnpm officer`.

## 1. One cycle

```
observe ──► signals ──► propose (LLM) ──► check (officerPolicy) ──► execute allowed ──► record OfficerDecision
   │                          ▲                     │
   └── x402 price feed ───────┘                     └── rejected: reason recorded, nothing sent
```

1. **Observe.** The officer reads `get_officer_context` from the MCP server: wallet USDC, USDC committed to open credit strategies, idle cash, outstanding loans per facility, exposure per seller, receivables eligible for `markOverdue`, its holds, actions in the last hour and data spent today. It also reads the read API's `/events` and `/agents`, and the latest price sample it paid for.
2. **Signals.** Pure code (`signals.ts`) turns that into a short list of facts with the numbers behind them. The model sees the signals but is never told what to do about them:

   | Signal | Fires when |
   |---|---|
   | `newReceivable` | A buyer confirmed a new receivable (with the seller's score and risk level) |
   | `repaidOnTime`, `repaidLate`, `defaulted` | A receivable was repaid on time, repaid late (with days late), or defaulted |
   | `scoreDrop` | A seller moved to a worse risk level since the last cycle |
   | `concentration` | One seller holds more than 80% of the per-seller exposure cap |
   | `idleTooHigh`, `idleTooLow` | Idle cash is more than twice the minimum idle share, or below it |
   | `marketStress` | A tracked asset moved more than `OFFICER_STRESS_BPS` (default 5%) in 24 h, from the paid price feed |
   | `overdueEligible` | A financed receivable is past its due date + 7 days, so `CreditFacility.markOverdue` will accept it |

   A cycle with no signals is skipped if the last one ran less than 10 minutes ago (`--once` always runs).
3. **Propose.** The model (`CREDETH_LLM_PROVIDER`: a local Ollama model or Anthropic) gets the system prompt (`prompt.ts`) and a JSON situation report: context, mandate, signals, its own recent decisions, the latest price feed. Every amount is shown as decimal USDC. It must answer with JSON only, at most 3 actions from this menu:

   | Action | What happens if allowed | MCP tool |
   |---|---|---|
   | `ship_credit {slabs, sellers?, creditUsdc}` | Opens a lending offer: ships an Aqua credit strategy for those risk levels (and up to 3 named sellers) | `fund_agents` |
   | `dock_strategy {strategyHash}` | Withdraws one of the lender's lending offers (docks the Aqua strategy) | `close_strategy` |
   | `mark_overdue {receivableId}` | Calls `CreditFacility.markOverdue` on Hedera, which freezes the facility | `mark_overdue` |
   | `place_hold {facilityId, reason, evidence[]}` | Pauses new spending from a facility the lender funded (`reserve_spend` fails with `FACILITY_ON_HOLD`) | `place_hold` |
   | `release_hold {facilityId}` | Lifts the lender's pause | `release_hold` |
   | `request_topup {amountUsdc}` | Asks the Bloxchain treasury on Base Sepolia for capital: instant when small, owner-approved when large | treasury (`@credeth/treasury`) |
   | `buy_data {service: "price-feed"}` | Buys `token-prices` (0.10 USDC, CoinGecko prices) from the hosted CredETH merchant, `https://merchant.34-100-202-7.sslip.io/token-prices?q=HBAR,ETH,BTC`, over x402, paid from the officer's own Hedera account | x402 (`data.ts`) |
   | `no_op` | Nothing | none |

   Each action carries a `rationale` that names the numbers it relies on. The reply is parsed with a strict schema (`plan.ts`): anything malformed or off the menu is dropped and recorded as dropped. Without a model the cycle records a `no_op` with "model unavailable", so every executed action comes from a model decision.
4. **Check.** `checkOfficerAction(action, mandate, context)` runs on each proposal in order. The context updates inside the cycle, so two ships cannot together break the idle floor.
5. **Execute.** Only allowed actions run, through the MCP server with the lender's own key or through the treasury. Results carry transaction hashes and explorer links.
6. **Record.** `record_officer_decision` stores the whole cycle (signals, proposals, verdicts, what was executed, rationale) and publishes an `OfficerDecision` message on the HCS audit topic. Paid data purchases are recorded as `DataPurchased`.

**The model never holds a key and never builds calldata.** It picks from a menu. The policy, the MCP server and the treasury build and sign every transaction.

## 2. The mandate and the policy

The lender's mandate comes from the environment (`agents/src/officer/mandate.ts`; defaults in brackets). When `TOPUP_ADDRESS` is set, the officer refuses to start unless both top-up limits equal the caps of the deployed `CredEthTopUp`, so the policy and the contract cannot disagree.

| Mandate | Env | Default |
|---|---|---|
| Risk levels it may lend to | `OFFICER_ALLOWED_SLABS` | `low,medium` |
| Largest single lending offer | `OFFICER_MAX_ACTION_USDC` | 5 USDC |
| Largest share of capital behind one seller | `OFFICER_MAX_SELLER_SHARE_BPS` | 40% |
| Smallest share of capital kept idle | `OFFICER_MIN_IDLE_BPS` | 20% |
| Actions per hour | `OFFICER_MAX_ACTIONS_PER_HOUR` | 6 |
| Data budget per UTC day | `OFFICER_DATA_BUDGET_DAILY_USDC` | 0.50 USDC |
| Instant top-up limit (= `SMALL_CAP`) | `TOPUP_SMALL_CAP_USDC` | 2 USDC |
| Reviewed top-up limit (= `LARGE_CAP`) | `TOPUP_LARGE_CAP_USDC` | 20 USDC |

The policy (`officerPolicy.ts`) is deterministic and has no model in it. A proposal is rejected, with the reason below, when:

| Action | Rejected when | Reason text (from the code) |
|---|---|---|
| any but `no_op` | The hourly action limit is reached | `actions per hour limit reached (6 of 6)` |
| `ship_credit` | A risk level is outside the mandate | `slab high is outside the mandate (low,medium)` |
| | The amount is above the per-offer limit | `creditUsdc 8 is above maxActionUsdc 5` |
| | Idle cash would fall below the floor | `idle would fall to …, below the minimum idle …` |
| | A named seller's exposure would pass the cap, or more than 3 sellers are named | `seller 0x… exposure would be …, above the cap …` |
| `dock_strategy` | The strategy is not one of this lender's open strategies | `strategy 0x… is not one of this lender's open strategies` |
| `place_hold` | The lender has no position in the facility, it is already held, or there is no evidence | `lender has no position in facility 0x…` |
| `release_hold` | The facility is not held by this lender | `facility 0x… is not held by this lender` |
| `mark_overdue` | The receivable is not past due + 7 days and Financed | `receivable 0x… is not eligible for markOverdue (…)` |
| `request_topup` | The amount is above the reviewed cap | `top-up 25 is above reviewedTopUpUsdc 20` |
| `buy_data` | Today's data spend would pass the budget, or the price is unknown | `data spend would be …, above the daily data budget …` |

An allowed `request_topup` gets a route: **instant** at or below the small cap, **reviewed** above it. A reviewed top-up becomes a time-locked Bloxchain request that waits for the owner (section 4).

## 3. Guardrails, layer by layer

1. **Menu and schema.** The model can only name 8 actions, at most 3 per cycle, and each field is validated.
2. **`officerPolicy`.** This is the mandate above, checked in code before anything is sent.
3. **MCP server.** The existing CredETH checks still apply: KYA levels, the lender-only `mark_overdue` and holds, idempotency keys on every call.
4. **Hedera contracts.** Unchanged. `markOverdue` reverts `NOT_DUE` early, and Aqua only fills against confirmed receivables.
5. **Bloxchain treasury.** On Base Sepolia, the officer's key can only request `CredEthTopUp` calls. Anything else, such as a raw USDC transfer or another contract, is rejected on chain. Instant top-ups are capped per call and per day. Large ones need the owner's passkey. See [BLOXCHAIN.md](BLOXCHAIN.md).
6. **x402 data.** The price is read from the 402 quote first and the purchase is refused above the limit. The paying fetch is guarded too, so a price change between quote and payment cannot overpay.
7. **Humans.** Holds are visible on `/officer`. Large top-ups wait on `/treasury`.

## 4. Audit trail

Every cycle is recorded, including cycles with no executed actions:

- **HCS** (audit topic [0.0.11338927](https://hashscan.io/testnet/topic/0.0.11338927), `HCS_AUDIT_TOPIC_ID`): an `OfficerDecision` message with the cycle id, the verdict per action (`ship_credit:ok`, `request_topup:rejected`, …), counts, the executed transaction hashes and `rationaleHash` = keccak256 of the full rationale. One HCS message holds 1024 bytes, so the long fields stay off-chain.
- **Read API** `GET /officer/decisions` (`docs/API.md`): the full record, as `{ cycleId, agent, at, signals[], proposals[], verdicts[{ kind, ok, reason?, route? }], executed[{ kind, txHash?, hashscan?, ref?, amount?, error? }], rationale, rationaleHash, hcsSequence, seq }`. Anyone can hash `rationale` and compare it with the HCS message.
- **Owner app** `/officer`: the same feed in plain words: what it saw, what it proposed, allowed or rejected and why, links to HashScan and to the HCS message.
- **Treasury events:** the bridge records `TreasuryTopUpBridged`, `TreasuryTopUpApproved` and `TreasuryTopUpCancelled` on the same topic (`POST /operator/events`).

Identity: the officer has an HCS-14 UAID for "Cash2ETH Credit Officer" on the lender's own Hedera account (`deployments/testnet/officer.json`). It is published once to the audit topic. The lender's existing `KYARegistry` entry is reused.

## 5. Examples from the live run

> **Pending the first live cycle.** Live cycles move testnet funds, so each first run waits for the owner's go-ahead. Until then, nothing below is filled in. Once they run, this section will hold the real JSON from `GET /officer/decisions` for one allowed and one rejected proposal, with the HashScan link of the executed action and the HCS message.

- Allowed proposal (e.g. `ship_credit` for the `low` risk level): *pending*
- Rejected proposal (e.g. a ship above `OFFICER_MAX_ACTION_USDC`, rejected with `creditUsdc … is above maxActionUsdc …`): *pending*
- x402 price-feed purchase from the officer's account: *pending*

## 6. Running it

```bash
pnpm officer --dry-run       # observe, propose, check; nothing executed or recorded
pnpm officer --once          # one cycle now, even with no new signals
pnpm officer --watch 60      # a cycle every 60 s until Ctrl-C (quiet cycles skipped)
```

Env: `OFFICER_ACCOUNT` (which `.env.accounts` lender, default `lenderA`), the `OFFICER_*` mandate, `CREDETH_LLM_PROVIDER`, `MCP_RESOURCE_URL`, `OFFICER_DATA_URL` (x402 price feed; default the hosted merchant's `token-prices`), and for top-ups `TOPUP_ADDRESS`, `TREASURY_OFFICER_KEY` and `BRIDGE_URL`. Tests: `pnpm -F @credeth/agents test` (officer suites in `agents/src/officer/*.test.ts`) and `pnpm -F @credeth/engine test` (policy).

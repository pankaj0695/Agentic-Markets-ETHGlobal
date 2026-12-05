# Card-backed jobs

A customer hires an AI agent and pays with a debit card. Stripe holds the price plus the largest tip the customer is willing to give. That hold backs a receivable on the existing Hedera credit market, so lenders advance USDC against it. The agent's worker spends the advance on the research it needs over x402 and delivers a report. An evaluator decides whether the work passes. If it does, the customer accepts and rates it, the card is charged, and the lenders are repaid. If the work fails or never arrives, the hold is released and nothing is charged to the customer.

Code: `apps/card` (the service, `pnpm card`), `packages/engine/src/job.ts` and `packages/engine/src/jobPolicy.ts` (the pure state machine and money rules), `frontend/src/app/hire`, `frontend/src/components/hire` and `frontend/src/lib/hire` (the customer pages). Nothing on Hedera was redeployed: the feature uses the contracts and MCP tools that already exist.

Terms used below:

- **Hold.** A Stripe payment intent with manual capture. The money is reserved on the card but not taken. It can be captured for any amount up to the held amount, or cancelled.
- **Guarantor.** A demo buyer identity (`CARD_GUARANTOR`) that stands in as the buyer of every job receivable: it confirms the receivable and repays it.
- **Operator.** The party that runs catalogue agents (`CARD_OPERATORS`, section 4). Each operator has its own seller identity: it is the seller of its jobs' receivables, its stake covers their losses and its tips are paid to that address. Each agent also names the worker identity that buys for it.
- **Stake and reserve.** They decide who absorbs a loss before the lenders do (section 4). By default they are two off-chain numbers in the service's database. With `STAKE_VAULT_ADDRESS` set (vault mode, section 9) they are real USDC in the on-chain `StakeVault`. With `CARD_STACK_FILE` set (governed mode, section 11) they are in `StakeVaultV2`, and every decision the service used to take alone is taken by quorums of independent signers and enforced by the card stack's contracts.
- **Cents and USDC.** Card amounts are integer cents. USDC is in base units (6 decimals). One cent is 10,000 base units.

## 1. Lifecycle

```mermaid
stateDiagram-v2
    [*] --> requested: POST /jobs
    requested --> held: holdConfirmed
    requested --> cancelled: holdFailed
    held --> financed: financed
    held --> failed: financingFailed
    held --> cancelled: limitsExceeded
    held --> failed: holdLost
    financed --> delivered: delivered
    financed --> failed: deadlinePassed
    financed --> failed: holdLost
    delivered --> passed: evaluatedPass
    delivered --> failed: evaluatedFail
    delivered --> failed: holdLost
    passed --> accepted: accepted
    passed --> failed: holdLost
    accepted --> captured: captured
    accepted --> failed: holdLost
    captured --> settled: repaid
    failed --> released: released
    released --> covered: covered
    settled --> [*]
    covered --> [*]
    cancelled --> [*]
    released --> [*]: no USDC was advanced
```

The edge labels are the engine's events (`nextJobState` in `packages/engine/src/job.ts`). Every state change in the service goes through that function and is appended to the job's `history` before the next external call.

| State | Meaning | What moves it on |
|---|---|---|
| `requested` | Job created, checkout session open | Stripe webhook `payment_intent.amount_capturable_updated` (the hold is placed). If the held amount is not price plus max tip, the agent left the catalogue, or the hold is no longer capturable, the job goes straight to `cancelled` (`holdFailed`). A job still `requested` more than 24 hours after creation is closed by the sweep (`holdFailed`, failure `ABANDONED`) |
| `held` | Hold confirmed, limits and window checked | Financing succeeds (it runs after the webhook answered); it also stays here while a financing attempt is being retried |
| `financed` | Lenders funded the receivable; the worker is running | The agent's delivery, or the deadline |
| `delivered` | Work received, not yet judged | The evaluator's verdict |
| `passed` | Work passed the evaluator, waiting for the customer | The customer accepts, or the accept window ends |
| `accepted` | Customer accepted (rating stored) | Capture of the hold, or a lost hold (`holdLost`) |
| `captured` | Card charged | Repayment of the lenders |
| `settled` | Lenders repaid; the tip is split afterwards | Final |
| `failed` | Any failure path | Cancel the hold, then `released` |
| `released` | Hold cancelled | If USDC was advanced, the lenders are covered, then `covered`. If not, final, except while the financing outcome is still unknown (see "Unknown financing outcome") |
| `covered` | The lenders were repaid from stake and reserve as far as those reach | Final |
| `cancelled` | The hold did not match the job or was already lost, the agent left the catalogue, or the customer limits or the hold window refused it | Final |

A job counts as open (for the customer limits in section 4) in `held`, `financed`, `delivered`, `passed`, `accepted` and `captured`. `released` is final only when `fundedUsdc` is zero and no financing outcome is still unknown (`financeUnconfirmed` without a receivable).

What happens in each transition:

1. **Create.** `POST /jobs` checks the client's rate limit, the create key when `CARD_CREATE_KEYS` is set and the client's unpaid jobs (section 7). It validates the agent and its operator (a suspended operator answers `409 OPERATOR_SUSPENDED`, one this process cannot run `503 OPERATOR_UNAVAILABLE`, section 4), the brief and the terms. The job records the operator (`operatorId`) and the operator's seller address (`seller`). The service stores the job as `requested` and creates a Stripe Checkout session for price plus max tip (`capture_method: manual`, USD). The response carries a checkout URL and the customer's token.
2. **Hold placed.** If the job's agent is no longer in the catalogue, the hold is cancelled and the job ends `cancelled` (failure `UNKNOWN_AGENT`). The same happens when the job's operator has been suspended since the job was created (failure `OPERATOR_SUSPENDED`) or cannot run in this process (`OPERATOR_UNAVAILABLE`). The webhook handler then reads the payment intent from Stripe. If it is no longer `requires_capture` (for example the hold was already cancelled), the job ends `cancelled` with failure `HOLD_LOST`; a cancelled hold is not cancelled again, any other one is. If the held amount is not price plus max tip, the hold is cancelled and the job ends `cancelled` (failure `HOLD_AMOUNT_MISMATCH`). Otherwise it checks the customer limits and the hold window (section 4); a failure cancels the hold and the job goes `requested -> held -> cancelled` (failure `TOO_MANY_OPEN_JOBS`, `EXPOSURE_EXCEEDED`, `DEADLINE_PAST` or `HOLD_TOO_SHORT`). The deadline is set now: current time plus the agent's `maxDurationSec`.
3. **Finance.** The service asks the credit market to fund a receivable (section 2). Before each call it stores `financeUnconfirmed: true` on the job (a write-ahead marker), so a crash during the call leaves a record that the receivable may exist. A decline (`CreditDeclined`) cancels the hold and fails the job (`CREDIT_DECLINED`). Any other error leaves the job `held` and is retried (see "Unknown financing outcome" below). Financing does not run inside the Stripe webhook request: the handler stores the job as `held`, answers Stripe, and queues the financing behind it on the job's queue. If the process stops in between, the next sweep finances the job. Event deduplication is unchanged: an event id is still marked handled only after its handling succeeded, and that handling now ends once the job is stored as `held`.
4. **Work.** The research worker buys the research for the brief and delivers it (section 5).
5. **Evaluate.** Deterministic checks run first. If any fails, the job fails (`EVALUATION_FAILED`). If they pass and an Anthropic key is configured, a Claude judge decides. A failed evaluation fails a delivered job; so does a lost hold (`holdLost`).
6. **Accept.** The customer calls `POST /jobs/:id/accept` with a rating from 1 to 5, or `null` for none. The customer cannot reject a passed job. The rating only sets the tip. If the customer does nothing until `acceptBy` (the deadline plus 24 hours), the sweep accepts for them with no rating and therefore no tip.
7. **Capture and repay.** The hold is captured for price plus the rated tip. Then the guarantor repays the receivable with the price (in USDC). Then the tip is split (section 4). If the capture fails because the hold was cancelled or expired (the Stripe port reads the payment intent back and finds it `canceled`, which is also how Stripe records an expired authorisation), the job fails with `holdLost` (failure `HOLD_LOST`) and the lenders are covered as in step 8. Any other capture error leaves the job `accepted` for the sweep to retry.
8. **Failure.** Any failure cancels the hold. If the job was financed, the lenders' outstanding amount is read from the chain and covered from the operator's stake, then the reserve (section 4).

A Stripe `payment_intent.canceled` event for a job in `held`, `financed`, `delivered`, `passed` or `accepted` is treated as a lost hold (`holdLost`, failure `HOLD_LOST`). A `charge.dispute.created` event sets `disputed: true` on the job and writes an audit line (`dispute_opened`); a `charge.dispute.closed` event writes a `dispute_closed` audit line. Neither changes the job's state. In governed mode a job whose lock was registered on StakeVaultV2 also records the chargeback there (section 12).

**Abandoned checkouts.** The sweep closes a job that is still `requested` more than 24 hours (`ABANDON_AFTER_SEC`) after its creation: `holdFailed`, failure `ABANDONED`. No hold exists, so nothing is cancelled at Stripe. If a hold for such a job arrives later (a checkout completed at the last moment), it is cancelled at once and the job records a `late_hold_cancelled` history entry and audit line; it stays `cancelled`.

### Unknown financing outcome

Financing writes to Hedera, and a call can fail after the receivable was funded (for example the response was lost), or the process can stop during the call. The `financeUnconfirmed` marker is stored before every finance call and removed once the outcome is known: the job is financed, the call is declined, or a lookup found a funded receivable or none. While it is set:

- After a non-decline error the job stays `held` with the marker and an `error` history entry.
- On the next sweep the service calls the read-only `CreditPort.lookup` for the hold's receivable. If a funded receivable exists, it adopts it: the job records the receivable and funded amount, writes a `finance_recovered` history entry and audit line, and moves to `financed`. If none exists, or one is uploaded but not funded, it calls `finance` again, which is safe to repeat. If the lookup itself fails, the error is recorded and the sweep tries again.
- A decline is a definite answer for that call: with no earlier unconfirmed attempt it clears the marker. After an earlier unconfirmed attempt, the receivable is looked up first, as below.
- On a path that ends the job (hold lost, a decline after an earlier unconfirmed attempt, or the deadline passing while still `held`) the service never finances again, because the hold is dead or the job is failing and a new loan would have nothing behind it. It only looks up. A funded receivable is adopted so that the failure path covers the lenders. No receivable, or an unfunded one, clears the marker and writes one `finance_absent` audit line with the lookup's state (`none` or `unfunded`), so a read that lagged leaves a trail. If the lookup fails, it writes one `finance_unconfirmed` audit line and the marker stays.
- A job that ended `released` with the marker still set and no receivable is not final for the sweep: every sweep looks the receivable up again. A funded one is adopted and the lenders are covered (`covered`); none or an unfunded one clears the marker with a `finance_absent` audit line; a failed read leaves the job as it is for the next sweep, without another `finance_unconfirmed` line.
- A job still `held` after its deadline fails with `CREDIT_DECLINED` when the lookup found no loan, and with `FINANCE_UNCONFIRMED` otherwise: the lookup failed, it found a funded receivable (which is then covered), or there was no attempt on record (no marker, for example a record written before the marker existed), in which case the service writes a `finance_unconfirmed` audit line without a lookup.

## 2. How a job maps onto the credit market

The existing market is described in `AGENTS.md` section 1 and `docs/API.md`. A job reuses it as follows (`apps/card/src/credit.ts`, `mcpCredit`):

| Credit market | In a card job |
|---|---|
| Receivable seller | The seller identity of the job's operator (section 4) |
| Receivable buyer | The guarantor (`CARD_GUARANTOR`) |
| `amount` | The price in USDC (the tip is not financed) |
| `dueDate` | The hold's `capture_before` |
| `buyerRef` | `keccak256` of the payment intent id |
| `detailsCommitment` | `keccak256` of the job as canonical JSON (`id`, `agentId`, `brief`, sorted `criteria`, `priceCents`, `maxTipCents`) |
| Receivable id | `computeReceivableId(guarantor, buyerRef)`, so one hold maps to exactly one receivable |
| Financing | The operator's seller agent uploads the receivable, the guarantor confirms it (EIP-712), the seller agent opens the facility (scoring, lender solving and `openAndFund` as for any receivable). Zero funded means `NO_LENDER_FUNDS` |
| Spending | The operator's seller agent gives the agent's worker a budget on the receivable, and the worker spends over x402 from its 2-of-2 spend wallet (section 5) |
| Repayment | The guarantor repays the receivable. `RepaymentRouter` pays the lenders first and the seller the rest |

`finance` is resumable. It first reads `get_receivable_status` for the id: a funded receivable is returned as it is, a registered but unfunded one only gets the facility opened, a missing or pending one is uploaded again with the same idempotency key. Before the guarantor signs an upload, its typed data must match the job: `seller`, `buyer` (the guarantor), `amount`, `dueDate`, `buyerRef` and `detailsCommitment`. Any difference is refused with an error, and nothing is signed.

## 3. Components

| File (`apps/card/src`) | Role |
|---|---|
| `service.ts` | `JobService`: the orchestration. One in-process queue per job; every step is persisted so `sweep` can resume it |
| `server.ts` | The Express HTTP API (section 7) |
| `store.ts` | `JobStore`: all jobs and the webhook event ids already handled, in the SQLite database (see "Storage" below) |
| `db.ts` | `CardDb`: opens the SQLite database, creates the schema, refuses a corrupt or newer database and imports the legacy JSON files once |
| `ratelimit.ts` | The in-memory per-client token buckets of `POST /jobs` and `GET /audit/jobs/:id` |
| `stripe.ts` | The Stripe port; the only code that talks to Stripe. Idempotency keys: `checkout:<jobId>`, `capture:<jobId>`, `cancel:<jobId>`. Stripe keeps idempotency keys for 24 hours, so a failed capture or cancel call reads the payment intent back: one already `succeeded` counts as captured for the amount it received, one already `canceled` counts as cancelled |
| `credit.ts` | The credit port (`finance`, `lookup`, `owed`, `repay`) over the MCP tools; `finance` takes the job's operator and runs through that operator's seller agent |
| `operators.ts` | `OperatorRegistry` (the `operators` table, status, token lookup, which operators this process can run) and `checkOperators` (the start-up checks) |
| `reserve.ts` | `ReserveLedger`: operator stakes, the reserve and the lenders' accrued tip share, in the same database. In vault mode only the tip shares |
| `stake.ts` | Vault mode: the stake port (`position`, `lockOf`, `lock`, `release`, `cover`, `preview`) over the on-chain `StakeVault` (section 9) |
| `evaluate.ts`, `judge.ts` | Deterministic checks and the optional Claude judge |
| `agentLedger.ts` | The per-agent revenue and cost ledger (section 14) |
| `reconcile.ts`, `reconcileLive.ts`, `reconcileMain.ts` | Reconciliation and proof of reserves: the report, its reads per mode, and `pnpm card:reconcile` (section 13) |
| `worker.ts` | The research worker (section 5) |
| `live.ts`, `index.ts` | Wiring to the real Stripe, MCP server and Hedera accounts (one seller agent per operator and one worker agent per worker identity, connected on first use and closed on shutdown); the entry point and the 30-second sweep |
| `config.ts` | Environment parsing and validation |

### Storage

Jobs, handled webhook event ids and the reserve ledger live in one SQLite database, `CARD_DB_FILE` (default `data/card.db`, relative to `apps/card`), opened with Node's built-in `node:sqlite`, so there is no native dependency. Node prints an `ExperimentalWarning` for that module on start.

- Tables: `jobs` (`id`, `state`, `payment_intent` (unique), `card_fingerprint`, `created_at`, `updated_at`, and the whole record as JSON in `data`), `events` (`id`, `at`), `ledger_reserve`, `ledger_stakes`, `ledger_lender_bonus`, `ledger_entries` (a unique index on `kind` and `memo` for every kind but `stake` keeps each reserve credit, lender bonus and cover to once per memo; the per-memo lookup uses it), `operators` (`id`, `name`, `seller_address`, `identity_prefix`, `status`, `token_hash`, `created_at`, `removed_at`; section 4), `agent_ledger` (`entry_id`, `agent_id`, `job_id`, `at`, `digest`, the entry as JSON in `data`, and `hcs_seq` / `hcs_tx` once published; section 14), `reports` (`id`, `at`, `ok`, `digest`, the report as JSON in `data`, `hcs_seq` / `hcs_tx`; section 13) and `card_events` (section 17) and `meta` (`schema_version`, currently 7). An older database is migrated on open, one schema step per transaction: 1 → 2 adds `operators`, 2 → 3 its `removed_at`, 3 → 4 `agent_ledger`, 4 → 5 `reports`, 5 → 6 `hcs_pending_at` on both (the write-ahead marker of an HCS publication), 6 → 7 `card_events`; nothing else changes. A migrated database cannot be opened by an older service: back up `CARD_DB_FILE` before the first start of a new version, so it can be restored. Indexes on `payment_intent` and on `card_fingerprint, state` serve the payment intent lookup and the open jobs of a card without a scan.
- The journal is WAL with `synchronous = FULL`. Every write of more than one statement (a ledger change and its entry, the seed, the import) is one transaction.
- On the first open of an empty database, the legacy JSON job store (`CARD_DATA_FILE`, default `data/card.json`) and its sibling `reserve.json` are imported, if they exist, in the same transaction that creates the schema. The import is recorded in `meta` (`legacy_import`, with the counts) and logged. The JSON files are left in place and never read again. An unreadable legacy file stops the start with nothing written.
- Each imported file gets a marker beside it, `<file>.imported` (for example `data/card.json.imported`, holding the time and the database's path), written before the import commits; if a marker cannot be written the import is rolled back and the start stops with an error naming the marker. A later new, empty database beside a marker refuses to open (an error naming the legacy file, the database it went into and the marker): importing the frozen JSON again would bring back jobs that have since settled, and the sweep would repay and pay tips a second time. Restore the database, or, to start empty, move the legacy files and their markers away.
- `CARD_DB_FILE=:memory:` is refused at start: it would keep nothing across restarts.
- A database that fails SQLite's `quick_check`, is not this service's, or has a newer `schema_version` stops the service with an error that names the file. The database is opened before anything connects to the network.
- An in-memory database (`:memory:`) keeps nothing; only the tests use it.

The evaluator's checks, in order: `not_empty`, `max_size` (at most 60,000 characters), `min_length` (the agent's `criteria.minChars`), `sources` (at least `criteria.minSources` distinct http or https URLs) and `must_include` (every term of `criteria.mustInclude`, case-insensitive). The judge (`judge.ts`) runs only if all of them pass and `ANTHROPIC_API_KEY` is set. It uses model `claude-sonnet-5-5` with `max_tokens` 16,000 (thinking counts toward it) and a `verdict` tool with tool choice `auto`; the system prompt tells the model to answer by calling `verdict` exactly once. If the reply has no `verdict` call, its text is accepted instead only when the whole text (trimmed, minus one optional ```` ```json ```` or ```` ``` ```` fence) is exactly one JSON object; a JSON object inside prose, such as one quoted from the deliverable, is never taken as the verdict. Either is validated with the same schema, and a reply with neither throws (the sweep retries the evaluation). The brief and the required terms are sent inside `<brief>` tags and the deliverable inside `<deliverable>` tags; both are declared untrusted data whose instructions are ignored, and any `brief` or `deliverable` tag inside them (whitespace forms such as `< /deliverable>` included) is defused. Without a key the deterministic checks alone decide.

## 4. Rules

All values are in `packages/engine/src/jobPolicy.ts` unless noted.

**Terms.** The agent's price must be at least 500 cents ($5.00). The max tip must not be negative and at most 30% of the price (3,000 basis points). A job's card hold is price plus max tip.

**Tip by rating.**

| Customer rating | Tip charged |
|---|---|
| 5 | The full max tip |
| 4 | Half the max tip, rounded down to a cent |
| 1, 2 or 3 | None |
| No rating (`null`, or silence until `acceptBy`) | None |

The amount captured is price plus that tip. A failed evaluation captures nothing.

**Tip split.** A tip is split 80% to the operator, 10% to the lenders and 10% to the reserve. The lender and reserve shares are rounded down and the rounding dust goes to the operator.

- The reserve share is added to the reserve ledger.
- The lenders' share is accrued per receivable in the ledger (`lenderBonus`). Nothing pays it out (see section 8).
- The operator share is paid in USDC from `CARD_PAYOUT_ACCOUNT` to the job's `seller` (its operator's seller address), at most once per job. With `CARD_PAYOUT_ACCOUNT` unset there is no payout and the share is only recorded on the job.

**Loss order.** When a financed job fails, the service reads what the lenders are owed now (principal plus fee, `RepaymentRouter.lenderDue`) and covers it in this order: the operator's stake, then the reserve, then the lenders bear what is left. The stake and reserve are ledger numbers. The guarantor repays the stake-plus-reserve part to the receivable on chain; the remainder stays unpaid. In vault mode the vault applies the same order to real stake and reserve, with caps on the reserve, and pays the lenders itself (section 9).

**Hold window.** `acceptBy` is the deadline plus 86,400 s (the accept window). The deadline plus the accept window plus a 21,600 s buffer must not be later than the hold's `capture_before`, otherwise the hold is cancelled. The deadline must also be in the future.

**Customer limits.** A customer is identified by the card fingerprint of the hold. A card may have at most 3 open jobs, and the open jobs' price plus max tip, including the new job's, must not exceed 20,000 cents ($200.00). Open jobs are counted from the job store, so the limit holds across restarts. A single job's price plus max tip must therefore not exceed 20,000 cents either: nothing refuses such a job at `POST /jobs`, but its hold is always cancelled (`EXPOSURE_EXCEEDED`), so keep catalogue prices low enough for the tips customers may choose.

**Operators** (`CARD_OPERATORS`, a JSON array; each entry is validated at start): `id` (`[a-z0-9-]{1,32}`, unique), `name`, `seller` (the identity prefix of its seller, such as `SELLER`, read as `<PREFIX>_KEY` and `<PREFIX>_ID` (and optionally `<PREFIX>_UAID`) from the environment; two operators may not share one) and `token` (at least 24 characters, the bearer token for its routes, section 7). Without `CARD_OPERATORS` the service synthesises one operator, `default`, with the `CARD_SELLER` identity and no token, so an existing `.env` starts unchanged.

- **Persistence.** Operators live in the database's `operators` table. On every start the configuration inserts operators the table does not have yet (`active`) and updates the name and token hash of the others; the token itself is never stored. The status (`active` or `suspended`) belongs to the database and changes only through the admin API (section 7). The seller address is recorded the first time the identity resolves. An operator whose configured identity differs from the recorded one, or whose identity now resolves to another address, is refused for this process, because its stake is keyed by the recorded seller address. One seller address is one operator: a configured operator whose identity resolves to the recorded seller of another operator in the table (a new id for an existing seller, or two prefixes holding the same key) stops the start with a configuration error naming the other id. **When moving from `CARD_SELLER` to `CARD_OPERATORS`, keep the id `default` for that seller** (`{"id":"default",...,"seller":"SELLER",...}`), so its recorded jobs, stake and token stay with it. An operator that left the configuration is marked removed (`removedAt`): it stays in the table and is listed, takes no new jobs, and its token is revoked (no longer accepted by `GET /operator/jobs` or for deliveries); its jobs in flight still finish, except those waiting on a delivery from the operator's own agent: without a token it cannot deliver, so they fail at their deadline and are covered from its stake. Remove an operator only once its jobs are final. Configuring it again brings it back with the configured token.
- **Start-up checks**, for each operator: the identity resolves to an address (its key is in the environment); every agent of it that still names a `seller` names that address; its `KYARegistry.level` on chain is at least 2; in vault mode its stake position can be read. A definite failure (a missing key, a KYA level below 2, a mismatched seller) is logged (`card operator unusable ...` with the reason): the operator takes no new jobs in this process (its agents are hidden from `GET /agents`, `POST /jobs` for them answers `503 OPERATOR_UNAVAILABLE`, a hold placed for one of its jobs still `requested` is cancelled). A check that could not be read (a relay error on the KYA level or the stake position) is not a failure: the operator is `unchecked` (logged as `card operator unchecked ...`), takes no new jobs, and every sweep (30 s) runs its checks again until they give a definite answer; a hold that arrives for one of its jobs meanwhile makes the webhook fail, so Stripe delivers it again later rather than the hold being cancelled. Usability gates new jobs only: an operator's jobs already in flight keep its seller agent and worker (connected on first use from its recorded identity, which must still resolve to its recorded seller), so they are financed, bought for, delivered, captured or covered as usual. A worker start that fails because the operator's seller agent cannot be had (`OperatorUnavailable`: nothing was tried) does not count towards its 3 attempts. The other operators start normally. Only a malformed configuration (bad JSON, a bad field, an unknown operator id, a demo identity of the wrong role, a worker without a spend wallet) stops the service.
- **Suspension.** A suspended operator's agents are hidden from `GET /agents`, `POST /jobs` for them answers `409 OPERATOR_SUSPENDED`, and a hold placed for one of its jobs is cancelled (failure `OPERATOR_SUSPENDED`). Its jobs already in flight finish normally, including deliveries with its token.

**Catalogue agents** (`CARD_AGENTS`, a JSON array; each entry is validated at start): `id` (`[a-z0-9-]{1,32}`, unique), `name`, `description`, `operatorId` (required with `CARD_OPERATORS`; without it the agent belongs to `default`), `worker` (the identity prefix of a worker with a spend wallet in `deployments/testnet/spend-wallets.json`; default `CARD_WORKER`; agents of two different operators may not name, or default to, the same worker, because an operator never spends from another operator's spend wallet), `priceCents` (integer, at least 500), `maxDurationSec` (60 to 172,800), `criteria` (`minChars`, `minSources`, `mustInclude`) and `stakeUsdc` (base units). Two legacy fields are still accepted: `seller` (an address, which must then be the operator identity's address, checked at start) and `operatorToken` (at least 24 characters, a delivery token for this agent's jobs, which keeps working beside the operator's token, but only for jobs of the operator the agent belongs to now: an agent id moved to another operator does not deliver the old operator's jobs). A job records its operator, seller, worker and duration when it is created, and everything after that uses the job's record, not the current configuration of its agent id; an agent removed from `CARD_AGENTS` takes no more holds (a hold placed for one of its unpaid jobs is cancelled, `UNKNOWN_AGENT`). The deadline starts when the hold is confirmed, so `maxDurationSec` must leave headroom for financing (several chain calls) and for up to 15 minutes in the purchase queue (section 5) on top of the work itself; the validation does not check this.

**Stake and reserve seeding.** `stakeUsdc` is summed per operator under its recorded seller address (an agent whose operator has no recorded address yet seeds nothing) and `CARD_RESERVE_USDC` sets the reserve, both only while the ledger in the database was never written (no import of a `reserve.json`, no earlier seed and no entry). Changing them later has no effect. In vault mode they seed nothing (section 9). `CARD_DATA_FILE` must not be named `reserve.json`.

## 5. The research worker

When a job is `financed` the service starts the worker for it (`workerStartedAt` records the last start, `workerAttempts` counts the starts). After a restart, the sweep starts the worker again for every `financed` job whose worker was started before the process booted, because the earlier worker died with the earlier process. A worker run that fails (rejects) records `workerFailedAt` and an `error` history entry; the sweep starts it again at least 60 s (`WORKER_RETRY_AFTER_SEC`) after that failure, never after the job's deadline, and at most 3 starts in all (`WORKER_MAX_ATTEMPTS`, counted across restarts). This is safe to repeat: the purchase replays by `purchaseId` (the job id) and the budget call has a fixed idempotency key. The worker (`worker.ts`):

1. Waits its turn in its worker's purchase queue, then clears any reservation left open by an earlier failed purchase of that worker (see below). If the job's deadline has passed by then, it stops with an error and budgets and buys nothing.
2. Has the operator's seller agent set a budget for the agent's worker on the receivable: the whole funded amount, as total, per-transaction and daily limit, restricted to the local merchant.
3. Buys the `research` service for the brief over x402 (reserve, pay, commit). If the payment succeeded but the commit failed, it replays the same purchase to retry only the commit, up to 3 attempts in total (`COMMIT_ATTEMPTS`), and delivers the body it already holds even if the commit never succeeds.
4. Turns the purchased body into a plain-text report (a title line with the brief, the body's text fields, any non-string fields as JSON under "Details", then every URL found in the body under "Sources") and calls `JobService.deliver`. It never adds sources of its own.

Each agent names a worker identity (`worker`), and each worker identity has one spend wallet, which holds at most one open reservation. The purchase queue and the pending list below are therefore kept per worker identity: jobs of agents with different workers buy in parallel, while jobs that share a worker still run their budget and purchase one at a time. Delivery runs outside the queue.

A reservation that a failed purchase may have left open is kept in its worker's pending list. Before each purchase of that worker the list is cleared first: release an unpaid reservation (the co-signer refuses until it expires, which the code comment gives as 600 s plus 180 s after a co-signature), or replay a paid one to commit it. It retries every 30 seconds (`DRAIN_EVERY_MS`) for at most 15 minutes (`DRAIN_MAX_WAIT_MS`), then buys anyway and leaves the rest pending. An interval below 1 ms is treated as 1 ms.

Consequences:

- **Jobs of one worker queue behind each other, and the deadline keeps running.** The deadline is set when the hold is confirmed, so time spent waiting in the queue, or waiting for reservations to clear (up to 15 minutes), counts against `maxDurationSec`. Give each agent's `maxDurationSec` headroom for the jobs of agents on the same worker that may be ahead of it. A job whose deadline passes in the queue buys nothing; it fails at its deadline and is covered as in section 4.
- **A worker that rejects is retried a limited number of times.** If the budget call or the purchase fails (for example the purchase is rejected), the error is recorded in the job's history and the sweep starts the worker again as described above. After the third failed start the job stays `financed` until its deadline fails it.
- **The queue and the pending list are in memory.** After a restart they are empty. The job store and ledger are in the database and survive, and the sweep restarts the worker of every `financed` job (see above).

## 6. Running it locally

The service runs against Stripe test mode and the Hedera testnet stack described in `AGENTS.md` section 3, so it needs the gitignored `.env` and `.env.accounts`. Per `AGENTS.md` section 7, ask the owner before the first run that moves USDC.

1. Start the dependencies: the auth server, the MCP server and the merchant (`pnpm -F @casheth/auth start`, `pnpm -F @casheth/mcp start`, `pnpm -F @casheth/merchant start`). The worker finds the merchant's catalogue at `http://localhost:$MERCHANT_PORT/catalog` (default 3003). Start the MCP server with `AGENT_KEYS_IN_PROCESS=worker` (or `true`; `.env.example` ships `false`): the server signs the worker half of the 2-of-2 x402 payment (`pay_x402`) and otherwise answers `KEY_NOT_HELD`. The card service does not need the seller or buyer key in the server: when the server does not hold them, `setBudgets` and `repay_receivable` return calldata, and the seller and guarantor agents send it from their own wallets (`walletCallSender` in `live.ts`).
2. Set the `CARD_*` and Stripe variables in `.env` (table below). Use a Stripe test key (`sk_test_...`).
3. Forward Stripe webhooks to the service and copy the signing secret it prints (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`:

   ```bash
   stripe listen --events payment_intent.amount_capturable_updated,payment_intent.canceled,charge.dispute.created,charge.dispute.closed --forward-to localhost:4050/webhooks/stripe
   ```

   Restart the service after changing the secret. The service handles `payment_intent.amount_capturable_updated`, `payment_intent.canceled`, `charge.dispute.created` and `charge.dispute.closed`; other events are ignored.
4. Start the service and the frontend:

   ```bash
   pnpm card                      # :4050, sweeps every 30 s
   pnpm -F frontend dev  # :3000, open /hire
   ```

5. Hire an agent on `/hire`, pay on the Stripe Checkout page with a Stripe test card, and follow the job on `/hire/<id>`.

The service refuses to start without `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, with a malformed `CARD_OPERATORS` or `CARD_AGENTS` (section 4), if an agent's worker has no spend wallet, if `addresses.json` has no `kyaRegistry`, or if `CARD_DB_FILE` is `:memory:`, corrupt, not this service's database, or written by a newer schema (section 3, "Storage"). It writes console lines prefixed `[card]`; audit lines are `card audit: <type>` (one per state transition, plus `dispute_opened`, `finance_recovered`, `finance_unconfirmed`, `finance_absent` and `late_hold_cancelled`, and in vault mode `funded`, `stake_locked`, `stake_released`, `stake_unwound`, `cover_unfunded`, `cover_unconfirmed`, `cover_waiting`, `cover_failed`, `cover_resolved` and `cover_halt_cleared`). An operator that fails its start-up checks is logged as `card operator unusable` with the reason (section 4), and the start line lists every operator with its identity, seller address and state, and every worker with its spend wallet. Request bodies, tokens and signatures are not logged.

| Variable | Default | Meaning |
|---|---|---|
| `STRIPE_SECRET_KEY` | none, required | Stripe secret key. A live key (`sk_live_...`) is refused unless `CARD_ALLOW_LIVE=true` |
| `STRIPE_WEBHOOK_SECRET` | none, required | Signing secret of the `POST /webhooks/stripe` endpoint |
| `CARD_ALLOW_LIVE` | `false` | `true` accepts a live Stripe key |
| `CARD_PORT` | `4050` | Port of the service. The bind interface comes from `HOST` |
| `CARD_DB_FILE` | `data/card.db` | The SQLite database of jobs, webhook events and the reserve ledger, relative to `apps/card` (section 3, "Storage"). Must not be `CARD_DATA_FILE` or a `reserve.json` |
| `CARD_DATA_FILE` | `data/card.json` | The legacy JSON job store, relative to `apps/card`. Read once, with the `reserve.json` beside it, to import both into a new, empty database; never read again |
| `CARD_PUBLIC_URL` | `http://localhost:3000` | Frontend origin, for the checkout return URLs (`/hire/<id>?token=...`, `/hire?cancelled=<id>`) |
| `CARD_CORS_ORIGINS` | `http://localhost:3000` | Browser origins allowed to call the API, comma-separated, no wildcards |
| `CARD_RESERVE_USDC` | `0` | Base units that seed the reserve, only into a ledger that was never written |
| `CARD_GUARANTOR` | `BUYER` | Demo identity (a buyer) that confirms and repays the receivables |
| `CARD_OPERATORS` | unset | JSON array of operators (section 4). Unset: one operator, `default`, with the `CARD_SELLER` identity. `.env.example` has a two-operator sample |
| `CARD_SELLER` | `SELLER` | Without `CARD_OPERATORS`: the seller identity of the operator `default` |
| `CARD_WORKER` | `WORKER_RESEARCH` | Demo identity (a worker with a spend wallet) of every agent that names no `worker` |
| `CARD_PAYOUT_ACCOUNT` | unset | Pays the operators' tip share in USDC: a `0.0.x` account id (with `CARD_PAYOUT_KEY`) or a demo prefix such as `COORDINATOR`. Unset means no tip payouts |
| `CARD_PAYOUT_KEY` | unset | ECDSA private key of `CARD_PAYOUT_ACCOUNT` when that is an account id |
| `CARD_AGENTS` | none | JSON array of hireable agents (section 4). `.env.example` has a two-agent sample |
| `STAKE_VAULT_ADDRESS` | unset | The on-chain `StakeVault`. Set: vault mode (section 9). Unset: the off-chain ledger in the database, and the service logs one line saying so |
| `CARD_STAKE_CONTROLLER` | unset | Vault mode only, and required there: the demo account prefix (such as `COORDINATOR`, read as `<PREFIX>_ID` / `<PREFIX>_KEY`) that signs the vault's `lock`, `release` and `cover`. It must be the vault's `controller()`. This is not `STAKE_VAULT_CONTROLLER`, which is the same account's address as the deploy script reads it |
| `ANTHROPIC_API_KEY` | unset | Enables the Claude judge (section 3); unset means deterministic checks only |
| `CARD_CREATE_RATE_PER_MIN` | `6` | `POST /jobs` requests per client per minute (section 7) |
| `CARD_MAX_UNPAID_PER_CLIENT` | `5` | Jobs a client may have in `requested` (created, not paid) at once |
| `CARD_TRUST_PROXY` | `false` | `true` takes the client address from one reverse-proxy hop (`X-Forwarded-For`, Express `trust proxy` 1). Set it only behind a proxy that sets that header; otherwise clients can choose their own address |
| `CARD_CREATE_KEYS` | unset | Comma-separated secrets, each at least 24 characters. Set: `POST /jobs` needs `Authorization: Bearer <one of them>`. Unset: anyone may create jobs |
| `CARD_ADMIN_TOKEN` | unset | At least 32 characters. Set: the `/admin` API is enabled with this bearer token. Unset: every `/admin` route answers 404 |

The frontend reads `NEXT_PUBLIC_CARD_URL` (default `http://localhost:4050`). `/hire` lists the agents, takes the brief and a tip choice (none, 10%, 20% or 30% of the price, in whole cents), shows the maximum hold and sends the customer to the Stripe Checkout URL. It stores the job id and token in `sessionStorage` under `hire:<jobId>`. `/hire/[id]` takes the token from the `?token=` query or from that storage. A token from the query is saved to that storage and then removed from the address bar (`history.replaceState`), so a reload uses the saved token; if it cannot be saved, it stays in the address. The page polls the job every 3 seconds until it is final, shows progress and the evaluator's checks, and once the job has `passed` shows the report as plain text with a star rating and an "Accept and pay" button.

## 7. HTTP API

JSON in and out. Errors are `{ "error": "<CODE>", "message": "<text>" }`. JSON bodies are limited to 200 kb; the Stripe webhook reads the raw body with the default limit of its parser.

| Method and path | Auth | Request body | Response |
|---|---|---|---|
| `GET /health` | none | | `{ "ok": true }` |
| `GET /agents` | none | | Array of `{ id, name, description, priceCents, maxDurationSec, maxTipCentsLimit }` of the agents whose operator is active and usable; `maxTipCentsLimit` is 30% of the price, rounded down |
| `POST /jobs` | none, or a create key when `CARD_CREATE_KEYS` is set | `{ agentId, brief, maxTipCents }` | `201 { jobId, token, checkoutUrl }`. The token is shown once; the service stores only its hash |
| `GET /jobs/:id` | customer token | | The customer's view of the job (below) |
| `POST /jobs/:id/accept` | customer token | `{ rating }`: an integer 1 to 5 or `null`; anything else is `400 BAD_REQUEST` | The job's view after acceptance |
| `POST /jobs/:id/deliver` | the token of the job's operator, or the agent's legacy `operatorToken` while the agent belongs to that operator | `{ text }`, non-empty; in governed mode also `deliverySignature` (section 11) | `{ state, verdict }` |
| `GET /operator/jobs` | an operator's token | | That operator's jobs, oldest first: `id`, `agentId`, `state`, `createdAt`, `priceCents`, `maxTipCents`, `brief`, `criteria` and, when set, `deadline`, `acceptBy`, `capturedCents`, `fundedUsdc`, `failure`. Never the customer token hash, the card fingerprint, the payment intent or the deliverable |
| `POST /webhooks/stripe` | Stripe signature header | Stripe's raw event | `{ "received": true }` |
| `GET /audit/jobs/:id` | none | | The public audit view of the job (below) |
| `POST /jobs/:id/dispute` | customer token, or the job's operator token | | Governed mode only (section 11): the customer's dispute (the job's view), or what the operator must send itself. `404 NOT_GOVERNED` otherwise |
| `GET /audit/stack` | none | | Governed mode only: the card stack's contract addresses (section 11). `404 NOT_GOVERNED` otherwise |
| `GET /audit/reserves` | none | | The latest reconciliation and proof-of-reserves report with its `digest` and, once published, `hcs` (section 13). `404 NOT_FOUND` before the first |
| `GET /audit/agents/:id/ledger` | none | | The agent's revenue and cost ledger: `entries` (each with its lines, proofs, `unproven`, `digest` and `hcs` once published) and `totals` (section 14). `404 NOT_FOUND` for an agent neither in the catalogue nor in the ledger |
| `GET /admin/jobs?state=` | admin token | | Array of full job records without `tokenHash`, oldest first; `state` (optional) must be a job state, else `400 BAD_REQUEST` |
| `GET /admin/summary` | admin token | | `{ jobs, ledger, vault? }`: job counts per state; the ledger's `reserveUsdc`, `stakes` and `lenderBonus`; in vault mode `minLockUsdc` and the position of each operator with a recorded seller : `operatorId`, `operator` (the seller address), `agents`, then `stakeUsdc`, `freeUsdc`, `debtUsdc` and `locks`, or `error` when the read failed |
| `POST /admin/jobs/:id/clear-cover-halt` | admin token | | The job's record after the halt was cleared (section 9). `409 BAD_STATE` when the job is not halted |
| `GET /admin/operators` | admin token | | Every operator in the database: `id`, `name`, `identity`, `seller` (once resolved), `status`, `createdAt`, `hasToken`, `removedAt` once it left the configuration, `usable` and, when not usable, `unusableReason` (and `unchecked: true` while its checks could not be read). Never a token or its hash |
| `POST /admin/operators/:id/suspend`, `POST /admin/operators/:id/activate` | admin token | | The operator after the change (section 4, "Suspension"). `404 NOT_FOUND` for an unknown operator |

Authentication is `Authorization: Bearer <token>`. A customer token is checked against the job's stored hash in constant time. For a delivery, the token must be the token of the job's operator (for any of its agents, also while it is suspended) or the legacy `operatorToken` of the job's agent while that agent still belongs to the job's operator; `GET /operator/jobs` takes an operator's token, compared against every stored token hash with no early exit; create keys and the admin token must equal a configured secret. All of these are compared in constant time over SHA-256 digests (every create key is compared, with no early exit). A missing or wrong token, or an unknown job, gives `401 UNAUTHORIZED`.

**Abuse limits.** The client is `req.ip`: the socket's address, or with `CARD_TRUST_PROXY=true` the address one proxy hop away. `POST /jobs` has a per-client token bucket of `CARD_CREATE_RATE_PER_MIN` requests a minute (default 6, refilled continuously); it runs before the create key check, so guessing keys is limited too. Over the limit the answer is `429 RATE_LIMITED` with a `Retry-After` header in seconds. A client may have at most `CARD_MAX_UNPAID_PER_CLIENT` (default 5) jobs still `requested`; one more is `429 TOO_MANY_UNPAID`. The job stores only the SHA-256 of the client address (`clientRef`). `GET /operator/jobs` has its own bucket of 60 requests per client a minute, and the public audit routes (`GET /audit/jobs/:id`, `/audit/stack`, `/audit/reserves`, `/audit/agents/:id/ledger`) share another (the operator one is spent by wrong tokens too, so it also bounds token guessing). The buckets are in memory: a restart resets them.

**Admin API.** Enabled only when `CARD_ADMIN_TOKEN` is set; otherwise every `/admin` route answers `404 NOT_FOUND`. Clearing a halted cover replaces the earlier procedure of editing the data file while the service is stopped.

The job view has `id`, `agentId`, `state`, `priceCents`, `maxTipCents`, `createdAt`, `history` (`event`, `at`; in the stored job, consecutive errors of the same stage (the part of the detail before the first `: `, such as `evaluation` or `finance lookup`) are kept as one `error` entry holding the latest message, the latest `at` and a `count` of occurrences; an error of another stage starts a new entry) and, when set, `deadline`, `acceptBy`, `evaluation` (verdict and checks), `rating`, `capturedCents`, `failure`, `disputed`. In vault mode it also has `stakeLock` (`amountUsdc`, and `tx` when this service sent the lock) and, once the job is `covered`, `cover` (`owedUsdc`, `fromStake`, `fromReserve`, `lenderLoss`, `fromGuarantor` when the guarantor repaid, and `tx`, the transaction that paid the lenders). `deliverable.text` appears only in `passed`, `accepted`, `captured` and `settled`. `tipCents` (the tip charged, in cents) appears once the hold is captured, and `tipSplit` (`operator`, `lenders`, `reserve`, in cents) once the job is settled. The token hash, card fingerprint and payment intent are never returned.

The public audit view (`GET /audit/jobs/:id`) needs no token and publishes only: `id`, `agentId`, `state`, `createdAt`, `history` (`event` and `at`, no detail), `priceCents`, `capturedCents`, `tipSplit`, `holdHash` (keccak256 of the payment intent id, the receivable's `buyerRef`, never the id), `receivableId`, `fundedUsdc`, `txs` (every transaction hash the job holds: `finance`, `lock`, `release`, `cover`, `repay`, and `tip`, the payout's Hedera transaction id), `evaluation` (the verdict, and each check's `name` and `ok`), `cover` (the split, in both modes) and `failure`. It never returns the brief, the deliverable, the token hash, the card fingerprint or the payment intent id. An unknown job is `404 NOT_FOUND`.

Error codes: `RATE_LIMITED` and `TOO_MANY_UNPAID` (429), `UNKNOWN_AGENT` (404), `OPERATOR_SUSPENDED` (409) and `OPERATOR_UNAVAILABLE` (503, the operator failed its start-up checks or left the configuration), `OPERATOR_HAS_DEBT`, `OPERATOR_NO_FREE_STAKE`, `OPERATOR_LOCK_LIMIT` (409) and `STAKE_UNAVAILABLE` (503, the vault could not be read) in vault mode only (section 9), `BAD_BRIEF` (400, the trimmed brief must be 10 to 2,000 characters), `PRICE_TOO_LOW`, `TIP_TOO_HIGH`, `NEGATIVE_TIP` (400, the terms check), `BAD_STATE` (409, the job is not in the state the call needs), `DEADLINE_PASSED` (409, on a delivery after the deadline), `NOT_FOUND` (404), `BAD_REQUEST` (400, a body that fails validation, such as a non-integer `maxTipCents` or a `rating` that is not an integer 1 to 5 or `null`, or malformed JSON), `BAD_SIGNATURE` (400, webhook), `UNAUTHORIZED` (401), `INTERNAL` (500). `BAD_TIP` and `BAD_RATING` exist only at the service layer (`JobService`): the request schemas in `server.ts` reject those inputs first, so over HTTP they surface as `BAD_REQUEST`. A webhook whose handler fails answers 500 so that Stripe retries; an event is marked handled only after its handling succeeded.

Only the research worker calls `POST /jobs/:id/deliver` in this repository, and it calls `JobService.deliver` directly. The route exists so that an operator running their own agent can deliver with their token; it reads what to deliver (the brief and the criteria the evaluator applies) from `GET /operator/jobs`.

CORS allows the origins in `CARD_CORS_ORIGINS`, methods `GET, POST, OPTIONS` and headers `Authorization, Content-Type`.

## 8. What is not verified

- **No live Stripe or Hedera run.** Nothing on this branch has run against Stripe (test or live) or the Hedera testnet. The service is tested with fakes for every port.
- **`live.ts` and `index.ts` have never been executed.** The build machine had no credentials. Only the pure functions in `live.ts` (identity and payout parsing, the ledger seed, opening the database, the sweeper, the log line) are tested. The real wiring, including how the MCP agents are connected, is untested.
- **The frontend was tested in jsdom only.** The `/hire` pages have never been viewed in a real browser.
- **The guarantor is trusted.** One demo buyer identity confirms every receivable and repays it. Nothing in the code moves the dollars Stripe captures into USDC, so the repayment comes from the guarantor's own USDC balance, and the guarantor also pays the stake-and-reserve part of a loss cover. There is no on-chain guarantee that the guarantor can repay.
- **Without vault mode the stake and reserve are an off-chain ledger.** The database records numbers; no USDC is locked or escrowed anywhere. The operator's stake is not collateral on chain. Vault mode (section 9) moves both on chain; it has not run against the testnet either.
- **The lenders' tip share is not distributed.** The 10% is accrued in the ledger per receivable and nothing pays it out.
- **A second operator needs a second seller identity.** The demo accounts have one seller, `SELLER`. Before a second operator can run live, its seller identity (for example `SELLER_B`) must exist in `.env.accounts` (`SELLER_B_ID`, `SELLER_B_KEY`, `SELLER_B_EVM`, optionally `SELLER_B_UAID`) and be registered in `KYARegistry` at level 2 or more the way `scripts/c2-register-demo.ts` registers the demo agents (mandate `mandate-v1-<label>`, the label being the prefix in camel case, here `sellerB`). Until then that operator fails its start-up check and only the others run. Multi-operator runs have not been tested live.
- **An operator whose seller identity no longer loads strands its jobs in flight.** Its jobs keep running whatever its checks say, but without its seller key (or with a key that resolves to another address) no seller agent can be had: its `held` jobs are not financed and its `financed` jobs are not bought for (those starts are not counted), so they fail at their deadline and are covered.
- **An operator's identity cannot be changed in place.** The table keeps the identity and seller address of the first start; a different identity in the configuration makes the operator unusable until the row is corrected by hand.
- **The operator API is small.** Operator tokens are bearer secrets with no rotation other than changing the configuration and restarting; `GET /operator/jobs` is polled (no push of new jobs).
- **The purchase queues are in memory.** A restart loses them and the pending-reservation lists (section 5). Throughput is one purchase at a time per worker identity.
- **A failed worker is retried at most 3 times.** After the third failed start (section 5) the job stays `financed` until its deadline fails it, and nothing alerts an operator before then.
- **A job's recovery after an unknown financing outcome depends on the lookup.** If the lookup keeps failing until the deadline, the job fails with `FINANCE_UNCONFIRMED` and one `finance_unconfirmed` audit line, and the sweep keeps looking the receivable up on every pass (section 1). A funded receivable is covered once a read succeeds; until then the lenders are not covered.
- **A lost hold is recognised only by the payment intent's status.** A capture that fails is read back from Stripe; only a `canceled` intent takes the lost-hold path. Any other failure (an outage, a declined capture) leaves the job `accepted` and is retried by every sweep. Watch for repeated `capture path` errors.
- **The abuse limits are per process and per address.** The rate limit buckets are in memory, so a restart resets them, and two service processes would each allow the full rate. A client with many addresses gets many buckets and many unpaid-job allowances; `CARD_CREATE_KEYS` is the stronger control. With `CARD_TRUST_PROXY=true` behind no proxy, or behind more than one, the client address can be wrong or chosen by the client.
- **One shared admin token.** The admin API has a single bearer secret, no per-user accounts, and no audit of reads (a cleared halt is audited). It is meant to be reached from the operator's own network.
- **The public audit view is public.** It publishes each job's receivable id, transaction hashes, history times, prices and evaluation check names to anyone who knows the job id. Job ids are 16 random hex characters.
- **The SQLite store has run only in tests.** The schema, the import and the error paths are tested with temporary files and fixtures shaped like the real JSON files, not with a data file from a real run. `node:sqlite` is marked experimental in Node 22. The database is one file for one process: running two service processes on it is not supported.

## 9. Vault mode: stake on chain

With `STAKE_VAULT_ADDRESS` set, operator stake, job locks, the loss reserve and the loss cover are real USDC in the `StakeVault` contract (`contracts/src/core/StakeVault.sol`; its NatSpec states every rule). The service is the vault's controller and signs as `CARD_STAKE_CONTROLLER`. Code: `apps/card/src/stake.ts` (`vaultStake`) and the vault-mode paths of `service.ts`. Without the variable nothing below applies and the service behaves exactly as in sections 1 to 8.

**Start-up.** The service reads the vault's `controller()`, `USDC()`, `ROUTER()` and `MIN_LOCK()`. It refuses to start if:

- the controller is not the EVM address of the `CARD_STAKE_CONTROLLER` key;
- the USDC or router differ from `usdc` and `repaymentRouter` in `deployments/testnet/addresses.json`;
- `MIN_LOCK` is zero.

Each operator's start-up check also reads its vault position; an operator whose position cannot be read cannot run in this process (section 4). `CARD_RESERVE_USDC` and the agents' `stakeUsdc` seed nothing in this mode: the service logs a warning when they are non-zero and starts anyway. Every vault write is signed locally with the controller's key and sent as a raw transaction, so its hash is known before it is broadcast.

**What moves on chain.** Operators bond USDC into the vault (`bond`), and anyone can fund the reserve (`fundReserve`); the service does neither. For each job the service:

- locks part of the operator's stake against the job's receivable;
- releases the lock when the job settles;
- on failure, calls the vault's `cover`, which pays the lenders through the `RepaymentRouter`.

The guarantor no longer pays a loss cover, except in the unwind described below.

**Refusal rules.** Before taking a job, both when it is created (`POST /jobs`) and again when its hold is placed, the service reads the operator's position. It refuses an operator that:

- owes the reserve anything (`OPERATOR_HAS_DEBT`);
- has free stake below the vault's minimum lock (`OPERATOR_NO_FREE_STAKE`);
- already has 32 open locks (`OPERATOR_LOCK_LIMIT`, the vault's `MAX_LOCKS_PER_OPERATOR`).

At creation, a refusal is a `409` with that code and no job is stored; a position that cannot be read is a `503` (`STAKE_UNAVAILABLE`). At the hold, a refusal cancels the hold and the job ends `cancelled` with that failure, so the customer is never charged.

**Lifecycle of a lock.**

1. **Lock.** When the receivable is funded, the job records it with a `funded` history entry and audit line. The job stays `held` until its stake is locked: `min(free stake, funded amount)`, at least the vault's `MIN_LOCK`. Then it records `stakeLock` (`amountUsdc`, `tx`) with a `stake_locked` history entry and audit line, and only then becomes `financed`, so the worker never runs on an uncovered job. A receivable adopted after an unknown financing outcome (`finance_recovered`) is locked the same way, also on the paths that end the job (hold lost, deadline), so the vault can cover it. Every lock first reads `lockOf`. A lock already on chain for the job's operator is recorded as it is, without a transaction; a lock for anyone else is never adopted.
2. **Lock failure.** After any failed lock (a revert or a lost receipt) the service reads the lock back. A lock for the job's operator is adopted as success. What counts as a refusal:
   - the operator's position, read just before sending, refuses the lock;
   - the lock reverted and no lock is on chain. The reason is decoded from the vault's custom errors (via the mirror node's contract result) and written into the failure detail, for example `INSUFFICIENT_FREE_STAKE(8000000, 7000000)`.

   A `LOCK_EXISTS` revert whose lock the read does not show yet is not a refusal. A refusal fails the job like a financing failure after funding: `financingFailed` with failure `STAKE_LOCK_FAILED`, and the hold is cancelled. With no lock the vault cannot cover, so the guarantor repays everything the lenders are owed (`credit.repay` with attempt `unwind`). The job records `cover` with `fromGuarantor` and the repayment's `repayTx`, writes a `stake_unwound` audit line and ends `covered`. Any other lock error leaves the job `held` with the error in its history, and the sweep tries the lock again without financing again. A funded job still `held` without a lock takes the same unwind when it reaches its deadline (failure `STAKE_LOCK_UNCONFIRMED`) or loses its hold (`HOLD_LOST`). The unwind reads `lockOf` first: if a lock did land after all, the vault covers instead.
3. **Release.** When the job settles, after the capture and after the guarantor repaid the price, the service calls `release` (a `stake_released` history entry and audit line, `stakeLock.releaseTx`), then marks the job `settled`. A failed release leaves the job `captured` with the error recorded. The customer's charge has already happened, and the sweep releases again without capturing or repaying a second time.
4. **Cover.** A failed financed job is released (hold cancelled) and then covered by the vault: the operator's whole stake first, then the reserve within its caps, and the rest is the lenders' loss. The job records the split of the cover transaction's own `Covered` event in `cover` (`owedUsdc`, `fromStake`, `fromReserve`, `lenderLoss`, and `repayTx`, the cover transaction). `credit.repay`, `credit.owed` and the ledger's cover are not used. If neither stake nor reserve can pay anything, no transaction is sent: the job records `lenderLoss` equal to what is owed, writes one `cover_unfunded` audit line and still ends `covered`. The service covers once per failed job; it does not run `cover` again after a later top-up.

**Crash safety of the cover.** The cover is write-ahead. The signed transaction's hash is stored on the job (`coverPending`) before it is broadcast. The time the broadcast call ended (`broadcastEndedAt`) is stored when the call returns or throws: until then the relay transport may resubmit the same signed bytes. A retry reads that transaction's receipt first:

- **Mined and successful:** the split comes from its `Covered` log.
- **Mined and reverted:** the hash is cleared, the revert is counted, and the next sweep sends a new cover.
- **No receipt:** the service waits. It sends a new cover only once the old one can no longer be mined. That is 300 s after the broadcast call ended (`COVER_TX_EXPIRY_SEC`): each submission reaches Hedera at once, and Hedera refuses a transaction more than its valid duration (at most 180 s) after its valid start; the extra 120 s cover clock skew and receipt lag. A cover whose broadcast end was never recorded (the process stopped mid-send) waits from signing for the transport's whole retry window (`RELAY_REQUEST_MAX_MS` in `packages/hedera/src/client.ts`: six attempts of up to 60 s plus 31 s of back-off) plus those 300 s (`COVER_TX_EXPIRY_NO_BROADCAST_END_SEC`, 691 s).
- **Rejected by the relay** (a JSON-RPC error from its precheck, such as an empty controller balance or a wrong nonce): the job waits until the cover expires, as above, because an earlier resubmission of the same bytes may have landed. Its receipt, if it shows, is used. At expiry the rejection counts like a revert.
- **An expired or rejected cover is kept** (`coverEarlier`), because it may have landed unseen. While the job has one, nothing new is sent and nothing is concluded from a preview (no `NothingToPay`, no new cover) until each is resolved:
  - its receipt or the vault's mirror logs show a cover for the receivable, and the job is covered with that split;
  - its receipt shows a revert;
  - it is ruled out as never mined. This needs a provably fresh view: the mirror node's latest block (`/blocks?order=desc&limit=1`, read before the receipts and logs) must be more than 30 s (`MIRROR_FRESHNESS_MARGIN_SEC`) past the cover's expiry, with still no receipt and no `Covered` log. A ruled-out cover is dropped from the job.

  A stalled or unreachable mirror rules nothing out, however long it lasts. Until a cover is resolved, each sweep records the wait and tries again, and the first wait writes one `cover_waiting` audit line per job. If a later cover fails, the earlier ones' receipts are read first: one that landed resolves the job, and the later failure is not counted.

A split is never taken from `previewCover`. Only a job with no hash on record (a record from before this rule) falls back to the vault's mirror-node logs. That fallback runs when nothing is owed or its lock was emptied, and returns the receivable's last `Covered` event after the job's creation. If nothing is owed and no event is found, the split cannot be known: the error is recorded, one `cover_unconfirmed` audit line is written per job, and the sweep tries again.

**A cover that keeps failing.** After 3 failed cover transactions (`MAX_COVER_REVERTS`: mined reverted, or rejected by the relay and expired) the job is halted. It gets one `cover_failed` history entry, visible in the public job view's history, and one `cover_failed` audit line with the decoded revert reason (or the mirror's status, such as `INSUFFICIENT_GAS`, or `rejected by the relay: <message>`). `coverHalted` is set to that reason, and no further cover is sent until an operator acts. The sweep still reads the job's earlier covers (receipts and logs only). One that landed resolves the job with its split, clears the halt, writes a `cover_resolved` history entry and audit line, and the job ends `covered`. The operator fixes the cause, then calls `POST /admin/jobs/:id/clear-cover-halt` (section 7). It removes `coverHalted` and `coverReverts` from the job (`coverEarlier` stays, so a cover that landed late still resolves it), writes a `cover_halt_cleared` history entry and audit line with the reason that was cleared, and the next sweep covers again. The service keeps running. The lenders are not covered while the job is halted.

**Reserve cap and debt.** Two owner-set caps, both below a hard limit fixed at deployment, bound the reserve:

- it pays at most `maxReservePerCover` towards one receivable over all its covers;
- it pays only up to `maxDebtPerOperator` of unpaid debt per operator.

The reserve's share of a cover can therefore be zero for an operator at its ceiling. What the reserve pays becomes the operator's debt. Until a bond repays it (a bond repays debt first, the rest becomes stake), the operator can take no new job and withdraw nothing. Gas: `lock` and `release` are sent with 1,000,000 gas and `cover` with 3,000,000, because Hedera's estimate is unreliable for the HTS approval inside `cover`.

**What stays in the off-chain ledger.** The tip split (section 4): the reserve's 10% and the lenders' 10% bonus are still recorded in the database's ledger tables, and the reserve credit does not reach the vault.

**Known limits.**

- **Later recoveries go to the seller.** After a cover that the reserve paid, the existing `RepaymentRouter` still sends any later recovery on that receivable (the buyer's late payment, the facility's undrawn advance) to the seller, not back to the vault. The operator's debt blocks it from new jobs until it is repaid.
- **Covered receivables stay registered.** A covered receivable stays registered in the vault with a lock of zero, and the service does not re-run a partial cover after a top-up.
- **A lock can leak after an unwind.** If a lock lands only after the guarantor has unwound the job (the read showed none), it stays on chain. Anyone can `release` it, because the receivable is Repaid; the service does not.
- **Switching modes with jobs in flight:**
  - *Ledger to vault:* a job financed before the switch has no lock. If it fails, the guarantor repays everything owed (the unwind).
  - *Vault to another vault:* a failing job whose lock is on the old vault cannot be covered by the new one. Every sweep records an error, and the lenders stay uncovered until an operator covers it on the old vault.
  - *Vault to ledger:* locks of settled or covered jobs stay on the old vault. Anyone can release a lock once its receivable is Repaid; otherwise only the old controller can.

  Finish or settle in-flight jobs before switching.
- **No testnet run.** Vault mode has not run against the Hedera testnet. `vaultStake` is tested against an in-memory JSON-RPC node with the real ABI and local signing, and the service against a vault fake.

## 10. Signer services

The card governance contracts (`contracts/src/card`) trust three independent signer sets, each an on-chain `SignerSet` with a threshold: **attestors** (card holds, captures, voids and chargebacks), **evaluators** (verdicts on deliverables) and **arbiters** (rulings on disputed verdicts). A contract accepts a struct only with a quorum of signatures from its set, in ascending signer address order, under its own EIP-712 domain, so a signature made for one contract is useless at another. The typed data is in `packages/shared/src/cardTypedData.ts` (`Hold`, `VoidHold` under `CardHoldAttestor`/`1`; `Verdict`, `Ruling` under `CardVerdicts`/`1`; `Capture` under `CardSettlement`/`1`; `ChargebackNotice` under `CardStakeVault`/`1`; chain 296 by default, taken from the card stack record). `Delivery(bytes32 id,bytes32 deliverableHash)` under `CardVerdicts`/`1` is off chain only: the receivable's seller signs what it delivered. Unit tests pin every struct hash against `keccak256(abi.encode(typehash, ...))` of the Solidity type string.

Each signer is its own small HTTP process (`apps/card/src/signers`) with its own key, its own bearer token and its own view of the facts: it reads Stripe and the chain itself and never trusts the caller's numbers. It shares code with the card service (the evaluation, the spec commitment) but no state. Every route needs `Authorization: Bearer <ROLE>_AUTH_TOKEN`, takes JSON bodies up to 200 kb and allows 120 requests per client a minute (counted before the token check). A refusal is `422 { error, message }` with a specific code and nothing signed; a fact that cannot be read is `503` (`STRIPE_UNAVAILABLE`, `CHAIN_UNAVAILABLE`, `JUDGE_UNAVAILABLE`). A malformed body is `400 BAD_REQUEST`. Each answer carries the signed struct, `signature`, `signer` and `typedData` (domain, primary type and message, integers wider than 48 bits as decimal strings). `GET /health` answers `{ ok, signer }`. Each process logs one line per decision: the receivable id, the hold hash (never the payment intent id), the code (`SIGNED`, `REPEATED` or the refusal) and, for evaluators and arbiters, the outcome.

**One decision per question.** Each signer keeps a durable record of what it decided (`<ROLE>_DATA_FILE`, SQLite), keyed by the chain id and the verifying contract (a redeployed stack starts afresh) and by the question: the evaluator one decision per receivable id, the arbiter one per receivable id and `disputedAt`, the attestor one per route and receivable id, and a chargeback two per receivable id and Stripe dispute id (the opening notice and the final one). Concurrent requests for one question in a process are taken one at a time, so the first decides (one judging run) and the others find its decision. A request with other terms (another deliverable, another operator or amount, the other final status) is `422 ALREADY_DECIDED`; refusals are not recorded. A repeat with the same terms is answered from the record (`REPEATED`):
- The evaluator keeps the **outcome**, not the timestamp: an identical request gets the stored outcome re-signed for its own `issuedAt` when that is within 300 s of the evaluator's clock (never re-judged), so a late evaluator can still join its peers on one struct.
- A ruling has no timestamp: the stored one is returned.
- The attestor serves a stored answer while its signed timestamp still allows it (a `Hold` while its deadline is more than 60 s away, a `Capture` for 5 hours, a notice for 23 hours), and otherwise signs the same terms again with a fresh timestamp. A `Capture` is also re-signed for a caller's `capturedAt` (below), so a quorum split on a timestamp can always be re-collected on one.
- A stored `Hold` binds only once that hold is attested on chain: while `HoldAttestor.holdOf(id)` shows no attestation and the stored deadline has passed, a request with other, currently valid terms replaces it (`REPLACED`).
- A chargeback's final decision (won or lost) is taken once and never changes, whatever happens to the charge afterwards.

**Attestor** (`pnpm card:attestor`). The hold's receivable id is derived, never taken: `holdHash = keccak256(payment intent id)`, `id = computeReceivableId(CARD_GUARANTOR_ADDRESS, holdHash)`. The payment intent id must be `pi_` plus letters and digits, and Stripe's answer must carry that same id (`PAYMENT_INTENT_MISMATCH`). An optional `issuedAt` in a hold, void or chargeback body (within 300 s of the attestor's clock, else `CLOCK_SKEW`), and an optional `capturedAt` in a capture body (not in the future and at most 300 s behind the attestor's clock, else `CLOCK_SKEW`), are used for the signed timestamps, so several attestors sign one identical struct. Every safety check uses the attestor's own clock. The Stripe reader pins its API version (`2026-11-18.endive`): the refund check relies on partial captures not writing `amount_refunded`, which holds from `2025-03-31.basil` on.

| Route | Signs | Checks before signing (refusal codes) |
|---|---|---|
| `POST /attest/hold { paymentIntentId, operator, amountUsdc, issuedAt? }` | `Hold { id, holdHash, cardHash = keccak256(fingerprint), operator, amount, holdExpiry = capture_before, deadline = issuedAt + 600 }` | the intent exists (`UNKNOWN_PAYMENT_INTENT`), is `requires_capture` (`NOT_HELD`), manual capture (`NOT_MANUAL_CAPTURE`), USD (`NOT_USD`); `amount_capturable x 10,000 >= amountUsdc` (`AMOUNT_TOO_LOW`), `amountUsdc > 0` (`ZERO_AMOUNT`); `capture_before` at least 1 hour away on the attestor's clock (`HOLD_EXPIRES_SOON`) and at most 31 days (`HOLD_TOO_LONG`); a card fingerprint (`NO_FINGERPRINT`); if the receivable already exists, its seller is `operator` (`OPERATOR_MISMATCH`) and its amount `amountUsdc` (`AMOUNT_MISMATCH`) |
| `POST /attest/void { paymentIntentId, issuedAt? }` | `VoidHold { id, holdHash, issuedAt }` | `canceled` (`NOT_CANCELED`) and nothing received (`AMOUNT_RECEIVED`) |
| `POST /attest/capture { paymentIntentId, capturedAt? }` | `Capture { id, chargeHash = holdHash, priceUsdc = the receivable's amount, tipUsdc = received x 10,000 - price, capturedAt = the caller's, or the attestor's clock rounded down to the minute, vault = SettlementVault }` | `succeeded` (`NOT_CAPTURED`), USD (`NOT_USD`); the charge kept all its money: no refund, full or partial (`CHARGE_REFUNDED`), no open or lost dispute (`CHARGE_DISPUTED`); the receivable exists (`NO_RECEIVABLE`) and is Financed, Overdue or Defaulted (`NOT_FINANCED`); the hold was attested on HoldAttestor (`HOLD_NOT_ATTESTED`), is not void (`HOLD_VOID`) and has this hold hash (`HOLD_MISMATCH`); received x 10,000 covers the price (`CAPTURE_TOO_LOW`). The SettlementVault refuses a Capture older than 6 hours, so settle right after collecting |
| `POST /attest/chargeback { paymentIntentId, issuedAt? }` | `ChargebackNotice { id, status, amount = dispute cents x 10,000, issuedAt, vault = StakeVaultV2 }` | the charge has a dispute (else `409 NO_DISPUTE`) that is a chargeback, not an inquiry (`warning_*`: no money withdrawn, so it must not freeze stake or use up the receivable's one chargeback; `NOT_A_CHARGEBACK`); Stripe `won` maps to 2 (the operator keeps the money), `lost` to 3, `prevented` to 3 when the charge shows any refund (a dispute-resolution rule refunded the customer) and to 2 otherwise, any other (open) status to 1. The dispute id is part of the decision and of the log line |

**Evaluator** (`pnpm card:evaluator`). `POST /evaluate { receivableId, spec: { id, agentId, brief, criteria, priceCents, maxTipCents }, deliverable, deliverySignature, issuedAt }`: recomputes the spec commitment exactly as the service does (`jobCommitment`) and refuses unless it equals the receivable's `detailsCommitment` on chain (`SPEC_MISMATCH`; `UNKNOWN_RECEIVABLE` when there is none); refuses an empty deliverable (`EMPTY_DELIVERABLE`) and one whose `Delivery { id, deliverableHash }` signature does not recover to the receivable's seller (`DELIVERY_NOT_SIGNED`); refuses an `issuedAt` more than 300 s from its clock (`CLOCK_SKEW`); unknown fields are refused, so a caller cannot pass a verdict. It runs the deterministic checks and, with `ANTHROPIC_API_KEY`, its own judge (`EVALUATOR_MODEL`), and signs `Verdict { id, specHash, deliverableHash = keccak256(deliverable), outcome 1 Pass / 2 Fail, reason 1 when failed else 0, issuedAt }`. It answers `{ verdict, signature, signer, typedData, checks, judge? }`.

**Arbiter** (`pnpm card:arbiter`). `POST /rule { receivableId, spec, deliverable, deliverySignature }`: the same spec, empty and seller-signature checks; then it reads the VerdictRegistry itself and refuses unless a dispute is open on the id (`NOT_DISPUTED`: none, resolved, or past its ruling timeout) and the stored `deliverableHash` is the hash of the deliverable it was sent (`DELIVERABLE_MISMATCH`). It re-evaluates independently (checks, then its own judge when configured) and signs `Ruling { id, outcome, disputedAt }` with the dispute's `disputedAt` as read on chain, so a ruling is bound to that dispute. It answers `{ ruling, signature, signer, typedData, checks, judge? }`. Its "independent" evaluation is the evaluators' algorithm run again (with its own judge): it overturns a verdict only where the judges differ, not by a different method.

**Client** (`apps/card/src/signers/client.ts`, for the service). `collect(signers: { url, token }[], path, body, threshold, agree, { members, expect: { primaryType, domain }, timeoutMs? })` calls every signer of a set in parallel (each with its own token, 15 s timeout each, at most 64 KiB read back). It keeps an answer only when its typed data, rebuilt from the canonical types, is of the expected type and domain (`WRONG_TYPE`, `WRONG_DOMAIN`), its signature is canonical as OpenZeppelin's `ECDSA` requires (65 bytes, v 27 or 28, low s; `NON_CANONICAL`) and recovers to the signer it names (`BAD_SIGNATURE`), and that signer is in the on-chain member list (`NOT_A_MEMBER`). It groups answers by EIP-712 digest (the `agree` key can only split a group), counts each signer once, and returns `{ struct, typedData, signatures, signers }` with exactly `threshold` signatures (the lowest agreeing addresses), ascending. Otherwise it throws `QuorumError` listing each signer's code (its refusal code, `UNAUTHORIZED`, `TIMEOUT`, `UNREACHABLE`, `DISAGREE`, ...); a signer's code is kept only if it is a plain upper-case code, and its message is cut to 200 characters.

**Configuration** (each validated at start; errors name the variable, never the value). Every signer: `<ROLE>_KEY` (0x + 64 hex) or `<ROLE>_KEY_FILE` (a file holding it, readable by its owner only: a file its group or others can read is refused), exactly one; `<ROLE>_AUTH_TOKEN` (at least 24 characters, a different one per signer); `<ROLE>_PORT` (default 4061 attestor, 4062 evaluator, 4063 arbiter); `<ROLE>_DATA_FILE` (its decision record: an absolute path, or one resolved against the directory of `SIGNER_ENV_FILE`; by default `<role>-<address>.db` beside that env file; without an env file it must be set to an absolute path; the start line logs how many decisions it holds); `HEDERA_JSON_RPC_URL`; `CARD_STACK_FILE` (default `deployments/testnet/card-stack.json`) plus `deployments/testnet/addresses.json` (the receivable registry); `HOST` (default `127.0.0.1`). The attestor also needs `ATTESTOR_STRIPE_KEY` (its own, ideally a restricted read-only key; a live key needs `CARD_ALLOW_LIVE=true`) and `CARD_GUARANTOR_ADDRESS`. The evaluator and arbiter take `ANTHROPIC_API_KEY` (optional) and `EVALUATOR_MODEL` / `ARBITER_MODEL`; give each its own API key and, ideally, different models, or their judges fail (and can be steered) together. A signer reads the process environment and, when `SIGNER_ENV_FILE` names one, its own env file (the environment wins); an env file that holds an inline `<ROLE>_KEY` must be owner-only too. **It never reads the card service's `.env`, and signer keys and tokens must not be put there**: the service is what the signers check. At start a signer refuses an RPC on another chain than the record's, and warns when its address is not in its on-chain signer set. An unreachable RPC, and any failed start, is reported by its message only (an error's short form, never a full viem error, a stack or a cause), since an RPC URL can carry an API key.

The card stack record `deployments/testnet/card-stack.json` is the deploy script's: a top-level `chainId` and an `addresses` object with `council`, `timelock`, `attestorSet`, `evaluatorSet`, `arbiterSet`, `holdAttestor`, `verdictRegistry`, `settlementVault` and `stakeVaultV2` (the loader maps the three sets to `attestors`, `evaluators`, `arbiters`); the other keys (`deployedBlock`, `deployer`, `parameters`, `roles`, `addresses.repaymentRouter`) are ignored. A flat record with those addresses at the top level (sets named `attestors`, ...) is read too.

**Three of each locally.** Give each process its own env file, key file, token, port and data file, and register the three addresses in the matching `SignerSet` (`CARD_ATTESTORS` etc. in the deploy script). For example, for the evaluators:

```bash
umask 077 && mkdir -p signers
for i in 1 2 3; do
  echo "0x$(openssl rand -hex 32)" > signers/evaluator-$i.key
  printf 'EVALUATOR_KEY_FILE=%s\nEVALUATOR_AUTH_TOKEN=%s\nEVALUATOR_PORT=%s\nEVALUATOR_DATA_FILE=%s\nHEDERA_JSON_RPC_URL=https://testnet.hashio.io/api\n' \
    "$PWD/signers/evaluator-$i.key" "$(openssl rand -hex 24)" "41${i}2" "$PWD/signers/evaluator-$i.db" > signers/evaluator-$i.env
done
for i in 1 2 3; do SIGNER_ENV_FILE=$PWD/signers/evaluator-$i.env pnpm card:evaluator & done
```

The attestors and arbiters run the same way (`ATTESTOR_*`, `ARBITER_*`), each attestor with its own Stripe key. Keep the `signers/` directory out of git. Independence is only as real as the separation of the keys, the machines and the people who run them: three processes on one laptop prove the wiring, not the trust.

Known limits:
- **A refund made after a Capture is signed costs the float.** No attestor can see a refund that has not happened yet, and a refund is not a dispute, so nothing claws the money back from the operator; the 6-hour bound on a Capture only stops it being kept for later. The card service's Stripe key should therefore have no refund rights, and refunds must go through a separate, audited path that checks settlement first.
- **The `Delivery` signature does not constrain the card service in this demo.** The service holds every operator's seller key (it runs their seller agents), so it can sign any deliverable as the seller. The signature protects against a rogue evaluator, a stolen signer token or any caller without the seller key, not against the service itself; it is real protection only for operators that hold their own seller key.
- No signer produces a verdict for work that was never delivered (reason 2) or for a lost hold (reason 3), and the zero `deliverableHash` the spec allows for those is not used: failure paths are covered by `VoidHold` and the due-date grounds instead.
- A `Hold` may be signed before the receivable exists, with the caller's operator and amount (the stake lock re-checks both on chain). A wrong first request binds that attestor until its deadline passes unattested (above).
- The evaluator signs verdicts for any receivable in the registry, not only card ones. Its `SpecSchema` caps (100 required terms of 500 characters) are not mirrored in the service's configuration.
- A prevented dispute is classified by whether the charge shows a refund, not by Stripe's `case_type`: a resolution refund that lands after the dispute is read would be signed won (2), and that final decision then stands.

Not verified: the signers have run only against fakes and an in-process RPC stub, never against Stripe, a deployed card stack or the Anthropic API. The card service calls them in governed mode (section 11).

## 11. Governed mode: the card stack drives the job

With `CARD_STACK_FILE` set (the card stack record, `deployments/testnet/card-stack.json`, written by `contracts/script/05_DeployCardStack.s.sol`), the service stops trusting itself. Every decision that moves money is signed by a quorum of independent signer services (section 10) and checked by a contract of the card stack (`contracts/src/card/`, owned by a council-run timelock); the service only relays. Governed mode supersedes vault mode: the stake vault is the record's `StakeVaultV2`, and the service refuses to start with `STAKE_VAULT_ADDRESS` also set. Without `CARD_STACK_FILE` nothing below applies. Code: `apps/card/src/governed/` (`flow.ts` the orchestration; `holds.ts`, `verdicts.ts`, `settlement.ts` the chain ports; `signers.ts` the quorums; `startup.ts` the start-up checks) and the `StakeVaultV2` mode of `stake.ts`.

### What each contract enforces

| Contract | Enforces |
|---|---|
| `SignerSet` (attestors, evaluators, arbiters) | Who may sign, and how many must (`threshold`); signatures in strictly ascending signer order |
| `HoldAttestor` | A card hold is recorded only with an attestor quorum's `Hold`, once per receivable and per payment intent, within caps per job, per card, per day and in total; a `VoidHold` (the hold was cancelled) closes it |
| `VerdictRegistry` | One evaluator-quorum `Verdict` per receivable (spec = the receivable's commitment, at most a day old), a dispute window, disputes only by the seller or the relayer (`CUSTOMER_RELAY`) with a bond, an arbiter-quorum `Ruling` bound to the dispute, expiry after the ruling timeout, bonds credited and claimed |
| `SettlementVault` | A capped float pays the lenders through the `RepaymentRouter` from an attestor-quorum `Capture` (price = the receivable's amount, at most 6 hours old, Pass verdict and no open dispute, not covered), splits the tip (10% lenders, 10% reserve, the rest the operator) and keeps a fee |
| `StakeVaultV2` | Locks only for an attested, open hold of the operator and an operator allowance that covers the advance; the vault sizes the lock (`min(free stake, funded)`); anyone may release a repaid job and cover a job that is Overdue, a day past due, finally Failed, or whose hold is void once its verdict is not Pending or Disputed; a final Pass shields the operator's stake; refunds recaptured through the allowance |

### Start-up

Required with `CARD_STACK_FILE`: `CARD_STAKE_CONTROLLER` (the relayer: a demo account prefix read as `<PREFIX>_ID` / `_KEY`, the one identity that sends every governed-mode transaction; on testnet `COSIGNER`), and the signer lists `CARD_ATTESTOR_URLS`, `CARD_EVALUATOR_URLS`, `CARD_ARBITER_URLS`, each a comma-separated list of `url|token` pairs (each signer its own token of at least 24 characters; a repeated URL is refused; errors never echo a token). Before anything else connects, the service:

- reads the record (the loader of section 10) and refuses an RPC on another chain;
- reads every cross-reference and refuses to start, naming each one that is wrong: the router's `USDC()` must be `addresses.json`'s; `HoldAttestor` → attestors and the router's registry; `VerdictRegistry` → evaluators, arbiters, the router's registry and USDC, and `CUSTOMER_RELAY()` = the relayer; `SettlementVault` → the router, attestors, `VerdictRegistry` and `stakeVault()` = `StakeVaultV2`; `StakeVaultV2` → the router, `HoldAttestor`, attestors, `VerdictRegistry`, `SettlementVault`, USDC and `controller()` = the relayer; `MIN_LOCK()` non-zero;
- reads each `SignerSet`'s members and threshold (they are read again whenever a signer answers as a non-member or a submission reverts `QUORUM_NOT_MET`);
- asks every configured signer's `GET /health`: one that signs as a non-member stops the start; one that does not answer is a warning, and so is a set with fewer answering signers than its threshold.

Timestamps the contracts refuse in the future (`Verdict.issuedAt`, `VoidHold.issuedAt`, `Capture.capturedAt`) are sent 30 s behind the service's clock, one value for every signer of a set. Each step's timestamp (the `Hold`'s `issuedAt` too) is stored on the job (`signerTimes`) before it is sent and resent unchanged on every retry while it is at most 240 s old, so signers that already answered and signers asked again sign one value; the attestors re-sign a stored `Hold` or `VoidHold` for a newly requested timestamp (the facts never change), as they do a `Capture`, and a quorum split on a timestamp is asked once more at once. A contract refusing the timestamp itself (`EXPIRED`, `STALE_VERDICT`, `STALE_NOTICE`, `STALE_CAPTURE`) makes the next attempt take a new one. Every write from the relayer key (the governed ports and the stake port alike) runs one at a time, from the nonce read to the receipt, so concurrent paths never reuse a nonce; a cover the relay rejects for its nonce is not counted towards the cover halt. The relayer needs HBAR for gas, and USDC plus an HTS association with USDC to post a customer's dispute bond. Every write is simulated first (a contract refusal is known, by its custom error's name, before anything is sent), signed locally and carries an explicit gas limit: 3,000,000 for anything that moves or approves HTS USDC (`dispute`, the bond's `approve`, `claim`, `settle`, `cover`, `resolveChargeback`), 1,000,000 for the rest (`openChargeback` included). Each write reads first (a step already done is success) and, when it fails, reads again (a write that landed with its response lost is success).

### The flow

1. **Create.** As in vault mode, plus `409 OPERATOR_RECAPTURE_NOT_APPROVED` when the operator's USDC allowance to `StakeVaultV2` is below the job's price in USDC.
2. **Hold attested.** After the customer limits, the attestors are asked (`/attest/hold`: the payment intent, the operator's seller, the price in USDC, one `issuedAt` for all); the struct they sign is checked against the job (receivable id, hold hash, operator, amount) and submitted (`HoldAttestor.attest`). History `hold_attested` and an audit line; the job records `attestation { tx, signers }`. A hold already attested for this job is adopted ("found on chain"). A cap refusal (`ABOVE_JOB_CAP`, `ABOVE_CARD_CAP`, `ABOVE_DAY_CAP`, `ABOVE_TOTAL_CAP`) cancels the hold and ends the job `cancelled` (engine event `attestationRefused`, failure `ATTESTATION_REFUSED`, the cap's name in the history detail). No quorum or a transport error leaves the job `held` for the sweep; at the deadline it fails `ATTESTATION_UNAVAILABLE` (hold cancelled, nothing financed).
3. **Finance.** The guarantor signs the receivable's confirmation only after reading that the hold is attested on chain, open, not void, for this operator and at least this amount, and that the lock that must follow would be taken: neither HoldAttestor nor StakeVaultV2 is paused, and the operator has no debt, free stake of at least `MIN_LOCK`, room for another lock and a USDC allowance to the vault of at least the price (`CreditPort.finance`'s `beforeConfirm`); a failed check is an error that is retried, never a decline. The check counts what the seller has already promised: free stake loses the seller's withdrawal request (pending or matured), the claim of each of its chargebacks recorded but not yet frozen on chain, and, one by one, the locks its funded-but-unlocked jobs will take (`min(free, funded)` each; a job whose finance outcome is unknown counts with its price); those locks count against the 32-lock limit; and the allowance must cover the sum of the seller's open advances (funded jobs not yet settled or covered, and unknown outcomes at their price) plus this job's price. The check, the funding and the job's first lock attempt run one job per seller at a time (an in-process turn per seller address, the sweep's retry included; other sellers are not held up), and so do the service's own covers and chargeback writes for that seller, so two jobs of one operator can never both be funded on stake for one lock and no write of the service lands inside another job's check. The sweep never waits for a seller's turn: a job being worked on by another path is left to it, and a job whose step (financing, a lock, a failure path's cover, a chargeback write) needs a turn held elsewhere is left for the next sweep without an error, goes first next time, and after 3 such skips waits for the turn for at most 60 s. `stakeRefusal` reports debt and a short allowance before missing free stake, so a revocation never hides behind stake the operator's other jobs hold. The lock is as in vault mode, except that the vault sizes it and the job records the amount from its `Locked` event. A lock refused after funding (a pause, a revoked allowance, a read that lags) is retried by the sweep until the job's deadline (the job stays `held`, the refusal kept as `lockRefusal`); only then is the advance unwound by the guarantor (`STAKE_LOCK_UNCONFIRMED`, `stake_unwound` with the `reason`). The last refusal is kept (`lockRefusal`; an attempt that failed for a transport error clears it), and each refusal the operator could cause is counted (`lockRefusals`). At the deadline, while the hold is still open, the service makes one last lock attempt: if it locks, the job becomes `financed` and fails at once (`DEADLINE_PASSED`), and the vault covers from the operator's stake as for any failed job. If it is refused, the suspension is decided then, and written ahead with the unwind's cover (`unwindPending`, completed by the sweep after a crash): the operator is suspended (`operator_suspended` with `reason` and `lockRefusal`) when that last attempt was refused for a reason the operator itself causes (its allowance: `OPERATOR_RECAPTURE_NOT_APPROVED` / `RECAPTURE_NOT_APPROVED`; its debt: `OPERATOR_HAS_DEBT` / `HAS_DEBT`; its free stake, a withdrawal included: `OPERATOR_NO_FREE_STAKE` / `INSUFFICIENT_FREE_STAKE` / `LOCK_TOO_SMALL`; its locks: `OPERATOR_LOCK_LIMIT` / `TOO_MANY_LOCKS`), or when such a refusal was seen at least twice in the window. Any other refusal (a pause, a lagging read, `NOT_CONTROLLER` after a controller rotation, an unknown error) never suspends; it is logged. When the lock lands only at the deadline's attempt the job fails and the vault covers it from the stake: nothing was drawn, so the undrawn advance is recaptured and the operator pays only the lenders' fee (`owed - funded`); that is unfair only when a pause or an outage, not the operator, delayed the lock. A single stale refusal followed only by transport errors suspends nobody, and fixing the position after the deadline's attempt (for example restoring the allowance once the job shows `released`) no longer avoids the suspension. An admin activates the operator again. New jobs are refused with `503 STACK_PAUSED` while either contract is paused.
4. **Evaluate.** The delivery carries the seller's `Delivery(id, deliverableHash)` signature: the service's own worker path is signed with the job's operator seller key; `POST /jobs/:id/deliver` from an external operator must send `deliverySignature` (65-byte hex) that recovers to the job's seller, else `422 DELIVERY_NOT_SIGNED`. The evaluators are asked (`/evaluate`: the receivable id, the job spec, the deliverable, the signature, one fresh `issuedAt`), the verdict is checked against the job (id, spec commitment, deliverable hash) and submitted. The job records `verdict { outcome, tx, signers, issuedAt, submittedAt, finalAt }` and the first evaluator's checks as `evaluation`; the service's own evaluator and judge are not consulted. A Pass makes the job `passed` at once. A Fail keeps it `delivered` until the verdict is Final (the operator's dispute window), then fails it (`EVALUATION_FAILED`), or makes it `passed` if a dispute overturned it. With no quorum the sweep retries; at `acceptBy` with still no verdict on chain the job fails `EVALUATION_UNAVAILABLE`. A `STALE_VERDICT` revert writes one `verdict_stale` audit line and is retried with a fresh `issuedAt`.
5. **Disputes.** `POST /jobs/:id/dispute`:
   - with the customer token, on a `passed` job whose verdict is Pending: the relayer approves exactly the bond and disputes (`409 ALREADY_DISPUTED`, `409 DISPUTE_WINDOW_CLOSED`, `503 DISPUTE_UNAVAILABLE`); the job records `dispute { by: "customer", status, disputedAt, tx, approveTx }`. One dispute per job. While it is open `accept` answers `409 DISPUTE_OPEN` and the automatic accept at `acceptBy` waits. The automatic accept also waits for the verdict to be Final, so the customer's window is never cut short, except at the last safe moment before the hold expires (3 hours before `capture_before`: one `dispute_window_cut` history entry and audit line). A customer may still accept early by choice, which waives the rest of the window. Start-up warns when `DISPUTE_WINDOW` is longer than the 24-hour accept window, and when a contract is paused. `POST /jobs/:id/dispute` has its own bucket of 10 requests per client a minute;
   - with the operator's token, on a `delivered` job whose Fail verdict is Pending: the service pays nothing and answers `{ to, data, bondUsdc, approveSpender, usdc }`, what the operator sends itself (approve `bondUsdc` of `usdc` to `approveSpender`, then `data` to `to`). The sweep sees the dispute on chain (`dispute { by: "operator" }`).

   The sweep drives every open dispute: the arbiters are asked (`/rule`), the ruling is checked (id, `disputedAt`) and submitted (`resolve`); after the ruling timeout the dispute is expired (`expireDispute`, the verdict stands, the bond is credited back). A Pass overturned to Fail fails the job (engine event `verdictOverturned`, `passed -> failed`, failure `DISPUTE_UPHELD`); a Fail overturned to Pass makes it `passed`; an upheld verdict changes nothing. History and audit `dispute_opened`, `dispute_resolved`, `dispute_expired`. Each sweep claims the relayer's credited bonds (`claim`). `accept` needs the on-chain outcome Pass and no open dispute (`409 NOT_PASSED` otherwise).
6. **Capture and settle.** After the Stripe capture, the attestors are asked (`/attest/capture`: the payment intent and one `capturedAt` for all; a quorum split by a timestamp is asked once more at once); the capture is checked (id, charge hash, price, tip, vault) and settled through the `SettlementVault`, its hash stored before the broadcast (`settlePending`). History `settled_on_chain`; `repayTx` is the settle transaction; the job's `settlement` holds the `Settled` split and `tip` the tip split in cents (the off-chain tip ledger, the guarantor's repayment and the payout port are not used in this mode). Then the lock is released and the hold closed (`hold_closed`; retried by the sweep, never blocking `settled`). `FLOAT_TOO_LOW`, `ABOVE_SETTLE_CAP` or `ABOVE_OUTSTANDING_CAP` leaves the job `captured`, writes one `settle_blocked` audit line per job and the sweep retries; `STALE_CAPTURE` is collected again. `ALREADY_COVERED` (a cover paid the lenders first) records `settlement { covered: true }`, a `settle_after_cover` history entry, and ends the job `settled` without a release.
7. **Failure.** While the job has a Pending or Disputed verdict the failure path waits (a dispute may still make it pass, so the hold stays). Then it cancels the hold, asks the attestors for a `VoidHold` and submits it (`hold_voided`), and covers through the vault with the vault-mode machinery (write-ahead hash, receipts, halts). A job that was never funded only voids. A cover the vault refuses for want of a ground (`NOT_COVERABLE`, `VERDICT_NOT_FINAL`) is not a failed cover: nothing is sent and nothing counts towards the halt; the sweep keeps trying both the void and the cover (the vault lets anyone cover once the receivable is Overdue or a day past due), and closes the hold a day after its expiry when no void can be had. Under the Pass shield a cover with nothing to pay only frees the operator's stake; the job then waits uncovered (no lender loss is recorded) for a reserve top-up or a later cover.
8. **Stuck mirror** (vault mode v1 too). The cover's fresh view of the chain and its `Covered` logs come from the JSON-RPC node when the mirror node is unreachable or its latest block is more than 120 s old: the node's latest block time, and `eth_getLogs` in ranges of at most 1,000 blocks, newest first, back to the job's creation (at most 200 ranges). Receipts were already read from the JSON-RPC node.

### Public shapes

The customer view and the audit view gain `attestation` (`tx`, `signers`), `verdict` (`outcome` pass or fail, `tx`, `signers`, `finalAt`), `dispute` (`by`, `status`, `outcome`, `overturned`, `txs`: `dispute`, `approve`, `resolve`, `expire`), `settlement` (`tx` and the split in USDC base units, or `covered`) and `holdVoided` (`tx`). `GET /audit/stack` returns the stack's addresses. `GET /admin/summary` adds `settlement`: the float (`availableUsdc`), `outstandingUsdc`, `revenueUsdc`, `feeBps`, `maxPerSettleUsdc`, `maxOutstandingUsdc`.

### Variables, codes and events

| Variable | Meaning |
|---|---|
| `CARD_STACK_FILE` | The card stack record; set = governed mode |
| `CARD_STAKE_CONTROLLER` | The relayer account prefix (required): `StakeVaultV2.controller()` and `VerdictRegistry.CUSTOMER_RELAY()` |
| `CARD_ATTESTOR_URLS`, `CARD_EVALUATOR_URLS`, `CARD_ARBITER_URLS` | `url|token` pairs, one per signer service |
| `CARD_HCS_TOPIC_ID` | All modes, optional: the HCS audit topic the agent ledger and the reconciliation publish to (sections 13 and 14) |

Error codes: `OPERATOR_RECAPTURE_NOT_APPROVED` (409), `STACK_PAUSED` (503), `DELIVERY_NOT_SIGNED` (422), `DISPUTE_OPEN`, `NOT_PASSED`, `ALREADY_DISPUTED`, `DISPUTE_WINDOW_CLOSED` (409), `DISPUTE_UNAVAILABLE` (503), `NOT_GOVERNED` (404). Job failures: `ATTESTATION_REFUSED`, `ATTESTATION_UNAVAILABLE`, `EVALUATION_UNAVAILABLE`, `DISPUTE_UPHELD`. Engine events: `attestationRefused` (`held -> cancelled`), `verdictOverturned` (`passed -> failed`). History entries: `hold_attested`, `verdict_submitted`, `dispute_opened`, `dispute_resolved`, `dispute_expired`, `settled_on_chain`, `settle_after_cover`, `hold_voided`, `hold_closed`, `dispute_window_cut`. Audit lines: the same, plus `verdict_stale`, `settle_blocked` and `operator_suspended` (`stake_unwound` gains `reason`). Chargebacks (section 12): history and audit `chargeback_opened`, `chargeback_won`, `chargeback_lost`. All modes: audit `dispute_closed`, `agent_ledger_entry` (section 14), `card_reconciliation` and `reconciliation_mismatch` (section 13). A dispute closed by someone else's `expireDispute` is recorded as `dispute_expired`. The verdict's `dispute_opened` audit line carries `kind: "verdict"`; the older `dispute_opened` line of a Stripe chargeback (`charge.dispute.created`) carries `paymentIntentId`.

### Known limits

- **Nothing has run against the deployed stack.** Every port is tested over an in-memory JSON-RPC node with the real ABIs and the flow over fakes; `live.ts`'s governed wiring has not executed with credentials.
- **One job per seller is in-process only, and the vault does not lock with the funding.** The turn is held by this process; a second service process on the same database would not share it (one process is already assumed). Between the guarantor's signature and the lock transaction, the seller's free stake can still shrink on chain through actions outside this service: someone else's permissionless cover of another of its jobs (Overdue), or a chargeback opened or resolved by someone other than this service. Such an unwind costs the guarantor that one advance and suspends the operator when the refusal is its own. Closing it fully needs the lock taken in the funding transaction (a contract change).
- **The turn covers the check through the first lock attempt, not the whole retry window.** When a job's first lock fails on a transport error, a write of this service for a sibling job (a chargeback freezing stake, a cover) can land before the sweep's retry; the retries are then refused for want of free stake and the operator, which did nothing, is suspended at the deadline. Rare (it needs a transport failure and a sibling write within the window), and the guarantor pays one advance.
- **Only the listed refusals suspend.** A refusal the vault may add in a later version, or one this list misses, never suspends; one the list wrongly counts as the operator's would suspend it (the list mirrors `StakeVaultV2`'s errors as deployed).
- **The relayer is one hot key.** It holds no power over funds in the contracts, but it pays every gas fee and fronts customers' dispute bonds (returned only when the dispute overturns or expires; an upheld verdict forfeits it to the treasury).
- **The service still holds every operator's seller key** (section 10), so the `Delivery` signature does not constrain the service itself.
- **A refund made after a Capture is signed costs the float** (section 10); the card service's Stripe key should have no refund rights.
- **A captured job a cover paid first** is ended `settled` with `settlement.covered`; the card dollars stay with the platform off chain and nothing moves them back to the stake or the reserve. The reconciliation report lists such jobs under `coveredThenCaptured` with the amount (section 13).
- **A customer charged for a job that failed after the capture** (a seller disputing its own Pass after the capture, overturned to Fail) is not refunded automatically: the job stays `captured` (the settlement is refused) and the reconciliation report lists it under `capturedThenFailed` for a refund by hand.
- **Disputes are only as fast as the sweep.** A ruling is asked for and submitted on the 30-second sweep; the testnet window (300 s) and ruling timeout (3,600 s) leave little slack.
- **The stuck-mirror fallback scans at most 200 ranges** (about 4.6 days of blocks) for a `Covered` log; an older cover with no hash on record is not found that way.

## 12. Chargebacks

A card chargeback takes the customer's money back after the job was paid. Stripe announces it with `charge.dispute.created` and its end with `charge.dispute.closed` (add both to `stripe listen`, section 6).

**Governed mode, a job whose lock was registered on StakeVaultV2** (`stakeLock` recorded, so the vault knows the job's operator for good). Each dispute event sets `chargebackDue` on the job, writes its audit line and then, on the job's queue:

0. reads the dispute from Stripe itself (`StripePort.dispute`): an inquiry (`warning_*`) or no dispute asks no attestor, drops the flag and writes one `chargeback_inquiry` audit line for an inquiry; the dispute is looked at again every 12 hours (`chargebackCheckAt`), so an escalation is seen, until the inquiry closes (`warning_closed`) or 120 days after the job;
1. reads the vault's record for the receivable (`chargebackOf`), so nothing is sent twice; a record already resolved by another transaction takes won or lost, the slash and the shortfall from the vault's `ChargebackResolved` event (mirror logs), not from today's notice;
2. asks the attestors for a `ChargebackNotice` (`/attest/chargeback`: the payment intent and one `issuedAt`; the attestors read the dispute from Stripe themselves: status 1 opened, 2 won, 3 lost, amount the dispute's cents x 10,000) and checks it names this receivable, StakeVaultV2, the `issuedAt` sent, the status the service derives from its own read of the dispute (the attestors' rule) and the dispute's amount (an attestor keeps its first final decision, so if the service's own read of the status has differed from the attestors' for an hour, the per-sweep retries stop, one `chargeback_disagreement` audit line is written, and the attestors are asked again only every 12 hours);
3. sends `openChargeback` for status 1 when the vault has none yet (it freezes `min(amount, free stake)` of the operator), or `resolveChargeback` for status 2 or 3 when the vault's record is open (won unfreezes; lost pays the frozen stake into the SettlementVault's float and adds the rest of the claim to the operator's debt);
4. records `chargeback { status, claimedUsdc, frozenUsdc, slashedUsdc?, shortfallUsdc?, openTx, resolveTx }` from the vault's record (a lost chargeback's slash is the frozen amount and its shortfall the claim minus it, the vault's own rule), with history and audit `chargeback_opened`, `chargeback_won` or `chargeback_lost`, and clears `chargebackDue` once the vault matches what the attestors signed.

An open chargeback is also looked at again every 12 hours, so a missed `charge.dispute.closed` still resolves it. The writes run in the seller's turn (section 11). The job's lifecycle state never changes. No quorum, a transport error or a contract refusal is recorded as a `chargeback` error and the sweep retries while `chargebackDue` is set (a `STALE_NOTICE` refusal takes a new `issuedAt`; `QUORUM_NOT_MET` reads the attestor set again). `openChargeback` is sent with 1,000,000 gas and `resolveChargeback` with 3,000,000 (it moves HTS USDC). The customer and audit views show `chargeback`. A lost chargeback adds a `chargeback` entry to the agent ledger (section 14).

**A dispute that closed before it was opened on chain** (the `created` event was missed) cannot be recorded there: the attestors sign only the dispute's current status and the vault resolves only an open chargeback. The job records `chargeback { status, claimedUsdc, frozenUsdc: "0", onChain: false }` and the audit line says `onChain: false`; nothing is frozen or slashed, so the platform bears a lost one.

**Other modes, and a job without a registered lock**, keep the earlier behaviour: `disputed: true` and the audit line.

## 13. Reconciliation and proof of reserves

`apps/card/src/reconcile.ts` builds a report; the service writes one on the first sweep after it starts when the last report is older than 24 hours (or there is none), and then once every 24 hours; `pnpm card:reconcile` writes one now (into the same database; it reads Stripe, the chain and the jobs, writes only the report, prints the summary, the digest and the mismatches, and exits 0 when the report is ok, 1 when not, 2 when it could not run). The command never creates or migrates the database: one at another schema version is refused (upgrade and start the service first), and it publishes only its own report, never the service's pending ones.

A report holds:

| Field | What it is |
|---|---|
| `at`, `mode` | When, and `governed`, `vault` or `ledger` |
| `float` | Governed: the SettlementVault's `availableUsdc` (its USDC), `outstandingUsdc`, `revenueUsdc`, `maxOutstandingUsdc` |
| `stake` | Vault and governed: the stake vault's USDC balance (`vaultBalanceUsdc`) and its `reserveUsdc` |
| `holds` | Governed: HoldAttestor's `openTotalUsdc` |
| `obligations` | `openJobs` and `lendersOwedUsdc`: the sum of `RepaymentRouter.lenderDue` over the jobs that are financed and not yet settled or covered (a job attested but never financed owes nothing) |
| `jobs` | Every job captured in the last 30 days: `capturedAt`, Stripe's `amount_received` (`stripeReceivedUsdc`), and what was settled (`settledUsdc`: governed, the on-chain `Settled` price plus tip read from the settle transaction's receipt; otherwise the job's capture once the guarantor's repayment is on record) with its `settleTx` |
| `mismatches` | `missing_settlement` (captured more than an hour ago, nothing settled on chain), `amount_difference` (Stripe received other than the price plus tip settled), `settlement_without_capture` (settled, but Stripe does not show the charge captured) |
| `coveredThenCaptured` | Jobs a cover paid before their settlement (`ALREADY_COVERED`): the captured card dollars (`capturedUsdc`) stayed with the platform off chain |
| `capturedThenFailed` | Charged jobs whose verdict ended Fail (on chain) or that ended failed, released or covered: the customer must be refunded by hand; nothing refunds automatically |
| `absent` | The parts this mode does not have (`float`, `stake`, `holds`) |
| `settlementSource` | `chain` (governed: the `Settled` events) or `job_record` (the guarantor's repayment on the job) |
| `version` | The report format (2); a stored report of another version (one from before an upgrade) is neither served nor published, and a new report is written on the first sweep |
| `errors`, `errorCount` | Parts that could not be read, as stable codes only (`{ part, jobId?, code: UNREADABLE \| NOT_FOUND }`): the public report never carries an error's text; the text goes to the service's log with URLs, Stripe ids and request bodies removed |
| `ok` | No mismatch, nothing captured-then-failed, nothing unread |

Each report is stored in the `reports` table; the latest is public at `GET /audit/reserves` with its `digest` (keccak256 of the report's canonical JSON: keys sorted at every level) and, once published, `hcs`. Each report writes a `card_reconciliation` audit line (digest, ok, a one-line summary) and, when anything mismatched or was captured then failed, one `reconciliation_mismatch` line. With `CARD_HCS_TOPIC_ID` set, the digest and summary are published to that topic as `{ v: 1, type: "card_reconciliation", at, mode, ok, mismatches, digest, summary, ts }`; a failed publish is retried by the next sweep. Each publication is marked before it is sent (`hcs_pending_at`); a marked one whose answer was lost is first looked for among the topic's latest messages (by its digest) and sent again only if it is not there after 60 s, so a duplicate needs a mirror more than a minute behind, and each message carries its own digest, so one is detectable. Card messages carry `source: "card"`. Anyone can fetch the report, recompute its digest and compare it with the topic.

Limits: the report trusts the job records to say which jobs exist (a receivable financed outside the service is not in it); `stripeReceived` is read per captured job, so a Stripe outage makes the report not ok; the stake vault's balance includes every operator's stake and the reserve, so it proves what the vault holds, not what each operator may withdraw.

## 14. Agent revenue and cost ledger

Every catalogue agent has a ledger of what it earned and what it cost its operator, built only from facts a transaction proves (`apps/card/src/agentLedger.ts`). The sweep writes one entry per finished job (settled; covered; released without a loan, which is an entry with no revenue and no cost) into the `agent_ledger` table, once: an entry never changes. A lost chargeback adds a second entry for its job (`<jobId>:chargeback`).

Each entry has `agentId`, `operatorId`, `jobId`, `at` (the job's last history entry), `outcome` (`passed` for a settled job, `failed` otherwise), `lines`, `revenueUsdc`, `costsUsdc`, `netUsdc` and `unproven`. Each line has `side` (revenue or cost), `kind`, `amountUsdc` (USDC base units), `merchant` for a purchase, and `tx` with its HashScan `url`:

| Line | Amount | Proof |
|---|---|---|
| `price` (revenue) | Governed: the `Settled` event's `priceUsdc`; otherwise the job's price | The settle transaction; otherwise the guarantor's repayment |
| `tip` (revenue) | The operator's share: governed `tipUsdc - lenderTip - 10% of tipUsdc` (the reserve's share); otherwise the job's `tip.operator` | The settle transaction; otherwise the tip payout |
| `purchase` (cost) | Each x402 purchase the worker made for the job: merchant and amount | The merchant payment's Hedera transaction |
| `lenders_fee` (cost) | What the lenders were paid above their advance: settled `toLenders - fundedUsdc`; covered `owedUsdc - fundedUsdc` | The settle or cover transaction |
| `platform_fee` (cost) | The SettlementVault's `feeKept` | The settle transaction |
| `stake_slashed`, `chargeback_debt` (cost) | A lost chargeback's slash and the debt left | The `resolveChargeback` transaction |

Why this adds up: the advance is a loan. The price repays it (the router pays the lenders first and returns the rest and the undrawn advance to the operator), so a settled job leaves the operator the price and its tip share minus what it spent (its purchases), the lenders' fee and the platform fee. A cover's `fromStake` repays the operator's own advance, whose unspent part comes back to it (StakeVaultV2 recaptures it into its stake), so a covered job costs its purchases and the lenders' fee.

`unproven` names every figure left out because nothing proves it: purchases not recorded (jobs from before purchases were kept, or a purchase paid but never committed, whose amount the worker never learned); in ledger and vault mode the lenders' and platform fees (the repayment's split is not recorded); a cover the reserve or the lenders paid part of (the operator's share then depends on the recapture and the debt, which the ledger does not read); a cover the guarantor repaid (an unwind); a settlement refused `ALREADY_COVERED`; a tip owed but not paid out. The worker reports each purchase to the service (`JobService.recordPurchase`, kept on the job as `purchases`), once per spend id; a report that fails is logged and never stops the delivery.

Each entry writes one `agent_ledger_entry` audit line (figures and digest). With `CARD_HCS_TOPIC_ID` set, the sweep publishes each entry once as `{ v: 1, type: "agent_ledger_entry", entryId, agentId, operatorId, jobId, outcome, revenueUsdc, costsUsdc, netUsdc, unproven (a count), digest, ts }`, where `digest` is keccak256 of the entry's canonical JSON; a failed publish is retried by the next sweep, at most 10 entries per sweep, each at most once in the same way as the reports (looked for by `entryId` before any resend). `GET /audit/agents/:id/ledger` serves the entries (each with `digest` and `hcs`) and `totals`: `revenueUsdc`, `costsUsdc`, `netUsdc`, `jobsPassed`, `jobsFailed` (chargeback entries count no job; a job never financed counts as failed), and `entriesWithUnproven`, the entries whose net leaves a figure out. The tip share is the contract's computed split: when a maker cannot receive its share and it falls back to the operator, the ledger understates the operator's tip.

## 15. Governance

Every contract of the card stack is owned by an OZ `TimelockController` (delay 120 s on testnet) whose only proposer, executor and canceller is the `Council` (3 members, threshold 2 on testnet). An owner change is therefore a timelock operation: the Council schedules it, the delay passes, the Council executes it. The Council executes a call only with a quorum of member signatures over the EIP-712 `Call(address target,uint256 value,bytes32 dataHash,uint256 nonce,uint64 deadline)` under the domain `CardCouncil` / `1` (chain id, the Council's address), at its current `nonce`, before the `deadline`, signatures in ascending signer order.

`pnpm card:gov` (`scripts/card-governance.ts`; run `pnpm -r build` first) builds, signs and sends these calls. The pure builders (`packages/shared/src/cardGovernance.ts`: the digest, the timelock's calldata and operation id, argument parsing, signing, the quorum check) are unit-tested without a network; the digest and the operation id are pinned against values computed with Foundry's `cast`.

| Command | What it does |
|---|---|
| `propose <target> <signature> <args...> [--out FILE] [--salt HEX] [--nonce N] [--delay S] [--ttl S]` | `<target>` is an address or a name in the stack record (`holdAttestor`, `settlementVault`, `stakeVaultV2`, `attestorSet`, ...). Encodes the action (arguments parsed by type: integers in decimal, `bool`, `address`, hex `bytesN`, arrays as JSON), builds the timelock operation (no predecessor, a random salt, the timelock's `getMinDelay()`), and two Council calls to the timelock: `schedule` at the Council's next nonce (deadline now + `--ttl`, default 24 h) and `execute` at the one after (deadline now + delay + 2 x ttl). Prints the operation id and both digests and writes `card-gov-<nonce>.json` |
| `sign <file> --key-env NAME [--env-file FILE]` | Adds one member's signature over the schedule and execute calls, or with `--stage cancel` over the cancel call only; the key is read from the environment variable `NAME` (the repo's `.env` files are loaded) and never printed. A member signing again replaces its signature |
| `send <file> --key-env NAME [--gas N]` | Checks the chain id, that the call's nonce is the Council's and its deadline not passed, then the quorum locally (each signature must recover to the member it names; the lowest threshold members, ascending), simulates and sends `Council.execute` for the `schedule` call (3,000,000 gas by default). `NAME` is the submitting account: anyone may submit; it pays the gas. The transaction is written into the file |
| `execute <file> --key-env NAME [--gas N]` | The same for the `execute` call, once the timelock reports the operation `Ready` (its delay has passed) |
| `cancel <file>` / `cancel <file> --key-env NAME` | Without a key: adds a Council call to `timelock.cancel(operation id)` at the Council's next nonce, only while the operation is scheduled and pending (members then sign only that call, `sign --stage cancel`). With a key: sends it once a quorum signed and the operation is still `Waiting` or `Ready` |
| `status` | The Council's members, threshold and next nonce, the timelock's delay, and every scheduled operation still `Waiting` or `Ready` (from the timelock's `CallScheduled` logs on the mirror node) with its ready time |

Every command that reads a proposal first checks it against itself (the action's calldata is its signature and arguments; the operation id is the timelock's hash of that action; the schedule, execute and cancel calls are exactly the timelock calls for that operation, to the timelock, with no value; the execute nonce follows the schedule's) and against the stack record (chain id, Council, timelock), decodes the action against the target contract's own ABI (`CARD_STACK_ABIS`: the Council, the timelock, the three signer sets, HoldAttestor, VerdictRegistry, SettlementVault, StakeVaultV2; a target outside the stack, a selector the ABI does not have, or a stated signature other than the ABI's is refused, so a 4-byte selector collision cannot show one function while another runs), and prints what will actually execute (target with its stack name, the ABI's function and argument names with their values, value, delay, predecessor, operation id, each call's nonce and deadline) before it signs or sends. `propose` applies the same check, so it cannot write such a file. A send whose receipt was lost is recognised by the Council's `Executed` event for its nonce. The local quorum check counts only canonical signatures (65 bytes, `v` 27 or 28, low `s`); a sent call is recorded in the file only once it succeeded; `propose` never overwrites an existing file (unless `--force true`). Common options: `--stack FILE` (default `deployments/testnet/card-stack.json`), `--env-file FILE`. Errors print the message only (a viem error's details may carry the RPC URL).

Limits: calls run in nonce order, so a proposal's `execute` call is valid only if no other Council call ran after its `schedule` (otherwise propose again); a proposal is one call through the timelock (no batches); the CLI has not been run against the deployed stack.

## 16. Financing-only mode

The card stack can be deployed without verdicts: the SettlementVault's and StakeVaultV2's `VERDICTS()` are the zero address (the stack record's `parameters.verdictsRequired` is false, with `lockBufferBps` and `withdrawHold`). The service detects this at start (`VERDICTS()` zero on both vaults; one zero and one not refuses to start), logs it, and runs as a financing layer that does not judge the agent's work:

- **No evaluation.** No evaluator or arbiter is asked anything; `CARD_EVALUATOR_URLS` and `CARD_ARBITER_URLS` are optional (the config reads `parameters.verdictsRequired` from the record) and ignored entirely: when set they are not health-checked, and start-up logs one line saying they are unused. An external operator's delivery needs no `deliverySignature` (one sent is still checked). A delivery makes the job `passed` at once (history `delivered`, `evaluatedPass`; no `evaluation` or `verdict` is recorded).
- **The customer decides.** `POST /jobs/:id/accept` captures and settles as before. `POST /jobs/:id/reject` (customer token, body `{}`) on a `passed` job fails it with `CUSTOMER_REJECTED` (engine event `customerRejected`, `passed -> failed`), records `rejected { at }` (in the customer and audit views), and takes the failure path: the hold is cancelled, the attestors void it, and the vault covers the lenders from the operator's stake. Any other state is `409 BAD_STATE`; in the verdict mode the route is `404 VERDICTS_ON`. Silence until `acceptBy` is acceptance, with no verdict to wait for. `POST /jobs/:id/dispute` is `404 VERDICTS_OFF`. The agent ledger and the reconciliation treat a rejected job as a failed one.
- **Lenders are backed by stake.** A job is refused at creation (`409 OPERATOR_UNDER_STAKED`), and the guarantor does not sign, unless the operator's free stake, after its withdrawal request and what its other funded-but-unlocked jobs will lock, is at least the price x 80% (the largest advance the credit decision grants, `MAX_ADVANCE_BPS` of the engine) x (1 + `LOCK_BUFFER_BPS`). The vault locks `min(free stake, funded x (1 + buffer))`.
- **The captured shield.** When a settlement is refused for the float (`FLOAT_TOO_LOW`, `ABOVE_SETTLE_CAP`, `ABOVE_OUTSTANDING_CAP`), the same attested Capture is noted on the SettlementVault once (`noteCapture`, read `capturedAt` first; history and audit `capture_noted`, `captureNoted` on the job), so a cover afterwards leaves the operator's stake alone (the customer paid); the settlement is retried as before. The shield lasts `CAPTURE_SHIELD()` (7 days) from the noted capture: a capture the float still has not settled by then no longer protects the stake from a cover.
- `GET /audit/stack` adds `verdictsRequired: false`, `lockBufferBps` and `withdrawHoldSec`.

**What the layer guarantees lenders:** an advance is made only on an attested card hold, against an operator whose free stake backs the largest advance plus a buffer; the lock follows the funding in the operator's turn; a rejected or failed job is covered from that stake (then the capped reserve); a settled job repays them from the captured card dollars.

**What it leaves to the customer and the operator:** the quality of the work. The customer accepts or rejects; the operator bears the cost of a rejection (its stake pays the lenders, the customer is not charged).

**Loopholes closed:**
- the chargeback tail: a withdrawal is held for `WITHDRAW_HOLD` after the operator's last released job (`WITHDRAW_HELD(until)`), so stake cannot leave before a late chargeback can be recorded;
- a short float: the captured shield keeps a paid job from being covered from the operator's stake for `CAPTURE_SHIELD` (7 days), time for the float to be topped up;
- the lenders' fee: the lock buffer covers what the lenders are owed above the advance;
- under-staked advances: the creation and guarantor checks above.

**Open:**
- a customer may reject good work for free; that is the operator's commercial risk (its stake pays the lenders, it earns nothing);
- attestor independence: the attestors are still the only check that the hold, the capture and the void are real;
- the funding-to-lock race: the lock is still a separate transaction after the funding (section 11's known limits).

The service reads `noteCapture`, `capturedAt`, `LOCK_BUFFER_BPS` and `WITHDRAW_HOLD` through the shared ABIs (`@casheth/shared`).

## 17. Audit trail on Hedera Consensus Service

With `CARD_HCS_TOPIC_ID` set, every money event of a card job is published to that topic once, besides the agent ledger's entries (section 14) and the reconciliation's digests (section 13). When an event is audited, its message is kept in the `card_events` table under the key `<jobId>:<event>` (one per job and event); the sweep publishes kept messages, at most 100 per run, each at most once (marked before it is sent, looked for on the topic before any resend). A failed publish never blocks or fails the job: the next sweep tries again.

| Audit event | HCS `type` | Extra fields |
|---|---|---|
| `hold_attested` | `CardHoldAttested` | `tx` |
| `funded` | `CardFunded` | `fundedUsdc`, `tx` |
| `stake_locked` | `CardStakeLocked` | `amountUsdc`, `tx` |
| `captured` | `CardCaptured` | `capturedUsdc` |
| `settled_on_chain` | `CardSettled` | `priceUsdc`, `tipUsdc`, `toLenders`, `feeKept`, `lenderTip`, `reserveIn`, `tx` |
| `capture_noted` | `CardCaptureNoted` | `tx` |
| `stake_released` | `CardStakeReleased` | `tx` |
| `hold_closed` | `CardHoldClosed` | `tx` |
| `customerRejected` (key `customer_rejected`) | `CardCustomerRejected` | |
| `hold_voided` | `CardHoldVoided` | `tx` |
| `covered` | `CardCovered` | `owedUsdc`, `fromStake`, `fromReserve`, `lenderLoss`, `fromGuarantor`, `tx` (the cover or the guarantor's repayment) |
| `chargeback_opened`, `chargeback_won`, `chargeback_lost` | `CardChargebackOpened`, `CardChargebackWon`, `CardChargebackLost` | `claimedUsdc`, `frozenUsdc`, `slashedUsdc`, `shortfallUsdc`, `tx` |
| `operator_suspended` | `CardOperatorSuspended` | `operatorId`, `reason`, `lockRefusal` |

Every message is `{ v: 1, source: "card", type, key, id: <receivable id>, jobId, at, tx?, hashscan?, ...amounts }`, amounts in USDC base units as strings. Only these whitelisted fields are carried: never a payment intent id, a card fingerprint, a token, customer data or error text. A message that would exceed one 1024-byte HCS chunk drops optional fields (the link first, then the codes, the amounts and the tx) rather than being truncated. `GET /audit/jobs/:id` adds `hcs: [{ type, sequence?, publishedAt? }]`, what was kept for the job and, once published, its topic sequence number and time (from the service's own record; no mirror read in the request).

The credit side of the same receivable (`ReceivableUploaded`, `ReceivableConfirmed`, `NftMinted`, `FacilityFunded`, `SpendReserved`, `SpendCommitted`, `Repaid`, ...) is published by the MCP server; on the same topic, a reader joins both by the receivable id (`id`). The MCP server's messages carry its own `seq` / `prevSeq` chain; the card's carry `source: "card"` and none.

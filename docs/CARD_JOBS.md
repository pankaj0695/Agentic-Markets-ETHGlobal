# Card-backed jobs

A customer hires an AI agent and pays with a debit card. Stripe holds the price plus the largest tip the customer is willing to give. That hold backs a receivable on the existing Hedera credit market, so lenders advance USDC against it. The agent's worker spends the advance on the research it needs over x402 and delivers a report. An evaluator decides whether the work passes. If it does, the customer accepts and rates it, the card is charged, and the lenders are repaid. If the work fails or never arrives, the hold is released and nothing is charged to the customer.

Code: `apps/card` (the service, `pnpm card`), `packages/engine/src/job.ts` and `packages/engine/src/jobPolicy.ts` (the pure state machine and money rules), `frontend/src/app/hire`, `frontend/src/components/hire` and `frontend/src/lib/hire` (the customer pages). Nothing on Hedera was redeployed: the feature uses the contracts and MCP tools that already exist.

Terms used below:

- **Hold.** A Stripe payment intent with manual capture. The money is reserved on the card but not taken. It can be captured for any amount up to the held amount, or cancelled.
- **Guarantor.** A demo buyer identity (`CARD_GUARANTOR`) that stands in as the buyer of every job receivable: it confirms the receivable and repays it.
- **Operator.** The party that runs a catalogue agent. Its tips are paid to the agent's `seller` address.
- **Stake and reserve.** They decide who absorbs a loss before the lenders do (section 4). By default they are two off-chain numbers in a ledger file. With `STAKE_VAULT_ADDRESS` set (vault mode, section 9) they are real USDC in the on-chain `StakeVault`.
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
| `requested` | Job created, checkout session open | Stripe webhook `payment_intent.amount_capturable_updated` (the hold is placed). If the held amount is not price plus max tip, the agent left the catalogue, or the hold is no longer capturable, the job goes straight to `cancelled` (`holdFailed`) |
| `held` | Hold confirmed, limits and window checked | Financing succeeds; it also stays here while a financing attempt is being retried |
| `financed` | Lenders funded the receivable; the worker is running | The agent's delivery, or the deadline |
| `delivered` | Work received, not yet judged | The evaluator's verdict |
| `passed` | Work passed the evaluator, waiting for the customer | The customer accepts, or the accept window ends |
| `accepted` | Customer accepted (rating stored) | Capture of the hold |
| `captured` | Card charged | Repayment of the lenders |
| `settled` | Lenders repaid; the tip is split afterwards | Final |
| `failed` | Any failure path | Cancel the hold, then `released` |
| `released` | Hold cancelled | If USDC was advanced, the lenders are covered, then `covered`. If not, final, except while the financing outcome is still unknown (see "Unknown financing outcome") |
| `covered` | The lenders were repaid from stake and reserve as far as those reach | Final |
| `cancelled` | The hold did not match the job or was already lost, the agent left the catalogue, or the customer limits or the hold window refused it | Final |

A job counts as open (for the customer limits in section 4) in `held`, `financed`, `delivered`, `passed`, `accepted` and `captured`. `released` is final only when `fundedUsdc` is zero and no financing outcome is still unknown (`financeUnconfirmed` without a receivable).

What happens in each transition:

1. **Create.** `POST /jobs` validates the agent, the brief and the terms, stores the job as `requested` and creates a Stripe Checkout session for price plus max tip (`capture_method: manual`, USD). The response carries a checkout URL and the customer's token.
2. **Hold placed.** If the job's agent is no longer in the catalogue, the hold is cancelled and the job ends `cancelled` (failure `UNKNOWN_AGENT`). The webhook handler then reads the payment intent from Stripe. If it is no longer `requires_capture` (for example the hold was already cancelled), the job ends `cancelled` with failure `HOLD_LOST`; a cancelled hold is not cancelled again, any other one is. If the held amount is not price plus max tip, the hold is cancelled and the job ends `cancelled` (failure `HOLD_AMOUNT_MISMATCH`). Otherwise it checks the customer limits and the hold window (section 4); a failure cancels the hold and the job goes `requested -> held -> cancelled` (failure `TOO_MANY_OPEN_JOBS`, `EXPOSURE_EXCEEDED`, `DEADLINE_PAST` or `HOLD_TOO_SHORT`). The deadline is set now: current time plus the agent's `maxDurationSec`.
3. **Finance.** The service asks the credit market to fund a receivable (section 2). Before each call it stores `financeUnconfirmed: true` on the job (a write-ahead marker), so a crash during the call leaves a record that the receivable may exist. A decline (`CreditDeclined`) cancels the hold and fails the job (`CREDIT_DECLINED`). Any other error leaves the job `held` and is retried (see "Unknown financing outcome" below). Financing runs inside the Stripe webhook request (section 8).
4. **Work.** The research worker buys the research for the brief and delivers it (section 5).
5. **Evaluate.** Deterministic checks run first. If any fails, the job fails (`EVALUATION_FAILED`). If they pass and an Anthropic key is configured, a Claude judge decides. A failed evaluation fails a delivered job; so does a lost hold (`holdLost`).
6. **Accept.** The customer calls `POST /jobs/:id/accept` with a rating from 1 to 5, or `null` for none. The customer cannot reject a passed job. The rating only sets the tip. If the customer does nothing until `acceptBy` (the deadline plus 24 hours), the sweep accepts for them with no rating and therefore no tip.
7. **Capture and repay.** The hold is captured for price plus the rated tip. Then the guarantor repays the receivable with the price (in USDC). Then the tip is split (section 4).
8. **Failure.** Any failure cancels the hold. If the job was financed, the lenders' outstanding amount is read from the chain and covered from the operator's stake, then the reserve (section 4).

A Stripe `payment_intent.canceled` event for a job in `held`, `financed`, `delivered` or `passed` is treated as a lost hold (`holdLost`, failure `HOLD_LOST`). A `charge.dispute.created` event sets `disputed: true` on the job and writes an audit line; it changes no state.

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
| Receivable seller | The catalogue agent's `seller` address, which must be the `CARD_SELLER` identity |
| Receivable buyer | The guarantor (`CARD_GUARANTOR`) |
| `amount` | The price in USDC (the tip is not financed) |
| `dueDate` | The hold's `capture_before` |
| `buyerRef` | `keccak256` of the payment intent id |
| `detailsCommitment` | `keccak256` of the job as canonical JSON (`id`, `agentId`, `brief`, sorted `criteria`, `priceCents`, `maxTipCents`) |
| Receivable id | `computeReceivableId(guarantor, buyerRef)`, so one hold maps to exactly one receivable |
| Financing | The seller agent uploads the receivable, the guarantor confirms it (EIP-712), the seller agent opens the facility (scoring, lender solving and `openAndFund` as for any receivable). Zero funded means `NO_LENDER_FUNDS` |
| Spending | The worker agent gets a budget on the receivable and spends over x402 from its 2-of-2 spend wallet (section 5) |
| Repayment | The guarantor repays the receivable. `RepaymentRouter` pays the lenders first and the seller the rest |

`finance` is resumable. It first reads `get_receivable_status` for the id: a funded receivable is returned as it is, a registered but unfunded one only gets the facility opened, a missing or pending one is uploaded again with the same idempotency key. Before the guarantor signs an upload, its typed data must match the job: `seller`, `buyer` (the guarantor), `amount`, `dueDate`, `buyerRef` and `detailsCommitment`. Any difference is refused with an error, and nothing is signed.

## 3. Components

| File (`apps/card/src`) | Role |
|---|---|
| `service.ts` | `JobService`: the orchestration. One in-process queue per job; every step is persisted so `sweep` can resume it |
| `server.ts` | The Express HTTP API (section 7) |
| `store.ts` | `JobStore`: all jobs and the webhook event ids already handled, in `CARD_DATA_FILE` (atomic write of the whole file) |
| `stripe.ts` | The Stripe port; the only code that talks to Stripe. Idempotency keys: `checkout:<jobId>`, `capture:<jobId>`, `cancel:<jobId>`. Stripe keeps idempotency keys for 24 hours, so a failed capture or cancel call reads the payment intent back: one already `succeeded` counts as captured for the amount it received, one already `canceled` counts as cancelled |
| `credit.ts` | The credit port (`finance`, `lookup`, `owed`, `repay`) over the MCP tools |
| `reserve.ts` | `ReserveLedger`: operator stakes, the reserve and the lenders' accrued tip share, in `reserve.json` beside the data file. In vault mode only the tip shares |
| `stake.ts` | Vault mode: the stake port (`position`, `lockOf`, `lock`, `release`, `cover`, `preview`) over the on-chain `StakeVault` (section 9) |
| `evaluate.ts`, `judge.ts` | Deterministic checks and the optional Claude judge |
| `worker.ts` | The research worker (section 5) |
| `live.ts`, `index.ts` | Wiring to the real Stripe, MCP server and Hedera accounts; the entry point and the 30-second sweep |
| `config.ts` | Environment parsing and validation |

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
- The operator share is paid in USDC from `CARD_PAYOUT_ACCOUNT` to the agent's `seller` address, at most once per job. With `CARD_PAYOUT_ACCOUNT` unset there is no payout and the share is only recorded on the job.

**Loss order.** When a financed job fails, the service reads what the lenders are owed now (principal plus fee, `RepaymentRouter.lenderDue`) and covers it in this order: the operator's stake, then the reserve, then the lenders bear what is left. The stake and reserve are ledger numbers. The guarantor repays the stake-plus-reserve part to the receivable on chain; the remainder stays unpaid. In vault mode the vault applies the same order to real stake and reserve, with caps on the reserve, and pays the lenders itself (section 9).

**Hold window.** `acceptBy` is the deadline plus 86,400 s (the accept window). The deadline plus the accept window plus a 21,600 s buffer must not be later than the hold's `capture_before`, otherwise the hold is cancelled. The deadline must also be in the future.

**Customer limits.** A customer is identified by the card fingerprint of the hold. A card may have at most 3 open jobs, and the open jobs' price plus max tip, including the new job's, must not exceed 20,000 cents ($200.00). Open jobs are counted from the job store, so the limit holds across restarts. A single job's price plus max tip must therefore not exceed 20,000 cents either: nothing refuses such a job at `POST /jobs`, but its hold is always cancelled (`EXPOSURE_EXCEEDED`), so keep catalogue prices low enough for the tips customers may choose.

**Catalogue agents** (`CARD_AGENTS`, a JSON array; each entry is validated at start): `id` (`[a-z0-9-]{1,32}`, unique), `name`, `description`, `seller` (address), `priceCents` (integer, at least 500), `maxDurationSec` (60 to 172,800), `criteria` (`minChars`, `minSources`, `mustInclude`), `operatorToken` (at least 24 characters, the bearer token for the delivery route) and `stakeUsdc` (base units). The deadline starts when the hold is confirmed, so `maxDurationSec` must leave headroom for financing (several chain calls) and for up to 15 minutes in the purchase queue (section 5) on top of the work itself; the validation does not check this.

**Stake and reserve seeding.** `stakeUsdc` is summed per seller address and `CARD_RESERVE_USDC` sets the reserve, both only when `reserve.json` does not exist yet. Changing them later has no effect on an existing file. In vault mode they seed nothing (section 9). `CARD_DATA_FILE` must not be named `reserve.json`.

## 5. The research worker

When a job is `financed` the service starts the worker for it, at most once per process (`workerStartedAt` records the last start). After a restart, the sweep starts the worker again for every `financed` job whose worker was started before the process booted, because the earlier worker died with the earlier process. This is safe to repeat: the purchase replays by `purchaseId` (the job id) and the budget call has a fixed idempotency key. The worker (`worker.ts`):

1. Waits its turn in a purchase queue, then clears any reservation left open by an earlier failed purchase (see below). If the job's deadline has passed by then, it stops with an error and budgets and buys nothing.
2. Sets a budget for the worker agent on the receivable: the whole funded amount, as total, per-transaction and daily limit, restricted to the local merchant.
3. Buys the `research` service for the brief over x402 (reserve, pay, commit). If the payment succeeded but the commit failed, it replays the same purchase to retry only the commit, up to 3 attempts in total (`COMMIT_ATTEMPTS`), and delivers the body it already holds even if the commit never succeeds.
4. Turns the purchased body into a plain-text report (a title line with the brief, the body's text fields, any non-string fields as JSON under "Details", then every URL found in the body under "Sources") and calls `JobService.deliver`. It never adds sources of its own.

Every job shares one worker identity and one spend wallet, and the wallet holds at most one open reservation. Purchases therefore run one job at a time. Delivery runs outside that queue.

A reservation that a failed purchase may have left open is kept in a pending list. Before each purchase the worker tries to clear the list: release an unpaid reservation (the co-signer refuses until it expires, which the code comment gives as 600 s plus 180 s after a co-signature), or replay a paid one to commit it. It retries every 30 seconds (`DRAIN_EVERY_MS`) for at most 15 minutes (`DRAIN_MAX_WAIT_MS`), then buys anyway and leaves the rest pending. An interval below 1 ms is treated as 1 ms.

Consequences:

- **Jobs queue behind each other, and the deadline keeps running.** The deadline is set when the hold is confirmed, so time spent waiting in the queue, or waiting for reservations to clear (up to 15 minutes), counts against `maxDurationSec`. Give each agent's `maxDurationSec` headroom for the jobs that may be ahead of it. A job whose deadline passes in the queue buys nothing; it fails at its deadline and is covered as in section 4.
- **A worker that rejects is not retried within the same process.** If the budget call or the purchase fails (for example the purchase is rejected), the error is recorded in the job's history and the job stays `financed` until its deadline fails it. Only a restart of the service starts it again.
- **The queue and the pending list are in memory.** After a restart they are empty. The job store and ledger are files and survive, and the sweep restarts the worker of every `financed` job (see above).

## 6. Running it locally

The service runs against Stripe test mode and the Hedera testnet stack described in `AGENTS.md` section 3, so it needs the gitignored `.env` and `.env.accounts`. Per `AGENTS.md` section 7, ask the owner before the first run that moves USDC.

1. Start the dependencies: the auth server, the MCP server and the merchant (`pnpm -F @casheth/auth start`, `pnpm -F @casheth/mcp start`, `pnpm -F @casheth/merchant start`). The worker finds the merchant's catalogue at `http://localhost:$MERCHANT_PORT/catalog` (default 3003). Start the MCP server with `AGENT_KEYS_IN_PROCESS=worker` (or `true`; `.env.example` ships `false`): the server signs the worker half of the 2-of-2 x402 payment (`pay_x402`) and otherwise answers `KEY_NOT_HELD`. The card service does not need the seller or buyer key in the server: when the server does not hold them, `setBudgets` and `repay_receivable` return calldata, and the seller and guarantor agents send it from their own wallets (`walletCallSender` in `live.ts`).
2. Set the `CARD_*` and Stripe variables in `.env` (table below). Use a Stripe test key (`sk_test_...`).
3. Forward Stripe webhooks to the service and copy the signing secret it prints (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`:

   ```bash
   stripe listen --events payment_intent.amount_capturable_updated,payment_intent.canceled,charge.dispute.created --forward-to localhost:4050/webhooks/stripe
   ```

   Restart the service after changing the secret. The service handles `payment_intent.amount_capturable_updated`, `payment_intent.canceled` and `charge.dispute.created`; other events are ignored.
4. Start the service and the frontend:

   ```bash
   pnpm card                      # :4050, sweeps every 30 s
   pnpm -F frontend dev  # :3000, open /hire
   ```

5. Hire an agent on `/hire`, pay on the Stripe Checkout page with a Stripe test card, and follow the job on `/hire/<id>`.

The service refuses to start without `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, or if a `CARD_AGENTS` entry's `seller` is not the address of the `CARD_SELLER` identity. It writes console lines prefixed `[card]`; audit lines are `card audit: <type>` (one per state transition, plus `dispute_opened`, `finance_recovered`, `finance_unconfirmed` and `finance_absent`, and in vault mode `funded`, `stake_locked`, `stake_released`, `stake_unwound`, `cover_unfunded`, `cover_unconfirmed`, `cover_waiting`, `cover_failed` and `cover_resolved`). Request bodies, tokens and signatures are not logged.

| Variable | Default | Meaning |
|---|---|---|
| `STRIPE_SECRET_KEY` | none, required | Stripe secret key. A live key (`sk_live_...`) is refused unless `CARD_ALLOW_LIVE=true` |
| `STRIPE_WEBHOOK_SECRET` | none, required | Signing secret of the `POST /webhooks/stripe` endpoint |
| `CARD_ALLOW_LIVE` | `false` | `true` accepts a live Stripe key |
| `CARD_PORT` | `4050` | Port of the service. The bind interface comes from `HOST` |
| `CARD_DATA_FILE` | `data/card.json` | Job store, relative to `apps/card`. The reserve ledger is `reserve.json` in the same folder |
| `CARD_PUBLIC_URL` | `http://localhost:3000` | Frontend origin, for the checkout return URLs (`/hire/<id>?token=...`, `/hire?cancelled=<id>`) |
| `CARD_CORS_ORIGINS` | `http://localhost:3000` | Browser origins allowed to call the API, comma-separated, no wildcards |
| `CARD_RESERVE_USDC` | `0` | Base units that seed the reserve, read on the first start only |
| `CARD_GUARANTOR` | `BUYER` | Demo identity (a buyer) that confirms and repays the receivables |
| `CARD_SELLER` | `SELLER` | Demo identity (a seller) used for every catalogue agent |
| `CARD_WORKER` | `WORKER_RESEARCH` | Demo identity (a worker with a spend wallet) that buys the research |
| `CARD_PAYOUT_ACCOUNT` | unset | Pays the operators' tip share in USDC: a `0.0.x` account id (with `CARD_PAYOUT_KEY`) or a demo prefix such as `COORDINATOR`. Unset means no tip payouts |
| `CARD_PAYOUT_KEY` | unset | ECDSA private key of `CARD_PAYOUT_ACCOUNT` when that is an account id |
| `CARD_AGENTS` | none | JSON array of hireable agents (section 4). `.env.example` has a one-agent sample |
| `STAKE_VAULT_ADDRESS` | unset | The on-chain `StakeVault`. Set: vault mode (section 9). Unset: the JSON ledger, and the service logs one line saying so |
| `CARD_STAKE_CONTROLLER` | unset | Vault mode only, and required there: the demo account prefix (such as `COORDINATOR`, read as `<PREFIX>_ID` / `<PREFIX>_KEY`) that signs the vault's `lock`, `release` and `cover`. It must be the vault's `controller()`. This is not `STAKE_VAULT_CONTROLLER`, which is the same account's address as the deploy script reads it |
| `ANTHROPIC_API_KEY` | unset | Enables the Claude judge (section 3); unset means deterministic checks only |

The frontend reads `NEXT_PUBLIC_CARD_URL` (default `http://localhost:4050`). `/hire` lists the agents, takes the brief and a tip choice (none, 10%, 20% or 30% of the price, in whole cents), shows the maximum hold and sends the customer to the Stripe Checkout URL. It stores the job id and token in `sessionStorage` under `hire:<jobId>`. `/hire/[id]` takes the token from the `?token=` query or from that storage. A token from the query is saved to that storage and then removed from the address bar (`history.replaceState`), so a reload uses the saved token; if it cannot be saved, it stays in the address. The page polls the job every 3 seconds until it is final, shows progress and the evaluator's checks, and once the job has `passed` shows the report as plain text with a star rating and an "Accept and pay" button.

## 7. HTTP API

JSON in and out. Errors are `{ "error": "<CODE>", "message": "<text>" }`. JSON bodies are limited to 200 kb; the Stripe webhook reads the raw body with the default limit of its parser.

| Method and path | Auth | Request body | Response |
|---|---|---|---|
| `GET /health` | none | | `{ "ok": true }` |
| `GET /agents` | none | | Array of `{ id, name, description, priceCents, maxDurationSec, maxTipCentsLimit }`; `maxTipCentsLimit` is 30% of the price, rounded down |
| `POST /jobs` | none | `{ agentId, brief, maxTipCents }` | `201 { jobId, token, checkoutUrl }`. The token is shown once; the service stores only its hash |
| `GET /jobs/:id` | customer token | | The customer's view of the job (below) |
| `POST /jobs/:id/accept` | customer token | `{ rating }`: an integer 1 to 5 or `null`; anything else is `400 BAD_REQUEST` | The job's view after acceptance |
| `POST /jobs/:id/deliver` | agent's `operatorToken` | `{ text }`, non-empty | `{ state, verdict }` |
| `POST /webhooks/stripe` | Stripe signature header | Stripe's raw event | `{ "received": true }` |

Authentication is `Authorization: Bearer <token>`. A customer token is checked against the job's stored hash in constant time. An operator token must equal the `operatorToken` of the agent the job belongs to. A missing or wrong token, or an unknown job, gives `401 UNAUTHORIZED`.

The job view has `id`, `agentId`, `state`, `priceCents`, `maxTipCents`, `createdAt`, `history` (`event`, `at`; in the stored job, consecutive errors of the same stage (the part of the detail before the first `: `, such as `evaluation` or `finance lookup`) are kept as one `error` entry holding the latest message, the latest `at` and a `count` of occurrences; an error of another stage starts a new entry) and, when set, `deadline`, `acceptBy`, `evaluation` (verdict and checks), `rating`, `capturedCents`, `failure`, `disputed`. In vault mode it also has `stakeLock` (`amountUsdc`, and `tx` when this service sent the lock) and, once the job is `covered`, `cover` (`owedUsdc`, `fromStake`, `fromReserve`, `lenderLoss`, `fromGuarantor` when the guarantor repaid, and `tx`, the transaction that paid the lenders). `deliverable.text` appears only in `passed`, `accepted`, `captured` and `settled`. The token hash, card fingerprint and payment intent are never returned.

Error codes: `UNKNOWN_AGENT` (404), `OPERATOR_HAS_DEBT`, `OPERATOR_NO_FREE_STAKE`, `OPERATOR_LOCK_LIMIT` (409) and `STAKE_UNAVAILABLE` (503, the vault could not be read) in vault mode only (section 9), `BAD_BRIEF` (400, the trimmed brief must be 10 to 2,000 characters), `PRICE_TOO_LOW`, `TIP_TOO_HIGH`, `NEGATIVE_TIP` (400, the terms check), `BAD_STATE` (409, the job is not in the state the call needs), `DEADLINE_PASSED` (409, on a delivery after the deadline), `NOT_FOUND` (404), `BAD_REQUEST` (400, a body that fails validation, such as a non-integer `maxTipCents` or a `rating` that is not an integer 1 to 5 or `null`, or malformed JSON), `BAD_SIGNATURE` (400, webhook), `UNAUTHORIZED` (401), `INTERNAL` (500). `BAD_TIP` and `BAD_RATING` exist only at the service layer (`JobService`): the request schemas in `server.ts` reject those inputs first, so over HTTP they surface as `BAD_REQUEST`. A webhook whose handler fails answers 500 so that Stripe retries; an event is marked handled only after its handling succeeded.

Only the research worker calls `POST /jobs/:id/deliver` in this repository, and it calls `JobService.deliver` directly. The route exists so that an operator running their own agent can deliver with their token.

CORS allows the origins in `CARD_CORS_ORIGINS`, methods `GET, POST, OPTIONS` and headers `Authorization, Content-Type`.

## 8. What is not verified

- **No live Stripe or Hedera run.** Nothing on this branch has run against Stripe (test or live) or the Hedera testnet. The service is tested with fakes for every port.
- **`live.ts` and `index.ts` have never been executed.** The build machine had no credentials. Only the pure functions in `live.ts` (identity and payout parsing, the ledger seed, the sweeper, the log line) are tested. The real wiring, including how the MCP agents are connected, is untested.
- **The frontend was tested in jsdom only.** The `/hire` pages have never been viewed in a real browser.
- **The guarantor is trusted.** One demo buyer identity confirms every receivable and repays it. Nothing in the code moves the dollars Stripe captures into USDC, so the repayment comes from the guarantor's own USDC balance, and the guarantor also pays the stake-and-reserve part of a loss cover. There is no on-chain guarantee that the guarantor can repay.
- **Without vault mode the stake and reserve are an off-chain ledger.** `reserve.json` records numbers; no USDC is locked or escrowed anywhere. The operator's stake is not collateral on chain. Vault mode (section 9) moves both on chain; it has not run against the testnet either.
- **The lenders' tip share is not distributed.** The 10% is accrued in the ledger per receivable and nothing pays it out.
- **One seller identity serves every catalogue agent.** All agents must use the `CARD_SELLER` address, so different operators cannot have different on-chain sellers, and their stakes are summed under that address.
- **The worker's purchase queue is in memory.** A restart loses it and the pending-reservation list (section 5). The one shared spend wallet also means throughput is one purchase at a time.
- **A failed worker is not retried within the same process.** A rejected purchase or a failing budget call leaves the job `financed` until its deadline (section 5), unless the service restarts before then.
- **A job's recovery after an unknown financing outcome depends on the lookup.** If the lookup keeps failing until the deadline, the job fails with `FINANCE_UNCONFIRMED` and one `finance_unconfirmed` audit line, and the sweep keeps looking the receivable up on every pass (section 1). A funded receivable is covered once a read succeeds; until then the lenders are not covered.
- **A hold lost while a job is `accepted` is retried forever.** The engine has no `accepted -> holdLost` edge, so a capture that fails because the hold was cancelled or expired is recorded and retried by every sweep; nobody is told and the lenders are not covered. Watch for repeated `capture path` errors.
- **Not fit for public deployment.** `POST /jobs` is unauthenticated and not rate-limited, and the job store rewrites one JSON file on every change.
- **Financing runs inside the Stripe webhook request.** Slow chain calls can make Stripe time out and redeliver the event. Redeliveries are deduplicated by event id and the job queue, so this is harmless but noisy.

## 9. Vault mode: stake on chain

With `STAKE_VAULT_ADDRESS` set, operator stake, job locks, the loss reserve and the loss cover are real USDC in the `StakeVault` contract (`contracts/src/core/StakeVault.sol`; its NatSpec states every rule). The service is the vault's controller and signs as `CARD_STAKE_CONTROLLER`. Code: `apps/card/src/stake.ts` (`vaultStake`) and the vault-mode paths of `service.ts`. Without the variable nothing below applies and the service behaves exactly as in sections 1 to 8.

**Start-up.** The service reads the vault's `controller()`, `USDC()`, `ROUTER()` and `MIN_LOCK()`. It refuses to start if:

- the controller is not the EVM address of the `CARD_STAKE_CONTROLLER` key;
- the USDC or router differ from `usdc` and `repaymentRouter` in `deployments/testnet/addresses.json`;
- `MIN_LOCK` is zero.

`CARD_RESERVE_USDC` and the agents' `stakeUsdc` seed nothing in this mode: the service logs a warning when they are non-zero and starts anyway. Every vault write is signed locally with the controller's key and sent as a raw transaction, so its hash is known before it is broadcast.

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

**A cover that keeps failing.** After 3 failed cover transactions (`MAX_COVER_REVERTS`: mined reverted, or rejected by the relay and expired) the job is halted. It gets one `cover_failed` history entry, visible in the public job view's history, and one `cover_failed` audit line with the decoded revert reason (or the mirror's status, such as `INSUFFICIENT_GAS`, or `rejected by the relay: <message>`). `coverHalted` is set to that reason, and no further cover is sent until an operator acts. The sweep still reads the job's earlier covers (receipts and logs only). One that landed resolves the job with its split, clears the halt, writes a `cover_resolved` history entry and audit line, and the job ends `covered`. The operator fixes the cause, then removes `coverHalted` and `coverReverts` from the job (`coverEarlier` stays, so a cover that landed late still resolves it) in `CARD_DATA_FILE` while the service is stopped. The lenders are not covered while the job is halted.

**Reserve cap and debt.** Two owner-set caps, both below a hard limit fixed at deployment, bound the reserve:

- it pays at most `maxReservePerCover` towards one receivable over all its covers;
- it pays only up to `maxDebtPerOperator` of unpaid debt per operator.

The reserve's share of a cover can therefore be zero for an operator at its ceiling. What the reserve pays becomes the operator's debt. Until a bond repays it (a bond repays debt first, the rest becomes stake), the operator can take no new job and withdraw nothing. Gas: `lock` and `release` are sent with 1,000,000 gas and `cover` with 3,000,000, because Hedera's estimate is unreliable for the HTS approval inside `cover`.

**What stays in the JSON ledger.** The tip split (section 4): the reserve's 10% and the lenders' 10% bonus are still recorded in `reserve.json`, and the reserve credit does not reach the vault.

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

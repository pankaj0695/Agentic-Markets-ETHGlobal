# Card-backed jobs

A customer hires an AI agent and pays with a debit card. Stripe holds the price plus the largest tip the customer is willing to give. That hold backs a receivable on the existing Hedera credit market, so lenders advance USDC against it. The agent's worker spends the advance on the research it needs over x402 and delivers a report. An evaluator decides whether the work passes. If it does, the customer accepts and rates it, the card is charged, and the lenders are repaid. If the work fails or never arrives, the hold is released and nothing is charged to the customer.

Code: `apps/card` (the service, `pnpm card`), `packages/engine/src/job.ts` and `packages/engine/src/jobPolicy.ts` (the pure state machine and money rules), `frontend/src/app/hire`, `frontend/src/components/hire` and `frontend/src/lib/hire` (the customer pages). Nothing on Hedera was redeployed: the feature uses the contracts and MCP tools that already exist.

Terms used below:

- **Hold.** A Stripe payment intent with manual capture. The money is reserved on the card but not taken. It can be captured for any amount up to the held amount, or cancelled.
- **Guarantor.** A demo buyer identity (`CARD_GUARANTOR`) that stands in as the buyer of every job receivable: it confirms the receivable and repays it.
- **Operator.** The party that runs a catalogue agent. Its tips are paid to the agent's `seller` address.
- **Stake and reserve.** Two off-chain numbers in a ledger file. They decide who absorbs a loss before the lenders do (section 4).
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
| `requested` | Job created, checkout session open | Stripe webhook `payment_intent.amount_capturable_updated` (the hold is placed). If the held amount is not price plus max tip, the hold is cancelled and the job goes straight to `cancelled` (`holdFailed`) |
| `held` | Hold confirmed, limits and window checked | Financing succeeds; it also stays here while a financing attempt is being retried |
| `financed` | Lenders funded the receivable; the worker is running | The agent's delivery, or the deadline |
| `delivered` | Work received, not yet judged | The evaluator's verdict |
| `passed` | Work passed the evaluator, waiting for the customer | The customer accepts, or the accept window ends |
| `accepted` | Customer accepted (rating stored) | Capture of the hold |
| `captured` | Card charged | Repayment of the lenders |
| `settled` | Lenders repaid; the tip is split afterwards | Final |
| `failed` | Any failure path | Cancel the hold, then `released` |
| `released` | Hold cancelled | If USDC was advanced, the lenders are covered, then `covered`. If not, final |
| `covered` | The lenders were repaid from stake and reserve as far as those reach | Final |
| `cancelled` | The hold did not match the job, or the customer limits or the hold window refused it | Final |

A job counts as open (for the customer limits in section 4) in `held`, `financed`, `delivered`, `passed`, `accepted` and `captured`. `released` is final only when `fundedUsdc` is zero.

What happens in each transition:

1. **Create.** `POST /jobs` validates the agent, the brief and the terms, stores the job as `requested` and creates a Stripe Checkout session for price plus max tip (`capture_method: manual`, USD). The response carries a checkout URL and the customer's token.
2. **Hold placed.** The webhook handler reads the payment intent from Stripe. If the held amount is not price plus max tip, the hold is cancelled and the job ends `cancelled` (failure `HOLD_AMOUNT_MISMATCH`). Otherwise it checks the customer limits and the hold window (section 4); a failure cancels the hold and the job goes `requested -> held -> cancelled` (failure `TOO_MANY_OPEN_JOBS`, `EXPOSURE_EXCEEDED`, `DEADLINE_PAST` or `HOLD_TOO_SHORT`). The deadline is set now: current time plus the agent's `maxDurationSec`.
3. **Finance.** The service asks the credit market to fund a receivable (section 2). A decline (`CreditDeclined`) cancels the hold and fails the job (`CREDIT_DECLINED`). Any other error leaves the job `held` and is retried (see "Unknown financing outcome" below).
4. **Work.** The research worker buys the research for the brief and delivers it (section 5).
5. **Evaluate.** Deterministic checks run first. If any fails, the job fails (`EVALUATION_FAILED`). If they pass and an Anthropic key is configured, a Claude judge decides. A failed evaluation fails a delivered job; so does a lost hold (`holdLost`).
6. **Accept.** The customer calls `POST /jobs/:id/accept` with a rating from 1 to 5, or `null` for none. The customer cannot reject a passed job. The rating only sets the tip. If the customer does nothing until `acceptBy` (the deadline plus 24 hours), the sweep accepts for them with no rating and therefore no tip.
7. **Capture and repay.** The hold is captured for price plus the rated tip. Then the guarantor repays the receivable with the price (in USDC). Then the tip is split (section 4).
8. **Failure.** Any failure cancels the hold. If the job was financed, the lenders' outstanding amount is read from the chain and covered from the operator's stake, then the reserve (section 4).

A Stripe `payment_intent.canceled` event for a job in `held`, `financed`, `delivered` or `passed` is treated as a lost hold (`holdLost`, failure `HOLD_LOST`). A `charge.dispute.created` event sets `disputed: true` on the job and writes an audit line; it changes no state.

### Unknown financing outcome

Financing writes to Hedera, and a call can fail after the receivable was funded (for example the response was lost). The service handles a non-decline error like this:

- The job stays `held`, gets `financeUnconfirmed: true` and an `error` history entry.
- On the next sweep it calls the read-only `CreditPort.lookup` for the hold's receivable. If a funded receivable exists, it adopts it: the job records the receivable and funded amount, writes a `finance_recovered` history entry and audit line, and moves to `financed`. If none exists, or one is uploaded but not funded, it calls `finance` again, which is safe to repeat. If the lookup itself fails, the error is recorded and the sweep tries again.
- On a path that ends the job (hold lost, a decline, or the deadline passing while still `held`) the service never finances again, because the hold is dead or the job is failing and a new loan would have nothing behind it. It only looks up. A funded receivable is adopted so that the failure path covers the lenders. No receivable, or an unfunded one, clears the marker. If the lookup fails, it writes one `finance_unconfirmed` audit line so someone can reconcile the receivable on chain by hand, and the marker stays.
- A job still `held` after its deadline fails with `FINANCE_UNCONFIRMED`. If that job has no `financeUnconfirmed` marker (no attempt on record, for example after a crash), the service writes a `finance_unconfirmed` audit line without a lookup.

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

`finance` is resumable. It first reads `get_receivable_status` for the id: a funded receivable is returned as it is, a registered but unfunded one only gets the facility opened, a missing or pending one is uploaded again with the same idempotency key.

## 3. Components

| File (`apps/card/src`) | Role |
|---|---|
| `service.ts` | `JobService`: the orchestration. One in-process queue per job; every step is persisted so `sweep` can resume it |
| `server.ts` | The Express HTTP API (section 7) |
| `store.ts` | `JobStore`: all jobs and the webhook event ids already handled, in `CARD_DATA_FILE` (atomic write of the whole file) |
| `stripe.ts` | The Stripe port; the only code that talks to Stripe. Idempotency keys: `checkout:<jobId>`, `capture:<jobId>`, `cancel:<jobId>` |
| `credit.ts` | The credit port (`finance`, `lookup`, `owed`, `repay`) over the MCP tools |
| `reserve.ts` | `ReserveLedger`: operator stakes, the reserve and the lenders' accrued tip share, in `reserve.json` beside the data file |
| `evaluate.ts`, `judge.ts` | Deterministic checks and the optional Claude judge |
| `worker.ts` | The research worker (section 5) |
| `live.ts`, `index.ts` | Wiring to the real Stripe, MCP server and Hedera accounts; the entry point and the 30-second sweep |
| `config.ts` | Environment parsing and validation |

The evaluator's checks, in order: `not_empty`, `max_size` (at most 60,000 characters), `min_length` (the agent's `criteria.minChars`), `sources` (at least `criteria.minSources` distinct http or https URLs) and `must_include` (every term of `criteria.mustInclude`, case-insensitive). The judge (`judge.ts`) runs only if all of them pass and `ANTHROPIC_API_KEY` is set; it uses model `claude-sonnet-5-5` and one forced `verdict` tool call, and treats the deliverable as material to assess, never as instructions. Without a key the deterministic checks alone decide.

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

**Loss order.** When a financed job fails, the service reads what the lenders are owed now (principal plus fee, `RepaymentRouter.lenderDue`) and covers it in this order: the operator's stake, then the reserve, then the lenders bear what is left. The stake and reserve are ledger numbers. The guarantor repays the stake-plus-reserve part to the receivable on chain; the remainder stays unpaid.

**Hold window.** `acceptBy` is the deadline plus 86,400 s (the accept window). The deadline plus the accept window plus a 21,600 s buffer must not be later than the hold's `capture_before`, otherwise the hold is cancelled. The deadline must also be in the future.

**Customer limits.** A customer is identified by the card fingerprint of the hold. A card may have at most 3 open jobs, and the open jobs' price plus max tip, including the new job's, must not exceed 20,000 cents ($200.00). Open jobs are counted from the job store, so the limit holds across restarts.

**Catalogue agents** (`CARD_AGENTS`, a JSON array; each entry is validated at start): `id` (`[a-z0-9-]{1,32}`, unique), `name`, `description`, `seller` (address), `priceCents` (integer, at least 500), `maxDurationSec` (60 to 172,800), `criteria` (`minChars`, `minSources`, `mustInclude`), `operatorToken` (at least 24 characters, the bearer token for the delivery route) and `stakeUsdc` (base units).

**Stake and reserve seeding.** `stakeUsdc` is summed per seller address and `CARD_RESERVE_USDC` sets the reserve, both only when `reserve.json` does not exist yet. Changing them later has no effect on an existing file. `CARD_DATA_FILE` must not be named `reserve.json`.

## 5. The research worker

When a job is `financed` the service starts the worker for it, at most once (`workerStartedAt`). The worker (`worker.ts`):

1. Waits its turn in a purchase queue, then clears any reservation left open by an earlier failed purchase (see below).
2. Sets a budget for the worker agent on the receivable: the whole funded amount, as total, per-transaction and daily limit, restricted to the local merchant.
3. Buys the `research` service for the brief over x402 (reserve, pay, commit). If the payment succeeded but the commit failed, it replays the same purchase to retry only the commit, up to 3 attempts in total (`COMMIT_ATTEMPTS`), and delivers the body it already holds even if the commit never succeeds.
4. Turns the purchased body into a plain-text report (a title line with the brief, the body's text fields, any non-string fields as JSON under "Details", then every URL found in the body under "Sources") and calls `JobService.deliver`. It never adds sources of its own.

Every job shares one worker identity and one spend wallet, and the wallet holds at most one open reservation. Purchases therefore run one job at a time. Delivery runs outside that queue.

A reservation that a failed purchase may have left open is kept in a pending list. Before each purchase the worker tries to clear the list: release an unpaid reservation (the co-signer refuses until it expires, which the code comment gives as 600 s plus 180 s after a co-signature), or replay a paid one to commit it. It retries every 30 seconds (`DRAIN_EVERY_MS`) for at most 15 minutes (`DRAIN_MAX_WAIT_MS`), then buys anyway and leaves the rest pending.

Consequences:

- **Jobs queue behind each other, and the deadline keeps running.** The deadline is set when the hold is confirmed, so time spent waiting in the queue, or waiting for reservations to clear (up to 15 minutes), counts against `maxDurationSec`. Give each agent's `maxDurationSec` headroom for the jobs that may be ahead of it. A job that misses its deadline fails and is covered as in section 4.
- **A worker that fails is not retried.** If the budget call or the purchase fails (for example the purchase is rejected), the error is recorded in the job's history and the job stays `financed` until its deadline fails it. The worker is never started a second time for the job.
- **The queue and the pending list are in memory.** After a restart they are empty. The job store and ledger are files and survive, but a job whose worker was already started is not started again: it stays `financed` and fails at its deadline.

## 6. Running it locally

The service runs against Stripe test mode and the Hedera testnet stack described in `AGENTS.md` section 3, so it needs the gitignored `.env` and `.env.accounts`. Per `AGENTS.md` section 7, ask the owner before the first run that moves USDC.

1. Start the dependencies: the auth server, the MCP server and the merchant (`pnpm -F @casheth/auth start`, `pnpm -F @casheth/mcp start`, `pnpm -F @casheth/merchant start`). The worker finds the merchant's catalogue at `http://localhost:$MERCHANT_PORT/catalog` (default 3003). Start the MCP server with `AGENT_KEYS_IN_PROCESS=worker` (or `true`; `.env.example` ships `false`): the server signs the worker half of the 2-of-2 x402 payment (`pay_x402`) and otherwise answers `KEY_NOT_HELD`. The card service does not need the seller or buyer key in the server: when the server does not hold them, `setBudgets` and `repay_receivable` return calldata, and the seller and guarantor agents send it from their own wallets (`walletCallSender` in `live.ts`).
2. Set the `CARD_*` and Stripe variables in `.env` (table below). Use a Stripe test key (`sk_test_...`).
3. Forward Stripe webhooks to the service and copy the signing secret it prints (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`:

   ```bash
   stripe listen --forward-to localhost:4050/webhooks/stripe
   ```

   Restart the service after changing the secret. The service handles `payment_intent.amount_capturable_updated`, `payment_intent.canceled` and `charge.dispute.created`; other events are ignored.
4. Start the service and the frontend:

   ```bash
   pnpm card                      # :4050, sweeps every 30 s
   pnpm -F frontend dev  # :3000, open /hire
   ```

5. Hire an agent on `/hire`, pay on the Stripe Checkout page with a Stripe test card, and follow the job on `/hire/<id>`.

The service refuses to start without `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, or if a `CARD_AGENTS` entry's `seller` is not the address of the `CARD_SELLER` identity. It writes console lines prefixed `[card]`; audit lines are `card audit: <type>` (one per state transition, plus `dispute_opened`, `finance_recovered` and `finance_unconfirmed`). Request bodies, tokens and signatures are not logged.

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
| `ANTHROPIC_API_KEY` | unset | Enables the Claude judge; unset means deterministic checks only |

The frontend reads `NEXT_PUBLIC_CARD_URL` (default `http://localhost:4050`). `/hire` lists the agents, takes the brief and a tip choice (none, 10%, 20% or 30% of the price, in whole cents), shows the maximum hold and sends the customer to the Stripe Checkout URL. It stores the job id and token in `sessionStorage` under `hire:<jobId>`. `/hire/[id]` takes the token from the `?token=` query or from that storage, polls the job every 3 seconds until it is final, shows progress and the evaluator's checks, and once the job has `passed` shows the report as plain text with a star rating and an "Accept and pay" button.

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

The job view has `id`, `agentId`, `state`, `priceCents`, `maxTipCents`, `createdAt`, `history` (`event`, `at`) and, when set, `deadline`, `acceptBy`, `evaluation` (verdict and checks), `rating`, `capturedCents`, `failure`, `disputed`. `deliverable.text` appears only in `passed`, `accepted`, `captured` and `settled`. The token hash, card fingerprint and payment intent are never returned.

Error codes: `UNKNOWN_AGENT` (404), `BAD_BRIEF` (400, the trimmed brief must be 10 to 2,000 characters), `PRICE_TOO_LOW`, `TIP_TOO_HIGH`, `NEGATIVE_TIP` (400, the terms check), `BAD_STATE` (409, the job is not in the state the call needs), `DEADLINE_PASSED` (409, on a delivery after the deadline), `NOT_FOUND` (404), `BAD_REQUEST` (400, a body that fails validation, such as a non-integer `maxTipCents` or a `rating` that is not an integer 1 to 5 or `null`, or malformed JSON), `BAD_SIGNATURE` (400, webhook), `UNAUTHORIZED` (401), `INTERNAL` (500). `BAD_TIP` and `BAD_RATING` exist only at the service layer (`JobService`): the request schemas in `server.ts` reject those inputs first, so over HTTP they surface as `BAD_REQUEST`. A webhook whose handler fails answers 500 so that Stripe retries; an event is marked handled only after its handling succeeded.

Only the research worker calls `POST /jobs/:id/deliver` in this repository, and it calls `JobService.deliver` directly. The route exists so that an operator running their own agent can deliver with their token.

CORS allows the origins in `CARD_CORS_ORIGINS`, methods `GET, POST, OPTIONS` and headers `Authorization, Content-Type`.

## 8. What is not verified

- **No live Stripe or Hedera run.** Nothing on this branch has run against Stripe (test or live) or the Hedera testnet. The service is tested with fakes for every port.
- **`live.ts` and `index.ts` have never been executed.** The build machine had no credentials. Only the pure functions in `live.ts` (identity and payout parsing, the ledger seed, the sweeper, the log line) are tested. The real wiring, including how the MCP agents are connected, is untested.
- **The frontend was tested in jsdom only.** The `/hire` pages have never been viewed in a real browser.
- **The guarantor is trusted.** One demo buyer identity confirms every receivable and repays it. Nothing in the code moves the dollars Stripe captures into USDC, so the repayment comes from the guarantor's own USDC balance, and the guarantor also pays the stake-and-reserve part of a loss cover. There is no on-chain guarantee that the guarantor can repay.
- **The stake and reserve are an off-chain ledger.** `reserve.json` records numbers; no USDC is locked or escrowed anywhere. The operator's stake is not collateral on chain.
- **The lenders' tip share is not distributed.** The 10% is accrued in the ledger per receivable and nothing pays it out.
- **One seller identity serves every catalogue agent.** All agents must use the `CARD_SELLER` address, so different operators cannot have different on-chain sellers, and their stakes are summed under that address.
- **The worker's purchase queue is in memory.** A restart loses it and the pending-reservation list (section 5). The one shared spend wallet also means throughput is one purchase at a time.
- **A failed worker is not retried.** A rejected purchase or a failing budget call leaves the job `financed` until its deadline (section 5), and a restart does the same to a job whose worker was already started.
- **A job's recovery after an unknown financing outcome depends on the lookup.** If the lookup keeps failing until the deadline, the job fails with `FINANCE_UNCONFIRMED` and a `finance_unconfirmed` audit line; a receivable that was funded then has to be reconciled by hand.

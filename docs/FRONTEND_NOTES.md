# Frontend notes for the card-jobs backend

For Pankaj. Written from `docs/CARD_JOBS.md`, `context.md`, `apps/card/src/server.ts` and `apps/card/src/service.ts` on branch `card-feat`. Where a fact comes from a live response it says so; the job view (`GET /jobs/:id`) needs a customer token, so its example comes from the types.

## 1. What this is

A financing layer for AI agents. A customer hires an agent and pays by card, but Stripe only places a hold on the card (price plus the largest tip the customer is willing to give); nothing is charged yet. Lenders advance USDC on Hedera against that hold, so the agent can pay for what it needs (x402 API calls) and do the work. When the customer accepts the result, the card is captured and the lenders are repaid. If the customer rejects it, the hold is released, the customer pays nothing, and the lenders are repaid from the operator's stake. Before paying, the customer sees only a preview and a hash of the work; the full text unlocks when the card is charged, so a rejecting customer does not keep the work. Every card has a record of the jobs it accepted and rejected, and operators can refuse cards by that record. Nobody judges the work: this is "financing-only mode", the default deployment. The customer is the judge, and the operator carries the cost of a rejection.

Three kinds of people look at a screen:

- **Customer.** Hires an agent, watches the job, accepts or rejects. Holds a per-job token.
- **Operator.** Runs one or more agents and posts the stake that backs the lenders. Wants to see its jobs, how much stake is free, and whether it is making money.
- **Auditor** (lender, judge, curious visitor). Wants to check, without logging in or trusting us, that the hold was real, how the advance was financed, and how it ended. Uses only the public `/audit/*` routes.

The service is `apps/card` (Express, default `http://localhost:4050`). The frontend reads its base URL from `NEXT_PUBLIC_CARD_URL`, which defaults to the hosted service (`frontend/src/lib/endpoints.ts`).

## 2. Job lifecycle as the UI should show it

`state` is the single field to switch on. Final states are `settled`, `covered`, `cancelled`, and `released` when no USDC was advanced (see below).

| State | Plain meaning | Customer can | Show |
|---|---|---|---|
| `requested` | Job created, waiting for the card hold at Stripe Checkout. Closed as `ABANDONED` after 24 h | Finish checkout | "Waiting for your card hold". Link back to `checkoutUrl` (kept client-side) |
| `held` | Hold placed and checked; lenders are being asked to fund. Can sit here for a while if financing is retried | Wait | "Card hold confirmed, arranging the advance". No money has left the card |
| `financed` | Lenders funded the job; the agent is working. `deadline` is set | Wait | "Agent is working". Countdown to `deadline`. Link to the audit page |
| `delivered` | Work received, not judged | Wait | Brief transitional state. In financing-only mode it passes immediately |
| `passed` | Work is ready for the customer. In financing-only mode this is the decision point | Accept (rating 1-5 or none, which sets the tip) or Reject | The preview (`deliverable.preview`), the hash and length of the full work (`deliverable.hash`, `deliverable.chars`), the card's record (`customerRecord`), Accept ("pay and unlock the work") and "Reject and release my card", countdown to `acceptBy` (deadline plus 24 h). At `acceptBy` the service accepts for the customer with no rating and so no tip: say so |
| `accepted` | Customer accepted; capture pending | Wait | "Charging your card" |
| `captured` | Card charged (price plus tip, `capturedCents`) | Wait | "Paid. Repaying the lenders" |
| `settled` | Lenders repaid; tip split done. Final | Read | The unlocked work (`deliverable.text`, from `captured` on, `unlocked: true`) with a check that its keccak256 equals `deliverable.hash`. Receipt: `capturedCents`, `tipCents`, `tipSplit`, link to audit page |
| `failed` | Any failure path; the hold is being cancelled | Wait | Show the `failure` wording below |
| `released` | Hold cancelled. If USDC was advanced the lenders are covered next; if not, this is final | Read | "Your card was not charged." Do not call it final while `fundedUsdc` is set and the state has not moved to `covered` |
| `covered` | Lenders repaid from the operator's stake (then the capped reserve). Final | Read | "Your card was not charged. The operator's stake repaid the lenders." Show `cover` on the audit page |
| `cancelled` | The hold did not qualify (wrong amount, lost, limits, agent gone). Final | Read | Failure wording, and a way to start again |

Customer-visible failure codes (`failure` field, absent on success):

| Code | Where it arises | Wording |
|---|---|---|
| `CUSTOMER_REJECTED` | You rejected the delivered work | "You rejected this result. Your card hold was released, you were not charged, and the full work stays locked." |
| `CUSTOMER_REJECTS_TOO_MANY`, `CUSTOMER_CHARGEBACKS`, `NEW_CUSTOMER_LIMIT` | The agent's operator refuses this card, by its record (rejects, chargebacks) or because a first job is over its new-customer limit | "This agent's operator does not take this card for this job. Your hold was released and you were not charged." |
| `DEADLINE_PASSED` | The agent did not deliver in time | "The agent did not deliver in time. Your hold was released and you were not charged." |
| `CREDIT_DECLINED` | Lenders would not fund the job (also if still unfunded at the deadline with no loan found) | "We could not arrange funding for this job. You were not charged." |
| `FINANCE_UNCONFIRMED` | Financing outcome unknown at the deadline | "We could not confirm funding for this job in time. You were not charged." |
| `HOLD_LOST` | The card hold was cancelled or expired before capture | "Your card hold expired or was cancelled before it could be charged." |
| `HOLD_AMOUNT_MISMATCH` | Held amount is not price plus max tip | "The amount held on your card was not what the job needed, so it was released." |
| `TOO_MANY_OPEN_JOBS`, `EXPOSURE_EXCEEDED` | Customer limits | "You have too many jobs open at once. Try again when one finishes." |
| `DEADLINE_PAST`, `HOLD_TOO_SHORT` | Hold window cannot cover the agent's work time | "Your card's hold window is too short for this job. Try a different card." |
| `UNKNOWN_AGENT`, `OPERATOR_SUSPENDED`, `OPERATOR_UNAVAILABLE` | Agent left the catalogue, or its operator is suspended or down | "This agent is no longer available. You were not charged." |
| `ABANDONED` | Checkout not completed in 24 h | "Checkout was not completed, so the job was closed." |
| `ATTESTATION_REFUSED`, `ATTESTATION_UNAVAILABLE` | Governed mode: the independent signers refused or could not confirm the hold | "We could not verify your card hold. You were not charged." |

Verdict-mode only, ignore unless that mode is switched on: `EVALUATION_FAILED`, `EVALUATION_UNAVAILABLE`, `DISPUTE_UPHELD`. For any code not listed, show a generic "This job could not be completed. You were not charged." plus the raw code in small type.

`history` is an array of `{ event, at }`. Raw event names (`hold_attested`, `stake_locked`, `settled_on_chain`, ...) need a friendly-label map; the existing `AuditView.tsx` has one to copy.

## 3. Screens worth building

These are ideas with reasons. Pick what fits the demo.

**Hire / checkout.** Question for the customer: "What will this cost me, and when am I charged?" Routes: `GET /agents`, `POST /jobs`, then redirect to `checkoutUrl` (Stripe). Show price, the tip slider capped at `maxTipCentsLimit`, and the sentence "Your card is only held now. You are charged only if you accept." Convincing in two minutes: the Stripe test card flow ending on the job page without a page reload.

**Job status.** Question: "Where is my job, and what do I do now?" Routes: `GET /jobs/:id`, `POST /jobs/:id/accept`, `POST /jobs/:id/reject`, token in the Authorization header. Needs the deadline countdown, the preview and hash at `passed` (the full text only after the charge), a 1-5 rating control, Accept, and "Reject and release my card" with a one-line confirm. Convincing: reject a job live and watch it go `failed`, `released`, `covered` with the card never charged, then open the audit link.

**Public audit page for a job (`/audit/[id]`).** Question for an auditor: "Was this hold real, who financed it, and how did it end?" Route: `GET /audit/jobs/:id` plus `GET /audit/stack` for contract addresses. Sections: who attested the hold (`attestation.signers`, `attestation.tx`), how it was financed (`fundedUsdc`, `txs.finance`, `txs.lock` for the stake lock), how it ended (`settlement.split` and `txs.repay`, or `cover` and `txs.cover`, plus `holdVoided.tx`, `rejected.at`), the history timeline. Every hash is a HashScan link. Convincing: the page needs no login and one settled job and one covered job are open in two tabs. The two live job ids in section 4 are good for this.

**Proof of reserves.** Question: "Do the card dollars and the on-chain dollars agree?" Route: `GET /audit/reserves`. Show `ok`, `obligations` (what lenders are owed), `float` and `stake` balances, `holds.openTotalUsdc`, and the list of `mismatches` with plain wording. The real report right now has `ok: false` because one captured job has no settlement on chain; that is a good demo because it shows the check catching something. Show `digest` and say it is a hash of the report anyone can recompute (`hcs` appears once published to the Hedera topic).

**Agent profit and loss.** Question: "Does this agent actually make money, with proof?" Route: `GET /audit/agents/:id/ledger`. One row per job: revenue lines (price, tip), cost lines (purchases, lenders' fee, platform fee, stake slashed), net, each with a HashScan link. Totals on top. Show `unproven` as a visible note on the row, never hide it. Convincing: a green settled job next to a red covered job (net negative) for the same agent.

**Operator view.** Question for the operator: "How are my jobs doing, who are my customers, and how much stake can I still back jobs with?" Routes: `GET /operator/jobs` (operator token) for jobs, each with its card's record (`customer`); `GET /operator/agents` and `PUT /operator/agents/:id/rules` for the rules each agent applies to cards; the agent ledger for money. Stake, free stake and debt are today only in `GET /admin/summary` (`vault.operators[]`: `stakeUsdc`, `freeUsdc`, `debtUsdc`, `locks`); there is no operator-token route for them, so this screen either reads the admin route behind an admin login or waits for a backend route (ask). The withdrawal hold (`withdrawHoldSec` from `/audit/stack`) is a rule, not a per-operator countdown; state it as "stake cannot be withdrawn until `withdrawHoldSec` after your last released job". If free stake is too low, job creation fails with `OPERATOR_UNDER_STAKED` or `OPERATOR_NO_FREE_STAKE`: that error is worth surfacing to customers as "this agent is temporarily full".

**Admin summary.** Question: "Is the system healthy?" Routes: `GET /admin/summary` (job counts per state, ledger, vault positions, settlement float), `GET /admin/jobs?state=`, `GET /admin/operators` and the suspend and activate POSTs. Admin token only; keep it out of any public build.

## 4. API reference

Units: USDC amounts are strings of integers in base units with 6 decimals (`"5000000"` is 5 USDC; format with BigInt, not Number). Cents are plain integers (one cent is 10,000 base units). Times are Unix seconds. Bodies are JSON. Errors are always `{ "error": "<CODE>", "message": "<text>" }`. Auth is `Authorization: Bearer <token>`.

### Routes

| Method and path | Who, with which token | Returns |
|---|---|---|
| `GET /health` | anyone | `{ ok: true }` |
| `GET /agents` | anyone | `[{ id, name, description, priceCents, maxDurationSec, maxTipCentsLimit, record: { decided, accepted, rejected }, customerRules }]` |
| `POST /jobs` body `{ agentId, brief, maxTipCents }` | anyone (or a create key if the deployment sets `CARD_CREATE_KEYS`) | `201 { jobId, token, checkoutUrl }`. The token is shown once |
| `GET /jobs/:id` | customer token | The job view (below) |
| `POST /jobs/:id/accept` body `{ rating }` (integer 1-5 or `null`) | customer token | The job view after acceptance |
| `POST /jobs/:id/reject` body `{}` | customer token | The job view; the job becomes `failed` with `CUSTOMER_REJECTED`. Financing-only mode, `passed` jobs only |
| `POST /jobs/:id/dispute` | customer or operator token | Verdict mode only; ignore. Answers `404 VERDICTS_OFF` in financing-only mode |
| `GET /audit/jobs/:id` | anyone | The audit view |
| `GET /audit/stack` | anyone | Contract addresses and mode |
| `GET /audit/reserves` | anyone | Latest reconciliation report |
| `GET /audit/agents/:id/ledger` | anyone | Agent ledger |
| `GET /operator/jobs` | operator token | That operator's jobs: `id, agentId, state, createdAt, priceCents, maxTipCents, brief, criteria` and when set `deadline, acceptBy, capturedCents, fundedUsdc, failure, customer` (the card's record) |
| `GET /operator/agents` | operator token | `[{ agentId, name, priceCents, rules, record }]` |
| `GET` / `PUT /operator/agents/:id/rules`, PUT body `{ maxRejects?: { rejects, ofLast }, newCustomerMaxCents?, maxChargebacks? }` | operator token | `{ agentId, rules }`; `{}` clears the rules |
| `POST /jobs/:id/deliver` body `{ text }` | operator token (external agents only) | `{ state, verdict? }`. Not a browser screen |
| `GET /admin/summary`, `GET /admin/jobs?state=`, `GET /admin/operators` | admin token | See the admin screen. 404 if the deployment has no admin token |
| `POST /admin/operators/:id/suspend` / `activate` | admin token | The operator after the change |
| `POST /admin/jobs/:id/clear-cover-halt` | admin token | The job record; `409 BAD_STATE` if not halted |
| `POST /webhooks/stripe` | Stripe only | Not for the frontend |

Rate limits (per client address): `POST /jobs` 6 a minute, at most 5 unpaid jobs; the four public `/audit/*` routes share 60 a minute; `GET /operator/jobs` 60 a minute. A `429` carries a `Retry-After` header in seconds. Poll the audit view gently.

### Errors

| Code | HTTP | Where | Suggested wording |
|---|---|---|---|
| `UNAUTHORIZED` | 401 | any token route | "This link is missing its access key. Open the job from the browser where you created it." |
| `NOT_FOUND` | 404 | unknown job, agent, or report | "We could not find that." (`/audit/reserves` returns this before the first report exists) |
| `UNKNOWN_AGENT` | 404 | `POST /jobs` | "That agent is not available." |
| `BAD_REQUEST` | 400 | bad body, bad rating, bad state filter | Developer error; show the `message` |
| `BAD_BRIEF` | 400 | `POST /jobs` | "Describe the task in 10 to 2,000 characters." |
| `PRICE_TOO_LOW`, `TIP_TOO_HIGH`, `NEGATIVE_TIP` | 400 | `POST /jobs` | "That tip is not allowed. Choose between 0 and the maximum shown." |
| `BAD_STATE` | 409 | accept or reject in the wrong state | "This job has already moved on. Refreshing." Then refetch |
| `OPERATOR_SUSPENDED` | 409 | `POST /jobs` | "This agent is paused right now." |
| `OPERATOR_UNAVAILABLE` | 503 | `POST /jobs` | "This agent is offline. Try again later." |
| `OPERATOR_UNDER_STAKED`, `OPERATOR_NO_FREE_STAKE`, `OPERATOR_HAS_DEBT`, `OPERATOR_LOCK_LIMIT` | 409 | `POST /jobs` | "This agent cannot take another job at the moment." (`OPERATOR_UNDER_STAKED` is the financing-only one) |
| `STAKE_UNAVAILABLE` | 503 | `POST /jobs` | "We cannot check this agent's backing right now. Try again shortly." |
| `RATE_LIMITED` | 429 | `POST /jobs` and others | "Too many requests. Try again in N seconds" (use `Retry-After`) |
| `TOO_MANY_UNPAID` | 429 | `POST /jobs` | "You have several unfinished checkouts. Finish or wait for them to expire." |
| `VERDICTS_ON` / `VERDICTS_OFF` / `NOT_GOVERNED` | 404 | reject or dispute or `/audit/stack` in the wrong mode | Should not appear in the default deployment |
| `INTERNAL` | 500 | any | "Something went wrong on our side." |

The 409 and 503 refusal codes other than `OPERATOR_SUSPENDED` and `OPERATOR_UNAVAILABLE` come from the docs and the stake module; the HTTP statuses for `OPERATOR_UNDER_STAKED` are as listed for the other stake refusals in `docs/CARD_JOBS.md` section 7, so check one before relying on exact status.

### Job view, `GET /jobs/:id` (from the types, `PublicJob` in `service.ts`)

Always present: `id, agentId, state, priceCents, maxTipCents, createdAt, history`. Everything else is optional and appears as the job progresses.

```json
{
  "id": "job_428cfd4e06f4538e",
  "agentId": "research-bot",
  "state": "passed",
  "priceCents": 500,
  "maxTipCents": 150,
  "createdAt": 1796491278,
  "deadline": 1796494878,
  "acceptBy": 1796581278,
  "history": [{ "event": "created", "at": 1796491278 }, { "event": "financed", "at": 1796491408 }, { "event": "delivered", "at": 1796491445 }],
  "deliverable": { "preview": "Research report: USDC on Hedera…", "hash": "0x9c1e...44a0", "chars": 1840, "unlocked": false },
  "customerRecord": { "decided": 2, "accepted": 2, "rejected": 0, "chargebacks": 0 },
  "attestation": { "tx": "0x2707...1f8c", "signers": ["0x3288...8d0c", "0x7a1e...4ceB"] },
  "rating": 5,
  "capturedCents": 650,
  "tipCents": 150,
  "tipSplit": { "operator": 120, "lenders": 15, "reserve": 15 },
  "stakeLock": { "amountUsdc": "3000000", "tx": "0x6907...2e39" },
  "failure": "CUSTOMER_REJECTED",
  "rejected": { "at": 1796491600 },
  "cover": { "owedUsdc": "2010849", "fromStake": "2010849", "fromReserve": "0", "lenderLoss": "0", "tx": "0xfdaf...9d02" },
  "settlement": { "tx": "0x1081...3d73", "split": { "priceUsdc": "5000000", "tipUsdc": "1500000", "toLenders": "4023671", "feeKept": "100000", "lenderTip": "150000", "reserveIn": "200000" } },
  "holdVoided": { "tx": "0x7244...ab4e" }
}
```

This is a composite, not one real job: `deliverable` from `passed` on (and on a rejected job), with `text` and `unlocked: true` only once `captured`; `rating`, `capturedCents`, `tipCents` after accept and capture; `tipSplit` and `settlement` only when `settled`; `failure`, `rejected`, `cover`, `holdVoided` only on failed or covered jobs. `evaluation`, `verdict`, `dispute` appear only in verdict mode. `disputed` and `chargeback` appear only after a Stripe chargeback. Hex values are shortened here; real ones are full 66-character hashes.

### Audit view, `GET /audit/jobs/:id` (live, `job_428cfd4e06f4538e`, trimmed)

Never contains the brief, deliverable, token or card details. `holdHash` is a hash of the Stripe payment intent, not the id itself.

```json
{
  "id": "job_428cfd4e06f4538e", "agentId": "research-bot", "state": "settled", "createdAt": 1796491278,
  "history": [{ "event": "created", "at": 1796491278 }, { "event": "hold_attested", "at": 1796491292 }, { "event": "financed", "at": 1796491408 }, { "event": "captured", "at": 1796491513 }, { "event": "settled_on_chain", "at": 1796491520 }, { "event": "hold_closed", "at": 1796491534 }],
  "priceCents": 500, "capturedCents": 650, "tipSplit": { "operator": 120, "lenders": 15, "reserve": 15 },
  "holdHash": "0xb92e31fb...c12e", "receivableId": "0xaf5c63a7...67b9", "fundedUsdc": "4000000",
  "txs": { "finance": "0x42077dbb...18d1", "lock": "0x6907e4bc...2e39", "release": "0x9f281d9c...ed41", "repay": "0x10816bd1...3d73" },
  "attestation": { "tx": "0x2707a57c...1f8c", "signers": ["0x3288b1DF...8d0c", "0x7a1e2A4c...4ceB"] },
  "settlement": { "tx": "0x10816bd1...3d73", "split": { "priceUsdc": "5000000", "tipUsdc": "1500000", "toLenders": "4023671", "feeKept": "100000", "lenderTip": "150000", "reserveIn": "200000" } }
}
```

The live job also has `evaluation` and `verdict` because it ran in verdict mode; financing-only jobs have neither and say `delivered`, `evaluatedPass` in history with nothing behind them. A covered job (live `job_6c31741726b50b57`) has `"state": "covered"`, `"cover": { "owedUsdc": "2010849", "fromStake": "2010849", "fromReserve": "0", "lenderLoss": "0" }`, `txs.cover`, `holdVoided.tx` and `failure`. A rejected job (financing-only) looks the same with `failure: "CUSTOMER_REJECTED"` and `rejected: { at }`. Optional keys in the audit view: `capturedCents`, `tipSplit`, `holdHash`, `receivableId`, `fundedUsdc`, `cover`, `failure`, `attestation`, `settlement`, `holdVoided`, `rejected`, `chargeback`; the `txs` keys are only those that exist (`finance`, `lock`, `release`, `cover`, `repay`, `tip`).

### `GET /audit/stack` (live)

```json
{
  "chainId": 296,
  "council": "0xD5d9...F7e9", "timelock": "0xEc0B...59F9",
  "attestors": "0xee17...2C", "evaluators": "0x44C4...C59", "arbiters": "0xc5b1...0Ad7",
  "holdAttestor": "0xfb17...6224", "verdictRegistry": "0xe11B...f6b",
  "settlementVault": "0xb86C...77d8", "stakeVaultV2": "0xB308...4EB4"
}
```

Financing-only mode adds `verdictsRequired: false`, `lockBufferBps` (string) and `withdrawHoldSec` (number); the running instance I queried did not have them, so it is the verdict-mode stack. Treat all three as optional. Full addresses are in the live response. Use these for the contract links on the audit page.

### `GET /audit/reserves` (live, trimmed)

```json
{
  "at": 1796496768, "mode": "governed", "ok": false, "version": 2,
  "obligations": { "openJobs": 0, "lendersOwedUsdc": "0" },
  "jobs": [
    { "jobId": "job_428cfd4e06f4538e", "receivableId": "0xaf5c...67b9", "capturedAt": 1796491513, "stripeReceivedUsdc": "6500000", "settleTx": "0x1081...3d73", "settledUsdc": "6500000" },
    { "jobId": "job_599f5390967d2666", "capturedAt": 1796466853, "stripeReceivedUsdc": "6500000" }
  ],
  "mismatches": [{ "jobId": "job_599f5390967d2666", "kind": "missing_settlement", "detail": "captured 29915 s ago, no settlement on chain" }],
  "coveredThenCaptured": [], "capturedThenFailed": [], "absent": [],
  "settlementSource": "chain", "errors": [], "errorCount": 0,
  "float": { "availableUsdc": "8550000", "outstandingUsdc": "3500000", "revenueUsdc": "50000", "maxOutstandingUsdc": "1000000000" },
  "stake": { "vaultBalanceUsdc": "7939151", "reserveUsdc": "5200000" },
  "holds": { "openTotalUsdc": "0" },
  "digest": "0x90cfd81c...b1"
}
```

Mismatch `kind` values: `missing_settlement`, `amount_difference`, `settlement_without_capture`. `coveredThenCaptured` and `capturedThenFailed` list jobs where customer money and chain money disagree (a customer charged for a failed job needs a manual refund). `float`, `stake`, `holds` exist in governed mode only (`absent` names what is missing in other modes). `hcs` appears once the digest is published to the Hedera topic. `errors` entries are `{ part, jobId?, code: "UNREADABLE" | "NOT_FOUND" }`, never text. `ok` is false on any mismatch, any captured-then-failed job, or any unread part. The report is written every 24 hours, so show `at`.

### `GET /audit/agents/:id/ledger` (live, trimmed)

```json
{
  "agentId": "research-bot",
  "entries": [
    { "entryId": "job_428cfd4e06f4538e", "kind": "job", "agentId": "research-bot", "operatorId": "default", "jobId": "job_428cfd4e06f4538e", "at": 1796491534, "outcome": "passed", "state": "settled",
      "lines": [
        { "side": "revenue", "kind": "price", "amountUsdc": "5000000", "tx": "0x1081...3d73", "url": "https://hashscan.io/testnet/transaction/0x1081...3d73" },
        { "side": "revenue", "kind": "tip", "amountUsdc": "1200000", "tx": "0x1081...3d73", "url": "https://hashscan.io/testnet/transaction/0x1081...3d73" },
        { "side": "cost", "kind": "lenders_fee", "amountUsdc": "23671", "tx": "0x1081...3d73", "url": "..." },
        { "side": "cost", "kind": "platform_fee", "amountUsdc": "100000", "tx": "0x1081...3d73", "url": "..." }
      ],
      "revenueUsdc": "6200000", "costsUsdc": "123671", "netUsdc": "6076329",
      "unproven": ["x402 purchases: none recorded for this job"], "digest": "0xa7b3...8da9" },
    { "entryId": "job_6c31741726b50b57", "outcome": "failed", "state": "covered", "lines": [{ "side": "cost", "kind": "lenders_fee", "amountUsdc": "10849", "url": "..." }], "revenueUsdc": "0", "costsUsdc": "10849", "netUsdc": "-10849", "unproven": ["x402 purchases: none recorded for this job"] }
  ],
  "totals": { "revenueUsdc": "6200000", "costsUsdc": "134520", "netUsdc": "6065480", "jobsPassed": 1, "jobsFailed": 2, "entriesWithUnproven": 2 }
}
```

`netUsdc` can be negative (a signed string). A line also has `merchant` for an x402 purchase. A lost chargeback adds an entry with `entryId` `<jobId>:chargeback`. Line `kind` values: `price`, `tip`, `purchase`, `lenders_fee`, `platform_fee`, `stake_slashed`, `chargeback_debt`. The `url` on each line is a ready HashScan link. `hcs` is present on an entry once published. A job that was released before any loan has an entry with empty `lines` and zero net.

## 5. Practical notes

**CORS.** The card service answers only the origins in its `CARD_CORS_ORIGINS` (methods GET, POST, OPTIONS; headers Authorization and Content-Type). Add the frontend origin (for example `http://localhost:3000`) there and restart the service, or every call fails in the browser with no useful error.

**Tokens.**
- Customer token: returned once by `POST /jobs`. Keep it client-side (localStorage keyed by job id is fine for a demo). Never put it in a URL, query string or log; the service stores only its hash and cannot show it again. If it is lost, the customer cannot see that job; the public audit page still works.
- Operator token: for the operator view only; a pasted-in field in a session is enough, never baked into a build.
- Admin token: for the admin screen only, never in a public build. Without `CARD_ADMIN_TOKEN` the whole `/admin` tree answers 404.
- Pages that must never need a token: the audit page for a job, proof of reserves, agent ledger, agent catalogue.

**Polling.** There are no websockets. While a job is in a non-final state, poll `GET /jobs/:id` every 3 to 5 seconds, and every 15 to 30 seconds when the customer must act (`passed`); stop at a final state. Final: `settled`, `covered`, `cancelled`, and `released` only when `fundedUsdc` is absent. `failed`, `released` with funding, `accepted` and `captured` are transitions that move on within seconds to a minute. The service's sweep runs every 30 seconds, so some steps (an auto-accept, a retried financing) can take that long; do not show an error for a slow step. The audit view is public and rate limited to 60 a minute shared across the four audit routes; poll it no faster than every 5 seconds.

**HashScan (testnet, chain id 296).** Transaction: `https://hashscan.io/testnet/transaction/<tx hash or id>`. Contract or account: `https://hashscan.io/testnet/contract/<address>` (or `/account/<id>`). Topic (the HCS audit topic): `https://hashscan.io/testnet/topic/<topicId>`; one message: `/topic/<topicId>/message/<sequence>`. The `tip` transaction in `txs` is a Hedera id like `0.0.123@1796...`; HashScan accepts that form too. Ledger lines already carry a full `url`.

**Stripe test mode.** Checkout uses the Stripe-hosted page. Pay with card `4242 4242 4242 4242`, any future expiry, any CVC and postcode. The service creates the hold as manual capture; in the Stripe dashboard (test) you will see it as "uncaptured". The hold is confirmed by a webhook, so there can be a short delay between returning from Checkout and `held`; poll. This only works if the card service's Stripe webhook is wired (`stripe listen`); if jobs never leave `requested`, that is the first thing to check.

**Existing frontend work.** The last five commits touching `frontend/` (04aafd0, 3e25c6f, 0cab72b, 39ecd6a, 6b7785b) added the customer job page and its tests under `frontend/src/components/hire/` (`HireApp`, `JobStatus`, `GovernedBlock`, `AuditView`), API and formatting helpers in `frontend/src/lib/hire/`, and the public page `frontend/src/app/audit/[id]`. They already cover job status, accept and reject, and the audit page, and were written against a verdict-mode backend with a dispute button, so the verdict and dispute pieces are likely dead weight now. Keep, change or drop any of it; nothing here depends on it.

## 6. What not to promise in the UI

- **Testnet only.** Hedera testnet and Stripe test mode. No real money. Say so on every page that shows an amount or a hash.
- **Attestor independence is not proven.** The signers who attest holds, captures and voids are all run by the team today. The audit page shows that several signers agreed, not that they are independent. Avoid "trustless" or "verified by independent parties".
- **Rejecting is free for the customer, and the operator pays.** A customer can reject good work. The operator's stake repays the lenders and the operator earns nothing, but the customer never sees the full work and the rejection goes on their card's record. Do not frame rejection as a dispute process or imply the work is checked.
- **The record follows the card, not the person.** A new card starts with a clean record. Say "this card's record", not "your reputation".
- **No one judges the work.** Do not show quality scores, "passed review" or checks in the default deployment. The customer decides.
- **Chargebacks are handled from stake, with a withdrawal hold.** If a customer later disputes the charge with their bank, the operator's stake is frozen and may be taken, and the operator cannot withdraw stake for a period after its last released job. Do not tell customers a charge cannot be reversed or tell operators their stake is always withdrawable.
- **Verdict mode is off.** Evaluators, arbiters and the dispute button exist in the code; ignore them. If the service reports `evaluation` or `verdict`, it is running a different mode than the default.
- **Lenders are protected, not guaranteed.** The layer backs lenders with stake and a capped reserve; do not promise lenders cannot lose money.

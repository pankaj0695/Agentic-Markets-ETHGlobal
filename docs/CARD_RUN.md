# Running the card-financing backend on your laptop

This gets the card-backed jobs backend (branch `card-feat`) running against Hedera testnet and Stripe test mode. A customer pays an agent by card, lenders advance USDC against the card hold, the agent spends it, and the card capture repays the lenders. Design and API: [CARD_JOBS.md](CARD_JOBS.md). Frontend ideas: [FRONTEND_NOTES.md](FRONTEND_NOTES.md).

Nothing is deployed by these steps. Everyone shares the same testnet contracts and demo accounts, so two people running jobs at the same moment will see each other's balances move.

## 1. Install the tools

| Tool | Version | Check |
|---|---|---|
| Node.js | 22 or newer | `node -v` |
| pnpm | 11 (`corepack enable` picks the pinned version) | `pnpm -v` |
| Foundry | any recent (`curl -L https://foundry.paradigm.xyz \| bash`, then `foundryup`) | `forge --version` prints "forge Version" |
| Stripe CLI | any recent (`brew install stripe/stripe-cli/stripe`) | `stripe --version` |
| Python 3, curl | already on macOS and most Linux | used by the helper scripts |

Windows: use WSL2 (Ubuntu). The helper scripts are bash.

## 2. Get the code

```bash
git clone https://github.com/pankaj0695/CredETH_Agentic-Markets-ETHGlobal.git
cd CredETH_Agentic-Markets-ETHGlobal
git checkout card-feat
pnpm install
pnpm -r build
```

## 3. Get the secret files from Harsh

Three files go in the repo root. They are git-ignored, hold private keys, and are never committed, pasted into chat or printed. Ask for them over a private channel (a password manager share, not a group chat).

| File | What it holds |
|---|---|
| `.env` | Hedera operator, USDC ids, Stripe test keys, the `CARD_*` settings |
| `.env.accounts` | Every demo account (seller, buyer, lenders, coordinator, cosigner) and its key |
| `.env.card-signers` | Keys and tokens of the three attestors |

Then `chmod 600 .env .env.accounts .env.card-signers`.

Do not run `scripts/setup-accounts.ts`: it would create a new set of accounts that the deployed contracts do not know.

You need your own Stripe webhook secret (step 4, terminal 3). Everything else in the files works as given.

## 4. Start everything

Five terminals, all in the repo root, in this order.

**Terminal 1: auth and MCP servers** (ports 4020 and 4030)

```bash
pnpm servers
```

**Terminal 2: the paid-API merchant** (port 3003)

```bash
pnpm -F @credeth/merchant start
```

**Terminal 3: Stripe webhooks**

```bash
stripe login        # once, with the team's Stripe test account
stripe listen --events payment_intent.amount_capturable_updated,payment_intent.canceled,charge.dispute.created,charge.dispute.closed --forward-to localhost:4050/webhooks/stripe
```

It prints a signing secret (`whsec_...`). Put it in `.env` as `STRIPE_WEBHOOK_SECRET=`. It stays the same for your machine, so this is a one-time edit.

**Terminal 4: the three attestors** (ports 4061, 4071, 4081)

```bash
scripts/card-demo/attestors.sh start
scripts/card-demo/attestors.sh health     # three lines; "down" means it did not start
```

They run in the background. Logs are in `.env.card-signers.d/`. Stop them with `scripts/card-demo/attestors.sh stop`.

**Terminal 5: the card service** (port 4050)

```bash
scripts/card-demo/card.sh
```

The start line should say governed mode, financing only, and list the operator and the worker. Check it:

```bash
curl -s localhost:4050/agents
curl -s localhost:4050/audit/stack
```

`card.sh` uses its own database (`apps/card/data/demo/card.db`), so a new laptop starts with no jobs.

## 5. Check the money before a job

```bash
scripts/card-demo/status.sh
```

| What | Needs | If short |
|---|---|---|
| COORDINATOR and COSIGNER HBAR | about 10 each | Refill from the [Hedera faucet](https://portal.hedera.com/faucet) (ask Harsh for the account ids) |
| Operator stake (free, not locked) | 4.2 USDC for the 5 USDC sample agent | Ask Harsh: staking moves demo USDC |
| Settlement float | price plus tip per accepted job (6.5 USDC for the sample agent) | Ask Harsh: same reason |

USDC amounts are base units: 1,000,000 is 1 USDC.

## 6. Run a job

Without the frontend:

```bash
scripts/card-demo/job.sh new        # creates the job and places a Stripe test hold (card 4242...)
scripts/card-demo/job.sh show       # repeat until the state is "passed" (one to three minutes)
scripts/card-demo/job.sh accept 5   # the customer accepts with a 5-star rating: card captured, lenders repaid
# or
scripts/card-demo/job.sh reject     # the customer rejects: card released, the operator's stake repays the lenders
```

What happens between `new` and `passed`: the attestors confirm the hold with Stripe and sign it, lenders fund 80% of the price in USDC, the operator's stake is locked, the agent buys data over x402 and delivers.

With the frontend: `pnpm -F frontend dev`, open `http://localhost:3000/hire`, pay with the Stripe test card `4242 4242 4242 4242`, any future date and CVC.

## 7. Where to look

| What | Where |
|---|---|
| One job, with every transaction | `curl -s localhost:4050/audit/jobs/<jobId>` |
| The contracts and their settings | `curl -s localhost:4050/audit/stack` |
| Proof of reserves | `curl -s localhost:4050/audit/reserves` (or `pnpm card:reconcile`) |
| What an agent earned and spent | `curl -s localhost:4050/audit/agents/research-bot/ledger` |
| A transaction | `https://hashscan.io/testnet/transaction/<hash>` |
| The audit trail on Hedera Consensus Service | `https://hashscan.io/testnet/topic/0.0.11338927` (card messages have `"source":"card"`) |
| Contract addresses | `deployments/testnet/card-stack.json` |

## 8. When something fails

| Symptom | Cause | Fix |
|---|---|---|
| Service exits at start naming a `STRIPE_` variable | `.env` has no test key or webhook secret | Step 4, terminal 3 |
| Service exits: attestors unreachable or below threshold | Attestors not running | `scripts/card-demo/attestors.sh start`, then `health` |
| Job stays in `requested` after `job.sh new` | `stripe listen` is not running, or the webhook secret is from another machine | Restart terminal 3, update `STRIPE_WEBHOOK_SECRET`, restart the service |
| `409 OPERATOR_UNDER_STAKED` on `new` | Free stake below price × 80% × 1.05 | Ask Harsh to top up the stake |
| Job fails with `NO_ELIGIBLE_LIQUIDITY` | Lenders' strategies are spent or at their per-buyer cap | Ask Harsh (`pnpm card:liquidity` ships a new strategy; it moves lender USDC) |
| "total cost exceeds the balance" or "Insufficient funds for transfer" in the logs | COORDINATOR or COSIGNER is out of HBAR | Faucet; the service retries on its own |
| Accept succeeds on the card but `settlement` is missing | Settlement float too low; the capture is noted on chain and settles once the float is topped up | Ask Harsh to top up the float |
| `EADDRINUSE` | A port is taken (4020, 4030, 3003, 4050, 4061, 4071, 4081) | `lsof -ti tcp:<port> \| xargs kill` |
| Service refuses a new database over a legacy import | `CARD_DATA_FILE` points at an old `card.json` | Use `scripts/card-demo/card.sh`, which sets it |
| `forge` prints something unrelated | Another CLI named `forge` is first on PATH | `export PATH="$HOME/.foundry/bin:$PATH"` |

## 9. Tests

No network or secrets needed.

```bash
pnpm -r test                       # all TypeScript packages
cd contracts && forge test         # contracts
```

## 10. Rules for the shared testnet

- Do not redeploy contracts, ship strategies or move USDC or HBAR between demo accounts without asking Harsh.
- Do not edit `deployments/testnet/addresses.json`, `contracts/src/core`, `contracts/src/aqua` or `casheth-paid-apis/`.
- Stripe test keys only. `job.sh` refuses a live key.

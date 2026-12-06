# CLAUDE.md

Read `AGENTS.md` first: it holds the project context, conventions, testnet gotchas and the frontend-integration brief for coding agents. `context.md` lists every feature built, how, and why it matters; keep it updated after each task.

## Using this project

CredETH finances AI agents on Hedera testnet: a customer hires an agent and Stripe holds the price on their card; lenders advance USDC against that hold, the agent spends it on paid x402 APIs, and the card payment repays the lenders.

Setup (Node 22+, pnpm 11, Foundry; Stripe CLI for card jobs):

```bash
pnpm install && pnpm -r build
```

The gitignored `.env`, `.env.accounts` and `.env.card-signers` come from the project owner. Never commit, print or edit them, and never run `scripts/setup-accounts.ts`.

| Task | Command |
|---|---|
| Auth (:4020) and MCP (:4030) servers | `pnpm servers` |
| x402 merchant (:3003) | `pnpm -F @credeth/merchant start` |
| One card job end to end (every service up first) | `pnpm demo` |
| Card-financing backend (:4050), full steps | [docs/CARD_RUN.md](docs/CARD_RUN.md) |
| Card attestors | `scripts/card-demo/attestors.sh start\|stop\|health` |
| Card service, financing-only mode | `scripts/card-demo/card.sh` |
| A card job from the command line | `scripts/card-demo/job.sh new\|show\|accept [1-5]\|reject` |
| Balances and vault state (read-only) | `scripts/card-demo/status.sh` |
| Proof of reserves | `pnpm card:reconcile` |
| Governance changes (Council and Timelock) | `pnpm card:gov status` |
| Frontend (:3000), against the hosted backend by default; local services via `NEXT_PUBLIC_*_URL` ([frontend/README.md](frontend/README.md#backend-urls)) | `pnpm -F frontend dev` |
| Card service in memory for frontend work (:4051, nothing moves) | `pnpm -F @credeth/card dev:fake`, then the frontend with `NEXT_PUBLIC_CARD_URL=http://127.0.0.1:4051 NEXT_PUBLIC_CARD_HCS_TOPIC_ID=` |
| Tests | `pnpm -r test`, and `forge test` in `contracts/` |

Where things are documented: card jobs design and API in [docs/CARD_JOBS.md](docs/CARD_JOBS.md), frontend ideas in [docs/FRONTEND_NOTES.md](docs/FRONTEND_NOTES.md), read API in [docs/API.md](docs/API.md), deployed addresses in `deployments/testnet/`.

## Rules

- Shared testnet: do not redeploy or re-wire contracts, ship strategies, or move USDC or HBAR between demo accounts without the owner's go-ahead.
- Do not edit `contracts/src/core`, `contracts/src/aqua`, `deployments/testnet/addresses.json` or `casheth-paid-apis/`.
- Stripe test keys only.
- Commits: conventional messages, files staged by explicit path, no co-author or AI attribution lines.

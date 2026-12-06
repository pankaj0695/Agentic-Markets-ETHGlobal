# CredETH backend on Google Cloud

The whole backend (everything except the frontend, which runs on Vercel) runs on one Compute Engine VM with Docker Compose. Caddy serves it over HTTPS.

| | |
|---|---|
| Project | `codecell-vesit` |
| VM | `credeth-backend`, `asia-south1-a` (Mumbai), e2-standard-2, Debian 12, 40 GB disk |
| Static IP | `34.100.202.7` (`credeth-ip`), firewall rule `credeth-allow-web` (80, 443) |
| Domain | `34-100-202-7.sslip.io`, a free wildcard DNS name for the IP. Caddy gets Let's Encrypt certificates. |

## Services

| Service | Public URL | Notes |
|---|---|---|
| MCP server and read API | `https://api.34-100-202-7.sslip.io` (MCP at `/mcp`) | `AGENT_KEYS_IN_PROCESS=true`, heuristic invoice extraction |
| Auth server | `https://auth.34-100-202-7.sslip.io` | `AUTH_DEMO_GRANT=true` (see Security) |
| Card service | `https://card.34-100-202-7.sslip.io` | governed, financing-only mode; Stripe webhook at `/webhooks/stripe` |
| Attestors 1-3 | internal only (`attestor-N:40N1`) | each reads only its own env file, never `.env` |
| Demo x402 merchant | internal only | shares the MCP container's network (`localhost:3003`); a second copy, `card-merchant`, shares the card container's network so the card worker finds it at `localhost:3003` too |
| Public x402 merchant | `https://merchant.34-100-202-7.sslip.io` (catalogue at `/catalog`) | a third copy, `public-merchant`: the web-data services and `token-prices`, which the Credit Officer buys as its price feed |
| Bridge relayer | `https://bridge.34-100-202-7.sslip.io` | **off** (profile `treasury`) until the Bloxchain treasury is provisioned |
| Credit Officer | none | **off** (profile `officer`) until `ANTHROPIC_API_KEY` is set |

Every service reaches the others through the public `https://` names, because token issuers and audiences must match them. Inside Docker those names resolve to the Caddy container, so this traffic stays on the VM.

## Vercel settings

```
NEXT_PUBLIC_API_URL=https://api.34-100-202-7.sslip.io
NEXT_PUBLIC_CARD_URL=https://card.34-100-202-7.sslip.io
NEXT_PUBLIC_BRIDGE_URL=https://bridge.34-100-202-7.sslip.io
NEXT_PUBLIC_HCS_TOPIC_ID=0.0.11338927
NEXT_PUBLIC_CARD_HCS_TOPIC_ID=0.0.11338927
NEXT_PUBLIC_USDC_TOKEN_ID=0.0.429274
NEXT_PUBLIC_MIRROR_URL=https://testnet.mirrornode.hedera.com
```

After the first Vercel deploy, allow its origin for CORS and the Stripe checkout return URLs:

```bash
FRONTEND_URL=https://<your-app>.vercel.app deploy/gcp/deploy.sh config
deploy/gcp/deploy.sh up
```

`EXTRA_ORIGINS=https://a,https://b` adds more origins, such as a custom domain. Wildcards are not accepted.

## Operating it

All commands run from the repo root on your machine. `deploy.sh` uses `gcloud compute ssh/scp`.

```bash
deploy/gcp/deploy.sh code        # ship the source (no secrets, no local data) and build the image on the VM
deploy/gcp/deploy.sh up          # start or refresh the services
deploy/gcp/deploy.sh secrets     # after editing .env, .env.accounts or .env.card-signers, then `up`
deploy/gcp/deploy.sh ps
deploy/gcp/deploy.sh logs card   # or mcp, auth, attestor-1, merchant, caddy...
```

On the VM:

| Path | Holds |
|---|---|
| `/opt/credeth/src` | the shipped source |
| `/opt/credeth/secrets` | `.env`, `.env.accounts`, `.env.card-signers`, `stripe-webhook-secret` (root only, mode 600) |
| `/opt/credeth/runtime/card.env` | rendered by `render-env.sh`: attestor URLs and tokens, HCS topic, webhook secret |
| `/opt/credeth/data` | state: `card/card.db`, `mcp/`, `signers/` (attestor env files and decision records), `auth/` (token signing key), `bridge/`, `officer/`, `caddy/` (certificates) |
| `/opt/credeth/deploy.conf` | domain, frontend URL, CORS origins, demo grant, merchant origins |

Back up `/opt/credeth/data` before you change anything. The card DB, the attestor records and the bridge store are not stored anywhere else.

**Do not run the backend locally at the same time.** Both would sign as the same demo accounts. The card service's state was moved to the VM on 2026-12-06, so a local card service would start from an older database.

## Stripe

A test-mode webhook endpoint (`we_1UjdfhKtT2ooNuKJNDBpT5me`) sends `payment_intent.amount_capturable_updated`, `payment_intent.canceled`, `charge.dispute.created` and `charge.dispute.closed` to `https://card.34-100-202-7.sslip.io/webhooks/stripe`. Its signing secret is in `deploy/gcp/.stripe-webhook-secret` (gitignored) and on the VM. `stripe listen` is no longer needed.

## Turning on the officer and the bridge

- **Credit Officer:** set `ANTHROPIC_API_KEY` in `.env` (it is empty now; locally the officer used Ollama). Then run `deploy/gcp/deploy.sh secrets` and `OFFICER=1 deploy/gcp/deploy.sh up`. Each cycle publishes to HCS and may act on testnet. Try it first with
  `ssh` + `docker compose --profile officer run --rm --no-deps officer pnpm officer --dry-run --once`.
- **Bridge:** provision the treasury and deploy `CredEthTopUp` (docs/BLOXCHAIN.md section 3). That writes `deployments/base-sepolia/treasury.json` and `topup.json`. Then run `deploy/gcp/deploy.sh code` and `TREASURY=1 OFFICER=1 deploy/gcp/deploy.sh up`.

## Security

- `AUTH_DEMO_GRANT=true` on a public host means anyone who opens the sign-in page can approve a seller token. With agent keys in process, that token can open facilities and spend lenders' testnet USDC. Set `AUTH_DEMO_GRANT=false deploy/gcp/deploy.sh config` and then `up` to turn it off. The website and card jobs still work without it.
- `POST /jobs` on the card service is public (rate limited per client). Set `CARD_CREATE_KEYS` to require a bearer key.
- Keys are testnet demo keys, and Stripe runs in test mode only.

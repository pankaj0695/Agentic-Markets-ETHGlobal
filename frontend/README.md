This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Agent dashboard

`/dashboard` is a public, read-only page (no password) where anyone follows one agent connected to the CredETH MCP server. Pick an agent from the registered list or paste its EVM address or UAID; the choice lives in the URL (`/dashboard#agent=0x…`), so the link can be shared, and the browser reopens the last agent it followed.

- **Every role**: KYA identity, the wallet's live USDC and HBAR balance (read straight from the Hedera mirror node), and the MCP activity log: each tool call (`open_facility`, `commit_spend`, `buy_with_credit`, …), its outcome, amount and HashScan proof. Rows expand to the raw audit record and the log exports as JSON.
- **Seller**: credit raised, credit available, spent by its worker agents and owed to lenders; each worker's budget, spending and guardrail blocks; its invoices; and payback (received from buyers, paid to lenders first, kept).
- **Buyer**: total due, next payment date, whether the wallet covers the dues, invoices due (soonest first) and payment history with the lender/seller split.
- **Lender**: capital, amount lent to sellers, blended return (base and credit APR), fees earned, liquidity split (lent vs idle) across its credit and base-yield strategies, and its positions.
- **Worker**: budget, x402 spending, reservations and merchants.

It uses the same read API as the admin console (`/events`, `/agents`, `/lenders`, plus `/receivables/:id` for live state and debt) and shows the same labelled sample data when the MCP server is offline.

| Variable | Default | Use |
|---|---|---|
| `NEXT_PUBLIC_MIRROR_URL` | `https://testnet.mirrornode.hedera.com` | Hedera mirror node for wallet balances |
| `NEXT_PUBLIC_USDC_TOKEN_ID` | `0.0.429274` | USDC token whose balance is shown |

## Backend URLs

Every backend URL defaults to the hosted backend (`src/lib/endpoints.ts`), so the site and its docs point at the deployed services. Against a local stack, set them when starting the dev server:

```bash
NEXT_PUBLIC_API_URL=http://localhost:4030 NEXT_PUBLIC_AUTH_URL=http://localhost:4020 \
NEXT_PUBLIC_CARD_URL=http://localhost:4050 NEXT_PUBLIC_BRIDGE_URL=http://localhost:4040 pnpm -F frontend dev
```

| Variable | Default | Use |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | `https://api.34-100-202-7.sslip.io` | MCP server and read API (the MCP endpoint is `<url>/mcp`) |
| `NEXT_PUBLIC_AUTH_URL` | `https://auth.34-100-202-7.sslip.io` | Authorization server shown in the docs |
| `NEXT_PUBLIC_CARD_URL` | `https://card.34-100-202-7.sslip.io` | Card jobs service |
| `NEXT_PUBLIC_BRIDGE_URL` | `https://bridge.34-100-202-7.sslip.io` | Treasury bridge |

## Admin console

`/admin` is a live view of the AI agents connected to the CredETH MCP server: who they are, what they did, and the Hedera proof of every action. It polls the MCP server's read API in two loops: `/health` and `/events` every 3 seconds (they set the connection status), and the slower, chain-derived `/agents` and `/lenders` every 10 seconds, so the activity shows before the stats arrive. The last live data is kept in localStorage and shown at once on reload. Previous runs (one per invoice) come from the server's persisted audit log.

1. Start the MCP server (`pnpm -F @credeth/mcp start`, port 4030). Its `CORS_ORIGINS` must include this app's origin (default `http://localhost:3000`).
2. Open `http://localhost:3000/admin` and sign in with the admin password (default `admin@01`).

If the MCP server is unreachable, the console keeps showing the last data it received. If it never connected, it shows sample data under a "Sample data · MCP server offline" banner.

| Variable | Default | Use |
|---|---|---|
| `ADMIN_PASSWORD` | `admin@01` | Admin console password (checked server-side) |
| `ADMIN_SESSION_SECRET` | demo constant | Signs the session cookie; set your own outside a local demo |
| `NEXT_PUBLIC_API_URL` | `https://api.34-100-202-7.sslip.io` (hosted) | MCP server read API |
| `NEXT_PUBLIC_HCS_TOPIC_ID` | `0.0.11338927` | HCS audit topic used for proof links |

The password gates the page only. The read API it displays is public by design (hashes, addresses and amounts), and the session is a demo-grade signed cookie with no revocation.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

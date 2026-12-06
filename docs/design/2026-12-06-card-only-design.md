# Card-only CredETH: design

Date: 2026-12-06. Status: proposed, waiting for approval.

## Intent

CredETH is demoed and judged as one story: **a customer hires an AI agent with a debit card, lenders advance USDC against the card hold, the agent spends it on paid x402 APIs, and the card payment repays the lenders.** Invoice financing (a seller agent uploading a signed invoice PDF) is dropped from the product. The demo has to run end to end, live on Hedera testnet.

## Goals

- Every user-facing surface (website, README, docs, architecture diagram) tells the card story only.
- The card flow runs live: Stripe test hold, hold attested on-chain, receivable funded by Aqua lender strategies, x402 spend, capture, repayment.
- The Credit Officer (Hedera track) and the Bloxchain treasury (ParticleCS track) stay, described as serving card jobs.

## Non-goals

- No rewrite of the credit engine. A card hold is registered as a receivable with the card guarantor as its buyer, so the receivable registry, credit facility, repayment router and Aqua strategies stay exactly as they are.
- No renaming of internal identifiers (`Invoice` types in the seller agent, `detailsCommitment`). Renaming is churn with no demo value.
- Historical records in `docs/EVIDENCE.md` and `deployments/testnet/` stay: they are records of what happened, not product copy.

## Anti-goals

- Anything that breaks the card flow's financing path to remove a word.
- A demo that only works on the in-memory card service.

## Approaches considered

1. **Resume the scripted redeploy, then make the product card-only** (chosen by the owner). The testnet credit stack predates the risk-slab code, so lender discovery crashes for every flow, card included. `scripts/c4-redeploy-prepare.ts` and the C2 to C4 scripts redeploy it; the card flow then funds for real.
2. In-memory card service only. Shows the journey, nothing on-chain. Rejected: the tracks are judged on Hedera evidence.
3. Live hold and capture with financing skipped. Rejected: lenders are the product.

## What changes

**Removed (invoice-only):**

- Invoice PDF upload and extraction: the `upload_invoice_document` and `get_invoice_document` MCP tools, `GET /invoices/:keccak`, `agents/src/invoicePdf.ts`, the PO-1003 fixtures, `scripts/make-invoice-fixture.ts`, `scripts/c9-invoice-verify.ts`.
- The invoice demo runner (`pnpm demo`, `agents/src/demo/`), replaced by a card demo runner.
- On the website: the card/invoice toggle on the landing flow (card only), invoice copy in the hero, metadata and docs page, the seller "upload invoice" and buyer "invoices due" views on the dashboard. Receivables are shown as card jobs.

**Kept and reframed:**

- Receivable registry, credit facility, repayment router, Aqua strategies, spend wallets, x402 merchant.
- Credit Officer: watches card-job receivables and lender strategies.
- Bloxchain treasury: tops up worker spend wallets for card jobs.
- Card stack (HoldAttestor, SettlementVault, StakeVaultV2, Council, Timelock).

**Docs:** README, `docs/SUBMISSION.md`, `docs/PITCH.md`, `docs/HEDERA.md`, `docs/BLOXCHAIN.md`, `docs/1INCH.md`, `docs/API.md` and the architecture diagram lead with the card flow. `CLAUDE.md`, `AGENTS.md` and `context.md` are updated to match.

**Demo readiness:**

- The redeploy: prepare, `c2-register-demo --skip-rejections`, `c3-deploy`, `c4-deploy-and-wire`, `c4-register`, `c5-allowance`, `c4-ship-strategies`, then `card-ship-liquidity` for the card guarantor.
- One documented start sequence (servers, merchant, Stripe listener, attestors, card service, frontend) and one card job run end to end from the website, with its HashScan links recorded.

## Left to the builder

- Exact dashboard layout for card jobs, within the existing design system.
- Whether the removed invoice tools leave stubs; default is to delete them with their tests.

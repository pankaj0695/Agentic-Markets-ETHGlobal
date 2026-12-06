# Card-only CredETH Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** CredETH demos one story, card-backed agent jobs financed by Hedera lenders, live on testnet end to end.

**Architecture:** The testnet credit stack is redeployed with the scripted risk-pricing redeploy so lender discovery works again. Invoice-document code and the invoice demo are deleted. The card service keeps financing card holds as receivables through the same MCP tools. Website and docs are rewritten around the card flow.

**Tech Stack:** pnpm monorepo, TypeScript (vitest), Next.js 16 frontend, Foundry contracts, Hedera testnet (Hashio relay, mirror node, HCS), Stripe test mode.

**Spec:** `docs/design/2026-12-06-card-only-design.md`

## Global Constraints

- Stripe test keys only (`sk_test_` / `rk_test_`).
- Never print, edit or commit `.env`, `.env.accounts`, `.env.card-signers`. Never run `scripts/setup-accounts.ts`.
- Do not edit `contracts/src/core`, `contracts/src/aqua`, `casheth-paid-apis/`. `deployments/testnet/addresses.json` is written only by the redeploy scripts (owner go-ahead given 2026-12-06).
- Commits: conventional messages, files staged by explicit path, no co-author or AI attribution lines. Never stage `frontend/AGENTS.md`.
- Internal identifiers (`Invoice` types, `detailsCommitment`) are not renamed.
- `docs/EVIDENCE.md` history and `deployments/testnet/` records are not rewritten.

## Review Focus

1. Lenders do not cover a card job (cap or balance): the job fails financing and the hold is released; nothing is charged.
2. The Hashio relay fails mid-financing: a retry resumes the same receivable (`CreditPort.finance` is resumable), never a second one.
3. Old strategies still open on the replaced router: discovery filters by the new `swapRouter` app and ignores them.
4. The dashboard with no events yet: empty states, no spinner that never ends, no 500.
5. Stripe listener not running: the job stays `requested` and the job page says it is waiting for the card hold.

---

### Task 1: Redeploy the credit stack

**Files:** written by the scripts: `deployments/testnet/{addresses,c2,c3,c4,strategies}.json`, `deployments/testnet/archive-2026-11-07-risk-pricing.json`.

- [ ] Step 1: `pnpm tsx scripts/c4-redeploy-prepare.ts`. Expected: docks listed, `archived to ...`.
- [ ] Step 2: with `FORGE=$HOME/.foundry/bin/forge`, run in order `c2-register-demo.ts --skip-rejections`, `c3-deploy.ts`, `c4-deploy-and-wire.ts`, `c4-register.ts`, `c5-allowance.ts`, `c4-ship-strategies.ts`. Each must end without an error line. `c4-open-facility.ts` is not run (it funds the invoice PO-1002).
- [ ] Step 3: `pnpm servers`, then `curl localhost:4030/lenders` and `/agents`. Expected: 200, lenders A to D with credit strategies.
- [ ] Step 4: `pnpm card:liquidity --lender A --usdc 20 --max-per-buyer 1000` (dry run), then `--send`. Expected: the new strategy is discovered with its cap.
- [ ] Step 5: `pnpm officer --dry-run`. Expected: a cycle prints, nothing executed.

### Task 2: Delete the invoice-document feature from the MCP server

**Files:**
- Delete: `apps/mcp-server/src/invoices/` (all), `apps/mcp-server/src/orchestrator/invoices.ts`
- Modify: `apps/mcp-server/src/tools.ts` (drop `upload_invoice_document`, `get_invoice_document`, the `documentKeccak` input of `upload_receivable`), `apps/mcp-server/src/orchestrator/receivables.ts` (commitment comes from `detailsCommitment` only; drop `INVOICE_MISMATCH` and the `document` field of the status), `orchestrator/types.ts` (drop `invoices`, the extractor and HFS ports), `live.ts` (drop their wiring), `server.ts` (drop `GET /invoices/:keccak`), `test/fakes.ts`, `tools.test.ts`.

**Interfaces:** Produces: `upload_receivable` requires `detailsCommitment` (hex32). Card's `mcpCredit` already passes it.

- [ ] Step 1: in `tools.test.ts`, assert the tool list excludes `upload_invoice_document` and `get_invoice_document`, and that `upload_receivable` without `detailsCommitment` fails `BAD_INPUT`.
- [ ] Step 2: run `pnpm -F @credeth/mcp-server test`. Expected: the new assertions fail.
- [ ] Step 3: delete and modify the files above.
- [ ] Step 4: `pnpm -F @credeth/mcp-server test && pnpm -F @credeth/mcp-server build`. Expected: pass.
- [ ] Step 5: commit `refactor(mcp-server): remove the invoice document tools; receivables carry a details commitment`.

### Task 3: Delete the invoice demo and invoice fixtures; add the card demo command

**Files:**
- Delete: `agents/src/invoicePdf.ts`, `agents/src/invoicePdf.test.ts`, `agents/src/demo/`, `agents/src/demo.ts`, `agents/src/demo.test.ts`, the PO-1002/PO-1003 fixtures in `agents/src/fixtures.ts` and `agents/fixtures/invoice-*`, `scripts/c9-invoice-verify.ts`, `scripts/make-invoice-fixture.ts`, `scripts/lib/invoice.ts`, `scripts/lib/invoice.test.ts`, `.claude/agents` and skills that drive the invoice demo if present.
- Modify: `agents/src/seller.ts` (drop the `invoiceFile` path), `agents/src/index.ts` exports, `agents/package.json` and root `package.json` (`demo` runs `scripts/card-demo/demo.sh`).
- Create: `scripts/card-demo/demo.sh`: checks every service is up (auth 4020, MCP 4030, merchant 3003, attestors, card 4050), then runs `job.sh new`, polls `job.sh show` until `passed` or a failure state (10 s interval, 15 min cap), runs `job.sh accept 5`, polls until `settled`, and prints the job's HashScan and HCS links.

- [ ] Step 1: delete and modify; `pnpm -r build && pnpm -F @credeth/agents test`. Expected: pass.
- [ ] Step 2: `bash -n scripts/card-demo/demo.sh` and a run with the card service down. Expected: it names the missing service and exits 1.
- [ ] Step 3: commit `refactor: drop the invoice demo; pnpm demo runs a card job`.

### Task 4: Website, card only

**Files:** `frontend/src/components/landing/flow.ts` (one mode, card), `FlowDiagram.tsx` (no mode toggle), `Landing.tsx` and `app/layout.tsx` (copy below), `lib/content.ts` (tool list and errors without invoice documents), `app/docs/page.tsx`, `components/dashboard/*` and `lib/dashboard/derive.ts` (receivables shown as card jobs; the seller view is the operator's, the buyer view is the guarantor's), `lib/admin/narrate.ts`, and their tests.

Copy: hero sub `Lenders advance USDC against a customer's card hold. Your agent spends it on paid APIs. The card payment repays the lenders first.`; metadata description the same sentence, third person.

- [ ] Step 1: update the tests first: `FlowDiagram.test.tsx` expects no mode toggle and the card steps; `content.test.ts` expects no `upload_invoice_document`; dashboard tests expect "Card jobs" where they read "Invoices".
- [ ] Step 2: `pnpm -F frontend test`. Expected: those fail.
- [ ] Step 3: implement.
- [ ] Step 4: `pnpm -F frontend test && pnpm -F frontend build && pnpm -F frontend lint`. Expected: pass. `git grep -i invoice frontend/src` lists only internal identifiers.
- [ ] Step 5: commit `feat(frontend): card-only product copy, landing flow and dashboard`.

### Task 5: Docs, README, diagram

**Files:** `README.md`, `docs/SUBMISSION.md`, `docs/PITCH.md`, `docs/HEDERA.md`, `docs/BLOXCHAIN.md`, `docs/1INCH.md`, `docs/API.md`, `docs/CARD_RUN.md`, `diagrams/credeth-architecture.{excalidraw,svg,png}`, `CLAUDE.md`, `AGENTS.md`, `context.md`, `docs/screenshots/*`.

- [ ] Step 1: the diagram's flow is card hold → attested receivable → lenders → worker x402 → capture → repay; regenerate with `gen_simple.py` and render.
- [ ] Step 2: rewrite the docs; new addresses from `addresses.json`; the README quick start is the Task 6 start sequence.
- [ ] Step 3: `git grep -il invoice -- README.md docs/*.md ':!docs/EVIDENCE.md' ':!docs/design'` lists only lines that explain a card hold is registered as a receivable.
- [ ] Step 4: commit `docs: card-only README, docs and architecture diagram`.

### Task 6: Live card demo

- [ ] Step 1: start auth/MCP, merchant, `stripe listen`, attestors, `card.sh`, frontend (`NEXT_PUBLIC_CARD_URL=http://localhost:4050`).
- [ ] Step 2: hire an agent on `/hire` with Stripe test card 4242; follow `/hire/[id]` to `passed`; accept with 5 stars; `/audit/[id]` shows `settled` with HashScan links.
- [ ] Step 3: `pnpm demo` does the same from the command line.
- [ ] Step 4: `pnpm card:reconcile`; `/audit/reserves` balances.
- [ ] Step 5: record the run in `docs/EVIDENCE.md` (new section), refresh screenshots, update `context.md`; commit `docs(evidence): live card job on the redeployed stack`.

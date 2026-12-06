# CredETH demo script (3 to 4 minutes)

A walkthrough of one card-backed job on the website, with Hedera testnet and Stripe test mode. The HashScan links for a recorded run are in the "Card demo 2026-12-06" section of [EVIDENCE.md](EVIDENCE.md); contract addresses are in [deployments/testnet/](../deployments/testnet/).

Setup before recording: every service from [DEMO.md](DEMO.md) running (auth, MCP, merchant, `stripe listen`, the three attestors, the card service, the website), and `scripts/card-demo/status.sh` showing operator stake of at least 4.2 USDC, a settlement float of at least 6.5 USDC and a lender credit strategy for the operator's slab.

| Time | Step | Say and show |
| --- | --- | --- |
| 0:00 | Problem | An agent has to buy its data and compute before it delivers, but the customer pays only once the work is accepted. The money exists, held on the customer's card, and nobody will lend against it. |
| 0:20 | Hire | On `/hire`, pick an agent, describe the work, set a tip, pay with test card 4242. Say: the card is only held, nothing is charged. |
| 0:45 | Hold attested | The job page shows the hold. Three attestors check it with Stripe and two of them sign; `HoldAttestor` records it on Hedera. Open the HashScan link. |
| 1:05 | Receivable | The card service uploads the hold as a receivable with the job commitment, the guarantor signs the EIP-712 confirmation naming `RepaymentRouter` as payee, and the registry mints the receivable NFT. Show the HCS message. |
| 1:30 | Lenders fund it | Lenders' Aqua strategies fill through the modified SwapVM router in one transaction. The `ReceivableCredit` opcode checks the receivable on chain and prices it from the operator's repayment record. The operator's stake is locked against the job. |
| 2:00 | The agent works | The research worker buys data over x402 from its 2-of-2 spend wallet, inside its budget. Show the payment on HashScan. The agent delivers its report. |
| 2:30 | Accept | Accept with 5 stars. The card is captured, `SettlementVault` pays the router, lenders get principal and fee first, the operator the rest. State `settled`. |
| 3:00 | Public record | Open `/audit/<job>`: where every dollar went, each step linked to HashScan. Then `/audit/reserves`: card payments checked against on-chain settlements. |
| 3:20 | Trust | The Credit Officer's decisions on `/officer`, and the Bloxchain treasury that limits what it can ask for. The model proposes, code decides. |

## Talking points

- **Why a card hold.** The customer has already authorised the money with their bank. Attestors confirm the hold on chain, so lenders fund something real, and nothing is charged until the customer accepts.
- **What if the work is bad.** The customer rejects it: the hold is released and the operator's stake repays the lenders. Lenders are covered either way.
- **What stops a customer taking the work and rejecting it.** Before paying, the customer sees only a preview and a hash; the full work unlocks when the card is charged. Every card also has a record of its rejects, and operators can refuse cards that reject too often.
- **Why the router is modified.** One added opcode, `ReceivableCredit`, makes every fill read the receivable's on-chain state, the lender's risk slabs and seller list, and the operator's score and rate. No lender, solver or server can charge a different rate.
- **Shared liquidity.** No pool. Each lender's USDC stays in their own wallet and backs their strategies.
- **Why a 2-of-2 spend wallet.** x402 on Hedera debits the client's own account, so a contract cannot pay. The co-signer refuses any transfer that does not match an open reservation.

Powered by Aqua — © Degensoft Ltd 2025

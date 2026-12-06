# CredETH demo video: storyboard

Length: 3:40 (220 s, 6599 frames at 30 fps, 1920×1080); scene timings come from the recorded markers, so the per-scene times below are approximate. No audio track; the voiceover is read from `script/CredETH-voiceover-script.pdf`.

Footage is recorded live from the website on Hedera testnet with Stripe in test mode (`recorder/`), sped up where the chain is working, and framed in a browser window with step labels, callouts and zooms.

| # | Time | Scene | Visuals | On-screen callouts |
|---|---|---|---|---|
| 1 | 0:00–0:08 | Cold open | Shield logo draws in, orange glow, wordmark and tagline | "Working capital for AI agents" |
| 2 | 0:08–0:22 | The problem | Three cards appear in turn: the agent pays first, the customer pays last, nobody lends against a card hold | "Agents buy before they get paid" |
| 3 | 0:22–0:34 | The idea | Live landing page: hero and animated money-flow diagram | "A card hold becomes credit" |
| 4 | 0:34–0:56 | Step 1: Hire | Live `/hire`: pick Research Bot, type the brief, pick a 30% tip, continue; Stripe test checkout with card 4242; back to the job page, state "held" | "Card held, not charged", "Stripe test mode" |
| 5 | 0:56–1:18 | Steps 2–3: Attest and fund | Job page moves held → financed (sped up); split screen with the operator's live dashboard: credit raised appears | "2 of 3 attestors sign on Hedera", "Guarantor signs EIP-712", "Lenders fill through 1inch Aqua" |
| 6 | 1:18–1:36 | Step 4: The agent works | Worker's spending view: x402 purchase from the 2-of-2 wallet; job page shows a preview of the delivered report, the full text locked | "Paid API over x402", "Co-signed, inside its budget" |
| 7 | 1:36–1:58 | Step 5: Accept, lenders repaid first | Preview, 5 stars, "Accept, pay $6.50 and unlock the work"; captured → settled; the full report unlocks with its hash check; animated split of the $6.50 | "Lenders repaid first" |
| 8 | 1:58–2:16 | Proof | Public record `/audit/<job>` scroll; `/audit/reserves` "Books balance" with the HCS fingerprint | "Every step on HashScan", "Proof of reserves on HCS" |
| 9 | 2:16–2:46 | If it goes wrong | A second live job; the customer reads the preview and rejects: hold released, nothing charged, the full work stays locked, operator stake repays lenders ("covered") | "Nothing charged", "Stake covers the lenders" |
| 10 | 2:46–3:06 | Under the hood | Animated tiles: Hedera (HTS, HCS, HSS, threshold keys), ParticleCS Bloxchain governed treasury, x402, Stripe holds + attestor quorum, Council + Timelock | – |
| 11 | 3:06–3:20 | Close | Logo, "Lenders are covered either way", live on Hedera testnet, repo link | – |

## Recordings (`public/rec/`)

| File | What | How |
|---|---|---|
| `landing.mp4` | Home page hero with the flow diagram playing | one tab, ~15 s |
| `happy-customer.mp4` | Hire → Stripe checkout → job page through accept and settle | tab A, continuous |
| `happy-operator.mp4` | The operator's dashboard, recorded at the same time as tab A | tab B, switches views as the job moves |
| `proof.mp4` | Worker spending, lender positions, `/audit/<job>`, `/audit/reserves` | one tab after settle and reconcile |
| `reject-customer.mp4` | Second job: hire → checkout → delivered → reject → covered | tab A |
| `reject-audit.mp4` | Public record of the rejected job | one tab |

Each recording writes `<name>.markers.json`: seconds from its start for every state change and action, used to place cuts and speed-ups.

# The CredETH governed treasury (Bloxchain on Base Sepolia)

The lender's reserve sits in a Bloxchain `BasicAccount` on **Base Sepolia (chain id 84532)**. The Credit Officer agent can ask it for capital, and that is all it can do. Small top-ups go through instantly under the caps. Large ones become time-locked requests that the owner approves or cancels with a phone passkey. Anything else the officer's key tries is rejected on chain.

<p align="center">
  <img src="../diagrams/credeth-architecture.png" alt="CredETH architecture: the Credit Officer asks the Bloxchain governed treasury for capital; small top-ups pass, large ones wait for the owner, anything else is rejected on chain" width="100%">
</p>

Bloxchain is not deployed on Hedera, so the treasury lives on Base Sepolia, and a **trusted bridge relayer** (`apps/bridge`) pays every approved top-up out to the officer's lender wallet on Hedera.

| | |
|---|---|
| Packages | `@bloxchain/contracts` **2.0.0**, `@bloxchain/sdk` **2.0.2** (exact versions) |
| Mint | Official `BasicFactory` [`0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8`](https://sepolia.basescan.org/address/0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8), `BasicAccount` implementation [`0xcD82b509a099B69e612eBC8c20bBe9f900b17402`](https://sepolia.basescan.org/address/0xcD82b509a099B69e612eBC8c20bBe9f900b17402), both read from the SDK's `official-deployed-addresses.json` (`resolveOfficialNetwork`, `getOfficialBasicMint`) |
| Treasury account | *pending the live provision*: `deployments/base-sepolia/treasury.json` |
| `CredEthTopUp` | *pending the live deploy*: `deployments/base-sepolia/topup.json` |
| Code | `packages/treasury` (provision, configure, requests, review, status), `contracts/src/treasury/CredEthTopUp.sol`, `apps/bridge`, `frontend/src/lib/passkey`, `frontend/src/lib/treasury` |

## 1. The pieces

```
officer key ──(meta-tx: requestAndApprove)──► bridge (broadcaster) ──► BasicAccount ──► CredEthTopUp.topUpInstant ──► USDC to reserve, TopUp event
officer key ──(executeWithTimeLock)──────────────────────────────────► BasicAccount  (PENDING, time-locked)
owner passkey ──(meta-tx: approve / cancel)─► bridge (broadcaster) ──► BasicAccount ──► CredEthTopUp.topUpReviewed ──► TopUp event
TopUp event ──► bridge watcher ──► mirror check ──► USDC on Hedera to the officer's lender wallet (memo c2e:<ref>)
```

**`CredEthTopUp`** is the only contract the officer may reach. A Bloxchain whitelist says *which* contract a role may call, not *how much*, so the limits live in this contract:

- `topUpInstant(amount, ref)`: at most `SMALL_CAP` per call and `DAILY_CAP` per UTC day.
- `topUpReviewed(amount, ref)`: at most `LARGE_CAP`, reachable only through the time-locked path.
- Only `ACCOUNT` (the treasury) may call it. The USDC goes to the fixed `RESERVE` and the `TopUp` event names the fixed `HEDERA_RECIPIENT`, so the event can name no one else. Each `ref` (the officer's decision reference) is single-use.
- The account's **exact** USDC allowance to TopUp (never max) is the total the officer can ever move.

Defaults: `SMALL_CAP` 2 USDC, `DAILY_CAP` 6 USDC, `LARGE_CAP` 20 USDC (`TOPUP_*_CAP_USDC`). Testnet balances are tight, so the caps are small on purpose. The officer refuses to start if its mandate disagrees with the deployed caps.

## 2. Roles and grants

| Role | Who | Holds |
|---|---|---|
| `OWNER` | The lender, through the passkey vault on their phone | Signs meta-approve / meta-cancel of reviewed top-ups; signs the USDC allowance; signs the setup batches |
| `BROADCASTER` | The bridge's broadcaster key (`TREASURY_BROADCASTER_KEY`) | Submits signed meta-transactions and pays gas; cannot sign anything itself |
| `RECOVERY` | `TREASURY_RECOVERY_ADDRESS` | Bloxchain's recovery role (unused in the demo flows) |
| `CASH2ETH_OFFICER` (`0x2c4a4315…334f9f`, max 2 wallets) | The Credit Officer's treasury key (`TREASURY_OFFICER_KEY`) | Requests top-ups only |

Function grants added by `treasury:configure` (everything else comes from `initialize`):

| Selector | Operation | Officer | Owner | Broadcaster | Whitelisted target |
|---|---|---|---|---|---|
| `topUpInstant(uint256,bytes32)` `0x0f2fa671` | `CASH2ETH_TOPUP_INSTANT` | `SIGN_META_REQUEST_AND_APPROVE` | none | `EXECUTE_META_REQUEST_AND_APPROVE` | `CredEthTopUp` |
| `topUpReviewed(uint256,bytes32)` `0x1913a5e1` | `CASH2ETH_TOPUP_REVIEWED` | `EXECUTE_TIME_DELAY_REQUEST` | `SIGN_META_APPROVE`, `SIGN_META_CANCEL` | `EXECUTE_META_APPROVE`, `EXECUTE_META_CANCEL` | `CredEthTopUp` |
| `approve(address,uint256)` `0x095ea7b3` | `CASH2ETH_USDC_APPROVE` | none | `SIGN_META_REQUEST_AND_APPROVE` | `EXECUTE_META_REQUEST_AND_APPROVE` | USDC |
| `requestAndApproveExecution` (handler) | built-in | `SIGN_META_REQUEST_AND_APPROVE` | from `initialize` | from `initialize` | |
| `executeWithTimeLock` (handler) | built-in | `EXECUTE_TIME_DELAY_REQUEST` | from `initialize` | from `initialize` | |

The officer never gets `transfer`, `approve` or any config selector. It also cannot approve its own reviewed request: nobody holds `EXECUTE_TIME_DELAY_APPROVE`, so a reviewed top-up stays **PENDING** until the owner approves or cancels it by meta-transaction.

### Bloxchain details we had to get right

- EngineBlox checks permission on the **execution selector and on the handler selector** the call arrives through. The officer's runtime role therefore needs its own grants on `requestAndApproveExecution` and `executeWithTimeLock`.
- `REGISTER_FUNCTION` gives a selector `handlerForSelectors: [self]`, so every grant on a runtime-registered selector must self-reference.
- One grant cannot hold both a meta-sign and a meta-execute action on the same selector (`ConflictingMetaTxPermissions`). That is why the owner and officer sign and the broadcaster submits.
- `initialize` registers `transfer` but not `approve`, so the guard batch registers `approve(address,uint256)`.
- A meta-approve skips the time lock. The owner's approval executes at once, and the time lock bounds only the non-meta path.
- Registry views are role-gated, so reads go out with `account` set to the owner (`readerFor`).
- A mined transaction is not a successful one. `confirmInner` reads the inner Bloxchain record from the receipt (`readInnerOutcomes`, or `txIdFromReceipt` for a PENDING request) and fails on a failed inner status.

## 3. Setup (one time)

```bash
# .env: BASE_SEPOLIA_RPC, BASE_USDC, TREASURY_OWNER_KEY, TREASURY_BROADCASTER_KEY, TREASURY_OFFICER_KEY,
#       TREASURY_RECOVERY_ADDRESS, TREASURY_TIMELOCK_SEC (default 86400). Owner and broadcaster need Base Sepolia ETH.
pnpm treasury:provision                 # owner EOA mints the BasicAccount -> deployments/base-sepolia/treasury.json (idempotent)
cd contracts && RESERVE=0x<bridge custody> HEDERA_RECIPIENT=0x<officer lender wallet EVM> \
  forge script script/DeployTopUp.s.sol --rpc-url $BASE_SEPOLIA_RPC --private-key $TREASURY_BROADCASTER_KEY --broadcast
cd ..                                   # -> deployments/base-sepolia/topup.json
pnpm treasury:configure                 # guard batch + role batch (owner signs, broadcaster submits), then flowReadiness must be open
pnpm treasury:approve-usdc --amount 20  # exact USDC allowance to TopUp: caps everything the officer can ever move
pnpm treasury:status                    # roles, whitelists, caps, allowance, pending requests, flowReadiness
```

Every step is safe to re-run. `configure` reads the account back first and sends only the missing rows. It refuses to overwrite an existing narrower grant: the handler grants cannot be revoked, so a person must decide that. Then:

1. Fund the account with Base Sepolia USDC.
2. Start the bridge: `pnpm bridge` (`BRIDGE_RESERVE_ACCOUNT` set means it pays out on Hedera).
3. On the owner's phone, open `/treasury` → **Advanced** → paste `TREASURY_OWNER_KEY` once. The key is encrypted behind a new passkey (WebAuthn PRF → HKDF → AES-GCM, in IndexedDB). Delete it from `.env`. From now on the owner key exists only inside the passkey vault.

### `flowReadiness`

*Pending the live configure.* The output of `pnpm treasury:status` will be pasted here. Each flow (`instant top-up`, `reviewed top-up`, `USDC allowance`) must say `open`, and `configure` exits non-zero otherwise.

## 4. The owner's approvals

The owner app never sends a transaction and never needs gas:

1. `/treasury` lists PENDING reviewed top-ups in dollars, each with the officer's rationale (looked up by `ref` in `/officer/decisions`).
2. **Approve** or **Cancel** triggers a passkey prompt, which unlocks the vault (cached for 5 minutes).
3. The bridge builds the unsigned meta-transaction (`POST /meta/build`). It has the role-gated chain reads.
4. The browser **does not trust that digest**. It recomputes the EIP-712 hash from the meta-transaction itself (a port of the SDK's `buildMetaTxTypedData`, tested against an SDK-generated fixture), with the domain pinned to this account and chain 84532. It also checks the handler (`approveTimeLockExecutionWithMetaTx` / `cancelTimeLockExecutionWithMetaTx`), the action (`SIGN_META_APPROVE` / `SIGN_META_CANCEL`), the clicked request id and the TopUp target. A compromised bridge can at most get a signature for the exact action the owner clicked.
5. The vault key signs the raw digest (`account.sign({ hash })`, not `personal_sign`), and the bridge submits it as the broadcaster (`POST /meta/submit`).
6. The page shows the Base Sepolia transaction, then the Hedera payout once the bridge has paid it.

The bridge submits nothing else: only instant top-ups, the USDC allowance, and approve / cancel of a PENDING reviewed top-up for this account. Config batches never go through it.

## 5. The bridge (trusted relayer)

`apps/bridge` polls `TopUp` logs (in ranges of at most 1,000 blocks) and pays the same USDC amount on Hedera from `BRIDGE_RESERVE_ACCOUNT` to the officer's lender wallet:

- **Exactly once.** Each event is keyed `baseTx:logIndex`. Every payout carries the memo `c2e:<ref>`, and the mirror node is asked for a reserve transfer with that memo before **every** payout, the first one included. A payout with an unknown outcome is retried only after 180 s (past Hedera's 120 s transaction validity window) and only if the mirror still shows nothing.
- **Never more than the contract allows.** An event above `LARGE_CAP` or for another recipient is stored as rejected and never paid.
- **Audited.** Each payout is recorded as `TreasuryTopUpBridged` on the HCS audit topic with both explorer links (`POST /operator/events`).

This relayer is a trusted party for the demo. A production version would replace it with a proper cross-chain message or a Bloxchain deployment on Hedera.

## 6. Evidence

*Pending the live runs.* Each first run moves testnet funds and waits for the owner's go-ahead. The links below will be filled in from those runs and mirrored in [EVIDENCE.md](EVIDENCE.md).

| Step | Explorer link |
|---|---|
| Mint (`BasicFactory`) | pending |
| Guard-config batch (register functions, whitelist TopUp and USDC) | pending |
| Role-config batch (officer role, wallet, grants) | pending |
| USDC allowance to TopUp (owner meta-tx) | pending |
| **Allowed:** instant top-up of 2 USDC + Hedera payout | pending / pending |
| **Held:** reviewed request of 15 USDC (PENDING) + owner passkey approval + Hedera payout | pending / pending / pending |
| **Cancelled:** a second reviewed request cancelled by the owner | pending |
| **Rejected on chain:** officer key tries `USDC.transfer(officer, 5 USDC)` through `requestAndApproveExecution` (expected `NoPermission`) | pending |
| **Rejected on chain:** officer key tries a non-whitelisted target (expected `TargetNotWhitelisted`) | pending |

Before the rejected-action runs are recorded, both will be run once to confirm the revert reasons. If a failing inner call is recorded as a failed status instead of a revert, that status is what goes here.

## 7. Tests

- `pnpm -F @credeth/treasury test`: batch and grant computation (no conflicting grants, idempotent re-runs), config parsing, the review builders. `TREASURY_LIVE=1` adds a live read-only smoke test.
- `cd contracts && forge test --match-path 'test/treasury/*'`: `CredEthTopUp` caps, daily window, single-use refs, caller and recipient checks.
- `pnpm -F @credeth/bridge test`: what the bridge will and will not submit, exactly-once payouts, the retry window, rejected events.
- `cd frontend && npx vitest run src/lib/passkey src/lib/treasury src/components/owner`: vault encryption, the digest check against the SDK fixture, the approve / cancel flow.

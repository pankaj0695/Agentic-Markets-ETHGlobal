# Bloxchain builder feedback: CredETH

Feedback from building the CredETH governed treasury: one `BasicAccount` on Base Sepolia, minted through the official `BasicFactory`, with `@bloxchain/contracts` 2.0.0 and `@bloxchain/sdk` 2.0.2. An AI Credit Officer holds a narrow runtime role that can only request top-ups from a capped contract. The owner approves or cancels large requests from a phone passkey through meta-transactions, and a broadcaster pays the gas. Setup and evidence: [docs/BLOXCHAIN.md](docs/BLOXCHAIN.md). Code: `packages/treasury`.

## What worked well

- **Official addresses in the package.** `resolveOfficialNetwork` and `getOfficialBasicMint` meant we never copied a factory address by hand, and `basicFactorySendGasLimit` saved us from guessing the mint gas.
- **`flowReadiness`.** One call tells you whether a flow (selector + target + the roles and actions it needs) is actually usable, and names what is missing. We made `treasury:configure` fail unless every flow is open, so a half-configured account cannot ship.
- **Offline encoders.** `encodeRegisterFunction`, `encodeAddTargetToWhitelist`, `encodeCreateRole`, `encodeAddFunctionToRole` and friends let us compute the whole guard and role batches as pure data and unit-test them with no chain. We then read the account back and send only the missing rows, so re-runs are idempotent.
- **`buildMetaTxTypedData` exposed as a function.** We ported the typed-data shape to the browser, so the owner's phone recomputes the digest before signing instead of trusting the server that built the meta-transaction. Having the exact `types` object documented (including `META_TX_TYPED_DATA_TYPES_AS_SIGNED`) made the port straightforward, and we test it against an SDK-generated fixture.
- **"A mined transaction is not a successful one."** `readInnerOutcomes`, `assertInnerSuccess` and `txIdFromReceipt` are the right primitives, and the docs say so plainly.
- **The role model fits agents well.** A runtime role with two wallets max, whitelisted targets, and a sign / execute split between the agent and the broadcaster gave us "the agent can request, the human approves" with no custom contract beyond the spend caps.

## What was confusing

1. **Permission is checked on the handler too.** Granting the officer role `SIGN_META_REQUEST_AND_APPROVE` on `topUpInstant` is not enough: EngineBlox also checks the handler selector the call arrives through (`requestAndApproveExecution`, `executeWithTimeLock`). OWNER and BROADCASTER get those grants from `initialize`, but a runtime role does not. We found this only by reading `EngineBlox.sol`. A sentence in the getting-started guide ("a runtime role needs grants on the execution selector *and* on each handler it uses") would have saved an hour. `flowReadiness` takes a flow's execution selector, so we added a separate handler-grant check to our readiness report.
2. **Handler self-reference.** `REGISTER_FUNCTION` sets `handlerForSelectors: [self]`, so every grant on a runtime-registered selector must list the selector itself. The SDK default does this when `handlerForSelectors` is omitted, which is good. But this rule is easy to miss when writing grants by hand, and nothing in the batch API points at the grant row that breaks it.
3. **Three locks, one approval.** A reviewed call is bounded by the time lock, by the role's action bitmap, and by the function whitelist. It took us a while to see that a **meta-approve skips the time lock**. The owner's signed approval executes at once, and the delay only bounds the non-meta `EXECUTE_TIME_DELAY_APPROVE` path. That is what we wanted, but we expected the opposite. A table of which path waits and which does not would help.
4. **`ConflictingMetaTxPermissions`.** One grant cannot hold both a meta-sign and a meta-execute action on the same selector. That makes sense once known (signer and submitter should differ), but we only found it in the protocol source. Our role batch now throws a typed error before sending.
5. **`initialize` registers `transfer` but not `approve`.** We needed the account to give our TopUp contract an exact USDC allowance, and had to `REGISTER_FUNCTION` `approve(address,uint256)` ourselves. Worth a line in the docs, since "approve a spender" is the first thing most treasuries do.
6. **Role-gated views.** `getSupportedFunctions`, `getActiveRolePermissions`, `getFunctionWhitelistTargets` and similar revert unless called from a role holder, so a plain read client gets reverts that look like bugs. We now pass the owner as `account` on every read. A note on the view functions, or one public "describe account" view, would help dashboards.
7. **Handler grants cannot be revoked.** The built-in handler schemas are protected, so the officer's handler grants stay once added. Revoking the officer means removing its wallet from the role. That is fine, but it is not stated anywhere we looked.
8. **`readInnerOutcomes` returns terminal records only.** For `executeWithTimeLock`, the record is PENDING, so it is missing from the outcomes. We had to fall back to `txIdFromReceipt` to learn the new txId. A `readInnerRecords` that also returns PENDING, or a note in the JSDoc, would help.
9. **Protocol version and txId.** On protocol `1.1.0`, request-and-approve meta-transactions sign `txId 0`, where `1.0.0` signs the predicted id. `requestAndApproveTxIdFor` handles it, but the difference is easy to miss when building a meta-transaction by hand.
10. **The mint must come from the owner EOA.** This means the owner key needs gas, and a passkey-only owner cannot mint its own account from a browser without extra work. We set up with a CLI owner key and then moved that key into the passkey vault. A meta-transaction mint, or a documented "mint for owner X from a funded deployer", would make passkey owners first-class.
11. **JSON imports in ESM.** The SDK imports JSON (ABIs, official addresses) with `with { type: 'json' }`. That works in Node with `tsx`. We had to load the official-addresses JSON with `createRequire` in one place, and we kept the SDK out of our Next.js bundle, building unsigned meta-transactions server-side instead.

## Suggestions

- In the getting-started guide, add a short "runtime role for an agent" recipe: register the function, whitelist the target, create the role, add the wallet, grant the execution selector **and** the handler selectors, then check `flowReadiness`.
- Let `flowReadiness` take the handler into account, or add a `handlerReadiness`, so the most common runtime-role mistake shows up before the first `NoPermission`.
- Add a "which path waits" table for the time lock, meta-approve and time-delay approve.
- Add a public (or role-free) read of an account's configuration for explorers and dashboards.
- Add a way to mint for a passkey owner without that owner sending a transaction.
- Name the offending row in batch reverts (index in the batch), especially for grants and whitelist entries.

Thank you for the protocol: the role, whitelist and meta-transaction split is exactly the shape an "agent may request, human approves" product needs.

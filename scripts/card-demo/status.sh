#!/usr/bin/env bash
# Read-only: gas and USDC of the demo accounts the card flow uses, and the card stack's vault state.
# Needs Foundry's `cast` (foundryup) and the gitignored .env and .env.accounts.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
set -a; . "$ROOT/.env.accounts"; . "$ROOT/.env"; set +a
export PATH="$HOME/.foundry/bin:$PATH"; R="$HEDERA_JSON_RPC_URL"; U="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['usdc'])" "$ROOT/deployments/testnet/addresses.json")"
g() { python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['addresses'][sys.argv[2]])" "$ROOT/deployments/testnet/card-stack.json" "$1"; }
c() { cast call "$@" --rpc-url "$R" 2>&1 | head -1; }
SV="$(g stakeVaultV2)"; ST="$(g settlementVault)"
echo "role          account        HBAR      USDC (base units)"
for n in COORDINATOR:opens-facilities COSIGNER:relayer SELLER:operator BUYER:guarantor LENDER_A:lender; do
  a="${n%%:*}_EVM"; printf "%-13s %-14s %-9s %s\n" "${n##*:}" "${n%%:*}" "$(cast balance "${!a}" --rpc-url "$R" -e | cut -c1-7)" "$(c "$U" 'balanceOf(address)(uint256)' "${!a}")"
done
echo "stake vault   reserve $(c "$SV" 'reserve()(uint256)')  operator stake $(c "$SV" 'stakeOf(address)(uint256)' "$SELLER_EVM")  locked $(c "$SV" 'lockedOf(address)(uint256)' "$SELLER_EVM")  debt $(c "$SV" 'debtOf(address)(uint256)' "$SELLER_EVM")"
echo "operator allowance to the vault $(c "$U" 'allowance(address,address)(uint256)' "$SELLER_EVM" "$SV")"
echo "settlement float $(c "$U" 'balanceOf(address)(uint256)' "$ST")"
echo "Rules of thumb: COORDINATOR and COSIGNER need about 10 HBAR each; the float needs price + tip (6.5 USDC for the sample agent) per accepted job."

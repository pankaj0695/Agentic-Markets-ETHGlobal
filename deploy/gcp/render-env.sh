#!/usr/bin/env bash
# Runs ON THE VM. Renders the per-service env files from the secrets in /opt/credeth/secrets, the same way
# scripts/card-demo/attestors.sh and card.sh do locally:
#   /opt/credeth/data/signers/attestor-{1,2,3}.env   each attestor's key, token, port and RPC (mode 600)
#   /opt/credeth/runtime/card.env                    CARD_ATTESTOR_URLS (tokens only), CARD_HCS_TOPIC_ID,
#                                                    STRIPE_WEBHOOK_SECRET of the hosted webhook endpoint
# Values are never printed.
set -euo pipefail
BASE=/opt/credeth
S="$BASE/secrets"
for f in .env .env.accounts .env.card-signers; do
  [ -f "$S/$f" ] || { echo "missing $S/$f" >&2; exit 1; }
done
mkdir -p "$BASE/runtime" "$BASE/data"/{auth,mcp,card,bridge,signers,officer,caddy}
chmod 700 "$BASE/data/signers" "$BASE/runtime"
[ -f "$BASE/data/officer-identity.json" ] || echo '{}' > "$BASE/data/officer-identity.json"

set -a
. "$S/.env.accounts"; . "$S/.env"; . "$S/.env.card-signers"
set +a

for i in 1 2 3; do
  k="ATTESTOR_${i}_KEY"; t="ATTESTOR_${i}_TOKEN"
  ( umask 077; {
    echo "ATTESTOR_KEY=${!k}"
    echo "ATTESTOR_AUTH_TOKEN=${!t}"
    echo "ATTESTOR_PORT=$((4051 + i * 10))"
    echo "HEDERA_JSON_RPC_URL=$HEDERA_JSON_RPC_URL"
    echo "ATTESTOR_STRIPE_KEY=$STRIPE_SECRET_KEY"
    echo "CARD_GUARANTOR_ADDRESS=$BUYER_EVM"
  } > "$BASE/data/signers/attestor-$i.env" )
done

webhook_secret="$STRIPE_WEBHOOK_SECRET"
[ -s "$S/stripe-webhook-secret" ] && webhook_secret="$(tr -d '[:space:]' < "$S/stripe-webhook-secret")"
( umask 077; {
  echo "CARD_ATTESTOR_URLS=http://attestor-1:4061|$ATTESTOR_1_TOKEN,http://attestor-2:4071|$ATTESTOR_2_TOKEN,http://attestor-3:4081|$ATTESTOR_3_TOKEN"
  echo "CARD_HCS_TOPIC_ID=${CARD_HCS_TOPIC_ID:-$HCS_AUDIT_TOPIC_ID}"
  echo "STRIPE_WEBHOOK_SECRET=$webhook_secret"
} > "$BASE/runtime/card.env" )
echo "rendered attestor-{1,2,3}.env and card.env"

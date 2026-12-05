#!/usr/bin/env bash
# Starts the card service (port 4050) in governed, financing-only mode against deployments/testnet/card-stack.json.
#   scripts/card-demo/card.sh
# Start the attestors first (scripts/card-demo/attestors.sh start), plus the auth, MCP and merchant servers and
# `stripe listen` (docs/CARD_RUN.md). Values exported here win over .env; nothing is written to .env.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
for f in .env .env.accounts .env.card-signers; do
  [ -f "$ROOT/$f" ] || { echo "missing $ROOT/$f (ask the project owner for it)" >&2; exit 1; }
done
set -a; . "$ROOT/.env.card-signers"; set +a
export CARD_STACK_FILE="$ROOT/deployments/testnet/card-stack.json"
export CARD_STAKE_CONTROLLER="${CARD_STAKE_CONTROLLER:-COSIGNER}"      # the relayer: StakeVaultV2.controller()
export CARD_DB_FILE="${CARD_DB_FILE:-$ROOT/apps/card/data/demo/card.db}"
export CARD_DATA_FILE="${CARD_DATA_FILE:-data/demo/card.json}"          # no legacy JSON import for this database
mkdir -p "$(dirname "$CARD_DB_FILE")"
export CARD_ATTESTOR_URLS="http://127.0.0.1:4061|$ATTESTOR_1_TOKEN,http://127.0.0.1:4071|$ATTESTOR_2_TOKEN,http://127.0.0.1:4081|$ATTESTOR_3_TOKEN"
# Card events on the Hedera Consensus Service audit topic: defaults to the project's audit topic from .env.
if [ -z "${CARD_HCS_TOPIC_ID:-}" ]; then
  CARD_HCS_TOPIC_ID="$(grep -E '^HCS_AUDIT_TOPIC_ID=' "$ROOT/.env" | head -1 | cut -d= -f2 | cut -d' ' -f1 | tr -d "\"'")"
  export CARD_HCS_TOPIC_ID
fi
cd "$ROOT/apps/card"
exec pnpm start

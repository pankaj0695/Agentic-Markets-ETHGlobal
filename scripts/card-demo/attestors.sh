#!/usr/bin/env bash
# Starts, stops or health-checks the three attestor services of the card stack (ports 4061, 4071, 4081).
#   scripts/card-demo/attestors.sh start|stop|health
# Needs the gitignored .env, .env.accounts and .env.card-signers at the repo root (ask the project owner).
# Each attestor gets its own env file (mode 600) and decision record under .env.card-signers.d/ (gitignored).
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="$ROOT/.env.card-signers.d"
for f in .env .env.accounts .env.card-signers; do
  [ -f "$ROOT/$f" ] || { echo "missing $ROOT/$f (ask the project owner for it)" >&2; exit 1; }
done
mkdir -p "$DIR"; chmod 700 "$DIR"
set -a; . "$ROOT/.env.accounts"; . "$ROOT/.env"; . "$ROOT/.env.card-signers"; set +a
port() { echo $((4051 + $1 * 10)); }
case "${1:-}" in
start)
  for i in 1 2 3; do
    f="$DIR/attestor-$i.env"; k="ATTESTOR_${i}_KEY"; t="ATTESTOR_${i}_TOKEN"
    ( umask 077; {
      echo "ATTESTOR_KEY=${!k}"; echo "ATTESTOR_AUTH_TOKEN=${!t}"; echo "ATTESTOR_PORT=$(port $i)"
      echo "HEDERA_JSON_RPC_URL=$HEDERA_JSON_RPC_URL"; echo "ATTESTOR_STRIPE_KEY=$STRIPE_SECRET_KEY"
      echo "CARD_GUARANTOR_ADDRESS=$BUYER_EVM"
    } > "$f" )
    ( cd "$ROOT" && env -i PATH="$PATH" HOME="$HOME" SIGNER_ENV_FILE="$f" nohup pnpm card:attestor > "$DIR/attestor-$i.log" 2>&1 & )
  done
  echo "started; logs in $DIR. Check with: $0 health" ;;
stop)
  for i in 1 2 3; do lsof -ti tcp:"$(port $i)" | xargs kill 2>/dev/null; done; echo "stopped" ;;
health)
  # /health needs the attestor's token, so an UNAUTHORIZED answer here means "up".
  for i in 1 2 3; do echo "attestor-$i :$(port $i) $(curl -s -m 3 "localhost:$(port $i)/health" || echo down)"; done ;;
*) echo "usage: $0 start|stop|health" >&2; exit 1 ;;
esac

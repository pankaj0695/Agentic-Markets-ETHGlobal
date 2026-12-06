#!/usr/bin/env bash
# `pnpm demo`: one card-backed agent job end to end on Hedera testnet (Stripe test mode only).
#   1. checks every service is up: auth (4020), MCP (4030), merchant (3003), the three attestors, card service (4050)
#   2. hires the first catalogue agent and places a test card hold (scripts/card-demo/job.sh new)
#   3. follows the job until the work has passed evaluation (held, financed by lenders, delivered, passed)
#   4. accepts it with 5 stars: the card is captured, the lenders are repaid
#   5. waits for `settled` and prints the job's transactions on HashScan and its HCS audit messages
# Start the services first (docs/CARD_RUN.md). Exits non-zero when a service is down or the job fails.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CARD="${CARD_URL:-http://localhost:4050}"
JOB_SH="$ROOT/scripts/card-demo/job.sh"
INTERVAL="${DEMO_POLL_SECONDS:-10}"
CAP="${DEMO_TIMEOUT_SECONDS:-900}"
F="$ROOT/.env.card-signers.d/last-job.json"

up() { curl -s -o /dev/null -m 5 -w "%{http_code}" "$1" | grep -qE "^(2|3|4)[0-9][0-9]$"; }
missing=0
for svc in "auth server|http://localhost:4020/.well-known/oauth-authorization-server" \
           "MCP server|http://localhost:4030/health" \
           "x402 merchant|http://localhost:3003/" \
           "attestor 1|http://127.0.0.1:4061/health" \
           "attestor 2|http://127.0.0.1:4071/health" \
           "attestor 3|http://127.0.0.1:4081/health" \
           "card service|$CARD/agents"; do
  name="${svc%%|*}"; url="${svc#*|}"
  if up "$url"; then echo "ok    $name"; else echo "DOWN  $name ($url)"; missing=1; fi
done
[ "$missing" = 0 ] || { echo "start the missing services first (docs/CARD_RUN.md)" >&2; exit 1; }

state() { curl -s -m 20 "$CARD/audit/jobs/$1" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('state',''), d.get('failure') or '')" 2>/dev/null; }
# Waits until the job reaches one of the states in $2 (space separated); fails on a terminal failure state.
wait_for() {
  local job="$1" want=" $2 " waited=0 last=""
  while [ "$waited" -lt "$CAP" ]; do
    read -r s failure <<<"$(state "$job")"
    [ "$s" != "$last" ] && { echo "  state: ${s:-?}${failure:+ ($failure)}"; last="$s"; }
    case "$want" in *" $s "*) return 0 ;; esac
    case "$s" in failed|released|covered|cancelled) echo "job ended as $s${failure:+: $failure}" >&2; return 1 ;; esac
    sleep "$INTERVAL"; waited=$((waited + INTERVAL))
  done
  echo "timed out after ${CAP}s in state ${last:-?}" >&2; return 1
}

echo; echo "1. hire an agent and place a test card hold"
"$JOB_SH" new || exit 1
JOB="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['jobId'])" "$F")"

echo; echo "2. hold attested, lenders fund the receivable, the worker buys over x402, the work is evaluated"
wait_for "$JOB" "passed" || exit 1

echo; echo "3. the customer accepts with 5 stars: card captured, lenders repaid"
"$JOB_SH" accept 5
wait_for "$JOB" "settled" || exit 1

echo; echo "4. the job's public record"
curl -s "$CARD/audit/jobs/$JOB" | python3 -c "
import sys,json; d=json.load(sys.stdin)
print('job', d['id'], 'state', d['state'], 'funded', int(d.get('fundedUsdc') or 0)/1e6, 'USDC', 'captured', (d.get('capturedCents') or 0)/100, 'USD')
for k,v in (d.get('txs') or {}).items():
    if v: print(f'  {k:8} https://hashscan.io/testnet/transaction/{v}')
for h in d.get('hcs') or []: print('  hcs', h.get('type'), 'seq', h.get('sequence'))"
echo "website: http://localhost:3000/audit/$JOB"

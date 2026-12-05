#!/usr/bin/env bash
# A job from the command line, without the frontend (Stripe test mode only).
#   scripts/card-demo/job.sh new            create a job for the first catalogue agent and place a test card hold
#   scripts/card-demo/job.sh show           the job's public audit record
#   scripts/card-demo/job.sh accept [1-5]   accept as the customer (rating sets the tip), card is captured
#   scripts/card-demo/job.sh reject         reject as the customer, card is released
# The job id and customer token are kept in .env.card-signers.d/last-job.json (gitignored).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CARD="${CARD_URL:-http://localhost:4050}"
F="$ROOT/.env.card-signers.d/last-job.json"; mkdir -p "$(dirname "$F")"
field() { python3 -c "import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$F" "$1"; }
case "${1:-}" in
new)
  KEY="$(grep -E '^STRIPE_SECRET_KEY=' "$ROOT/.env" | head -1 | cut -d= -f2 | cut -d' ' -f1 | tr -d "\"'")"
  case "$KEY" in sk_test_*|rk_test_*) ;; *) echo "STRIPE_SECRET_KEY is not a test key; refusing" >&2; exit 1 ;; esac
  AGENT="$(curl -s "$CARD/agents" | python3 -c "import sys,json; d=json.load(sys.stdin); a=d['agents'] if isinstance(d,dict) else d; print(a[0]['id'], a[0]['priceCents'])")"
  ID="${AGENT% *}"; PRICE="${AGENT#* }"; TIP=$((PRICE * 30 / 100))
  curl -s -X POST "$CARD/jobs" -H 'content-type: application/json' \
    -d "{\"agentId\":\"$ID\",\"brief\":\"Give a short sourced overview of stablecoin settlement on Hedera.\",\"maxTipCents\":$TIP}" > "$F"
  JOB="$(field jobId)" || { cat "$F"; exit 1; }
  echo "job $JOB"
  curl -s https://api.stripe.com/v1/payment_intents -u "$KEY:" \
    -d amount=$((PRICE + TIP)) -d currency=usd -d capture_method=manual -d confirm=true -d payment_method=pm_card_visa \
    -d "automatic_payment_methods[enabled]=true" -d "automatic_payment_methods[allow_redirects]=never" \
    --data-urlencode "metadata[jobId]=$JOB" | python3 -c "import sys,json; d=json.load(sys.stdin); print('card hold:', d.get('status'), d.get('error') or '')"
  echo "follow it with: $0 show" ;;
show)
  curl -s "$CARD/audit/jobs/$(field jobId)" | python3 -c "
import sys,json; d=json.load(sys.stdin)
print('state', d.get('state'), 'failure', d.get('failure'))
for k in ('attestation','settlement','rejected','holdVoided'):
    if d.get(k): print(k, json.dumps(d[k])[:300])
for h in d.get('history',[]): print('  ', h.get('at'), h.get('event') or h.get('type'))
print('hcs', [(h.get('type'), h.get('sequence')) for h in d.get('hcs',[])])" ;;
accept)
  curl -s -X POST "$CARD/jobs/$(field jobId)/accept" -H "authorization: Bearer $(field token)" -H 'content-type: application/json' \
    -d "{\"rating\":${2:-5}}" | python3 -c "import sys,json; d=json.load(sys.stdin); print({k:d.get(k) for k in ('state','error','message','settlement')})" ;;
reject)
  curl -s -X POST "$CARD/jobs/$(field jobId)/reject" -H "authorization: Bearer $(field token)" -H 'content-type: application/json' \
    -d '{}' | python3 -c "import sys,json; d=json.load(sys.stdin); print({k:d.get(k) for k in ('state','error','message','failure')})" ;;
*) sed -n 2,7p "$0"; exit 1 ;;
esac

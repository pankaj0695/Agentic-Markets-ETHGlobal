#!/usr/bin/env bash
# Deploys the CredETH backend to the GCE VM (deploy/gcp/README.md). Run from your machine, in the repo:
#   FRONTEND_URL=https://x.vercel.app deploy/gcp/deploy.sh config   # domain, frontend origin, CORS (deploy.conf)
#   deploy/gcp/deploy.sh code      # ship the source and build the image on the VM (then `up`)
#   deploy/gcp/deploy.sh secrets   # copy .env, .env.accounts, .env.card-signers (mode 600) and re-render env files
#   deploy/gcp/deploy.sh state     # one-time cutover: copy local card DB, MCP data and attestor records (stop local first)
#   deploy/gcp/deploy.sh up        # (re)start the services; OFFICER=1 adds the Credit Officer, TREASURY=1 the bridge
#   deploy/gcp/deploy.sh logs [service]
#   deploy/gcp/deploy.sh ps
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PROJECT="${GCP_PROJECT:-codecell-vesit}"
ZONE="${GCP_ZONE:-asia-south1-a}"
VM="${GCP_VM:-credeth-backend}"
BASE=/opt/credeth
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

ssh_vm() { gcloud compute ssh "$VM" --project "$PROJECT" --zone "$ZONE" --command "$1"; }
scp_vm() { gcloud compute scp --project "$PROJECT" --zone "$ZONE" "$@"; }
compose() { echo "cd $BASE/src/deploy/gcp && sudo docker compose --env-file $BASE/deploy.conf $*"; }

case "${1:-}" in
code)
  # Source only: no secrets, local state, node_modules, frontend, contracts or media.
  COPYFILE_DISABLE=1 tar --no-mac-metadata -C "$ROOT" -czf "$TMP/src.tgz" \
    --exclude='./.git' --exclude='node_modules' --exclude='./frontend' --exclude='./contracts' \
    --exclude='./casheth-paid-apis' --exclude='./demo-video' --exclude='./docs' --exclude='./diagrams' \
    --exclude='./assets' --exclude='./.env' --exclude='./.env.accounts' --exclude='./.env.card-signers' \
    --exclude='./.env.card-signers.d' --exclude='./.claude' --exclude='./.superpowers' --exclude='dist' \
    --exclude='./apps/*/data' --exclude='./agents/data' --exclude='.DS_Store' --exclude='*.tsbuildinfo' .
  scp_vm "$TMP/src.tgz" "$VM:/tmp/credeth-src.tgz"
  ssh_vm "set -e; sudo rm -rf $BASE/src.new && sudo mkdir -p $BASE/src.new && sudo tar -xzf /tmp/credeth-src.tgz -C $BASE/src.new \
    && sudo rm -rf $BASE/src && sudo mv $BASE/src.new $BASE/src && rm /tmp/credeth-src.tgz \
    && cd $BASE/src && sudo docker build -t credeth-backend:latest -f deploy/gcp/Dockerfile . \
    && if [ -f $BASE/secrets/.env ]; then sudo bash $BASE/src/deploy/gcp/render-env.sh; fi"
  ;;
config)
  # FRONTEND_URL: the Vercel origin (checkout return URLs). Extra browser origins: EXTRA_ORIGINS, comma-separated.
  IP="$(gcloud compute instances describe "$VM" --project "$PROJECT" --zone "$ZONE" --format='value(networkInterfaces[0].accessConfigs[0].natIP)')"
  DOMAIN="${IP//./-}.sslip.io"
  FRONTEND_URL="${FRONTEND_URL:-http://localhost:3000}"
  ORIGINS="$FRONTEND_URL${EXTRA_ORIGINS:+,$EXTRA_ORIGINS}"
  [[ ",$ORIGINS," == *",http://localhost:3000,"* ]] || ORIGINS="$ORIGINS,http://localhost:3000"
  cat > "$TMP/deploy.conf" <<EOF
DOMAIN=$DOMAIN
FRONTEND_URL=$FRONTEND_URL
CORS_ORIGINS=$ORIGINS
AUTH_DEMO_GRANT=${AUTH_DEMO_GRANT:-true}
MERCHANT_ORIGINS=${MERCHANT_ORIGINS:-0.0.11333304=https://casheth-paid-apis-177290233934.asia-southeast1.run.app}
EOF
  cat "$TMP/deploy.conf"
  scp_vm "$TMP/deploy.conf" "$VM:/tmp/deploy.conf"
  ssh_vm "sudo mkdir -p $BASE && sudo mv /tmp/deploy.conf $BASE/deploy.conf"
  ;;
secrets)
  for f in .env .env.accounts .env.card-signers; do [ -f "$ROOT/$f" ] || { echo "missing $ROOT/$f" >&2; exit 1; }; done
  cp "$ROOT/.env" "$ROOT/.env.accounts" "$ROOT/.env.card-signers" "$TMP/"
  [ -f "$ROOT/deploy/gcp/.stripe-webhook-secret" ] && cp "$ROOT/deploy/gcp/.stripe-webhook-secret" "$TMP/stripe-webhook-secret"
  COPYFILE_DISABLE=1 tar --no-mac-metadata -C "$TMP" -czf "$TMP/secrets.tgz" $(cd "$TMP" && ls -A | grep -v secrets.tgz)
  scp_vm "$TMP/secrets.tgz" "$VM:/tmp/credeth-secrets.tgz"
  ssh_vm "set -e; sudo mkdir -p $BASE/secrets && sudo chmod 700 $BASE/secrets \
    && sudo tar -xzf /tmp/credeth-secrets.tgz -C $BASE/secrets && rm /tmp/credeth-secrets.tgz \
    && sudo chown -R root:root $BASE/secrets && sudo find $BASE/secrets -type f -exec chmod 600 {} + \
    && sudo bash $BASE/src/deploy/gcp/render-env.sh"
  ;;
state)
  # Local servers must be stopped first so the SQLite files are consistent and nothing runs twice.
  if lsof -nP -iTCP:4050 -sTCP:LISTEN >/dev/null 2>&1 || lsof -nP -iTCP:4030 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "stop the local card (:4050) and MCP (:4030) servers first" >&2; exit 1
  fi
  mkdir -p "$TMP/state/card" "$TMP/state/mcp" "$TMP/state/signers"
  cp "$ROOT"/apps/card/data/demo/card.db* "$TMP/state/card/"
  cp -R "$ROOT"/apps/mcp-server/data/. "$TMP/state/mcp/"
  cp "$ROOT"/.env.card-signers.d/attestor-0x*.db* "$TMP/state/signers/"
  COPYFILE_DISABLE=1 tar --no-mac-metadata -C "$TMP/state" -czf "$TMP/state.tgz" .
  scp_vm "$TMP/state.tgz" "$VM:/tmp/credeth-state.tgz"
  ssh_vm "set -e; $(compose stop card mcp merchant attestor-1 attestor-2 attestor-3 2>/dev/null) || true; \
    sudo mkdir -p $BASE/data && sudo tar -xzf /tmp/credeth-state.tgz -C $BASE/data && rm /tmp/credeth-state.tgz \
    && sudo chmod 700 $BASE/data/signers && ls -la $BASE/data/card $BASE/data/signers | grep -c db"
  ;;
up)
  ssh_vm "$(compose ${OFFICER:+--profile officer} ${TREASURY:+--profile treasury} up -d --remove-orphans) && $(compose ps)"
  ;;
logs)
  ssh_vm "$(compose logs --tail 120 ${2:-})"
  ;;
ps)
  ssh_vm "$(compose ps)"
  ;;
*) sed -n '2,10p' "$0"; exit 1 ;;
esac

# One image for every CredETH backend service (auth, MCP, card, attestors, bridge, merchant, officer).
# The compose file picks the service by working directory and command. Secrets are never baked in: the gitignored
# .env files are mounted at run time (see deploy/gcp/README.md).
FROM node:24-bookworm-slim

ENV CI=true \
    COREPACK_HOME=/opt/corepack \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable \
 && corepack prepare pnpm@11.7.0 --activate

WORKDIR /app

# Manifests first so the dependency layer is reused when only source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/aqua/package.json packages/aqua/
COPY packages/engine/package.json packages/engine/
COPY packages/hedera/package.json packages/hedera/
COPY packages/shared/package.json packages/shared/
COPY packages/treasury/package.json packages/treasury/
COPY apps/auth-server/package.json apps/auth-server/
COPY apps/bridge/package.json apps/bridge/
COPY apps/card/package.json apps/card/
COPY apps/mcp-server/package.json apps/mcp-server/
COPY apps/merchant/package.json apps/merchant/
COPY agents/package.json agents/
COPY wallet-mcp/package.json wallet-mcp/
# tsx and the type checker are devDependencies but the services run through tsx, so install everything.
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm -r build

CMD ["node", "-e", "console.error('pick a service: see deploy/gcp/docker-compose.yml'); process.exit(1)"]

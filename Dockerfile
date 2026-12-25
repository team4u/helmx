# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim AS base

# Base tools (git for plugin management; ca-certificates/curl for HTTPS calls and health checks)
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/*

# Enable corepack and auto-align with package.json packageManager (pnpm@12.16.1)
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

WORKDIR /app

# 1. Copy only the workspace dependency manifests to maximize Docker layer caching for pnpm install
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY scripts/typecheck/package.json scripts/typecheck/
COPY packages/cli/package.json packages/cli/
COPY packages/env-io/package.json packages/env-io/
COPY packages/envfabric/package.json packages/envfabric/
COPY packages/hub/package.json packages/hub/
COPY packages/hub-http/package.json packages/hub-http/
COPY packages/kernel/package.json packages/kernel/
COPY packages/node/package.json packages/node/
COPY packages/platform/package.json packages/platform/
COPY packages/payload/package.json packages/payload/
COPY packages/plugin-build/package.json packages/plugin-build/
COPY packages/plugin-client/package.json packages/plugin-client/
COPY packages/plugins/package.json packages/plugins/
COPY packages/protocol/package.json packages/protocol/
COPY packages/test-kit/package.json packages/test-kit/
COPY packages/ui/package.json packages/ui/
COPY packages/web/package.json packages/web/

RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

# 2. Copy sources and build the Hub runtime and the Web frontend static assets in topological order
#    (@helmx/env-io carries the shared update engine consumed by @helmx/node; the CLI's local Hub
#    lifecycle surface lives in packages/cli/src/launcher).
COPY . .
RUN node scripts/build.mjs --skip-payload

# 3. Runtime environment configuration + pre-warmed V8 compile cache for fast container startup
ENV NODE_ENV=production \
    HOME=/home/node \
    HELMX_HOST=0.0.0.0 \
    HELMX_PORT=3202 \
    HELMX_DATA_DIR=/data/.helmx \
    NODE_COMPILE_CACHE=/app/.node-compile-cache

RUN node --input-type=module -e "await Promise.all([import('./packages/hub/dist/app.js'), import('./packages/hub/dist/builtin-plugins.js')])" \
  && mkdir -p /data/.helmx /home/node \
  && chown -R node:node /data/.helmx /home/node /app/.node-compile-cache

USER node

VOLUME ["/data/.helmx"]
EXPOSE 3202

# Start the Hub (auto-detects the sibling packages/web/dist to serve the frontend, and provides both the API and /ws/node)
CMD ["node", "packages/hub/dist/main.js"]

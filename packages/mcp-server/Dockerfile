# --- Build stage ---
FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build
WORKDIR /app
# better-sqlite3 needs build toolchain
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
# Lockfile-exact install (npm ci) so the image matches the tested dependency tree.
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

# --- Runtime stage ---
FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# Upgrade base OS packages at build time so published fixes land on every rebuild.
# npm/npx are not needed at runtime; removing them drops npm's bundled deps.
RUN apt-get update && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && npm ci --omit=dev \
    && apt-get purge -y python3 make g++ && apt-get autoremove -y && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm
COPY --from=build /app/dist ./dist
# Drop root: the node:*-slim image ships a non-root `node` user (uid 1000).
# Runtime needs no write access to /app, so read-only ownership is fine.
RUN chown -R node:node /app
USER node
# MCP servers communicate over stdio; no port is exposed.
ENTRYPOINT ["node", "dist/index.js"]

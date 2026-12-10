# Multi-stage self-hosted container image for Takos Git.
# Builds the Solid web SPA (`web/dist`), embeds it into `dist/worker.js`, and
# serves HTTP + Git Smart HTTP + REST API + MCP over a persistent `/data` volume
# (file-backed Git object store + SQLite metadata plane).
#
# Build from repository root:
#   docker build -f deploy/docker/Dockerfile -t takos-git .

FROM oven/bun:1 AS builder

WORKDIR /build
COPY package.json bun.lock ./
COPY web/package.json web/bun.lock ./web/
RUN bun install --frozen-lockfile && bun --cwd web install --frozen-lockfile

COPY . .
RUN bun run build

FROM oven/bun:1 AS runtime

RUN groupadd -r takos && useradd -r -g takos -m takos \
    && mkdir -p /data && chown takos:takos /data

WORKDIR /app

COPY --from=builder --chown=takos:takos /build/package.json ./
COPY --from=builder --chown=takos:takos /build/dist ./dist
COPY --from=builder --chown=takos:takos /build/scripts/dev-server.ts ./scripts/dev-server.ts
COPY --from=builder --chown=takos:takos /build/src/db/fake.ts ./src/db/fake.ts
COPY --from=builder --chown=takos:takos /build/src/db/client.ts ./src/db/client.ts
COPY --from=builder --chown=takos:takos /build/src/git/types.ts ./src/git/types.ts
COPY --from=builder --chown=takos:takos /build/src/worker.ts ./src/worker.ts
COPY --from=builder --chown=takos:takos /build/src ./src
COPY --from=builder --chown=takos:takos /build/public ./public
COPY --from=builder --chown=takos:takos /build/migrations ./migrations
COPY --from=builder --chown=takos:takos /build/node_modules ./node_modules

USER takos

ENV HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    TAKOS_GIT_USE_BUILT_WORKER=1

EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e 'fetch("http://127.0.0.1:" + (process.env.PORT || 8787) + "/healthz").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'

CMD ["bun", "run", "scripts/dev-server.ts"]

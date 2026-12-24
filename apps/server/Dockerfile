# Debian, not Alpine: the embedding runtime (onnxruntime-node) ships glibc
# binaries only, and on Alpine every store, search and recall failed.
FROM node:22-slim AS builder

WORKDIR /app

# Install pnpm
RUN npm install -g pnpm@9.15.4

# Copy workspace files
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml* .npmrc turbo.json ./
COPY tooling/ ./tooling/
COPY packages/core/ ./packages/core/
COPY packages/mcp/ ./packages/mcp/
COPY apps/server/ ./apps/server/

# Install deps
RUN pnpm install --frozen-lockfile

# Build
RUN pnpm turbo run build --filter=@engram-ai-memory/server...

# ── Runtime stage ──────────────────────────────────────────────────────────────
FROM node:22-slim AS runtime

WORKDIR /app

RUN npm install -g pnpm@9.15.4

COPY --from=builder /app/pnpm-workspace.yaml /app/package.json /app/.npmrc ./
COPY --from=builder /app/packages/core/package.json ./packages/core/
COPY --from=builder /app/packages/core/dist/ ./packages/core/dist/
COPY --from=builder /app/packages/mcp/package.json ./packages/mcp/
COPY --from=builder /app/packages/mcp/dist/ ./packages/mcp/dist/
COPY --from=builder /app/apps/server/package.json ./apps/server/
COPY --from=builder /app/apps/server/dist/ ./apps/server/dist/
COPY --from=builder /app/node_modules/ ./node_modules/
COPY --from=builder /app/packages/core/node_modules/ ./packages/core/node_modules/
COPY --from=builder /app/packages/mcp/node_modules/ ./packages/mcp/node_modules/
COPY --from=builder /app/apps/server/node_modules/ ./apps/server/node_modules/

# Database migrations
COPY --from=builder /app/packages/core/src/db/migrations/ ./packages/core/src/db/migrations/
COPY --from=builder /app/packages/core/drizzle.config.ts ./packages/core/

# Run as an unprivileged user; /data holds the SQLite volume so it must be owned by it.
# The ids are the ones the earlier Alpine image used, so an existing volume stays writable.
# /data is also the home folder: the embedding model is cached in ~/.engram/models and
# must survive a recreated container.
RUN groupadd -r -g 101 engram && useradd -r -M -u 100 -g engram -d /data engram \
    && mkdir -p /data \
    && chown -R engram:engram /app /data
USER engram

ENV NODE_ENV=production
# HOST must be 0.0.0.0 — the server defaults to 127.0.0.1, which is unreachable
# from outside the container no matter which port is published.
ENV HOST=0.0.0.0
ENV PORT=4901
EXPOSE 4901

CMD ["node", "apps/server/dist/index.js"]

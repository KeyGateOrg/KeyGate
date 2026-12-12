# KeyGate container image.
#
# Build layout:
#   frontend-builder -> compiles the SPA into backend/public
#   backend-builder  -> compiles TypeScript into backend/dist
#   backend-deps     -> installs production dependencies (better-sqlite3 needs a compiler here)
#   runner           -> minimal runtime, non-root, no build toolchain

# Stage 1: Build Frontend
# Base images are pinned by digest so the same bytes are built regardless of tag drift.
# Refresh with: docker buildx imagetools inspect node:26-alpine
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS frontend-builder
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

# Stage 2: Build Backend
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS backend-builder
WORKDIR /app/backend
# `better-sqlite3` ships no musl/arm64 prebuild, so the build stage needs a toolchain too.
RUN apk add --no-cache python3 make g++
COPY backend/package*.json ./
RUN npm ci --no-audit --no-fund
COPY backend/ ./
RUN npm run build

# Stage 3: Production dependencies only. `better-sqlite3` compiles/downloads its native addon
# here, so the runner image never needs python/make/g++.
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS backend-deps
WORKDIR /app/backend
RUN apk add --no-cache python3 make g++
COPY backend/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# Stage 4: Lean production image
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS runner
WORKDIR /app/backend

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV KEYGATE_DB_PATH=/app/data/keygate.sqlite

# Release tag or commit SHA supplied by CI; the backup manifest records it.
ARG KEYGATE_BUILD_VERSION=
ENV KEYGATE_BUILD_VERSION=${KEYGATE_BUILD_VERSION}

# Copy only runtime artifacts; tests, sources and the build toolchain stay in the builder stages.
COPY --from=backend-deps /app/backend/node_modules ./node_modules
COPY --from=backend-deps /app/backend/package*.json ./
COPY --from=backend-builder /app/backend/dist ./dist
COPY --from=frontend-builder /app/backend/public ./public
COPY providers /app/providers
COPY docker-entrypoint.sh /app/backend/docker-entrypoint.sh

# The SQLite directory must be writable by the unprivileged runtime user. A bind mount from the
# host keeps its own ownership, so Linux users must pre-create it as uid 1000 (see README).
RUN mkdir -p /app/data && chown -R node:node /app/data

RUN chmod +x /app/backend/docker-entrypoint.sh

USER node

VOLUME ["/app/data"]
EXPOSE 3000

# Node 20+ has fetch built in, so the health probe needs no extra package (curl/wget).
# The start period covers migrations plus the first scheduled work; a too-short timeout marks a
# healthy-but-busy container unhealthy and restarts it.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exitCode = r.ok ? 0 : 1).catch(() => process.exitCode = 1)"

ENTRYPOINT ["/app/backend/docker-entrypoint.sh"]

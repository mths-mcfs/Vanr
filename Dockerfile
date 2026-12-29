# syntax=docker/dockerfile:1
# Production image for the Vanr server. The web app and runner bundle are built in `build`;
# `runtime` installs only the server's production dependencies and runs as the non-root `bun` user.

FROM oven/bun:1.4.3-slim AS base
WORKDIR /app

# Manifests first so dependency layers stay cached when source changes.
COPY package.json bun.lock bunfig.toml ./
COPY patches ./patches
COPY apps/desktop/package.json apps/desktop/
COPY apps/runner/package.json apps/runner/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/client/package.json packages/client/
COPY packages/contract/package.json packages/contract/
COPY packages/core/package.json packages/core/
COPY packages/desk-runtime/package.json packages/desk-runtime/
COPY packages/engine/package.json packages/engine/
COPY packages/liquid-glass/package.json packages/liquid-glass/
COPY packages/product/package.json packages/product/
COPY packages/ui/package.json packages/ui/

FROM base AS deps
RUN bun install --frozen-lockfile

FROM deps AS build
COPY . .
RUN bun run --cwd apps/web build \
 && bun run --cwd apps/runner build

FROM base AS runtime
ENV NODE_ENV=production \
    EDITION=selfhost \
    PORT=4400 \
    DATA_DIR=/data \
    WEB_DIST=/app/apps/web/dist \
    RUNNER_BUNDLE=/app/apps/runner/dist/vanr-runner.mjs

# Production dependencies for the server workspace only (no Vite, Biome, Playwright or desktop tooling).
RUN bun install --frozen-lockfile --production --filter @vanr/server \
 && rm -rf /root/.bun/install/cache

# Runtime sources. Tests and other apps stay out of the final image.
COPY apps/server/src ./apps/server/src
COPY packages/contract/src ./packages/contract/src
COPY packages/core/src ./packages/core/src
COPY packages/desk-runtime/src ./packages/desk-runtime/src
COPY packages/engine/src ./packages/engine/src
COPY packages/engine/drizzle ./packages/engine/drizzle
COPY packages/product/src ./packages/product/src
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/apps/runner/dist/vanr-runner.mjs ./apps/runner/dist/vanr-runner.mjs
RUN install -d -o bun -g bun -m 0700 /data

USER bun
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["bun", "-e", "const port = process.env.PORT ?? '4400'; try { const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`); const data = await res.json(); process.exit(res.ok && data?.database === 'ok' ? 0 : 1); } catch { process.exit(1); }"]
CMD ["bun", "apps/server/src/index.ts"]

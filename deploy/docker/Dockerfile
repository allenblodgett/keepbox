# One image for Keepbox's api, worker, web app and database migrations (ADR-0011).
# Built from the repository root:  docker build -f deploy/docker/Dockerfile .
# compose.yml next to this file builds it for you.

FROM node:24-trixie-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /app
COPY . .
RUN corepack pnpm install --frozen-lockfile --reporter=append-only
# The web app's routes to the API are fixed at build time: the api service, by name.
RUN cd apps/web && API_INTERNAL_URL=http://api:4000 NODE_ENV=production corepack pnpm run build
# Face recognition models, checked against their hashes.
RUN KEEPBOX_MODELS_DIR=/app/models node scripts/fetch-models.mjs

FROM node:24-trixie-slim
# ffmpeg: video thumbnails and playable copies (worker). curl: health checks.
RUN apt-get update -q \
  && apt-get install -y -q --no-install-recommends ffmpeg curl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node /data/storage /data/cache
COPY --from=build /app /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    KEEPBOX_MODELS_DIR=/app/models \
    STORAGE_DRIVER=local \
    STORAGE_LOCAL_ROOT=/data/storage \
    CACHE_DIR=/data/cache \
    API_HOST=0.0.0.0 \
    API_INTERNAL_URL=http://api:4000
WORKDIR /app
USER node
VOLUME /data

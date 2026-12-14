# syntax=docker/dockerfile:1.7

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* bun.lock* ./
RUN npm ci --omit=optional || npm install --omit=optional

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV WORKER_CONCURRENCY=5

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY packages ./packages
COPY apps/api/src/queue.ts ./apps/api/src/queue.ts
COPY apps/worker ./apps/worker

RUN addgroup -S resilix && adduser -S resilix -G resilix \
  && chown -R resilix:resilix /app
USER resilix

STOPSIGNAL SIGTERM

CMD ["npx", "tsx", "apps/worker/src/index.ts"]
